import { count, eq } from "drizzle-orm";
import { RateLimiterRedis } from "rate-limiter-flexible";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import app from "@/app";
import db from "@/db";
import { user } from "@/db/schema";
import { lastCodeFor, nextEmail, nextPhone, resetDb, signIn, signUpWithEmail } from "@/test/helpers";

import { PLACEHOLDER_EMAIL_DOMAIN } from "./phone";
import { redis } from "./redis";
import * as sms from "./sms";

const { segmentsFor, sentSms, SmsError } = sms;

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(`/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "host": "alpha.localhost", "origin": "http://alpha.localhost:9999", ...headers },
    body: JSON.stringify(body),
  });
}

const askForCode = (phoneNumber: unknown) => post("/phone-number/send-otp", { phoneNumber });
const enterCode = (phoneNumber: string, code: string) => post("/phone-number/verify", { phoneNumber, code });

/** Another six digits than these. */
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

/** As if the minute between two texts had passed. */
const waitAMinute = (phone: string) => redis.del(`rl:phone-code-gap:${phone}`);

describe("signing in with a code sent by text", () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("texts a code, in one message, that signs the person in", async () => {
    const phone = nextPhone();

    expect((await askForCode(phone)).status).toBe(200);

    expect(sentSms.map(m => m.to)).toEqual([phone]);
    // Every extra part of a text is charged for again.
    expect(segmentsFor(sentSms[0].body)).toBe(1);

    const res = await enterCode(phone, lastCodeFor(phone));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("session_token");
    const [row] = await db.select().from(user).where(eq(user.phoneNumber, phone));
    expect(row.phoneNumberVerified).toBe(true);
  });

  it("finds the same account however the number is typed", async () => {
    const first = await signIn("+254712345678");
    await waitAMinute("+254712345678");

    expect((await askForCode("0712 345 678")).status).toBe(200);
    expect(sentSms.at(-1)!.to).toBe("+254712345678");
    const res = await enterCode("254712345678", lastCodeFor("+254712345678"));

    expect(res.status).toBe(200);
    expect((await res.json()).user.id).toBe(first.id);
    expect((await db.select({ n: count() }).from(user))[0].n).toBe(1);
  });

  it.each([
    ["a number abroad", "+15551234567"],
    ["a landline", "+254201234567"],
    ["nothing", ""],
    ["no number at all", undefined],
    ["something that is not text", 254712345678],
  ])("refuses %s without texting it", async (_what, phoneNumber) => {
    expect((await askForCode(phoneNumber)).status).toBe(400);
    expect(sentSms).toEqual([]);
  });

  it("ends a code after three wrong guesses", async () => {
    const phone = nextPhone();
    await askForCode(phone);
    const code = lastCodeFor(phone);

    for (let guess = 0; guess < 3; guess += 1)
      expect((await enterCode(phone, wrong(code))).status).toBe(400);

    expect((await enterCode(phone, code)).status).toBe(403);
  });

  describe("what a number can be sent", () => {
    it("is one text a minute, and the refused request leaves the first code working", async () => {
      const phone = nextPhone();
      await askForCode(phone);

      // The same number, typed the way it is written on paper.
      const again = await askForCode(phone.replace("+254", "0"));

      expect(again.status).toBe(429);
      const wait = Number(again.headers.get("retry-after"));
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(60);
      expect((await again.json()).retryAfterSeconds).toBe(wait);
      expect(sentSms).toHaveLength(1);
      expect((await enterCode(phone, lastCodeFor(phone))).status).toBe(200);
    });

    it("is five texts an hour", async () => {
      const phone = nextPhone();
      for (let sent = 0; sent < 5; sent += 1) {
        expect((await askForCode(phone)).status).toBe(200);
        await waitAMinute(phone);
      }

      const sixth = await askForCode(phone);

      expect(sixth.status).toBe(429);
      expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThan(60);
      expect(sentSms).toHaveLength(5);
    });

    it("does not stop the parents behind one phone network's address from signing in together", async () => {
      const answers = [];
      for (let parent = 0; parent < 12; parent += 1)
        answers.push((await askForCode(nextPhone())).status);

      expect(new Set(answers)).toEqual(new Set([200]));
    });

    it("is nothing while the count cannot be kept", async () => {
      vi.spyOn(RateLimiterRedis.prototype, "consume").mockRejectedValue(new Error("connection is closed"));

      expect((await askForCode(nextPhone())).status).toBe(503);
      expect(sentSms).toEqual([]);
    });
  });

  describe("when the text does not go", () => {
    const notSent = "We could not text this number";

    it("says so, and the person can try again at once", async () => {
      const phone = nextPhone();
      const send = vi.spyOn(sms, "sendSms").mockRejectedValue(new SmsError("Could not reach Africa's Talking", "not_sent"));

      for (let attempt = 0; attempt < 6; attempt += 1) {
        const res = await askForCode(phone);
        expect(res.status).toBe(502);
        expect((await res.json()).message).toContain(notSent);
      }

      send.mockRestore();
      expect((await askForCode(phone)).status).toBe(200);
    });

    it("says so when the provider turns the number down", async () => {
      vi.spyOn(sms, "sendSms").mockResolvedValue({
        to: "",
        providerMessageId: null,
        accepted: false,
        costCents: null,
        reason: "UserInBlacklist",
      });

      const res = await askForCode(nextPhone());

      expect(res.status).toBe(502);
      expect((await res.json()).message).toContain(notSent);
    });

    it("counts a text that may have gone as sent", async () => {
      const phone = nextPhone();
      vi.spyOn(sms, "sendSms").mockRejectedValue(new SmsError("No answer", "unknown"));

      expect((await askForCode(phone)).status).toBe(200);
      expect((await askForCode(phone)).status).toBe(429);
    });
  });

  /**
   * A parent's marks and balances are shown to whoever holds their verified
   * number (`POST /portal/claim`), so the only way to hold one is to receive a
   * code on it.
   */
  describe("whose number it is", () => {
    it("cannot be claimed while signing up by email", async () => {
      const phone = nextPhone();

      const res = await post("/sign-up/email", {
        email: nextEmail(),
        password: "correct-horse-battery",
        name: "Stranger",
        phoneNumber: phone,
      });

      expect(res.status).toBe(400);
      expect(await db.select().from(user)).toEqual([]);
    });

    it("cannot be claimed by editing an account", async () => {
      const stranger = await signUpWithEmail(nextEmail());

      const res = await post("/update-user", { phoneNumber: nextPhone() }, stranger.headers);

      expect(res.status).toBe(400);
      const [row] = await db.select().from(user).where(eq(user.id, stranger.id));
      expect(row.phoneNumber).toBeNull();
    });

    it("can be added to an account by the person who receives the code, and then signs in to it", async () => {
      const teacher = await signUpWithEmail(nextEmail());
      const phone = nextPhone();
      await askForCode(phone);

      const added = await post(
        "/phone-number/verify",
        { phoneNumber: phone.replace("+254", "0"), code: lastCodeFor(phone), updatePhoneNumber: true },
        teacher.headers,
      );

      expect(added.status).toBe(200);
      await waitAMinute(phone);
      expect((await signIn(phone)).id).toBe(teacher.id);
    });

    it("cannot be moved from one account to another", async () => {
      const parent = await signIn(nextPhone());
      const other = await signUpWithEmail(nextEmail());
      await waitAMinute(parent.phoneNumber);
      await askForCode(parent.phoneNumber);

      const res = await post(
        "/phone-number/verify",
        { phoneNumber: parent.phoneNumber, code: lastCodeFor(parent.phoneNumber), updatePhoneNumber: true },
        other.headers,
      );

      expect(res.status).toBe(400);
      const [row] = await db.select().from(user).where(eq(user.phoneNumber, parent.phoneNumber));
      expect(row.id).toBe(parent.id);
    });

    it("cannot be blocked by signing up with an address made from it", async () => {
      const phone = nextPhone();
      await signUpWithEmail(`${phone}@${PLACEHOLDER_EMAIL_DOMAIN}`);

      expect((await signIn(phone)).phoneNumber).toBe(phone);
    });
  });

  // A password reached by phone is one more way in, and a reset by phone would
  // be taken as proof of the email address.
  it.each([
    "/sign-in/phone-number",
    "/phone-number/request-password-reset",
    "/phone-number/reset-password",
    "/phone-number/reset-password/",
    "//phone-number/reset-password",
    "/phone-number//reset-password",
    "/phone-number/reset%2Dpassword",
  ])("has no password route for phones: %s", async (path) => {
    const res = await post(path, { phoneNumber: nextPhone(), password: "correct-horse-battery", otp: "123456", newPassword: "correct-horse-battery" });
    expect(res.status).toBe(404);
  });
});

describe("whether a code can be sent", () => {
  const credentials = { AT_USERNAME: "u", AT_API_KEY: "k" };

  async function withSettings(settings: Record<string, string | undefined>) {
    vi.resetModules();
    const actual = (await vi.importActual<typeof import("@/env")>("@/env")).default;
    vi.doMock("@/env", () => ({ default: { ...actual, ...settings } }));
    return import("./phone-codes");
  }

  afterEach(() => {
    vi.doUnmock("@/env");
    vi.doUnmock("./phone-codes");
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it.each([
    ["production, with Africa's Talking live", { NODE_ENV: "production", AT_ENV: "production", ...credentials }, true],
    // The sandbox takes a text and delivers it to a simulator.
    ["production, on the sandbox", { NODE_ENV: "production", AT_ENV: "sandbox", ...credentials }, false],
    ["production, not configured", { NODE_ENV: "production", AT_ENV: "production" }, false],
    ["a developer's machine", { NODE_ENV: "development" }, true],
  ])("in %s: %#", async (_where, settings, enabled) => {
    expect((await withSettings(settings)).phoneCodesEnabled).toBe(enabled);
  });

  it("prints the code on a developer's machine with no provider", async () => {
    const printed = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sendPhoneCode } = await withSettings({ NODE_ENV: "development" });

    await sendPhoneCode("+254712345678", "123456");

    expect(printed.mock.calls[0][0]).toContain("123456");
  });

  it("answers 404 where codes cannot be sent, rather than accepting a number and staying silent", async () => {
    vi.resetModules();
    vi.doMock("./phone-codes", async original => ({ ...await original<object>(), phoneCodesEnabled: false }));
    const { activeAuthMethods, auth } = await import("./auth");

    expect(activeAuthMethods).not.toContain("phone_code");
    for (const path of ["send-otp", "verify"]) {
      const res = await auth.handler(new Request(`http://localhost:9999/api/auth/phone-number/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phoneNumber: nextPhone(), code: "123456" }),
      }));
      expect(res.status).toBe(404);
    }
  });
});
