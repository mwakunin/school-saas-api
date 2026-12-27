import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { phoneNumber } from "better-auth/plugins";
import { and, eq, ne } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { authDb } from "@/db";
import * as authSchema from "@/db/auth-schema";
import env from "@/env";

import type { EmailMessage } from "./email";

import { emailEnabled, sendEmail } from "./email";
import { errorLine, summarizeError } from "./error-summary";
import { logger } from "./logger";
import { isDeliverableEmail, normalizeKenyanPhone, PLACEHOLDER_EMAIL_DOMAIN } from "./phone";
import { countPhoneCode, PHONE_CODE_MINUTES, phoneCodesEnabled, sendPhoneCode } from "./phone-codes";
import { schoolOrigin, schoolOriginPattern, subdomainFrom } from "./subdomain";

/** Better Auth's own limits, named so the invitation route asks for the same. */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

/**
 * How long a request for a reset link takes to answer, whatever happens behind
 * it (middlewares/answer-time.ts). An address with an account takes a little
 * more work than one without, and the wait must not tell which is which.
 */
export const RESET_REQUEST_ANSWER_MS = 1_000;

/**
 * Better Auth's own log lines, through the process's logger.
 *
 * It logs an unexpected error whole, and a database error carries its
 * parameters: a reset token being looked up, somebody's address.
 */
export function logForBetterAuth(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  ...details: unknown[]
): void {
  logger[level](
    { source: "better-auth", ...(details.length > 0 ? { detail: details.map(errorLine) } : {}) },
    summarizeError(message).message,
  );
}

/**
 * Sends a password email without its failure reaching the answer. A request
 * that failed only for real accounts would say who has one, and a notice that
 * failed must not report a finished change as one that did not happen.
 */
async function sendQuietly(userId: string, what: string, mail: EmailMessage): Promise<void> {
  try {
    await sendEmail(mail);
  }
  catch (err) {
    logger.error({ userId, error: errorLine(err) }, `Could not send the ${what}`);
  }
}

/**
 * Where a password email's link opens: the school the person asked from, or
 * the platform's own address if they asked from there.
 *
 * Only the subdomain is taken from the request, and only once it has parsed as
 * a school under our own domain. Anyone can ask for a link to somebody else's
 * account, so nothing else they send may decide where it leads.
 */
function resetPage(request: Request | undefined, token: string): string {
  const subdomain = subdomainFrom(request?.headers.get("host") ?? undefined, env.ROOT_DOMAIN);
  const link = new URL("/reset-password", subdomain
    ? schoolOrigin(env.BETTER_AUTH_URL, env.ROOT_DOMAIN, subdomain)
    : env.BETTER_AUTH_URL);
  link.searchParams.set("token", token);
  return link.href;
}

/** Google sign-in needs both halves of the credential pair, or neither. */
export const googleEnabled = Boolean(
  env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET,
);

/**
 * Sign-in methods that actually work right now.
 *
 * Email+password always does, having no external dependency. The check is kept
 * anyway: if someone later disables it without enabling another method, a
 * deployment whose login is silently broken should fail loudly rather than
 * serve traffic nobody can sign in to.
 */
export const activeAuthMethods = [
  "email_password",
  ...(googleEnabled ? ["google" as const] : []),
  ...(phoneCodesEnabled ? ["phone_code" as const] : []),
];

if (activeAuthMethods.length === 0) {
  throw new Error(
    "No sign-in method is usable, so nobody could authenticate. Enable "
    + "email+password, configure Google, or configure Africa's Talking for codes by text.",
  );
}

/**
 * Email+password always works; Google and codes by text are enabled when their
 * credentials are present.
 *
 * Phone is the right primary for guardians specifically — it is the number the
 * school already holds, the one fee reminders go to, and the one that pays via
 * M-Pesa. Staff are a different audience: an admin or bursar at a desk is
 * better served by email+password. Expect both to stay.
 */
export const auth = betterAuth({
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  // baseURL's own origin is always trusted; this adds each school's.
  trustedOrigins: [schoolOriginPattern(env.BETTER_AUTH_URL, env.ROOT_DOMAIN)],

  // Its own connection (`school_auth`): the only role that can read sessions
  // and password hashes, so the role tenant handlers run as cannot.
  database: drizzleAdapter(authDb, {
    provider: "pg",
    schema: authSchema,
    // A reset spends its link, ends the sessions and saves the password, or
    // does none of them. Off by default for this adapter.
    transaction: true,
  }),

  logger: { log: logForBetterAuth },

  /*
   * Off, because `middlewares/rate-limit.ts` already covers every route here
   * and knows who is calling. Better Auth turns its own on in production, and
   * unless exactly one address is forwarded to it, it counts everybody
   * together: three sign-ins every ten seconds, for all schools at once.
   */
  rateLimit: { enabled: false },

  /*
   * No passwords by phone. A code signs the person in without one, and a reset
   * by phone would run `onPasswordReset` below, which takes a reset as proof
   * of the email address.
   */
  disabledPaths: [
    "/sign-in/phone-number",
    "/phone-number/request-password-reset",
    "/phone-number/reset-password",
    ...(phoneCodesEnabled ? [] : ["/phone-number/send-otp", "/phone-number/verify"]),
  ],

  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (!ctx.path.startsWith("/phone-number/"))
        return;

      // One spelling for one number (rule 10): the code, the limit and the
      // account are all found by it, and `0712…` is how people write theirs.
      const phone = normalizeKenyanPhone(ctx.body?.phoneNumber);
      if (!phone) {
        throw new APIError("BAD_REQUEST", {
          code: "INVALID_PHONE_NUMBER",
          message: "Enter a Kenyan mobile number, such as 0712 345 678.",
        });
      }

      // Before the code is made: a refused request must not replace the code
      // the person already has.
      if (ctx.path === "/phone-number/send-otp")
        await countPhoneCode(phone);

      return { context: { body: { phoneNumber: phone } } };
    }),
  },

  emailAndPassword: {
    enabled: true,
    /**
     * Verification is required wherever mail can actually be sent — which is
     * production, since RESEND_* is mandatory there.
     *
     * Without it, sign-up hands out a session for an address nobody proved
     * they own. `user.email` is UNIQUE, so an attacker can register someone
     * else's address and permanently block the real owner from ever
     * registering it. (OAuth takeover is separately prevented: Better Auth's
     * `requireLocalEmailVerified` defaults to true, so a Google identity is
     * never linked into an unverified local row.)
     *
     * Off in dev and test only because there is no mail provider there.
     */
    requireEmailVerification: emailEnabled,
    minPasswordLength: PASSWORD_MIN_LENGTH,
    maxPasswordLength: PASSWORD_MAX_LENGTH,

    /*
     * A forgotten password, reset by email. Nobody resets it for someone else,
     * and no school ever sees the link: one login can belong to several
     * schools, and one school's head must not be able to walk into another.
     */
    resetPasswordTokenExpiresIn: 60 * 60,
    async sendResetPassword({ user: person, token }, request) {
      // Someone who signed up by phone has an address that receives nothing.
      if (!isDeliverableEmail(person.email))
        return;
      // Not awaited: the provider's time would show in the answer.
      void sendQuietly(person.id, "password reset link", {
        to: person.email,
        subject: "Reset your password",
        body: `Hello ${person.name},\n\n`
          + `Someone asked to reset your password. Open this link to choose a new one:\n\n${resetPage(request, token)}\n\n`
          + "The link works once, for one hour. If you did not ask for this, you can ignore it: your password has not changed.",
      });
    },

    // A reset often follows "someone else knows my password".
    revokeSessionsOnPasswordReset: true,
    async onPasswordReset({ user: person }) {
      logger.info({ userId: person.id }, "Password reset");

      /*
       * Following the link proved the address. An account signed up with
       * somebody else's address is theirs from here, so any other way into it
       * goes too; its old password and sessions went with the reset.
       */
      if (!person.emailVerified) {
        await authDb.transaction(async (tx) => {
          await tx.delete(authSchema.account).where(and(
            eq(authSchema.account.userId, person.id),
            ne(authSchema.account.providerId, "credential"),
          ));
          await tx.update(authSchema.user)
            .set({ emailVerified: true })
            .where(eq(authSchema.user.id, person.id));
        });
      }

      void sendQuietly(person.id, "password changed notice", {
        to: person.email,
        subject: "Your password was changed",
        body: `Hello ${person.name},\n\n`
          + "Your password was changed, and every device that was signed in has been signed out.\n\n"
          + "If you did not do this, tell your school straight away.",
      });
    },
  },

  emailVerification: {
    sendOnSignUp: emailEnabled,
    autoSignInAfterVerification: true,
    async sendVerificationEmail({ user: recipient, url }) {
      await sendEmail({
        to: recipient.email,
        subject: "Confirm your email address",
        body: `Confirm your email address to finish setting up your account:\n\n${url}\n\n`
          + `If you didn't sign up you can ignore this message — the account cannot be used until it is confirmed.`,
      });
    },
  },

  // Only registered when both credentials are present — Better Auth would
  // otherwise advertise a provider that cannot complete a round trip.
  ...(googleEnabled
    ? {
        socialProviders: {
          google: {
            clientId: env.GOOGLE_CLIENT_ID!,
            clientSecret: env.GOOGLE_CLIENT_SECRET!,
          },
        },
      }
    : {}),

  user: {
    additionalFields: {
      role: {
        type: "string",
        defaultValue: "user",
        // Never settable from the client — privilege escalation otherwise.
        input: false,
      },
    },
  },

  plugins: [
    /*
     * The number arrives here already normalised (`hooks` above). Only a code
     * received on it puts a number on an account: the plugin refuses one sent
     * with a sign-up or an edit, which matters because holding a parent's
     * number is what shows their children (`POST /portal/claim`).
     */
    phoneNumber({
      otpLength: 6,
      expiresIn: 60 * PHONE_CODE_MINUTES,
      allowedAttempts: 3,
      sendOTP: ({ phoneNumber: to, code }) => sendPhoneCode(to, code),

      // `user.email` is required, so somebody who signs up by phone gets a
      // stand-in. Not made from the number: anyone could sign up with that
      // address first and keep the number's owner out.
      signUpOnVerification: {
        getTempEmail: () => `${randomUUID()}@${PLACEHOLDER_EMAIL_DOMAIN}`,
        getTempName: to => to,
      },
    }),
  ],
});

export type Auth = typeof auth;
export type Session = Auth["$Infer"]["Session"];
