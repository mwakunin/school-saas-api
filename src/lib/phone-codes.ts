import { APIError } from "better-auth/api";
import { RateLimiterRedis, RateLimiterRes } from "rate-limiter-flexible";

import env from "@/env";

import { errorLine } from "./error-summary";
import { logger } from "./logger";
import { redis } from "./redis";
import { sendSms, smsEnabled, SmsError } from "./sms";

/**
 * Sign-in codes by text: how parents get in, on the number the school already
 * holds for them.
 *
 * Sent straight to Africa's Talking and not through the outbox. The person is
 * waiting for it, it is worthless in five minutes, and it belongs to no
 * school. The platform pays for it, not a school, so it has no `sms_messages`
 * row either; its cost goes to the log.
 */

export const PHONE_CODE_MINUTES = 5;

/**
 * Whether a code would arrive. The sandbox takes a text and delivers it to a
 * simulator, so in production it does not count.
 */
export const phoneCodesEnabled = env.NODE_ENV !== "production"
  || (smsEnabled && env.AT_ENV === "production");

/*
 * What one number can be sent, whoever asks and from wherever. Every code
 * costs money and rings a phone, and allows three guesses at six digits, so
 * this also decides how many guesses there are.
 */
const gap = new RateLimiterRedis({
  storeClient: redis,
  keyPrefix: "rl:phone-code-gap",
  points: 1,
  duration: 60,
});
const hourly = new RateLimiterRedis({
  storeClient: redis,
  keyPrefix: "rl:phone-code-hour",
  points: 5,
  duration: 60 * 60,
});

/** Counts one code against a number, or refuses it. */
export async function countPhoneCode(phone: string): Promise<void> {
  try {
    await gap.consume(phone);
    await hourly.consume(phone);
  }
  catch (err) {
    if (err instanceof RateLimiterRes) {
      const retryAfterSeconds = Math.max(1, Math.ceil(err.msBeforeNext / 1000));
      throw new APIError(
        "TOO_MANY_REQUESTS",
        {
          code: "TOO_MANY_CODES",
          message: "We have already texted this number. Use the last code we sent, or wait before asking for another.",
          retryAfterSeconds,
        },
        { "Retry-After": String(retryAfterSeconds) },
      );
    }

    // Unlike the request limits, this one is not counted in memory when Redis
    // is down: it is what bounds the bill and the guesses, so it has to hold
    // across every instance. Signing in by email still works.
    logger.error({ error: errorLine(err) }, "Cannot count sign-in codes; refusing to send any");
    throw new APIError("SERVICE_UNAVAILABLE", {
      code: "CODES_UNAVAILABLE",
      message: "We cannot send codes right now. Please try again in a few minutes.",
    });
  }
}

/** A text that never went does not count against the number. */
async function uncountPhoneCode(phone: string): Promise<void> {
  try {
    await Promise.all([gap.delete(phone), hourly.reward(phone)]);
  }
  catch (err) {
    logger.warn({ error: errorLine(err) }, "Could not give back a sign-in code that was not sent");
  }
}

/** Texts a code, or tells the person waiting for it that it did not go. */
export async function sendPhoneCode(phone: string, code: string): Promise<void> {
  if (env.NODE_ENV === "development" && !smsEnabled) {
    console.warn(`[dev] Sign-in code for ${phone}: ${code}`);
    return;
  }

  let refusal: string;
  try {
    const result = await sendSms({
      to: phone,
      body: `${code} is your school portal sign-in code. It works for ${PHONE_CODE_MINUTES} minutes. `
        + "Do not give it to anyone. Nobody from the school will ask for it.",
    });
    if (result.accepted) {
      logger.info({ costCents: result.costCents }, "Texted a sign-in code");
      return;
    }
    refusal = result.reason ?? "Refused";
  }
  catch (err) {
    if (err instanceof SmsError && err.outcome === "unknown") {
      // It may be on its way. If not, they can ask again in a minute.
      logger.warn({ error: errorLine(err) }, "Cannot tell whether a sign-in code was sent");
      return;
    }
    refusal = errorLine(err);
  }

  logger.error({ error: refusal }, "Could not text a sign-in code");
  await uncountPhoneCode(phone);
  throw new APIError("BAD_GATEWAY", {
    code: "CODE_NOT_SENT",
    message: "We could not text this number. Check it and try again, or ask the school office for help.",
  });
}
