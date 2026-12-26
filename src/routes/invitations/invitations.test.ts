import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db, { pool } from "@/db";
import { auditLog, invitations, memberships, outbox, session, user } from "@/db/schema";
import { drainOutbox } from "@/jobs/outbox-worker";
import { sentEmails } from "@/lib/email";
import { PermanentFailure } from "@/lib/outbox";
import {
  backendPid,
  makeSchool,
  nextEmail,
  nextPhone,
  resetDb,
  signIn,
  signInAt,
  signUpWithEmail,
  tenantHeaders,
  waitForBlockedBackend,
} from "@/test/helpers";

/**
 * Bringing staff in by email.
 *
 * The person has no account and the head never sees a password: the head
 * names an address, and whoever reads that mailbox sets the account up.
 */
const PASSWORD = "a-password-of-their-own";

function send(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  return app.request(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function signInWith(email: string, password: string) {
  return send("POST", "/api/auth/sign-in/email", {}, { email, password });
}

async function seed(subdomain = "alpha") {
  const school = await makeSchool({ subdomain, name: `${subdomain} Academy` });
  const head = await signInAt(school.id, "admin");
  const asHead = tenantHeaders(subdomain, head);
  return {
    school,
    head,
    subdomain,
    asHead,
    invite: (body: { email: string; name?: string; role?: string }) =>
      send("POST", "/invitations", asHead, { name: "Grace Wanjiku", role: "bursar", ...body }),
    accept: (token: string, password?: string) =>
      send("POST", "/invitations/accept", tenantHeaders(subdomain), { token, password }),
  };
}

/** The link in the last email sent. */
function lastLink(): URL {
  const found = sentEmails.at(-1)?.body.match(/https?:\/\/\S+/);
  if (!found)
    throw new Error("no link was emailed");
  return new URL(found[0]);
}

/** Invites, sends the email, and hands back the token from its link. */
async function invited(ctx: Awaited<ReturnType<typeof seed>>, email: string, role = "bursar") {
  const res = await ctx.invite({ email, role });
  if (res.status !== 201)
    throw new Error(`invite failed: ${res.status} ${await res.text()}`);
  await drainOutbox();
  return { id: (await res.json()).id as string, token: lastLink().searchParams.get("token")! };
}

async function proven(person: TestUser) {
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, person.id));
  return person;
}

describe("staff invitations", () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes someone with no account from an email to working at the school", async () => {
    const ctx = await seed();
    const email = nextEmail();

    const res = await ctx.invite({ email: email.toUpperCase() });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ email, role: "bursar", status: "pending", emailStatus: "queued" });
    await drainOutbox();

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]).toMatchObject({ to: email, subject: "You have been invited to join alpha Academy" });
    const link = lastLink();
    expect(link.origin).toBe("http://alpha.localhost:9999");
    expect(link.pathname).toBe("/accept-invitation");

    const accepted = await ctx.accept(link.searchParams.get("token")!, PASSWORD);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ schoolName: "alpha Academy", email, passwordSet: true });

    const signedIn = await signInWith(email, PASSWORD);
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0];
    expect((await app.request("/balances", { headers: { ...tenantHeaders("alpha"), cookie } })).status).toBe(200);
    // A bursar, and nothing more.
    expect((await app.request("/memberships", { headers: { ...tenantHeaders("alpha"), cookie } })).status).toBe(403);
  });

  it("records who invited them and that they accepted", async () => {
    const ctx = await seed();
    const email = nextEmail();
    const { token } = await invited(ctx, email);
    await ctx.accept(token, PASSWORD);

    const [person] = await db.select().from(user).where(eq(user.email, email));
    const entries = await db.select().from(auditLog).orderBy(auditLog.at);
    expect(entries.map(e => [e.action, e.actorId])).toEqual([
      ["invitation.sent", ctx.head.id],
      ["membership.granted", person.id],
    ]);
    // A working link must not be readable by everyone who can read the log.
    expect(JSON.stringify(entries)).not.toContain(token);
  });

  describe("someone who already has an account", () => {
    it("keeps their password when the address is proven theirs", async () => {
      const ctx = await seed();
      const person = await proven(await signUpWithEmail(nextEmail(), "their-old-password"));
      const { token } = await invited(ctx, person.email!, "teacher");

      const res = await ctx.accept(token, PASSWORD);

      expect(await res.json()).toMatchObject({ passwordSet: false });
      expect((await signInWith(person.email!, "their-old-password")).status).toBe(200);
      expect((await signInWith(person.email!, PASSWORD)).status).toBe(401);
      // The session they already had works at the school at once.
      expect((await app.request("/school", { headers: tenantHeaders("alpha", person) })).status).toBe(200);
    });

    it("shuts out whoever signed up with the address before its owner did", async () => {
      const ctx = await seed();
      const email = nextEmail();
      const stranger = await signUpWithEmail(email, "the-strangers-password");
      const { token } = await invited(ctx, email, "admin");

      // Without a password the owner would inherit the stranger's.
      const without = await ctx.accept(token);
      expect(without.status).toBe(422);
      expect((await without.json()).code).toBe("password_required");
      expect((await ctx.accept(token, PASSWORD)).status).toBe(200);

      expect((await signInWith(email, "the-strangers-password")).status).toBe(401);
      expect((await app.request("/school", { headers: tenantHeaders("alpha", stranger) })).status).toBe(401);
      expect((await signInWith(email, PASSWORD)).status).toBe(200);
      const [owner] = await db.select().from(user).where(eq(user.email, email));
      expect(owner).toMatchObject({ emailVerified: true, name: "Grace Wanjiku" });
    });

    it("sets one password when two schools' links are opened at once", async () => {
      const [alpha, beta] = [await seed("alpha"), await seed("beta")];
      const { email } = await signUpWithEmail(nextEmail(), "the-strangers-password");
      const links = [await invited(alpha, email!), await invited(beta, email!)];
      const passwords = ["chosen-at-alpha", "chosen-at-beta"];

      const answers = await Promise.all([alpha, beta].map((ctx, i) => ctx.accept(links[i].token, passwords[i])));

      // Whoever is told theirs was set can sign in with it.
      expect(answers.map(a => a.status)).toEqual([200, 200]);
      const set = await Promise.all(answers.map(async a => (await a.json()).passwordSet as boolean));
      expect(set.toSorted()).toEqual([false, true]);
      const working = await Promise.all(passwords.map(async p => (await signInWith(email!, p)).status === 200));
      expect(working).toEqual(set);
    });

    it("changes nothing about the account when the password cannot be saved", async () => {
      const ctx = await seed();
      const { email } = await signUpWithEmail(nextEmail(), "the-first-password");
      const { token } = await invited(ctx, email!);

      await pool.query(`REVOKE INSERT ON "account" FROM school_auth`);
      try {
        expect((await ctx.accept(token, PASSWORD)).status).toBe(500);
      }
      finally {
        await pool.query(`GRANT INSERT ON "account" TO school_auth`);
      }

      // Half of it would leave an account nobody can sign in to.
      const [untouched] = await db.select().from(user).where(eq(user.email, email!));
      expect(untouched.emailVerified).toBe(false);
      expect((await signInWith(email!, "the-first-password")).status).toBe(200);
      expect((await ctx.accept(token, PASSWORD)).status).toBe(200);
    });

    it("gives back a role the school had taken away", async () => {
      const ctx = await seed();
      const person = await proven(await signUpWithEmail(nextEmail()));
      await db.insert(memberships).values({ userId: person.id, schoolId: ctx.school.id, role: "bursar", isActive: false });

      const { token } = await invited(ctx, person.email!);
      await ctx.accept(token);

      const held = await db.select().from(memberships).where(eq(memberships.userId, person.id));
      expect(held).toHaveLength(1);
      expect(held[0].isActive).toBe(true);
    });
  });

  describe("a link that must not work", () => {
    it("asks a new person for a password, and sets nothing up without one", async () => {
      const ctx = await seed();
      const email = nextEmail();
      const { token } = await invited(ctx, email);

      expect((await ctx.accept(token)).status).toBe(422);
      expect((await ctx.accept(token, "short")).status).toBe(422);
      expect(await db.select().from(user).where(eq(user.email, email))).toHaveLength(0);
      // Neither try used the link up.
      expect((await ctx.accept(token, PASSWORD)).status).toBe(200);
    });

    it("refuses one that has been altered", async () => {
      const ctx = await seed();
      const { id, token } = await invited(ctx, nextEmail());
      const other = await invited(ctx, nextEmail(), "admin");

      const forged = [
        id,
        `${id}.`,
        `${id}.${"A".repeat(43)}`,
        // One person's signature on another's invitation.
        `${other.id}.${token.split(".")[1]}`,
      ];
      for (const attempt of forged)
        expect((await ctx.accept(attempt, PASSWORD)).status, attempt).toBe(404);
    });

    it("refuses one opened at another school", async () => {
      const alpha = await seed("alpha");
      const beta = await seed("beta");
      const { token } = await invited(alpha, nextEmail());

      expect((await beta.accept(token, PASSWORD)).status).toBe(404);
      expect((await alpha.accept(token, PASSWORD)).status).toBe(200);
    });

    it("refuses one already used, one withdrawn, and one that ran out, and says which", async () => {
      const ctx = await seed();

      const used = await invited(ctx, nextEmail());
      await ctx.accept(used.token, PASSWORD);
      const again = await ctx.accept(used.token, PASSWORD);
      expect([again.status, (await again.json()).code]).toEqual([409, "already_accepted"]);

      const withdrawn = await invited(ctx, nextEmail());
      expect((await send("POST", `/invitations/${withdrawn.id}/revoke`, ctx.asHead)).status).toBe(204);
      expect((await ctx.accept(withdrawn.token, PASSWORD)).status).toBe(404);

      const old = await invited(ctx, nextEmail());
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000 + 1000);
      const late = await ctx.accept(old.token, PASSWORD);
      expect([late.status, (await late.json()).code]).toEqual([410, "expired"]);
    });

    it("refuses one at a suspended school", async () => {
      const ctx = await seed();
      const { token } = await invited(ctx, nextEmail());
      const boss = await signIn(nextPhone(), "superadmin");
      await send("PATCH", `/superadmin/schools/${ctx.school.id}/status`, boss.headers, { status: "suspended" });

      expect((await ctx.accept(token, PASSWORD)).status).toBe(403);
    });

    it("lets only one of two accepts at once through", async () => {
      const ctx = await seed();
      const email = nextEmail();
      const { token } = await invited(ctx, email);

      const answers = await Promise.all([ctx.accept(token, "the-first-password"), ctx.accept(token, "the-second-password")]);

      expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
      const won = answers[0].status === 200 ? "the-first-password" : "the-second-password";
      expect((await signInWith(email, won)).status).toBe(200);
    });
  });

  it("waits for a withdrawal under way, and then refuses", async () => {
    const ctx = await seed();
    const { id, token } = await invited(ctx, nextEmail());

    let accepting!: Promise<Response>;
    await db.transaction(async (tx) => {
      await tx.update(invitations).set({ status: "revoked" }).where(eq(invitations.id, id));
      accepting = Promise.resolve(ctx.accept(token, PASSWORD));
      expect(await waitForBlockedBackend(await backendPid(tx))).toBe(true);
    });

    // Read before the withdrawal committed, it would have been let through.
    expect((await accepting).status).toBe(404);
    expect(await db.select().from(memberships)).toHaveLength(1);
  });

  describe("sending", () => {
    it("is for admins, and never gives a guardian role", async () => {
      const ctx = await seed();
      const bursar = await signInAt(ctx.school.id, "bursar");
      const stranger = await signIn(nextPhone());
      const body = { email: nextEmail(), name: "Grace Wanjiku", role: "admin" };

      expect((await send("POST", "/invitations", tenantHeaders("alpha", bursar), body)).status).toBe(403);
      expect((await send("GET", "/invitations", tenantHeaders("alpha", bursar))).status).toBe(403);
      expect((await send("POST", "/invitations", tenantHeaders("alpha", stranger), body)).status).toBe(404);
      expect((await send("POST", "/invitations", tenantHeaders("alpha"), body)).status).toBe(401);
      expect((await ctx.invite({ email: nextEmail(), role: "guardian" })).status).toBe(422);
      expect(await db.select().from(invitations)).toHaveLength(0);
    });

    it("refuses a second one to an address still waiting, or to someone who has the role", async () => {
      const ctx = await seed();
      const email = nextEmail();
      const { token } = await invited(ctx, email);

      const twice = await ctx.invite({ email, role: "teacher" });
      expect([twice.status, (await twice.json()).code]).toEqual([409, "already_invited"]);

      await ctx.accept(token, PASSWORD);
      const member = await ctx.invite({ email });
      expect([member.status, (await member.json()).code]).toEqual([409, "already_member"]);
      // Another role is another matter: a bursar may also teach.
      expect((await ctx.invite({ email, role: "teacher" })).status).toBe(201);
    });

    it("refuses one of two sent to an address at once", async () => {
      const ctx = await seed();
      const email = nextEmail();

      const answers = await Promise.all([ctx.invite({ email }), ctx.invite({ email })]);

      expect(answers.map(a => a.status).sort()).toEqual([201, 409]);
    });

    it("does not say whether the address has an account", async () => {
      const ctx = await seed();
      const known = await signUpWithEmail(nextEmail());

      const forKnown = await (await ctx.invite({ email: known.email! })).json();
      const forUnknown = await (await ctx.invite({ email: nextEmail() })).json();

      const shape = (body: Record<string, unknown>) => ({ ...body, id: "", email: "", createdAt: "", expiresAt: "" });
      expect(shape(forKnown)).toEqual(shape(forUnknown));
    });

    it("sends the same link again, good for another week", async () => {
      const ctx = await seed();
      const { id, token } = await invited(ctx, nextEmail());
      // Run out, by a day.
      await db.update(invitations).set({ expiresAt: new Date(Date.now() - 86_400_000) }).where(eq(invitations.id, id));

      const listed = await (await send("GET", "/invitations", ctx.asHead)).json();
      expect(listed[0].status).toBe("expired");
      const res = await send("POST", `/invitations/${id}/resend`, ctx.asHead);
      expect(res.status).toBe(200);
      expect((await res.json()).status).toBe("pending");
      await drainOutbox();

      expect(sentEmails).toHaveLength(2);
      expect(lastLink().searchParams.get("token")).toBe(token);
      expect((await ctx.accept(token, PASSWORD)).status).toBe(200);
      expect((await send("POST", `/invitations/${id}/resend`, ctx.asHead)).status).toBe(409);
    });

    it("marks a repeated attempt at one email as the same email, and a new request as another", async () => {
      const ctx = await seed();
      const { id } = await invited(ctx, nextEmail());
      // The email went, and the answer that it had was lost.
      await db.update(outbox).set({ status: "pending", availableAt: new Date() });
      await drainOutbox();
      await send("POST", `/invitations/${id}/resend`, ctx.asHead);
      await drainOutbox();

      const [first, again, asked] = sentEmails.map(m => m.idempotencyKey);
      expect(first).toEqual(expect.any(String));
      expect(again).toBe(first);
      expect(asked).not.toBe(first);
    });

    it("lets a new invitation replace one that ran out, whose link stays dead", async () => {
      const ctx = await seed();
      const email = nextEmail();
      const old = await invited(ctx, email, "admin");
      await db.update(invitations).set({ expiresAt: new Date(Date.now() - 86_400_000) }).where(eq(invitations.id, old.id));

      const fresh = await invited(ctx, email, "teacher");

      expect((await ctx.accept(old.token, PASSWORD)).status).toBe(404);
      expect((await ctx.accept(fresh.token, PASSWORD)).status).toBe(200);
    });

    it("never emails one withdrawn before it went", async () => {
      const ctx = await seed();
      const { id } = await (await ctx.invite({ email: nextEmail() })).json();
      await send("POST", `/invitations/${id}/revoke`, ctx.asHead);

      expect(await drainOutbox()).toMatchObject({ skipped: 1, done: 0 });
      expect(sentEmails).toHaveLength(0);
    });

    it("shows whether each email went, and closed ones only when asked", async () => {
      const ctx = await seed();
      const emailStatuses = async (query = "") =>
        (await (await send("GET", `/invitations${query}`, ctx.asHead)).json())
          .map((i: { status: string; emailStatus: string }) => [i.status, i.emailStatus]);

      const closed = await invited(ctx, nextEmail());
      await ctx.accept(closed.token, PASSWORD);
      await ctx.invite({ email: nextEmail() });
      expect(await emailStatuses()).toEqual([["pending", "queued"]]);

      const refuse = () => Promise.reject(new PermanentFailure("refused"));
      await drainOutbox({ handlers: { "invitation.send": refuse } });
      expect(await emailStatuses()).toEqual([["pending", "failed"]]);
      expect(await emailStatuses("?includeClosed=true")).toEqual([["pending", "failed"], ["accepted", "sent"]]);
    });

    it("keeps one school's invitations from another", async () => {
      const alpha = await seed("alpha");
      const beta = await seed("beta");
      const { id } = await invited(alpha, nextEmail());

      expect(await (await send("GET", "/invitations", beta.asHead)).json()).toEqual([]);
      expect((await send("POST", `/invitations/${id}/revoke`, beta.asHead)).status).toBe(404);
      expect((await send("POST", `/invitations/${id}/resend`, beta.asHead)).status).toBe(404);
    });
  });

  describe("from the platform", () => {
    it("brings in a new school's first head, with nobody inside to do it", async () => {
      const boss = await signIn(nextPhone(), "superadmin");
      const school = await makeSchool({ subdomain: "gamma" });
      const path = `/superadmin/schools/${school.id}/invitations`;
      const email = nextEmail();

      const res = await send("POST", path, boss.headers, { email, name: "Mary Achieng'", role: "admin" });
      expect(res.status).toBe(201);
      await drainOutbox();
      expect(lastLink().origin).toBe("http://gamma.localhost:9999");

      const accepted = await send("POST", "/invitations/accept", tenantHeaders("gamma"), {
        token: lastLink().searchParams.get("token"),
        password: PASSWORD,
      });
      expect(accepted.status).toBe(200);
      const cookie = (await signInWith(email, PASSWORD)).headers.get("set-cookie")!.split(";")[0];
      expect((await app.request("/memberships", { headers: { ...tenantHeaders("gamma"), cookie } })).status).toBe(200);
    });

    it("can send one again, or withdraw one sent to the wrong address", async () => {
      const boss = await signIn(nextPhone(), "superadmin");
      const school = await makeSchool({ subdomain: "gamma" });
      const other = await makeSchool({ subdomain: "delta" });
      const path = `/superadmin/schools/${school.id}/invitations`;
      const { id } = await (await send("POST", path, boss.headers, { email: nextEmail(), name: "Mary Achieng'", role: "admin" })).json();

      expect((await send("POST", `${path}/${id}/resend`, boss.headers)).status).toBe(200);
      expect((await send("POST", `/superadmin/schools/${other.id}/invitations/${id}/revoke`, boss.headers)).status).toBe(404);
      expect(await (await send("GET", path, boss.headers)).json()).toHaveLength(1);
      expect((await send("POST", `${path}/${id}/revoke`, boss.headers)).status).toBe(204);
      expect(await (await send("GET", path, boss.headers)).json()).toHaveLength(0);
    });

    it("is closed to a school's own admin, and 404s a school that is not there", async () => {
      const ctx = await seed();
      const boss = await signIn(nextPhone(), "superadmin");
      const body = { email: nextEmail(), name: "Mary Achieng'", role: "admin" };

      expect((await send("POST", `/superadmin/schools/${ctx.school.id}/invitations`, ctx.head.headers, body)).status).toBe(403);
      const nowhere = "/superadmin/schools/00000000-0000-4000-8000-000000000000/invitations";
      expect((await send("POST", nowhere, boss.headers, body)).status).toBe(404);
      expect((await send("GET", nowhere, boss.headers)).status).toBe(404);
    });
  });

  it("leaves no session behind: the person signs in next", async () => {
    const ctx = await seed();
    const email = nextEmail();
    const { token } = await invited(ctx, email);

    const res = await ctx.accept(token, PASSWORD);

    expect(res.headers.get("set-cookie")).toBeNull();
    const [person] = await db.select().from(user).where(eq(user.email, email));
    expect(await db.select().from(session).where(eq(session.userId, person.id))).toHaveLength(0);
  });
});
