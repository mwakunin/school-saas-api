import { sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { outbox } from "@/db/schema";

import { noteQueued } from "./outbox-nudge";

export type OutboxOperation = (typeof outbox.$inferInsert)["operation"];

/** A row per job, and one INSERT must stay under Postgres's 65,535 parameters. */
const CHUNK = 1000;

/**
 * Queues work to be done once the current transaction commits.
 *
 * Pass the transaction that makes the change, so the two commit together: a
 * text that is on record always has a job to send it, and one that was rolled
 * back is never sent. Ids only — the worker reads everything else again.
 *
 * Dated by the clock, not by the start of the transaction, which is what the
 * column's `now()` would give. Two saves that wait for the same lock are then
 * dated in the order they happened, so the last one asked is the latest.
 */
export async function enqueue(
  tx: Pick<AppDb, "insert">,
  jobs: Array<{ schoolId: string; operation: OutboxOperation; subjectId: string }>,
): Promise<void> {
  for (let i = 0; i < jobs.length; i += CHUNK)
    await tx.insert(outbox).values(jobs.slice(i, i + CHUNK).map(job => ({ ...job, createdAt: sql`clock_timestamp()` })));
  if (jobs.length > 0)
    jobs.forEach(noteQueued);
}

/**
 * Thrown by a job's handler when trying again cannot help: a paybill
 * Safaricom does not know will not be known in thirty seconds either. The job
 * fails at once, so the person who can fix it hears now.
 */
export class PermanentFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentFailure";
  }
}
