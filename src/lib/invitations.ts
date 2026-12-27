import { and, desc, eq, inArray } from "drizzle-orm";
import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";

import type { AppDb } from "@/db";

import { invitations, memberships, outbox, schools, user } from "@/db/schema";
import { runAsSchool } from "@/db/tenant-transaction";
import env from "@/env";

import { claimAccount } from "./accounts";
import { recordAudit } from "./audit";
import { BUSINESS_TIME_ZONE } from "./dates";
import { isUniqueViolation } from "./db-errors";
import { sendEmail } from "./email";
import { enqueue } from "./outbox";
import { schoolOrigin } from "./subdomain";

/**
 * Bringing staff in by email.
 *
 * Every function takes the school's own transaction, so the platform operator
 * inviting a first head runs under the same policies as a head inviting a
 * bursar.
 */

export type StaffRole = (typeof invitations.$inferSelect)["role"];

const TTL_DAYS = 7;

export type InvitationErrorCode
  = | "already_accepted"
    | "already_invited"
    | "already_member"
    | "expired"
    | "not_found"
    | "not_pending"
    | "password_required"
    | "under_way";

export class InvitationError extends Error {
  constructor(readonly code: InvitationErrorCode) {
    super(`Invitation refused: ${code}`);
    this.name = "InvitationError";
  }
}

// ---------------------------------------------------------------------------
// The link
// ---------------------------------------------------------------------------

function signatureOf(invitationId: string): Buffer {
  return createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(`staff-invitation:${invitationId}`)
    .digest();
}

/**
 * What the emailed link carries: the invitation's id, signed.
 *
 * Derived rather than stored, so sending it again sends the same link, and
 * neither the database nor the outbox ever holds one that works.
 */
export function invitationToken(invitationId: string): string {
  return `${invitationId}.${signatureOf(invitationId).toString("base64url")}`;
}

function invitationIdFrom(token: string): string | null {
  const [id, signature] = token.split(".");
  if (!id || !signature)
    return null;
  const given = Buffer.from(signature, "base64url");
  const expected = signatureOf(id);
  return given.length === expected.length && timingSafeEqual(given, expected) ? id : null;
}

function expiryFromNow(): Date {
  return new Date(Date.now() + TTL_DAYS * 24 * 60 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// Inviting
// ---------------------------------------------------------------------------

const invitationFields = {
  id: invitations.id,
  email: invitations.email,
  name: invitations.name,
  role: invitations.role,
  status: invitations.status,
  expiresAt: invitations.expiresAt,
  acceptedAt: invitations.acceptedAt,
  createdAt: invitations.createdAt,
};

type InvitationRow = Pick<typeof invitations.$inferSelect, keyof typeof invitationFields>;

/** An invitation as a screen shows it. */
export interface InvitationView extends Omit<InvitationRow, "status"> {
  status: InvitationRow["status"] | "expired";
  /** The latest email. `failed`: it is not known to have gone, though an earlier one may have. */
  emailStatus: "queued" | "sent" | "failed";
}

function view(row: InvitationRow, emailStatus: InvitationView["emailStatus"]): InvitationView {
  const lapsed = row.status === "pending" && row.expiresAt <= new Date();
  return { ...row, status: lapsed ? "expired" : row.status, emailStatus };
}

async function queueEmail(tx: AppDb, schoolId: string, invitationId: string): Promise<void> {
  await enqueue(tx, [{ schoolId, operation: "invitation.send", subjectId: invitationId }]);
}

export async function createInvitation(tx: AppDb, input: {
  schoolId: string;
  email: string;
  name: string;
  role: StaffRole;
  actorId: string;
}): Promise<InvitationView> {
  const email = input.email.toLowerCase();

  const [member] = await tx
    .select({ id: memberships.id })
    .from(memberships)
    .innerJoin(user, eq(memberships.userId, user.id))
    .where(and(
      eq(user.email, email),
      eq(memberships.role, input.role),
      eq(memberships.isActive, true),
    ));
  if (member)
    throw new InvitationError("already_member");

  const [open] = await tx
    .select({ id: invitations.id, expiresAt: invitations.expiresAt })
    .from(invitations)
    .where(and(eq(invitations.email, email), eq(invitations.status, "pending")))
    .for("update");
  if (open && open.expiresAt > new Date())
    throw new InvitationError("already_invited");
  // One that ran out makes way for this one, which may be for another role.
  if (open)
    await tx.update(invitations).set({ status: "revoked" }).where(eq(invitations.id, open.id));

  const [created] = await tx
    .insert(invitations)
    .values({
      schoolId: input.schoolId,
      email,
      name: input.name,
      role: input.role,
      invitedBy: input.actorId,
      expiresAt: expiryFromNow(),
    })
    .returning(invitationFields);

  await queueEmail(tx, input.schoolId, created.id);
  await recordAudit(tx, {
    schoolId: input.schoolId,
    actorId: input.actorId,
    action: "invitation.sent",
    entityType: "invitation",
    entityId: created.id,
    summary: `Invited ${email} as ${input.role}`,
    detail: { role: input.role },
  });

  return view(created, "queued");
}

export async function listInvitations(
  tx: AppDb,
  options: { includeClosed: boolean },
): Promise<InvitationView[]> {
  const rows = await tx
    .select(invitationFields)
    .from(invitations)
    .where(options.includeClosed ? undefined : eq(invitations.status, "pending"))
    .orderBy(desc(invitations.createdAt), desc(invitations.id));
  if (rows.length === 0)
    return [];

  // Oldest first, so the last one kept for each invitation is its latest email.
  const jobs = await tx
    .select({ subjectId: outbox.subjectId, status: outbox.status })
    .from(outbox)
    .where(and(
      eq(outbox.operation, "invitation.send"),
      inArray(outbox.subjectId, rows.map(r => r.id)),
    ))
    .orderBy(outbox.createdAt, outbox.id);
  const latest = new Map(jobs.map(j => [j.subjectId, j.status]));

  return rows.map((row) => {
    const job = latest.get(row.id);
    return view(row, job === "done" ? "sent" : job === "pending" ? "queued" : "failed");
  });
}

/** The invitation, held until this transaction ends. Refuses one that is closed. */
async function lockPending(tx: AppDb, invitationId: string): Promise<InvitationRow> {
  const [row] = await tx
    .select(invitationFields)
    .from(invitations)
    .where(eq(invitations.id, invitationId))
    .for("update");
  if (!row)
    throw new InvitationError("not_found");
  if (row.status !== "pending")
    throw new InvitationError("not_pending");
  return row;
}

/** Sends the same link again, good for another week. Also revives one that ran out. */
export async function resendInvitation(tx: AppDb, input: {
  schoolId: string;
  invitationId: string;
  actorId: string;
}): Promise<InvitationView> {
  const row = await lockPending(tx, input.invitationId);
  const expiresAt = expiryFromNow();

  await tx.update(invitations).set({ expiresAt }).where(eq(invitations.id, row.id));
  await queueEmail(tx, input.schoolId, row.id);
  await recordAudit(tx, {
    schoolId: input.schoolId,
    actorId: input.actorId,
    action: "invitation.sent",
    entityType: "invitation",
    entityId: row.id,
    summary: `Sent ${row.email} their invitation again`,
    detail: { role: row.role },
  });

  return view({ ...row, expiresAt }, "queued");
}

/** Closes an open invitation, so its link stops working. */
export async function revokeInvitation(tx: AppDb, input: {
  schoolId: string;
  invitationId: string;
  actorId: string;
}): Promise<void> {
  const row = await lockPending(tx, input.invitationId);

  await tx.update(invitations).set({ status: "revoked" }).where(eq(invitations.id, row.id));
  await recordAudit(tx, {
    schoolId: input.schoolId,
    actorId: input.actorId,
    action: "invitation.revoked",
    entityType: "invitation",
    entityId: row.id,
    summary: `Withdrew the invitation to ${row.email}`,
    detail: { role: row.role },
  });
}

// ---------------------------------------------------------------------------
// The email
// ---------------------------------------------------------------------------

const ROLE_IN_WORDS: Record<StaffRole, string> = {
  admin: "an administrator",
  bursar: "a bursar",
  teacher: "a teacher",
};

const lastDay = new Intl.DateTimeFormat("en-GB", { timeZone: BUSINESS_TIME_ZONE, dateStyle: "long" });

/**
 * The outbox's `invitation.send`. Reads the invitation as it is now, so one
 * withdrawn before its email went is never sent.
 */
export async function sendInvitation(job: { schoolId: string; subjectId: string }): Promise<"done" | "skipped"> {
  const [found] = await runAsSchool(job.schoolId, tx => tx
    .select({
      email: invitations.email,
      name: invitations.name,
      role: invitations.role,
      status: invitations.status,
      expiresAt: invitations.expiresAt,
      schoolName: schools.name,
      subdomain: schools.subdomain,
    })
    .from(invitations)
    .innerJoin(schools, eq(invitations.schoolId, schools.id))
    .where(eq(invitations.id, job.subjectId)));

  if (!found || found.status !== "pending" || found.expiresAt <= new Date())
    return "skipped";

  const link = new URL("/accept-invitation", schoolOrigin(env.BETTER_AUTH_URL, env.ROOT_DOMAIN, found.subdomain));
  link.searchParams.set("token", invitationToken(job.subjectId));

  await sendEmail({
    to: found.email,
    subject: `You have been invited to join ${found.schoolName}`,
    body: `Hello ${found.name},\n\n`
      + `${found.schoolName} has invited you to join its school system as ${ROLE_IN_WORDS[found.role]}. `
      + `Open this link to accept:\n\n${link}\n\n`
      + `The link works until ${lastDay.format(found.expiresAt)}. Do not pass it on: it gives whoever opens it your access.\n\n`
      + "If you were not expecting this, you can ignore it.",
    // Asking for it again moves the expiry, so that is a new email.
    idempotencyKey: `invitation/${job.subjectId}/${found.expiresAt.getTime()}`,
  });
  return "done";
}

// ---------------------------------------------------------------------------
// Accepting
// ---------------------------------------------------------------------------

/**
 * Turns a link into a membership.
 *
 * `tx` is the school the link was opened at, so a link for one school is not
 * found at another. The row is held throughout: of two people pressing accept
 * at once, the second reads what the first did.
 *
 * The account is written on Better Auth's own connection and does not roll
 * back with `tx`. If the membership then fails, the person has an account they
 * own and no access, and accepting again finishes it.
 */
export async function acceptInvitation(tx: AppDb, input: {
  schoolId: string;
  token: string;
  password?: string;
}): Promise<{ email: string; passwordSet: boolean }> {
  const id = invitationIdFrom(input.token);
  if (!id)
    throw new InvitationError("not_found");

  const [invitation] = await tx
    .select(invitationFields)
    .from(invitations)
    .where(eq(invitations.id, id))
    .for("update");
  if (!invitation || invitation.status === "revoked")
    throw new InvitationError("not_found");
  if (invitation.status === "accepted")
    throw new InvitationError("already_accepted");
  if (invitation.expiresAt <= new Date())
    throw new InvitationError("expired");

  const account = await claimAccount({
    email: invitation.email,
    name: invitation.name,
    password: input.password,
  }).catch((err) => {
    // Another school's invitation is setting up the same new account right now.
    throw isUniqueViolation(err) ? new InvitationError("under_way") : err;
  });
  if (!account)
    throw new InvitationError("password_required");

  const [membership] = await tx
    .insert(memberships)
    .values({ userId: account.userId, schoolId: input.schoolId, role: invitation.role })
    .onConflictDoUpdate({
      target: [memberships.userId, memberships.schoolId, memberships.role],
      set: { isActive: true },
    })
    .returning({ id: memberships.id });

  await tx
    .update(invitations)
    .set({ status: "accepted", acceptedAt: new Date(), acceptedUserId: account.userId })
    .where(eq(invitations.id, invitation.id));

  await recordAudit(tx, {
    schoolId: input.schoolId,
    actorId: account.userId,
    action: "membership.granted",
    entityType: "membership",
    entityId: membership.id,
    summary: `${invitation.email} accepted an invitation as ${invitation.role}`,
    detail: { role: invitation.role, userId: account.userId, invitationId: invitation.id },
  });

  return { email: invitation.email, passwordSet: account.passwordSet };
}
