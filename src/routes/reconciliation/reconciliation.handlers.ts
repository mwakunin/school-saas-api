import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppDb } from "@/db";
import type { Lookalike } from "@/lib/lookalike-payments";
import type { TenantRouteHandler } from "@/lib/types";

import { allocations, mpesaTransactions, outbox, payments, schools, students } from "@/db/schema";
import {
  // Aliased: the route handlers below carry the resource's own names.
  recordAllocations as allocatePayment,
  AllocationRefusal,
  reverseAllocation as unallocatePayment,
} from "@/lib/allocations";
import { recordAudit } from "@/lib/audit";
import { balancesFor } from "@/lib/balances";
import { encryptSecret, generateCallbackToken } from "@/lib/crypto";
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db-errors";
import { kes } from "@/lib/kes";
import {
  confirmationUrlFor,
  serialiseCredentials,
  validationUrlFor,
} from "@/lib/mpesa-c2b";
import {
  allocateTransaction,
  decodeCursor,
  encodeCursor,
  matchUnallocated,
  normalisedAdmissionNumber,
  normaliseReference,
} from "@/lib/mpesa-matching";
import { registrationSubject } from "@/lib/mpesa-registration";
import { enqueue } from "@/lib/outbox";

import type {
  AllocateRoute,
  ConfigureMpesaRoute,
  GetMpesaSettingsRoute,
  GetTransactionRoute,
  ListTransactionsRoute,
  RecordAllocationsRoute,
  RejectRoute,
  RequeueRoute,
  ReverseAllocationRoute,
  RunMatcherRoute,
} from "./reconciliation.routes";

/** Field-level 422, shaped like the one `defaultHook` produces for Zod. */
function fieldError(path: string[], message: string) {
  return {
    success: false as const,
    error: {
      issues: [{ code: "custom" as const, path, message }],
      name: "ZodError",
    },
  };
}

/**
 * Students whose admission number resembles a reference.
 *
 * Suggestions for a person, not candidates for automatic allocation — the
 * matcher stays strict for the reason set out in lib/mpesa-matching.ts, and
 * this is the other half of that decision: refuse to guess, then make guessing
 * unnecessary by putting the likely answers in front of the bursar.
 *
 * Matched on a suffix of the digits, which is what actually goes wrong.
 * `2026/118` gets typed as `118`, `ADM 118`, or last year's `2025/118`; all
 * three share the tail.
 */
async function candidatesFor(db: AppDb, reference: string | null) {
  if (!reference)
    return [];

  const digits = reference.replace(/\D/g, "");
  if (digits.length < 2)
    return [];

  // The last three digits are the serial part of a Kenyan admission number.
  const tail = digits.slice(-3);

  const candidates = await db
    .select({
      id: students.id,
      admissionNumber: students.admissionNumber,
      givenName: students.givenName,
      familyName: students.familyName,
    })
    .from(students)
    .where(and(
      eq(students.status, "active"),
      or(
        ilike(students.admissionNumber, `%${tail}`),
        sql`${normalisedAdmissionNumber(students.admissionNumber)} = ${normaliseReference(reference)}`,
      ),
    ))
    .orderBy(asc(students.admissionNumber))
    .limit(5);

  return candidates;
}

export const listTransactions: TenantRouteHandler<ListTransactionsRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  const filters = [];
  if (query.status)
    filters.push(eq(mpesaTransactions.status, query.status));

  if (query.q) {
    const term = `%${query.q}%`;
    filters.push(or(
      ilike(mpesaTransactions.accountReference, term),
      ilike(mpesaTransactions.payerName, term),
      ilike(mpesaTransactions.transactionId, term),
      ilike(mpesaTransactions.msisdn, term),
    )!);
  }

  const where = filters.length > 0 ? and(...filters) : undefined;

  const [{ total }] = await db
    .select({ total: count() })
    .from(mpesaTransactions)
    .where(where);

  /*
   * The unmatched figures ignore the filters and the page on purpose.
   *
   * "How much money is sitting unallocated" is a question about the school,
   * not about whatever the bursar is currently looking at. Computing it from
   * the visible rows would make it shrink as they searched.
   */
  const [unmatched] = await db
    .select({
      rows: count(),
      cents: sql<string>`coalesce(sum(${mpesaTransactions.amountCents}), 0)`,
    })
    .from(mpesaTransactions)
    .where(eq(mpesaTransactions.status, "unmatched"));

  const rows = await db
    .select()
    .from(mpesaTransactions)
    .where(where)
    // Oldest first: a parent waiting on a receipt has been waiting longest.
    // Dealt with, the last one is the one somebody is asking about.
    .orderBy(query.status && query.status !== "unmatched"
      ? desc(mpesaTransactions.transactedAt)
      : asc(mpesaTransactions.transactedAt))
    .limit(query.limit)
    .offset(query.offset);

  /*
   * Candidates first, then ONE balance lookup for the whole page.
   *
   * Fetching a balance per row meant a page of fifty unmatched payments cost
   * fifty pairs of aggregate queries to render — on the screen a bursar leaves
   * open all morning. `balancesFor` already takes a set, so the shape was
   * there; it was just being called one student at a time.
   */
  const candidatesByRow = new Map<string, Awaited<ReturnType<typeof candidatesFor>>>();

  for (const row of rows) {
    // Only worth computing for rows a bursar might act on.
    if (row.status === "unmatched")
      candidatesByRow.set(row.id, await candidatesFor(db, row.accountReference));
  }

  const everyCandidate = [...new Set(
    [...candidatesByRow.values()].flatMap(list => list.map(s => s.id)),
  )];

  // The balance is what makes the right row obvious: the child who owes
  // exactly this much is almost always the one the parent was paying for.
  const balances = await balancesFor(db, everyCandidate);

  const matched = rows.filter(row => row.status === "allocated").map(row => row.id);
  const accounts = matched.length === 0
    ? []
    : await db
        .select({
          transactionId: payments.mpesaTransactionId,
          studentId: students.id,
          admissionNumber: students.admissionNumber,
          givenName: students.givenName,
          familyName: students.familyName,
        })
        .from(payments)
        .innerJoin(students, eq(payments.studentId, students.id))
        .where(and(inArray(payments.mpesaTransactionId, matched), isNull(payments.reversedAt)));
  const accountOf = new Map(accounts.map(a => [a.transactionId, {
    studentId: a.studentId,
    admissionNumber: a.admissionNumber,
    name: `${a.givenName} ${a.familyName}`,
  }]));

  const transactions = rows.map((row) => {
    const { rawPayload: _envelope, ...rest } = row;

    return {
      ...rest,
      suggestions: (candidatesByRow.get(row.id) ?? []).map(s => ({
        studentId: s.id,
        admissionNumber: s.admissionNumber,
        name: `${s.givenName} ${s.familyName}`,
        balanceCents: balances.get(s.id)?.balanceCents ?? 0,
      })),
      matchedTo: accountOf.get(row.id) ?? null,
    };
  });

  return c.json({
    transactions,
    total,
    unmatchedCount: unmatched.rows,
    unmatchedCents: Number(unmatched.cents),
  }, HttpStatusCodes.OK);
};

export const getTransaction: TenantRouteHandler<GetTransactionRoute> = async (c) => {
  const { id } = c.req.valid("param");

  const [row] = await c.var.db
    .select()
    .from(mpesaTransactions)
    .where(eq(mpesaTransactions.id, id));

  if (!row) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(row, HttpStatusCodes.OK);
};

export const allocate: TenantRouteHandler<AllocateRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const db = c.var.db;

  // Locked before its payment is written, as the matcher does. In the other
  // order the two can each hold what the other is waiting for.
  const [transaction] = await db
    .select()
    .from(mpesaTransactions)
    .where(eq(mpesaTransactions.id, id))
    .for("update");

  if (!transaction) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (transaction.status !== "unmatched") {
    return c.json(
      {
        message: transaction.status === "allocated"
          ? "This payment is already allocated. Reverse the payment to move it."
          : "This payment was set aside. Re-queue it before allocating.",
      },
      HttpStatusCodes.CONFLICT,
    );
  }

  let lookalikes: Lookalike[];
  try {
    const attempt = await allocateTransaction(db, {
      schoolId: c.var.school.id,
      transaction,
      studentId: body.studentId,
      recordedBy: c.var.user!.id,
      notTheSameAs: body.notTheSameAs,
    });
    if (attempt.question)
      return c.json(attempt.question, HttpStatusCodes.UNPROCESSABLE_ENTITY);
    lookalikes = attempt.lookalikes;
  }
  catch (err) {
    // The lock above is what stops two people allocating it at once. The
    // partial unique index stands behind it, so that one receipt is never
    // credited to two families whatever the code does.
    if (isUniqueViolation(err)) {
      return c.json(
        { message: "This payment was allocated by someone else a moment ago" },
        HttpStatusCodes.CONFLICT,
      );
    }
    if (isForeignKeyViolation(err)) {
      return c.json(
        fieldError(["studentId"], "No such student at this school"),
        HttpStatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    throw err;
  }

  /*
   * A hand allocation is the entry worth having most.
   *
   * The matcher's own allocations are reproducible from the reference; this
   * one is a person deciding whose money it was, on a reference that did not
   * match anything. If it turns out to be the wrong family, "who decided
   * that" is the first question, and the raw confirmation cannot answer it.
   */
  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "mpesa.allocated",
    entityType: "mpesa_transaction",
    entityId: id,
    summary:
      `Allocated ${kes(transaction.amountCents)} from `
      + `${transaction.accountReference ?? "a blank reference"} by hand`
      + `${lookalikes.length > 0 ? ", though it looks like a payment recorded already" : ""}`,
    detail: {
      studentId: body.studentId,
      accountReference: transaction.accountReference,
      transactionId: transaction.transactionId,
      ...(lookalikes.length > 0 && { looksLike: lookalikes.map(earlier => earlier.id) }),
    },
  });

  const [updated] = await db
    .select()
    .from(mpesaTransactions)
    .where(eq(mpesaTransactions.id, id));

  return c.json(updated, HttpStatusCodes.OK);
};

export const recordAllocations: TenantRouteHandler<RecordAllocationsRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const db = c.var.db;

  // A clean 404 before the service runs; the service re-checks under the
  // payment's lock, which is what holds when two bursars race.
  const [payment] = await db
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.id, id));

  if (!payment) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  let created: Awaited<ReturnType<typeof allocatePayment>>;

  try {
    created = await allocatePayment(db, {
      schoolId: c.var.school.id,
      paymentId: id,
      allocatedBy: c.var.user!.id,
      entries: body.allocations,
    });
  }
  catch (err) {
    if (err instanceof AllocationRefusal) {
      // 409 for money that was never there to spend (reversed, vanished);
      // 422 for a request the payment and invoices cannot absorb.
      return err.conflict
        ? c.json({ message: err.message }, HttpStatusCodes.CONFLICT)
        : c.json(
            fieldError([err.field], err.message),
            HttpStatusCodes.UNPROCESSABLE_ENTITY,
          );
    }
    throw err;
  }

  /*
   * One entry per allocation, mirroring the payment reversal's audit: "which
   * receipt settled this invoice" is exactly the question a parent's
   * statement has to answer, and the rows alone cannot say who decided.
   */
  for (const row of created) {
    await recordAudit(db, {
      schoolId: c.var.school.id,
      actorId: c.var.user!.id,
      action: "allocation.recorded",
      entityType: "allocation",
      entityId: row.id,
      summary: `Allocated ${kes(row.amountCents)} of a payment to an invoice`,
      detail: {
        paymentId: row.paymentId,
        invoiceId: row.invoiceId,
        studentId: row.studentId,
        amountCents: row.amountCents,
      },
    });
  }

  return c.json({ allocations: created }, HttpStatusCodes.CREATED);
};

export const reverseAllocation: TenantRouteHandler<ReverseAllocationRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { reason } = c.req.valid("json");
  const db = c.var.db;

  const [allocation] = await db
    .select({ reversedAt: allocations.reversedAt })
    .from(allocations)
    .where(eq(allocations.id, id));

  if (!allocation) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (allocation.reversedAt) {
    return c.json(
      { message: "This allocation is already reversed" },
      HttpStatusCodes.CONFLICT,
    );
  }

  let updated;
  try {
    updated = await db.transaction(async (tx) => {
      const row = await unallocatePayment(tx, { allocationId: id, reason });

      if (!row)
        return null;

      await recordAudit(tx, {
        schoolId: c.var.school.id,
        actorId: c.var.user!.id,
        action: "allocation.reversed",
        entityType: "allocation",
        entityId: row.id,
        summary: `Un-allocated ${kes(row.amountCents)} from an invoice: ${reason}`,
        detail: {
          paymentId: row.paymentId,
          invoiceId: row.invoiceId,
          studentId: row.studentId,
          reason,
        },
      });

      return row;
    });
  }
  catch (err) {
    if (err instanceof AllocationRefusal && err.conflict) {
      return c.json({ message: err.message }, HttpStatusCodes.CONFLICT);
    }
    throw err;
  }

  if (!updated) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(updated, HttpStatusCodes.OK);
};

export const reject: TenantRouteHandler<RejectRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { reason } = c.req.valid("json");
  const db = c.var.db;

  const [transaction] = await db
    .select({ status: mpesaTransactions.status })
    .from(mpesaTransactions)
    .where(eq(mpesaTransactions.id, id))
    // The matcher works on new confirmations in the background. Locked, so it
    // cannot credit a family between this check and the write below.
    .for("update");

  if (!transaction) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (transaction.status === "allocated") {
    return c.json(
      { message: "Reverse the payment before setting this aside" },
      HttpStatusCodes.CONFLICT,
    );
  }

  const [updated] = await db
    .update(mpesaTransactions)
    .set({ status: "rejected", statusReason: reason })
    .where(eq(mpesaTransactions.id, id))
    .returning();

  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "mpesa.rejected",
    entityType: "mpesa_transaction",
    entityId: id,
    summary: `Set a payment aside: ${reason}`,
    detail: { reason, transactionId: updated.transactionId },
  });

  return c.json(updated, HttpStatusCodes.OK);
};

export const requeue: TenantRouteHandler<RequeueRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const db = c.var.db;

  const [transaction] = await db
    .select({ status: mpesaTransactions.status })
    .from(mpesaTransactions)
    .where(eq(mpesaTransactions.id, id))
    // Two people can press this at once, and the first one's payment can be
    // matched before the second write lands. That would call it waiting again.
    .for("update");

  if (!transaction) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (transaction.status !== "rejected") {
    return c.json(
      { message: "Only a confirmation that was set aside can be re-queued" },
      HttpStatusCodes.CONFLICT,
    );
  }

  const [updated] = await db
    .update(mpesaTransactions)
    .set({ status: "unmatched", statusReason: null })
    .where(eq(mpesaTransactions.id, id))
    .returning();

  return c.json(updated, HttpStatusCodes.OK);
};

export const runMatcher: TenantRouteHandler<RunMatcherRoute> = async (c) => {
  const db = c.var.db;
  const { after } = c.req.valid("json");

  const cursor = after ? decodeCursor(after) : null;

  if (after && !cursor) {
    // Rejected rather than silently restarted: a caller looping on a cursor it
    // cannot read would sweep the first batch for ever and believe it was
    // making progress.
    return c.json(
      fieldError(["after"], "Unreadable cursor"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const { results, remaining, nextCursor } = await matchUnallocated(
    db,
    c.var.school.id,
    { after: cursor },
  );

  const allocated = results.filter(r => r.outcome.kind === "matched").length;

  return c.json({
    examined: results.length,
    allocated,
    stillUnmatched: results.length - allocated,
    remaining,
    nextCursor: nextCursor ? encodeCursor(nextCursor) : null,
  }, HttpStatusCodes.OK);
};

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const settingsColumns = {
  id: schools.id,
  mpesaShortcode: schools.mpesaShortcode,
  mpesaCredentials: schools.mpesaCredentials,
  mpesaCallbackToken: schools.mpesaCallbackToken,
  mpesaUrlsRegisteredAt: schools.mpesaUrlsRegisteredAt,
};

/**
 * Where the last request to register this paybill's callback URLs got to.
 *
 * Read from the queue rather than kept beside the settings, so the two cannot
 * disagree about whether Safaricom is still being asked. Only this paybill's
 * requests: what Safaricom said about an earlier one is no news about this.
 */
async function registrationOf(db: AppDb, school: {
  id: string;
  mpesaShortcode: string | null;
  mpesaUrlsRegisteredAt: Date | null;
}) {
  const registeredAt = school.mpesaUrlsRegisteredAt;
  const [last] = school.mpesaShortcode
    ? await db
        .select({ status: outbox.status, lastError: outbox.lastError })
        .from(outbox)
        .where(and(
          eq(outbox.operation, "mpesa.register_urls"),
          eq(outbox.subjectId, registrationSubject(school.id, school.mpesaShortcode)),
        ))
        .orderBy(desc(outbox.createdAt))
        .limit(1)
    : [];

  const asking = last?.status === "pending" || last?.status === "failed";
  return {
    urlRegistration: asking
      ? last.status as "pending" | "failed"
      : registeredAt ? "registered" as const : "not_registered" as const,
    urlsRegisteredAt: registeredAt,
    // `errorLine` puts the error's class and code first; the message is last.
    urlRegistrationError: asking ? last.lastError?.split(" | ").at(-1) ?? null : null,
  };
}

async function settingsFor(db: AppDb, school: {
  id: string;
  mpesaShortcode: string | null;
  mpesaCredentials: string | null;
  mpesaCallbackToken: string | null;
  mpesaUrlsRegisteredAt: Date | null;
}) {
  return {
    ...await registrationOf(db, school),
    shortcode: school.mpesaShortcode,
    // Whether, never what. The credentials cannot be read back through the API
    // at all — a support session with a screen share must not be able to leak
    // a school's ability to transact.
    credentialsConfigured: Boolean(school.mpesaCredentials),
    confirmationUrl: school.mpesaCallbackToken
      ? confirmationUrlFor(school.mpesaCallbackToken)
      : null,
    validationUrl: school.mpesaCallbackToken
      ? validationUrlFor(school.mpesaCallbackToken)
      : null,
  };
}

export const getMpesaSettings: TenantRouteHandler<GetMpesaSettingsRoute> = async (c) => {
  const [school] = await c.var.db
    .select(settingsColumns)
    .from(schools)
    .limit(1);

  if (!school) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(await settingsFor(c.var.db, school), HttpStatusCodes.OK);
};

export const configureMpesa: TenantRouteHandler<ConfigureMpesaRoute> = async (c) => {
  const body = c.req.valid("json");
  const db = c.var.db;

  // Locked, so two first-time setups at once cannot each mint a token and
  // leave Safaricom holding the one that was overwritten.
  const [existing] = await db
    .select({
      mpesaCallbackToken: schools.mpesaCallbackToken,
      mpesaShortcode: schools.mpesaShortcode,
    })
    .from(schools)
    .limit(1)
    .for("update");

  if (!existing) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  /*
   * The token is minted once and kept.
   *
   * Rotating it on every credential change would silently break the URLs
   * already registered with Safaricom — confirmations would arrive at a path
   * nobody answers to, and the school would notice only when a parent asked
   * why a payment never showed. Rotation deserves its own deliberate action.
   */
  const callbackToken = existing.mpesaCallbackToken ?? generateCallbackToken();

  let encrypted: string;
  try {
    encrypted = encryptSecret(serialiseCredentials({
      consumerKey: body.consumerKey,
      consumerSecret: body.consumerSecret,
    }));
  }
  catch (err) {
    // No encryption key configured. Storing the credentials in the clear
    // instead is not a fallback anyone would want.
    return c.json(
      fieldError(
        ["consumerSecret"],
        err instanceof Error ? err.message : "Could not encrypt the credentials",
      ),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const [updated] = await db
    .update(schools)
    .set({
      mpesaShortcode: body.shortcode,
      mpesaCredentials: encrypted,
      mpesaCallbackToken: callbackToken,
      // Safaricom has been told about the old number, never about this one.
      ...(existing.mpesaShortcode === body.shortcode ? {} : { mpesaUrlsRegisteredAt: null }),
    })
    .returning(settingsColumns);

  /*
   * Whoever controls this number receives every parent's fees, which makes it
   * the one setting worth redirecting quietly. The credentials are not in the
   * entry: only that they were saved, which they are on every call.
   */
  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "mpesa.settings_changed",
    entityType: "school",
    entityId: c.var.school.id,
    summary: existing.mpesaShortcode && existing.mpesaShortcode !== body.shortcode
      ? `Changed the M-Pesa number from ${existing.mpesaShortcode} to ${body.shortcode}`
      : `Saved M-Pesa credentials for ${body.shortcode}`,
    detail: { shortcodeBefore: existing.mpesaShortcode, shortcodeAfter: body.shortcode },
  });

  /*
   * Queued with the save, and asked once it is committed.
   *
   * Safaricom can register a URL and lose the answer, and from then on it
   * posts real payments to this token — which must therefore already be on
   * record when it first hears of it. Its refusal, or its silence, cannot undo
   * the save either: the operator would re-enter the same values and see the
   * same error.
   */
  if (body.registerUrls) {
    await enqueue(db, [{
      schoolId: c.var.school.id,
      operation: "mpesa.register_urls",
      subjectId: registrationSubject(c.var.school.id, body.shortcode),
    }]);
  }

  return c.json(await settingsFor(db, updated), HttpStatusCodes.OK);
};
