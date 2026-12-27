import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import app from "@/app";
import db from "@/db";
import { account, user } from "@/db/schema";
import { nextEmail, nextPhone, resetDb, signIn, signUpWithEmail } from "@/test/helpers";

import { auth, logForBetterAuth, RESET_REQUEST_ANSWER_MS } from "./auth";
import { sentEmails } from "./email";
import { logger } from "./logger";
import { PLACEHOLDER_EMAIL_DOMAIN } from "./phone";

const OLD_PASSWORD = "correct-horse-battery";
const NEW_PASSWORD = "a-brand-new-password";

function post(path: string, body: unknown, host = "alpha.localhost") {
  return app.request(`/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", host },
    body: JSON.stringify(body),
  });
}

const requestReset = (email: string, host?: string) => post("/request-password-reset", { email }, host);
const signInWith = (email: string, password: string) => post("/sign-in/email", { email, password });

/** The link in the last email that has one. */
function lastLink(): URL {
  const links = sentEmails.flatMap(m => m.body.match(/https?:\/\/\S+/) ?? []);
  if (links.length === 0)
    throw new Error("no link was emailed");
  return new URL(links.at(-1)!);
}

const lastToken = () => lastLink().searchParams.get("token");

/**
 * A forgotten password is reset by email: the link works for an hour and once,
 * and using it signs everyone else out.
 */
describe("resetting a forgotten password", () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("emails a link that opens at the school the person asked from", async () => {
    const { email } = await signUpWithEmail(nextEmail());

    expect((await requestReset(email!)).status).toBe(200);

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].to).toBe(email);
    expect(lastLink().origin).toBe("http://alpha.localhost:9999");
    expect(lastLink().pathname).toBe("/reset-password");
  });

  it("never lets the request decide where a link leads", async () => {
    const { email } = await signUpWithEmail(nextEmail());

    // Anyone can ask for a link to somebody else's account. One that opened at
    // an address of theirs would hand them the token.
    for (const host of ["evil.example", "alpha.localhost.evil.example", "evil.example#.localhost", "localhost"]) {
      sentEmails.length = 0;
      await requestReset(email!, host);
      expect(lastLink().origin, host).toBe("http://localhost:9999");
    }
  });

  it("answers an address with no account as it does one with, in the same time", async () => {
    const { email } = await signUpWithEmail(nextEmail());

    const answers = [];
    for (const address of [email!, nextEmail()]) {
      const asked = performance.now();
      const res = await requestReset(address);
      // A timer may fire a millisecond early.
      expect(performance.now() - asked, address).toBeGreaterThanOrEqual(RESET_REQUEST_ANSWER_MS - 2);
      answers.push([res.status, await res.json()]);
    }

    expect(answers[1]).toEqual(answers[0]);
    expect(sentEmails.map(m => m.to)).toEqual([email]);
  });

  it("sends nothing to the stand-in address of someone who signed up by phone", async () => {
    const parent = await signIn(nextPhone());

    const [{ email }] = await db.select({ email: user.email }).from(user).where(eq(user.id, parent.id));
    expect(email).toMatch(new RegExp(`@${PLACEHOLDER_EMAIL_DOMAIN}$`));

    const res = await requestReset(email);

    expect(res.status).toBe(200);
    expect(sentEmails).toEqual([]);
  });

  it("changes the password, signs every device out, and tells the person", async () => {
    const elsewhere = await signUpWithEmail(nextEmail(), OLD_PASSWORD);
    const email = elsewhere.email!;
    await requestReset(email);

    expect((await post("/reset-password", { token: lastToken(), newPassword: NEW_PASSWORD })).status).toBe(200);

    expect((await signInWith(email, OLD_PASSWORD)).status).toBe(401);
    expect((await signInWith(email, NEW_PASSWORD)).status).toBe(200);
    const still = await app.request("/api/auth/get-session", { headers: elsewhere.headers });
    expect(await still.json()).toBeNull();
    expect(sentEmails.at(-1)).toMatchObject({ to: email, subject: "Your password was changed" });
  });

  it("works once, even for two used at the same moment", async () => {
    const { email } = await signUpWithEmail(nextEmail());
    await requestReset(email!);
    const token = lastToken();
    const passwords = ["first-new-password", "second-new-password"];

    const answers = await Promise.all(passwords.map(newPassword => post("/reset-password", { token, newPassword })));

    expect(answers.map(a => a.status).sort()).toEqual([200, 400]);
    const [won, lost] = answers[0].status === 200 ? passwords : passwords.toReversed();
    expect((await signInWith(email!, won)).status).toBe(200);
    expect((await signInWith(email!, lost)).status).toBe(401);
  });

  it("changes nothing if the password cannot be saved, and the link still works", async () => {
    const { email, headers } = await signUpWithEmail(nextEmail(), OLD_PASSWORD);
    await requestReset(email!);
    const token = lastToken();
    const { internalAdapter } = await auth.$context;
    vi.spyOn(internalAdapter, "updatePassword").mockRejectedValueOnce(new Error("the database went away"));

    expect((await post("/reset-password", { token, newPassword: NEW_PASSWORD })).status).toBe(500);

    const still = await app.request("/api/auth/get-session", { headers });
    expect(await still.json()).not.toBeNull();
    expect((await signInWith(email!, OLD_PASSWORD)).status).toBe(200);
    expect((await post("/reset-password", { token, newPassword: NEW_PASSWORD })).status).toBe(200);
  });

  it("stops working after an hour, and changes nothing", async () => {
    const { email, headers } = await signUpWithEmail(nextEmail(), OLD_PASSWORD);
    await requestReset(email!);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61 * 60_000);
    const late = await post("/reset-password", { token: lastToken(), newPassword: NEW_PASSWORD });
    vi.useRealTimers();

    expect(late.status).toBe(400);
    expect((await signInWith(email!, OLD_PASSWORD)).status).toBe(200);
    const still = await app.request("/api/auth/get-session", { headers });
    expect(await still.json()).not.toBeNull();
  });

  it("gives an address back to its owner, whoever signed up with it first", async () => {
    const email = nextEmail();
    const squatter = await signUpWithEmail(email, OLD_PASSWORD);
    await db.insert(account).values({
      id: "a-google-link",
      accountId: "google-id",
      providerId: "google",
      userId: squatter.id,
    });
    await requestReset(email);

    await post("/reset-password", { token: lastToken(), newPassword: NEW_PASSWORD });

    const [owner] = await db.select().from(user).where(eq(user.email, email));
    expect(owner.emailVerified).toBe(true);
    const ways = await db.select().from(account).where(eq(account.userId, squatter.id));
    expect(ways.map(w => w.providerId)).toEqual(["credential"]);
  });

  it("leaves a proven account's other ways in alone", async () => {
    const person = await signUpWithEmail(nextEmail());
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, person.id));
    await db.insert(account).values({
      id: "a-google-link",
      accountId: "google-id",
      providerId: "google",
      userId: person.id,
    });
    await requestReset(person.email!);

    await post("/reset-password", { token: lastToken(), newPassword: NEW_PASSWORD });

    const google = await db.select().from(account).where(and(eq(account.userId, person.id), eq(account.providerId, "google")));
    expect(google).toHaveLength(1);
  });
});

/** A database error carries its parameters: a reset token, an address. */
describe("the log lines Better Auth writes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drop a failed query's parameters", () => {
    const written = vi.spyOn(logger, "error").mockImplementation(() => {});
    const failed = "Failed query: select \"value\" from \"verification\"\nparams: reset-password:secret-token-123";

    logForBetterAuth("error", "Error", new Error(failed));
    logForBetterAuth("error", failed);

    const lines = JSON.stringify(written.mock.calls);
    expect(lines).toContain("Failed query");
    expect(lines).not.toContain("secret-token-123");
  });

  it("are where Better Auth writes", async () => {
    await resetDb();
    const written = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { email } = await signUpWithEmail(nextEmail());

    await signInWith(email!, "not-the-password");

    expect(written).toHaveBeenCalledWith({ source: "better-auth" }, "Invalid password");
  });
});
