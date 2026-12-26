import type { Context } from "hono";

import * as HttpStatusCodes from "stoker/http-status-codes";

import type { InvitationErrorCode, InvitationView } from "@/lib/invitations";

import { isUniqueViolation, pgConstraintName } from "@/lib/db-errors";
import { InvitationError } from "@/lib/invitations";

/** Shared by the three places invitations are handled: a school, the platform, and the link itself. */

const REFUSALS: Record<InvitationErrorCode, { status: 404 | 409 | 410 | 422; message: string }> = {
  already_accepted: { status: HttpStatusCodes.CONFLICT, message: "This invitation has already been accepted. Sign in instead." },
  already_invited: { status: HttpStatusCodes.CONFLICT, message: "That address already has an open invitation. Send it again, or withdraw it first." },
  already_member: { status: HttpStatusCodes.CONFLICT, message: "That person already has this role here" },
  expired: { status: HttpStatusCodes.GONE, message: "This invitation has run out. Ask the school to send it again." },
  not_found: { status: HttpStatusCodes.NOT_FOUND, message: "This invitation is not valid" },
  not_pending: { status: HttpStatusCodes.CONFLICT, message: "This invitation is already closed" },
  password_required: { status: HttpStatusCodes.UNPROCESSABLE_ENTITY, message: "Choose a password to set up your account" },
  under_way: { status: HttpStatusCodes.CONFLICT, message: "Your account is being set up. Try again in a moment." },
};

/**
 * The answer to a refused invitation. Anything else is rethrown.
 *
 * Handlers return it `as never`: its status is one of several the route
 * declares, which the handler's type cannot see through a shared function.
 */
export function refuseInvitation(c: Context, err: unknown): Response {
  let code: InvitationErrorCode | null = null;
  if (err instanceof InvitationError)
    code = err.code;
  // Two people inviting one address at once: both looked, the index decided.
  else if (isUniqueViolation(err) && pgConstraintName(err) === "invitations_one_pending_per_email")
    code = "already_invited";

  if (!code)
    throw err;

  const refusal = REFUSALS[code];
  return c.json({ message: refusal.message, code }, refusal.status);
}

export function invitationBody(view: InvitationView) {
  return {
    id: view.id,
    email: view.email,
    name: view.name,
    role: view.role,
    status: view.status,
    emailStatus: view.emailStatus,
    expiresAt: view.expiresAt.toISOString(),
    acceptedAt: view.acceptedAt?.toISOString() ?? null,
    createdAt: view.createdAt.toISOString(),
  };
}
