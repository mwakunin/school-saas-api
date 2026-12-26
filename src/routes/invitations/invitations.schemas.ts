import { z } from "@hono/zod-openapi";

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@/lib/auth";
import { toZodV4SchemaTyped } from "@/lib/zod-utils";

/**
 * No guardians. A parent needs a link to their child's record, which a role
 * alone does not give; `POST /guardians/{id}/link` and `POST /portal/claim` do.
 */
const staffRole = z.enum(["admin", "bursar", "teacher"]);

export const createInvitationSchema = toZodV4SchemaTyped(
  z.object({
    email: z.email().max(254),
    /** Greets them in the email and names the account they set up. */
    name: z.string().trim().min(2).max(100),
    role: staffRole,
  }),
);

export const invitationSchema = toZodV4SchemaTyped(
  z.object({
    id: z.uuid(),
    email: z.string(),
    name: z.string(),
    role: staffRole,
    status: z.enum(["pending", "expired", "accepted", "revoked"]),
    /** The latest email. `failed`: it is not known to have gone, though an earlier one may have. */
    emailStatus: z.enum(["queued", "sent", "failed"]),
    expiresAt: z.string(),
    acceptedAt: z.string().nullable(),
    createdAt: z.string(),
  }),
);

export const listInvitationsQuerySchema = z.object({
  /** Off by default: the screen is about who has yet to answer. */
  includeClosed: z.stringbool().default(false),
});

export const acceptInvitationSchema = toZodV4SchemaTyped(
  z.object({
    token: z.string().min(1).max(200),
    /** Needed unless they already have an account they have proven is theirs. */
    password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH).optional(),
  }),
);

export const acceptedInvitationSchema = toZodV4SchemaTyped(
  z.object({
    schoolName: z.string(),
    /** What to sign in with next. */
    email: z.string(),
    /** False when they already had a password, which still stands: any sent here was not used. */
    passwordSet: z.boolean(),
  }),
);

export const invitationRefusalSchema = z.object({
  message: z.string(),
  code: z.string(),
});
