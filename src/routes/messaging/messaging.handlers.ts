import type { Context } from "hono";

import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppDb } from "@/db";
import type { AfterCommit, TenantBindings, TenantRouteHandler } from "@/lib/types";

import {
  enrollments,
  gradeLevels,
  guardians,
  reportCards,
  smsMessages,
  streams,
  studentGuardians,
  students,
} from "@/db/schema";
import { recordAudit } from "@/lib/audit";
import { balancesFor } from "@/lib/balances";
import { segmentsFor, sendSms } from "@/lib/sms";

import type {
  FeeRemindersRoute,
  ListSmsRoute,
  ResultsNoticeRoute,
} from "./messaging.routes";

/**
 * One message per family, and a dry run by default.
 *
 * Everything here is shaped by one fact: a delivered SMS cannot be recalled and
 * costs real money. So the filters are the easy part, the preview is the
 * default, and every family NOT messaged is reported with a reason — a
 * guardian with no phone number is otherwise invisible, and "we texted
 * everyone" quietly means "everyone we happened to have a number for".
 */

interface Recipient {
  studentId: string;
  admissionNumber: string;
  childName: string;
  guardianId: string;
  phone: string;
}

type SkipReason = "no_guardian" | "no_report_card" | "no_balance";

/**
 * The guardian who gets the message, one per child.
 *
 * The primary contact, falling back to whoever else is linked. One per child
 * and not all of them, because a family with two guardians linked does not
 * want the same fee reminder twice — that is the exact complaint the
 * `guardians` table exists to prevent (CLAUDE.md §5.3), and it would double
 * the bill for the privilege.
 */
async function primaryGuardians(
  db: AppDb,
  studentIds: string[],
): Promise<Map<string, { guardianId: string; phone: string }>> {
  if (studentIds.length === 0)
    return new Map();

  const rows = await db
    .select({
      studentId: studentGuardians.studentId,
      guardianId: guardians.id,
      phone: guardians.phone,
      isPrimary: studentGuardians.isPrimary,
    })
    .from(studentGuardians)
    .innerJoin(guardians, eq(studentGuardians.guardianId, guardians.id))
    // `inArray`, not a hand-built array literal. The ids come from our own
    // uuid columns so nothing was reachable, but concatenating values into SQL
    // is a habit worth not having — and the helper is shorter besides.
    .where(inArray(studentGuardians.studentId, studentIds));

  const chosen = new Map<string, { guardianId: string; phone: string; isPrimary: boolean }>();
  for (const row of rows) {
    const held = chosen.get(row.studentId);
    if (!held || (row.isPrimary && !held.isPrimary))
      chosen.set(row.studentId, row);
  }

  return new Map(
    [...chosen].map(([studentId, v]) => [studentId, { guardianId: v.guardianId, phone: v.phone }]),
  );
}

/** The children a broadcast is aimed at: enrolled now, in the chosen scope. */
async function cohort(
  db: AppDb,
  scope: { gradeLevelId?: string; streamId?: string },
) {
  const filters = [isNull(enrollments.endedOn), eq(students.status, "active")];
  if (scope.streamId)
    filters.push(eq(streams.id, scope.streamId));
  if (scope.gradeLevelId)
    filters.push(eq(gradeLevels.id, scope.gradeLevelId));

  return db
    .select({
      studentId: students.id,
      admissionNumber: students.admissionNumber,
      givenName: students.givenName,
      familyName: students.familyName,
      enrollmentId: enrollments.id,
    })
    .from(enrollments)
    .innerJoin(students, eq(enrollments.studentId, students.id))
    .innerJoin(streams, eq(enrollments.streamId, streams.id))
    .innerJoin(gradeLevels, eq(streams.gradeLevelId, gradeLevels.id))
    .where(and(...filters))
    /*
     * Class-list order, and ordered at all.
     *
     * Unordered, the preview's sample changed between two identical calls, so
     * a bursar checking the wording saw a different family each time and could
     * not tell whether anything had changed. It also decides the order a batch
     * goes out in, which is what makes "who had we reached before it failed" a
     * question with an answer.
     */
    .orderBy(asc(students.familyName), asc(students.givenName), asc(students.admissionNumber));
}

/**
 * `{name}` and `{school}` always; `{amount}` only where there is one.
 *
 * Anything else is left alone rather than blanked — and `{amount}` used to
 * contradict that, substituting an empty string on a results notice where no
 * amount exists. A head whose custom wording mentioned an amount would have
 * sent parents a sentence with a hole in it, and nothing would have said so.
 * Leaving the placeholder visible is ugly on purpose: it is a mistake somebody
 * can see in the dry run.
 */
function fill(template: string, values: { name: string; school: string; amount?: string }) {
  const filled = template
    .replaceAll("{name}", values.name)
    .replaceAll("{school}", values.school);

  return values.amount === undefined
    ? filled
    : filled.replaceAll("{amount}", values.amount);
}

/**
 * Writes a row per message, before anything is sent.
 *
 * These commit with the request, and only then does `sendQueued` start. A text
 * cannot be taken back, so there must be a record of it that nothing can take
 * back either: written and sent in one transaction, a crash halfway through a
 * batch lost every row and left no trace of the families already texted.
 */
async function queue(
  db: AppDb,
  input: {
    schoolId: string;
    actorId: string;
    kind: "results" | "fees";
    batchId: string;
    messages: Array<{ recipient: Recipient; body: string }>;
  },
) {
  // Ids chosen here, so each row is matched to its message by name and not by
  // the order a RETURNING clause happens to come back in.
  const queued = input.messages.map(message => ({
    id: crypto.randomUUID(),
    to: message.recipient.phone,
    body: message.body,
    recipient: message.recipient,
  }));

  if (queued.length > 0) {
    await db.insert(smsMessages).values(queued.map(message => ({
      id: message.id,
      schoolId: input.schoolId,
      guardianId: message.recipient.guardianId,
      studentId: message.recipient.studentId,
      toPhone: message.to,
      body: message.body,
      batchId: input.batchId,
      kind: input.kind,
      segments: segmentsFor(message.body),
      requestedBy: input.actorId,
    })));
  }

  return queued;
}

/**
 * Sends what `queue` wrote, and records each outcome as it happens.
 *
 * Runs after the request has committed, one short transaction per message, so
 * no connection is held while the provider is waited on.
 *
 * A row still `queued` afterwards means the process stopped, or the outcome
 * could not be written. Nothing resends it: the text may well have gone, and
 * texting a family twice is the mistake this is built to avoid. It stays
 * visible in `GET /sms?status=queued` for a person to decide.
 */
async function sendQueued(
  c: Pick<Context<TenantBindings>, "var">,
  inTenant: Parameters<AfterCommit>[0],
  queued: Array<{ id: string; to: string; body: string }>,
) {
  let sent = 0;
  let failed = 0;
  let costCents = 0;

  for (const message of queued) {
    let outcome;
    try {
      const result = await sendSms({ to: message.to, body: message.body });
      outcome = {
        status: result.accepted ? "sent" as const : "rejected" as const,
        statusReason: result.reason,
        providerMessageId: result.providerMessageId,
        // The provider's figure, not our estimate. `segments` is what we
        // warned the bursar; this is what they will actually be billed.
        costCents: result.costCents,
        sentAt: result.accepted ? new Date() : null,
      };
    }
    catch (err) {
      /*
       * A provider outage fails this message, not the batch.
       *
       * Letting it throw would abandon the remaining families, and the bursar
       * would have no way to tell which half to retry.
       */
      outcome = {
        status: "failed" as const,
        statusReason: err instanceof Error ? err.message : "Send failed",
      };
    }

    try {
      await inTenant(tx => tx
        .update(smsMessages)
        .set(outcome)
        .where(eq(smsMessages.id, message.id)));
    }
    catch (err) {
      // Not `failed`: the text may have gone. The row stays `queued`, which
      // says the outcome is unknown, and the families after it still get theirs.
      c.var.logger.error({ err, smsMessageId: message.id }, "Could not record an SMS outcome");
      continue;
    }

    if (outcome.status === "sent") {
      sent += 1;
      costCents += outcome.costCents ?? 0;
    }
    else {
      failed += 1;
    }
  }

  return { sent, failed, costCents };
}

export const resultsNotice: TenantRouteHandler<ResultsNoticeRoute> = async (c) => {
  const body = c.req.valid("json");
  const db = c.var.db;

  const children = await cohort(db, body);
  const guardiansByStudent = await primaryGuardians(db, children.map(s => s.studentId));

  /*
   * Only families whose report card has actually been released.
   *
   * Telling a parent their results are ready and having them find nothing is
   * worse than not texting — and `releasedAt` is the gate that decides parent
   * visibility everywhere else, so honouring it here keeps the message and the
   * portal telling the same story.
   */
  const released = body.releasedOnly
    ? new Set(
      (await db
        .select({ enrollmentId: reportCards.enrollmentId })
        .from(reportCards)
        .where(and(
          eq(reportCards.termId, body.termId),
          sql`${reportCards.releasedAt} IS NOT NULL`,
        )))
        .map(r => r.enrollmentId),
    )
    : null;

  const template = body.message
    ?? "Dear parent, {name}'s results for this term are now available on the "
    + "{school} parent portal.";

  const messages: Array<{ recipient: Recipient; body: string }> = [];
  const skipped: Array<{ admissionNumber: string; reason: SkipReason }> = [];

  for (const child of children) {
    if (released && !released.has(child.enrollmentId)) {
      skipped.push({ admissionNumber: child.admissionNumber, reason: "no_report_card" });
      continue;
    }

    const guardian = guardiansByStudent.get(child.studentId);
    if (!guardian) {
      skipped.push({ admissionNumber: child.admissionNumber, reason: "no_guardian" });
      continue;
    }

    messages.push({
      recipient: {
        studentId: child.studentId,
        admissionNumber: child.admissionNumber,
        childName: child.givenName,
        guardianId: guardian.guardianId,
        phone: guardian.phone,
      },
      body: fill(template, { name: child.givenName, school: c.var.school.name }),
    });
  }

  return c.json(
    await respond(c, { kind: "results", messages, skipped, dryRun: body.dryRun }),
    HttpStatusCodes.OK,
  );
};

export const feeReminders: TenantRouteHandler<FeeRemindersRoute> = async (c) => {
  const body = c.req.valid("json");
  const db = c.var.db;

  const children = await cohort(db, body);
  const guardiansByStudent = await primaryGuardians(db, children.map(s => s.studentId));

  // The one place the balance formula lives (rule 4). A reminder quoting a
  // figure computed some other way is how a parent gets chased for a bill
  // they already paid.
  // Already keyed by student, and students with no activity are simply absent
  // — which is why the lookup below defaults to zero rather than assuming a
  // missing row means something went wrong.
  const owed = await balancesFor(db, children.map(s => s.studentId));

  const template = body.message
    ?? "Dear parent, the fee balance for {name} is KES {amount}. Pay via M-Pesa "
    + "using account number {ref}. Thank you — {school}.";

  const messages: Array<{ recipient: Recipient; body: string }> = [];
  const skipped: Array<{ admissionNumber: string; reason: SkipReason }> = [];

  for (const child of children) {
    const balance = owed.get(child.studentId)?.balanceCents ?? 0;
    if (balance < body.minBalanceCents) {
      skipped.push({ admissionNumber: child.admissionNumber, reason: "no_balance" });
      continue;
    }

    const guardian = guardiansByStudent.get(child.studentId);
    if (!guardian) {
      skipped.push({ admissionNumber: child.admissionNumber, reason: "no_guardian" });
      continue;
    }

    messages.push({
      recipient: {
        studentId: child.studentId,
        admissionNumber: child.admissionNumber,
        childName: child.givenName,
        guardianId: guardian.guardianId,
        phone: guardian.phone,
      },
      /*
       * The admission number goes in the message because it IS the M-Pesa
       * account reference (§5.3).
       *
       * A parent copying it straight out of the text is the single cheapest
       * thing we can do about the unmatched queue — most of what lands there
       * is a reference typed from memory.
       */
      body: fill(template, {
        name: child.givenName,
        school: c.var.school.name,
        amount: (balance / 100).toLocaleString("en-KE"),
      }).replaceAll("{ref}", child.admissionNumber),
    });
  }

  return c.json(
    await respond(c, { kind: "fees", messages, skipped, dryRun: body.dryRun }),
    HttpStatusCodes.OK,
  );
};

/** Shared tail: preview, or queue, log and send. */
async function respond(
  c: Context<TenantBindings>,
  input: {
    kind: "results" | "fees";
    messages: Array<{ recipient: Recipient; body: string }>;
    skipped: Array<{ admissionNumber: string; reason: SkipReason }>;
    dryRun: boolean;
  },
) {
  const estimatedSegments = input.messages.reduce(
    (total, m) => total + segmentsFor(m.body),
    0,
  );

  const preview = {
    dryRun: input.dryRun,
    batchId: null as string | null,
    recipients: input.messages.length,
    estimatedSegments,
    // A working figure only: Africa's Talking bills per unit and the real
    // price comes back per message. 80 cents is the common Kenyan rate.
    estimatedCostCents: estimatedSegments * 80,
    sent: 0,
    failed: 0,
    pending: 0,
    sample: input.messages.slice(0, 3).map(m => ({ to: m.recipient.phone, body: m.body })),
    skipped: input.skipped,
  };

  if (input.dryRun)
    return preview;

  const batchId = crypto.randomUUID();
  const actorId = c.var.user!.id;
  const queued = await queue(c.var.db, {
    schoolId: c.var.school.id,
    actorId,
    kind: input.kind,
    batchId,
    messages: input.messages,
  });

  // Who set it going, committed with the messages it set going. What became of
  // each one, and what it cost, is on the messages themselves.
  await recordAudit(c.var.db, {
    schoolId: c.var.school.id,
    actorId,
    action: "sms.queued",
    entityType: "sms_batch",
    entityId: batchId,
    summary: `Queued ${queued.length} ${input.kind} messages`,
    detail: { kind: input.kind, skipped: input.skipped.length },
  });

  c.var.afterCommit(async (inTenant) => {
    const outcome = await sendQueued(c, inTenant, queued);

    return c.json({
      ...preview,
      batchId,
      // After sending, the provider's total — not the estimate.
      estimatedCostCents: outcome.costCents,
      sent: outcome.sent,
      failed: outcome.failed,
      pending: queued.length - outcome.sent - outcome.failed,
    }, HttpStatusCodes.OK);
  });

  // The caller waits for the answer above. This one is what a repeat of the
  // request is told while the first is still sending.
  return { ...preview, batchId, pending: queued.length };
}

export const listSms: TenantRouteHandler<ListSmsRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  const filters = [];
  if (query.batchId)
    filters.push(eq(smsMessages.batchId, query.batchId));
  if (query.status)
    filters.push(eq(smsMessages.status, query.status));
  if (query.kind)
    filters.push(eq(smsMessages.kind, query.kind));
  if (query.studentId)
    filters.push(eq(smsMessages.studentId, query.studentId));

  const where = filters.length > 0 ? and(...filters) : undefined;

  const [totals] = await db
    .select({
      total: count(),
      // Coalesced, so an unbilled selection reports 0 rather than null — "we
      // have spent nothing" and "we cannot tell" must not look the same.
      totalCostCents: sql<number>`coalesce(sum(${smsMessages.costCents}), 0)::int`,
    })
    .from(smsMessages)
    .where(where);

  const rows = await db
    .select()
    .from(smsMessages)
    .where(where)
    .orderBy(desc(smsMessages.queuedAt))
    .limit(query.limit)
    .offset(query.offset);

  return c.json(
    { messages: rows, total: totals.total, totalCostCents: totals.totalCostCents },
    HttpStatusCodes.OK,
  );
};
