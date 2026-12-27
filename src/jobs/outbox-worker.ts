import type { OutboxOperation } from "@/lib/outbox";

import { pool } from "@/db";
import { errorLine } from "@/lib/error-summary";
import { sendInvitation } from "@/lib/invitations";
import { logger } from "@/lib/logger";
import { matchOnArrival } from "@/lib/mpesa-matching";
import { registerSchoolUrls } from "@/lib/mpesa-registration";
import { PermanentFailure } from "@/lib/outbox";
import { sendQueuedSms, settleAbandonedSms } from "@/lib/sms-delivery";

/**
 * Works through the outbox: claims due jobs, does each, records the outcome.
 *
 * On the OWNER connection, and only for the queue itself. The worker serves
 * every school, so it claims rows by id across tenants; it never reads a
 * school's data here. Each handler opens that school's own tenant transaction
 * (db/tenant-transaction.ts) to read what it needs, under the same policies
 * as a request.
 *
 * A job may be started twice. A worker that stops after the call and before
 * recording it leaves the job to come back when its lease runs out, so every
 * handler must be safe to run again.
 *
 * Each claim takes a new token, and only the attempt holding the current one
 * records an outcome. An attempt that outlived its lease while a later one
 * holds the job is superseded: it records nothing, so it can neither finish
 * the job under the later attempt nor move its lease.
 */

export interface OutboxJob {
  schoolId: string;
  subjectId: string;
  /** Nothing retries after this attempt, so the subject must be settled now. */
  finalAttempt: boolean;
}

/**
 * What a handler reports. `skipped` means it read the subject again and found
 * nothing left to do, so the job is finished without any call being made.
 */
export type OutboxOutcome = "done" | "skipped";

export type OutboxHandler = (job: OutboxJob) => Promise<OutboxOutcome>;

/**
 * Everything this worker can do, most urgent first: jobs are taken in this
 * order. A parent's payment waits for nothing. Texts go last, because a school
 * can queue four hundred at once.
 */
const HANDLERS: Record<OutboxOperation, OutboxHandler> = {
  "mpesa.match": matchOnArrival,
  "mpesa.register_urls": registerSchoolUrls,
  "invitation.send": sendInvitation,
  "sms.send": sendQueuedSms,
};

/**
 * What to put right before a job is given up on, in case its handler never had
 * the last word: the process stopped, or the database went away, during the
 * final attempt. Runs until it succeeds, so it must be safe to run twice.
 */
const ON_ABANDONED: Partial<Record<OutboxOperation, (job: { schoolId: string; subjectId: string }) => Promise<void>>> = {
  "sms.send": settleAbandonedSms,
};

/** How long a claimed job stays invisible to other workers. */
const LEASE_SECONDS = 120;

/** After this many attempts a job is failed and left for an operator. */
export const MAX_ATTEMPTS = 5;

/** The wait before a retry: 30 seconds, then 1, 2 and 4 minutes. */
function backoffSeconds(attempts: number) {
  return 30 * 2 ** (attempts - 1);
}

interface JobRow {
  id: string;
  school_id: string;
  operation: OutboxOperation;
  subject_id: string;
  attempts: number;
}

interface ClaimedRow extends JobRow {
  claim_token: string;
  last_error: string | null;
}

type Outcome = OutboxOutcome | "retried" | "failed" | "superseded";

/** Ids only: the row's `last_error` says why, for whoever looks into it. */
function idsOf(row: JobRow) {
  return { outboxId: row.id, schoolId: row.school_id, operation: row.operation, attempts: row.attempts };
}

/** The line to alert on: work that will not be done unless a person acts. */
function reportFailed(row: JobRow) {
  logger.error(idsOf(row), "Queued work failed and will not be retried");
}

/**
 * Takes the next job that has no attempts left and was never recorded as
 * failed. It is not attempted again: that would retry a job that crashes its
 * worker for ever. All that is left is to give it up.
 */
async function claimAbandoned(operations: string[]): Promise<ClaimedRow | undefined> {
  const { rows } = await pool.query<ClaimedRow>(`
    UPDATE outbox
    SET available_at = now() + make_interval(secs => $1),
        claim_token = gen_random_uuid()
    WHERE id = (
      SELECT id FROM outbox
      WHERE status = 'pending' AND available_at <= now() AND attempts >= $2
        AND operation = ANY($3::text[])
      ORDER BY available_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, school_id, operation, subject_id, attempts, claim_token, last_error
  `, [LEASE_SECONDS, MAX_ATTEMPTS, operations]);
  return rows[0];
}

/**
 * Takes the next due job.
 *
 * SKIP LOCKED lets several workers share the queue without taking the same
 * job. Moving `available_at` forward is the lease: a job whose worker vanished
 * becomes due again.
 *
 * One at a time, so each lease starts when its own handler does. A batch
 * claimed together would have the last of it waiting behind slow calls while
 * its lease ran out.
 *
 * Only what this worker knows how to do. While a new version is replacing an
 * old one both are running, and the old one would use up the attempts of a job
 * it has never heard of.
 */
async function claimOne(operations: string[]): Promise<ClaimedRow | undefined> {
  const { rows } = await pool.query<ClaimedRow>(`
    UPDATE outbox
    SET attempts = attempts + 1,
        available_at = now() + make_interval(secs => $1),
        claim_token = gen_random_uuid()
    WHERE id = (
      SELECT id FROM outbox
      WHERE status = 'pending' AND available_at <= now() AND attempts < $2
        AND operation = ANY($3::text[])
      ORDER BY array_position($3::text[], operation), available_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, school_id, operation, subject_id, attempts, claim_token, last_error
  `, [LEASE_SECONDS, MAX_ATTEMPTS, operations]);
  return rows[0];
}

/**
 * Every outcome is written by the attempt holding the current claim, and only
 * while the job is pending. A later claim has replaced the token of an attempt
 * that outlived its lease, so its write matches nothing.
 */
const HELD = "id = $1 AND claim_token = $2 AND status = 'pending'";

function superseded(row: ClaimedRow): "superseded" {
  logger.warn(idsOf(row), "An attempt at queued work outlived its lease");
  return "superseded";
}

async function recordSuccess(row: ClaimedRow, outcome: OutboxOutcome): Promise<Outcome> {
  const { rowCount } = await pool.query(
    `UPDATE outbox SET status = $3, completed_at = now(), last_error = NULL WHERE ${HELD}`,
    [row.id, row.claim_token, outcome],
  );
  return rowCount ? outcome : superseded(row);
}

/**
 * Fails a job for good, once what it was about has been put right.
 *
 * In that order, because nothing looks at a failed job again. Settling first
 * leaves a job that could not be settled where the next pass will find it.
 */
async function giveUp(row: ClaimedRow, message: string): Promise<Outcome> {
  // Only the attempt holding the job may settle it, and for a whole new lease.
  const { rowCount: held } = await pool.query(
    `UPDATE outbox SET available_at = now() + make_interval(secs => $3), last_error = $4 WHERE ${HELD}`,
    [row.id, row.claim_token, LEASE_SECONDS, message],
  );
  if (!held)
    return superseded(row);

  try {
    await ON_ABANDONED[row.operation]?.({ schoolId: row.school_id, subjectId: row.subject_id });
  }
  catch (err) {
    logger.error({ ...idsOf(row), error: errorLine(err) }, "Could not settle what failed work was about; trying again");
    return "retried";
  }

  const { rowCount } = await pool.query(
    `UPDATE outbox SET status = 'failed', completed_at = now() WHERE ${HELD}`,
    [row.id, row.claim_token],
  );
  if (!rowCount)
    return superseded(row);
  reportFailed(row);
  return "failed";
}

async function recordFailure(row: ClaimedRow, err: unknown): Promise<Outcome> {
  // The error's class, code and first line, never a query's parameters: a
  // guardian's phone number must not end up in this column.
  const message = errorLine(err);

  if (row.attempts >= MAX_ATTEMPTS || err instanceof PermanentFailure)
    return giveUp(row, message);

  const { rowCount } = await pool.query(
    `UPDATE outbox SET available_at = now() + make_interval(secs => $3), last_error = $4 WHERE ${HELD}`,
    [row.id, row.claim_token, backoffSeconds(row.attempts), message],
  );
  return rowCount ? "retried" : superseded(row);
}

/**
 * Works until nothing is due. `handlers` replaces the real ones, so a test can
 * make a call fail without reaching a provider, or leave one out.
 */
export async function drainOutbox(options: {
  handlers?: Partial<Record<OutboxOperation, OutboxHandler>>;
} = {}): Promise<Record<Outcome, number>> {
  const handlers = { ...HANDLERS, ...options.handlers };
  const known = Object.entries(handlers).filter(([, handler]) => handler).map(([operation]) => operation);
  const tally: Record<Outcome, number> = { done: 0, skipped: 0, retried: 0, failed: 0, superseded: 0 };

  for (let row = await claimAbandoned(known); row; row = await claimAbandoned(known))
    tally[await giveUp(row, row.last_error ?? "The worker stopped during the final attempt")] += 1;

  for (let row = await claimOne(known); row; row = await claimOne(known)) {
    let outcome: Outcome;
    try {
      const reported = await handlers[row.operation]({
        schoolId: row.school_id,
        subjectId: row.subject_id,
        finalAttempt: row.attempts >= MAX_ATTEMPTS,
      });
      outcome = await recordSuccess(row, reported);
    }
    catch (err) {
      outcome = await recordFailure(row, err);
    }
    tally[outcome] += 1;
  }

  return tally;
}
