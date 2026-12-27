import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db from "@/db";
import { auditLog, enrollments, guardians, invoiceLines, invoices, learningAreas, memberships, reportCards, schools, studentGuardians, termResults, user } from "@/db/schema";
import { redis } from "@/lib/redis";
import {
  addMembership,
  backendPid,
  lastCodeFor,
  makeInvoice,
  makePayment,
  makeSchool,
  makeStream,
  makeStudent,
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
 * The parent portal, and the authorization axis it introduces.
 *
 * RLS keeps one school out of another's data and does NOTHING to keep one
 * family out of another's — every guardian at a school passes the same tenant
 * policy. So most of what follows is about the second scoping: a guardian sees
 * their own children and, however they ask, nobody else's.
 */
function jsonHeaders(subdomain: string, person: TestUser) {
  return { "content-type": "application/json", ...tenantHeaders(subdomain, person) };
}

function post(path: string, body: unknown, headers: Record<string, string>) {
  return app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
}

async function seed(subdomain: string) {
  const school = await makeSchool({ subdomain });
  const blue = await makeStream(school, 4, "Blue");
  const office = await signInAt(school.id, "admin");

  /** A family: one guardian record, two children, and a login to claim it. */
  async function family(phone: string, admissionNumbers: string[]) {
    const [guardian] = await db
      .insert(guardians)
      .values({ schoolId: school.id, name: `Parent ${phone}`, phone })
      .returning();

    const children = [];
    for (const admissionNumber of admissionNumbers) {
      const student = await makeStudent(school, admissionNumber, { streamId: blue.id });
      await db.insert(studentGuardians).values({
        schoolId: school.id,
        studentId: student.id,
        guardianId: guardian.id,
        isPrimary: true,
        relationship: "mother",
      });
      children.push(student);
    }

    return { guardian, children };
  }

  return { school, blue, office, family, subdomain };
}

/** A guardian login whose phone is verified, which is what claiming needs. */
async function guardianLogin(schoolId: string, phone: string) {
  const person = await signIn(phone);
  await db.update(user).set({ phoneNumberVerified: true }).where(eq(user.id, person.id));
  await addMembership(person.id, schoolId, "guardian");
  return person;
}

function childrenSeenBy(person: TestUser) {
  return app.request("/portal/children", { headers: tenantHeaders("alpha", person) });
}

describe("parent portal", () => {
  beforeEach(async () => {
    await resetDb();
  });

  describe("claiming an account", () => {
    it("works for a parent who has never been granted anything", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      await ctx.family(phone, ["2026/001"]);

      // A real parent signs up and arrives with NO membership. Claiming is how
      // they get one, so claiming behind `withMembership` meant they could
      // never reach it — the portal was open only to people an admin had
      // already granted the role to by hand, which is nobody.
      const parent = await signIn(phone);
      await db.update(user)
        .set({ phoneNumberVerified: true })
        .where(eq(user.id, parent.id));

      const claimed = await (await post("/portal/claim", {}, jsonHeaders("alpha", parent))).json();
      expect(claimed.linked).toBe(1);

      // And the claim granted the role, so the rest of the portal opens.
      const children = await app.request("/portal/children", {
        headers: tenantHeaders("alpha", parent),
      });
      expect(children.status).toBe(200);
    });

    it("links a guardian by their verified phone number", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      await ctx.family(phone, ["2026/001", "2026/002"]);
      const parent = await guardianLogin(ctx.school.id, phone);

      const claimed = await (await post("/portal/claim", {}, jsonHeaders("alpha", parent))).json();

      expect(claimed.linked).toBe(1);
      expect(claimed.matchedOn).toEqual(["phone"]);
      // Siblings: one guardian record, two children. The reason guardians are
      // a table and not columns on the student (§5.3).
      expect(claimed.children).toBe(2);
    });

    it("links by a verified email, whatever capitals the office typed", async () => {
      const ctx = await seed("alpha");
      const { guardian } = await ctx.family(nextPhone(), ["2026/001"]);
      const parent = await signUpWithEmail(nextEmail());
      await db.update(guardians).set({ email: parent.email!.toUpperCase() }).where(eq(guardians.id, guardian.id));
      const claim = async () => (await post("/portal/claim", {}, jsonHeaders("alpha", parent))).json();

      expect(await claim()).toMatchObject({ linked: 0, matchedOn: [] });
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, parent.id));
      expect(await claim()).toMatchObject({ linked: 1, matchedOn: ["email"], children: 1 });
    });

    it("will not link on an UNVERIFIED identifier", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      await ctx.family(phone, ["2026/001"]);

      // Signed in with the right number, but never proved they hold it.
      const parent = await signIn(phone);
      await db.update(user)
        .set({ phoneNumberVerified: false })
        .where(eq(user.id, parent.id));
      await addMembership(parent.id, ctx.school.id, "guardian");

      const claimed = await (await post("/portal/claim", {}, jsonHeaders("alpha", parent))).json();

      /*
       * The whole safety of self-service claiming rests on this.
       *
       * An unverified identifier means anyone who knows a parent's number
       * could sign up with it and read a child's marks.
       */
      expect(claimed.linked).toBe(0);
      expect(claimed.matchedOn).toEqual([]);
    });

    it("does not take a record another account already holds", async () => {
      const ctx = await seed("alpha");
      const shared = nextPhone();
      await ctx.family(shared, ["2026/001"]);

      const first = await guardianLogin(ctx.school.id, shared);
      await post("/portal/claim", {}, jsonHeaders("alpha", first));

      // Two parents can legitimately share a number; the first to claim holds
      // it. Reassigning would move one family's view onto another login.
      const second = await signIn(nextPhone());
      await db.update(user)
        .set({ phoneNumber: shared, phoneNumberVerified: true })
        .where(eq(user.id, second.id))
        .catch(() => null);
      await addMembership(second.id, ctx.school.id, "guardian");

      const claimed = await (await post("/portal/claim", {}, jsonHeaders("alpha", second))).json();
      expect(claimed.linked).toBe(0);
    });

    it("claims nothing when one number matches two families", async () => {
      const ctx = await seed("alpha");
      const shared = nextPhone();
      // A household phone, or a clerk entering the same number twice. Two
      // guardian records, two unrelated families.
      const first = await ctx.family(shared, ["2026/001"]);
      const second = await ctx.family(shared, ["2026/002"]);
      const caller = await guardianLogin(ctx.school.id, shared);

      const claimed = await (await post("/portal/claim", {}, jsonHeaders("alpha", caller))).json();

      /*
       * The cost of being wrong runs one way only.
       *
       * Linking both would hand whoever claimed first the other family's
       * children — every mark, every balance — and nothing would ever flag it.
       * Refusing sends them to the office, which is the fallback that exists
       * for exactly this.
       */
      expect(claimed.linked).toBe(0);
      expect(claimed.ambiguous).toBe(true);

      const children = await app.request("/portal/children", {
        headers: tenantHeaders("alpha", caller),
      });
      expect(children.status).toBe(409);
      void first;
      void second;
    });

    it("is safe to run twice", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      await ctx.family(phone, ["2026/001"]);
      const parent = await guardianLogin(ctx.school.id, phone);

      await post("/portal/claim", {}, jsonHeaders("alpha", parent));
      const again = await (await post("/portal/claim", {}, jsonHeaders("alpha", parent))).json();

      expect(again.linked).toBe(0);
      expect(again.alreadyLinked).toBe(1);
      expect(again.children).toBe(1);
    });
  });

  describe("access the school has ended", () => {
    /** A parent who claimed their account, then had it revoked by the head. */
    async function revokedParent() {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      const { guardian } = await ctx.family(phone, ["2026/001"]);
      const parent = await guardianLogin(ctx.school.id, phone);
      await post("/portal/claim", {}, jsonHeaders("alpha", parent));

      const [membership] = await db
        .select()
        .from(memberships)
        .where(eq(memberships.userId, parent.id));
      const revoked = await app.request(`/memberships/${membership.id}`, {
        method: "PATCH",
        headers: jsonHeaders("alpha", ctx.office),
        body: JSON.stringify({ isActive: false }),
      });
      expect(revoked.status).toBe(200);

      return { ctx, parent, guardian, membership, phone };
    }

    const children = (parent: TestUser) =>
      app.request("/portal/children", { headers: tenantHeaders("alpha", parent) });

    it("cannot be taken back by claiming again", async () => {
      const { parent, membership } = await revokedParent();

      const again = await post("/portal/claim", {}, jsonHeaders("alpha", parent));

      /*
       * Claiming used to switch the membership back on, so a head who ended
       * a parent's access (a custody order, an estranged relative) had ended
       * it only until that parent next opened the page.
       */
      expect(again.status).toBe(403);
      expect((await again.json()).message).toMatch(/office/i);
      expect((await children(parent)).status).toBe(404);

      const [row] = await db.select().from(memberships).where(eq(memberships.id, membership.id));
      expect(row.isActive).toBe(false);
    });

    it("does not let them claim a record they never held", async () => {
      const { ctx, parent, guardian, phone } = await revokedParent();
      // The office unlinks the old record and enters the number again.
      await db.update(guardians)
        .set({ userId: null, phone: nextPhone() })
        .where(eq(guardians.id, guardian.id));
      const { guardian: fresh } = await ctx.family(phone, ["2026/002"]);

      expect((await post("/portal/claim", {}, jsonHeaders("alpha", parent))).status).toBe(403);

      const [row] = await db.select().from(guardians).where(eq(guardians.id, fresh.id));
      expect(row.userId).toBeNull();
    });

    it("is given back by the office, and only the office", async () => {
      const { ctx, parent, guardian } = await revokedParent();
      const email = nextEmail();
      await db.update(user).set({ email }).where(eq(user.id, parent.id));

      const linked = await post(
        `/guardians/${guardian.id}/link`,
        { email },
        jsonHeaders("alpha", ctx.office),
      );
      expect(linked.status).toBe(200);
      expect((await children(parent)).status).toBe(200);
    });
  });

  describe("seeing only your own children", () => {
    async function twoFamilies() {
      const ctx = await seed("alpha");
      const minePhone = nextPhone();
      const mine = await ctx.family(minePhone, ["2026/001"]);
      const theirs = await ctx.family(nextPhone(), ["2026/002"]);
      const parent = await guardianLogin(ctx.school.id, minePhone);
      await post("/portal/claim", {}, jsonHeaders("alpha", parent));

      return { ctx, parent, mine, theirs };
    }

    it("lists my children and nobody else's", async () => {
      const { parent, mine } = await twoFamilies();

      const children = await (await app.request("/portal/children", {
        headers: tenantHeaders("alpha", parent),
      })).json();

      expect(children).toHaveLength(1);
      expect(children[0].studentId).toBe(mine.children[0].id);
      expect(children[0].className).toBe("Grade 4 Blue");
    });

    it.each([
      ["results", "/portal/children/{id}/results"],
      ["report cards", "/portal/children/{id}/report-cards"],
      ["fees", "/portal/children/{id}/fees"],
    ])("404s another family's child on %s", async (_label, template) => {
      const { parent, theirs } = await twoFamilies();

      const res = await app.request(
        template.replace("{id}", theirs.children[0].id),
        { headers: tenantHeaders("alpha", parent) },
      );

      /*
       * 404, not 403.
       *
       * A 403 would confirm the id names a real pupil here, which turns the
       * URL into a way to walk the register — the same reasoning that makes a
       * non-member get 404 rather than 403.
       */
      expect(res.status).toBe(404);
    });

    it("tells an unlinked account what to do rather than showing nothing", async () => {
      const ctx = await seed("alpha");
      const stranger = await guardianLogin(ctx.school.id, nextPhone());

      const res = await app.request("/portal/children", {
        headers: tenantHeaders("alpha", stranger),
      });

      // An empty list would look like "you have no children here", which is a
      // different problem with a different remedy.
      expect(res.status).toBe(409);
      expect((await res.json()).message).toContain("not linked");
    });
  });

  describe("what a parent may see", () => {
    it("shows the balance and the number to pay to", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      const mine = await ctx.family(phone, ["2026/001"]);
      await makeInvoice(ctx.school, mine.children[0], { totalCents: 1_500_000 });
      const parent = await guardianLogin(ctx.school.id, phone);
      await post("/portal/claim", {}, jsonHeaders("alpha", parent));

      const fees = await (await app.request(
        `/portal/children/${mine.children[0].id}/fees`,
        { headers: tenantHeaders("alpha", parent) },
      )).json();

      expect(fees.balanceCents).toBe(1_500_000);
      // The admission number IS the M-Pesa account reference (§5.3): a parent
      // paying from this screen cannot mistype it.
      expect(fees.payToAccount).toBe("2026/001");
      // What it is for, so that a parent does not have to ask.
      expect(fees.invoices).toMatchObject([{ termNumber: 1, year: 2026, lines: [{ description: "Tuition", amountCents: 1_500_000 }] }]);
    });

    it("says which M-Pesa number to pay to, this school's own or none", async () => {
      const ctx = await seed("alpha");
      await makeSchool({ subdomain: "beta" });
      await db.update(schools).set({ mpesaShortcode: "600999" }).where(eq(schools.subdomain, "beta"));
      const phone = nextPhone();
      const { children: [mine] } = await ctx.family(phone, ["2026/001"]);
      const parent = await guardianLogin(ctx.school.id, phone);
      await post("/portal/claim", {}, jsonHeaders("alpha", parent));
      const paybill = async () =>
        (await (await app.request(`/portal/children/${mine.id}/fees`, { headers: tenantHeaders("alpha", parent) })).json()).payToPaybill;

      expect(await paybill()).toBeNull();
      await db.update(schools).set({ mpesaShortcode: "600123" }).where(eq(schools.id, ctx.school.id));
      expect(await paybill()).toBe("600123");
    });

    it("shows a bill that adds up, while a charge is being added to it", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      const { children: [mine] } = await ctx.family(phone, ["2026/001"]);
      const invoice = await makeInvoice(ctx.school, mine, { totalCents: 1_000_000 });
      const parent = await guardianLogin(ctx.school.id, phone);
      await post("/portal/claim", {}, jsonHeaders("alpha", parent));

      let asked!: Promise<Response>;
      await db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE invoice_lines IN ACCESS EXCLUSIVE MODE`);
        asked = app.request(`/portal/children/${mine.id}/fees`, { headers: tenantHeaders("alpha", parent) }) as Promise<Response>;
        expect(await waitForBlockedBackend(await backendPid(tx))).toBe(true);
        await tx.insert(invoiceLines).values({ schoolId: ctx.school.id, invoiceId: invoice.id, description: "Transport", amountCents: 500_000 });
        await tx.update(invoices).set({ totalCents: 1_500_000 }).where(eq(invoices.id, invoice.id));
      });

      const [bill] = (await (await asked).json()).invoices;
      expect(bill.totalCents).toBe(1_500_000);
      expect(bill.lines).toHaveLength(2);
    });

    it("gives a position only where the school publishes them", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      const { children: [mine] } = await ctx.family(phone, ["2026/001"]);
      const parent = await guardianLogin(ctx.school.id, phone);
      await post("/portal/claim", {}, jsonHeaders("alpha", parent));
      const [placement] = await db.select().from(enrollments).where(eq(enrollments.studentId, mine.id));
      const [maths] = await db.insert(learningAreas)
        .values({ schoolId: ctx.school.id, name: "Mathematics", sequence: 1 })
        .returning();
      await db.insert(termResults).values({
        schoolId: ctx.school.id,
        enrollmentId: placement.id,
        termId: ctx.school.terms[0].id,
        learningAreaId: maths.id,
        meanScore: "64.00",
        streamPosition: 9,
        gradePosition: 17,
        outOf: 28,
        levelReduction: "mode_ties_low",
      });
      const seen = async () => (await (await app.request(
        `/portal/children/${mine.id}/results`,
        { headers: tenantHeaders("alpha", parent) },
      )).json())[0].learningAreas[0];

      expect(await seen()).toMatchObject({ meanScore: 64, streamPosition: 9, outOf: 28 });

      await db.update(schools).set({ showsPositions: false }).where(eq(schools.id, ctx.school.id));
      expect(await seen()).toMatchObject({ meanScore: 64, streamPosition: null, outOf: null });
    });

    it("refuses a staff member without a guardian membership", async () => {
      const ctx = await seed("alpha");

      const res = await app.request("/portal/children", {
        headers: tenantHeaders("alpha", ctx.office),
      });

      // An admin is not a parent. A person who is both holds two memberships.
      expect(res.status).toBe(403);
    });
  });

  describe("downloading documents", () => {
    it("gives a parent their own child's receipt and released report card, and no other", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      const { children: [mine] } = await ctx.family(phone, ["2026/001"]);
      const { children: [theirs] } = await ctx.family(nextPhone(), ["2026/002"]);
      const parent = await guardianLogin(ctx.school.id, phone);
      await post("/portal/claim", {}, jsonHeaders("alpha", parent));

      const cardFor = async (studentId: string, releasedAt: Date | null) => {
        const [placement] = await db.select().from(enrollments).where(eq(enrollments.studentId, studentId));
        const [card] = await db.insert(reportCards).values({
          schoolId: ctx.school.id,
          enrollmentId: placement.id,
          termId: ctx.school.terms[releasedAt ? 0 : 1].id,
          snapshot: {
            student: { admissionNumber: "2026/001", name: "Amina Hassan" },
            class: { gradeLevelName: "Grade 4", streamName: "Blue" },
            showsPositions: false,
            levelReduction: "lowest",
            learningAreas: [],
          },
          attendancePresent: 58,
          attendanceTotal: 62,
          finalisedAt: new Date(),
          releasedAt,
        }).returning();
        return card.id;
      };
      const receipt = await makePayment(ctx.school, mine, { amountCents: 500_000 });
      const other = await makePayment(ctx.school, theirs, { amountCents: 500_000 });
      const released = await cardFor(mine.id, new Date());
      const unreleased = await cardFor(mine.id, null);
      const theirCard = await cardFor(theirs.id, new Date());

      const open = (path: string) => app.request(`/portal/children/${path}`, { headers: tenantHeaders("alpha", parent) });
      expect(await (await open(`${mine.id}/report-cards`)).json())
        .toMatchObject([{ id: released, attendancePresent: 58, attendanceTotal: 62 }]);
      for (const path of [`${mine.id}/payments/${receipt.id}/receipt`, `${mine.id}/report-cards/${released}/pdf`]) {
        const res = await open(path);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("application/pdf");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect((await res.text()).slice(0, 5)).toBe("%PDF-");
      }
      for (const path of [
        `${theirs.id}/payments/${other.id}/receipt`,
        `${mine.id}/payments/${other.id}/receipt`,
        `${mine.id}/report-cards/${unreleased}/pdf`,
        `${theirs.id}/report-cards/${theirCard}/pdf`,
        `${mine.id}/report-cards/${theirCard}/pdf`,
      ])
        expect((await open(path)).status, path).toBe(404);
    });
  });

  describe("the office fallback", () => {
    it("grants the guardian role, or the link achieves nothing", async () => {
      const ctx = await seed("alpha");
      const mine = await ctx.family(nextPhone(), ["2026/001"]);
      // Signed up, never granted anything.
      const parent = await signUpWithEmail(nextEmail());

      await post(
        `/guardians/${mine.guardian.id}/link`,
        { email: parent.email },
        jsonHeaders("alpha", ctx.office),
      );

      // Without the membership the office would have done the work and the
      // family would still get a 404 from every portal route.
      const res = await app.request("/portal/children", {
        headers: tenantHeaders("alpha", parent),
      });
      expect(res.status).toBe(200);
    });

    it("finds an account whatever capitals the address is typed in", async () => {
      const ctx = await seed("alpha");
      const mine = await ctx.family(nextPhone(), ["2026/001"]);
      const parent = await signUpWithEmail(nextEmail());

      const linked = await post(
        `/guardians/${mine.guardian.id}/link`,
        { email: parent.email!.toUpperCase() },
        jsonHeaders("alpha", ctx.office),
      );
      expect(linked.status).toBe(200);
    });

    it("links a parent whose details do not match the school's", async () => {
      const ctx = await seed("alpha");
      const mine = await ctx.family(nextPhone(), ["2026/001"]);

      // Signed up with an address the school never recorded — the ordinary
      // case self-service cannot cover.
      const parent = await signUpWithEmail(nextEmail());
      await addMembership(parent.id, ctx.school.id, "guardian");

      const linked = await post(
        `/guardians/${mine.guardian.id}/link`,
        { email: parent.email },
        jsonHeaders("alpha", ctx.office),
      );
      expect(linked.status).toBe(200);

      const children = await (await app.request("/portal/children", {
        headers: tenantHeaders("alpha", parent),
      })).json();
      expect(children).toHaveLength(1);
    });

    it("will not silently move a record off another account", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      const mine = await ctx.family(phone, ["2026/001"]);
      const held = await guardianLogin(ctx.school.id, phone);
      await post("/portal/claim", {}, jsonHeaders("alpha", held));

      const other = await signUpWithEmail(nextEmail());
      const res = await post(
        `/guardians/${mine.guardian.id}/link`,
        { email: other.email },
        jsonHeaders("alpha", ctx.office),
      );

      // Re-linking is a real need, but doing it quietly would take one
      // person's view of their children away with nothing recorded.
      expect(res.status).toBe(409);
    });

    it("moves a record to another account once the first is unlinked", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      const mine = await ctx.family(phone, ["2026/001"]);
      const held = await guardianLogin(ctx.school.id, phone);
      await post("/portal/claim", {}, jsonHeaders("alpha", held));
      const other = await signUpWithEmail(nextEmail());
      const office = jsonHeaders("alpha", ctx.office);

      const unlink = () => post(`/guardians/${mine.guardian.id}/unlink`, { userId: held.id }, office);

      const unlinked = await unlink();

      expect(unlinked.status).toBe(200);
      expect((await unlinked.json()).userId).toBeNull();
      expect((await childrenSeenBy(held)).status).toBe(409);
      expect((await post(`/guardians/${mine.guardian.id}/link`, { email: other.email }, office)).status).toBe(200);
      expect((await childrenSeenBy(other)).status).toBe(200);

      // Sent again, because the first answer never arrived. The record is
      // somebody else's by now, and they are not who it was meant for.
      expect((await unlink()).status).toBe(409);
      expect((await childrenSeenBy(other)).status).toBe(200);

      const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "guardian.unlinked"));
      expect(entry).toMatchObject({ actorId: ctx.office.id, entityId: mine.guardian.id, detail: { userId: held.id } });
    });

    it("unlinks a record nobody holds without a trace, and only for the office", async () => {
      const ctx = await seed("alpha");
      const mine = await ctx.family(nextPhone(), ["2026/001"]);
      const teacher = await signInAt(ctx.school.id, "teacher");
      const path = `/guardians/${mine.guardian.id}/unlink`;
      const body = { userId: teacher.id };

      expect((await post(path, body, jsonHeaders("alpha", teacher))).status).toBe(403);
      expect((await post(path, body, jsonHeaders("alpha", ctx.office))).status).toBe(200);
      expect(await db.select().from(auditLog)).toEqual([]);
    });
  });

  /**
   * A line that is given up is sold to somebody else, who can then sign in
   * with it. So when the office replaces a number, the account that signs in
   * with the old one stops being this parent's.
   */
  describe("a parent's new number", () => {
    async function claimedFamily() {
      const ctx = await seed("alpha");
      const oldPhone = nextPhone();
      const { guardian } = await ctx.family(oldPhone, ["2026/001"]);
      const before = await guardianLogin(ctx.school.id, oldPhone);
      await post("/portal/claim", {}, jsonHeaders("alpha", before));
      const change = (body: unknown) => app.request(`/guardians/${guardian.id}`, {
        method: "PATCH",
        headers: jsonHeaders("alpha", ctx.office),
        body: JSON.stringify(body),
      });
      return { ctx, guardian, before, change };
    }

    it("shuts out whoever holds the old one, and lets the parent in with the new one", async () => {
      const { before, change } = await claimedFamily();
      const newPhone = nextPhone();
      expect((await childrenSeenBy(before)).status).toBe(200);

      expect((await change({ phone: newPhone })).status).toBe(200);

      expect((await childrenSeenBy(before)).status).toBe(409);
      expect((await (await post("/portal/claim", {}, jsonHeaders("alpha", before))).json()).linked).toBe(0);
      const parent = await signIn(newPhone);
      expect((await (await post("/portal/claim", {}, jsonHeaders("alpha", parent))).json()).linked).toBe(1);
      expect((await childrenSeenBy(parent)).status).toBe(200);
      const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "guardian.changed"));
      expect(entry.detail).toMatchObject({ unlinkedUserId: before.id });
    });

    it("counts for the second number too", async () => {
      const { guardian, before, change } = await claimedFamily();
      await db.update(guardians)
        .set({ phone: nextPhone(), altPhone: before.phoneNumber })
        .where(eq(guardians.id, guardian.id));

      expect((await change({ altPhone: null })).status).toBe(200);

      expect((await childrenSeenBy(before)).status).toBe(409);
    });

    it.each([
      ["the number is only moved to second place", (p: TestUser) => ({ phone: nextPhone(), altPhone: p.phoneNumber })],
      ["something else changes", () => ({ occupation: "Farmer" })],
    ])("keeps the parent's access when %s", async (_what, body) => {
      const { before, change } = await claimedFamily();
      expect((await change(body(before))).status).toBe(200);
      expect((await childrenSeenBy(before)).status).toBe(200);
    });

    it("keeps an account that already signs in with the new one", async () => {
      const { before, change } = await claimedFamily();
      const newPhone = nextPhone();
      await db.update(user).set({ phoneNumber: newPhone }).where(eq(user.id, before.id));

      await change({ phone: newPhone });

      expect((await childrenSeenBy(before)).status).toBe(200);
    });

    describe("when their account has an email address too", () => {
      /** One account, opened with the email's password or a code to the phone. */
      async function emailAndPhone() {
        const ctx = await seed("alpha");
        const [oldPhone, email] = [nextPhone(), nextEmail()];
        const { guardian } = await ctx.family(oldPhone, ["2026/001"]);
        await db.update(guardians).set({ email }).where(eq(guardians.id, guardian.id));
        const parent = await signUpWithEmail(email);
        await db.update(user).set({ emailVerified: true }).where(eq(user.id, parent.id));
        return { ctx, guardian, parent, oldPhone, email };
      }

      async function addPhone(person: TestUser, phoneNumber: string) {
        const headers = { ...jsonHeaders("alpha", person), origin: "http://alpha.localhost:9999" };
        await post("/api/auth/phone-number/send-otp", { phoneNumber }, headers);
        const added = await post(
          "/api/auth/phone-number/verify",
          { phoneNumber, code: lastCodeFor(phoneNumber), updatePhoneNumber: true },
          headers,
        );
        expect(added.status).toBe(200);
      }

      const claimAs = async (person: TestUser) =>
        (await post("/portal/claim", {}, jsonHeaders("alpha", person))).json();

      it("keeps out whoever signs in to it with the old number", async () => {
        const { ctx, guardian, parent, oldPhone, email } = await emailAndPhone();
        await addPhone(parent, oldPhone);
        expect((await claimAs(parent)).linked).toBe(1);
        const office = jsonHeaders("alpha", ctx.office);
        await app.request(`/guardians/${guardian.id}`, {
          method: "PATCH",
          headers: office,
          body: JSON.stringify({ phone: nextPhone() }),
        });

        // The line is sold. Its new holder is let into the parent's account,
        // whose address is still the one the school has.
        await redis.del(`rl:phone-code-gap:${oldPhone}`);
        const stranger = await signIn(oldPhone);
        expect(stranger.id).toBe(parent.id);

        expect((await claimAs(stranger)).linked).toBe(0);
        expect((await childrenSeenBy(stranger)).status).toBe(409);
        // Nor can the office hand it over without noticing.
        const linked = await post(`/guardians/${guardian.id}/link`, { email }, office);
        expect(linked.status).toBe(409);
        expect((await linked.json()).message).toMatch(/phone number/);
        expect((await childrenSeenBy(stranger)).status).toBe(409);
      });

      it("lets the parent back in once the new number is on it", async () => {
        const { guardian, parent, oldPhone } = await emailAndPhone();
        await addPhone(parent, oldPhone);
        const newPhone = nextPhone();
        await db.update(guardians).set({ phone: newPhone }).where(eq(guardians.id, guardian.id));
        expect((await claimAs(parent)).linked).toBe(0);

        await addPhone(parent, newPhone);

        expect((await claimAs(parent)).linked).toBe(1);
      });

      it("goes by the email when there is no number to sign in with", async () => {
        const { parent } = await emailAndPhone();
        expect(await claimAs(parent)).toMatchObject({ linked: 1, matchedOn: ["email"] });
      });
    });

    it("beats a claim on the old one made at the same moment", async () => {
      const ctx = await seed("alpha");
      const phone = nextPhone();
      const { guardian } = await ctx.family(phone, ["2026/001"]);
      const claimant = await signIn(phone);

      let claiming!: Promise<Response>;
      await db.transaction(async (tx) => {
        await tx.update(guardians).set({ phone: nextPhone() }).where(eq(guardians.id, guardian.id));
        const pid = await backendPid(tx);
        // It still sees the old number, and waits for the row.
        claiming = post("/portal/claim", {}, jsonHeaders("alpha", claimant)) as Promise<Response>;
        expect(await waitForBlockedBackend(pid)).toBe(true);
      });

      expect((await (await claiming).json()).linked).toBe(0);
    });
  });
});
