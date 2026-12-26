import { z } from "@hono/zod-openapi";
import * as HttpStatusPhrases from "stoker/http-status-phrases";
import { createMessageObjectSchema } from "stoker/openapi/schemas";

export const ZOD_ERROR_MESSAGES = {
  REQUIRED: "Required",
  EXPECTED_NUMBER: "Invalid input: expected number, received NaN",
  NO_UPDATES: "No updates provided",
  EXPECTED_STRING: "Invalid input: expected string, received undefined",
};

export const ZOD_ERROR_CODES = {
  INVALID_UPDATES: "invalid_updates",
};

export const notFoundSchema = createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND);
export const unauthorizedSchema = createMessageObjectSchema(HttpStatusPhrases.UNAUTHORIZED);
export const forbiddenSchema = createMessageObjectSchema(HttpStatusPhrases.FORBIDDEN);
export const conflictSchema = createMessageObjectSchema(HttpStatusPhrases.CONFLICT);

/** Documents an answer from `sendPdf` (lib/pdf.ts). */
export function pdfContent(description: string) {
  return { content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } }, description };
}

/** Names one act, so a retry of it is not mistaken for a second one (middlewares/idempotency.ts). */
export const IDEMPOTENCY_HEADER = "idempotency-key";

const idempotencyKey = z.string().openapi({
  description:
    "Names this act: 8 to 200 letters, digits, or . _ : - (a uuid will do). "
    + "A new one for each act, the same one to retry it.",
  example: "3f0c8a52-6f0e-4b53-9d0a-2f1f4c1f7a11",
});

/** Documents the header. `requireIdempotencyKey` is what enforces it. */
export const idempotencyKeySchema = z.object({ [IDEMPOTENCY_HEADER]: idempotencyKey });
export const optionalIdempotencyKeySchema = z.object({ [IDEMPOTENCY_HEADER]: idempotencyKey.optional() });

/** Returned when a caller exceeds a rate limit. */
/**
 * Mirrors what `rateLimit()` returns, including the retry hint — a documented
 * response that omits half the body is worse than none, since clients generate
 * against it.
 */
export const tooManyRequestsSchema = z.object({
  message: z.string(),
  retryAfterSeconds: z.number().int().positive(),
});
