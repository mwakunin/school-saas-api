import { AsyncLocalStorage } from "node:async_hooks";

import env from "@/env";

import { errorLine } from "./error-summary";
import { logger } from "./logger";

/**
 * Doing queued work at once, rather than at the next sweep.
 *
 * `enqueue` notes each job it writes. Whoever opened the transaction starts
 * the worker only once that transaction has COMMITTED, so the worker never
 * looks for a job it cannot see yet, and a job that was rolled back starts
 * nothing. Best effort: whatever this misses, the sweep picks up within a
 * minute (jobs/outbox-sweep.ts).
 */

/**
 * How many jobs this process works on at a time.
 *
 * Each waits on another company's server, so one at a time would make a batch
 * of four hundred texts as slow as the sum of them. Few enough that the
 * database pool, ten connections, is never theirs alone.
 */
const MAX_PASSES = 4;

const queuedInThisTransaction = new AsyncLocalStorage<{ jobs: number }>();

/** Called by `enqueue`: a job was written that this transaction may commit. */
export function noteQueued(): void {
  const noted = queuedInThisTransaction.getStore();
  if (noted)
    noted.jobs += 1;
}

/**
 * Runs `transaction`, then starts the worker on whatever it queued.
 *
 * Not awaited: no request waits on Safaricom or on Africa's Talking to answer.
 * `nudge` is a parameter so a test can see what would be started.
 */
export async function nudgingAfterCommit<T>(
  transaction: () => Promise<T>,
  nudge: (jobs: number) => void = nudgeOutbox,
): Promise<T> {
  const noted = { jobs: 0 };
  const result = await queuedInThisTransaction.run(noted, transaction);
  if (noted.jobs > 0)
    nudge(noted.jobs);
  return result;
}

const running = new Set<Promise<void>>();

/**
 * Starts up to one worker pass per job, within the limit. A pass goes on until
 * the queue is empty, so the ones already running take what this does not.
 *
 * Nothing in tests, where each test drains the queue when it means to.
 */
export function nudgeOutbox(jobs: number): void {
  if (env.NODE_ENV === "test")
    return;

  for (let i = Math.min(jobs, MAX_PASSES - running.size); i > 0; i -= 1) {
    // Imported here, not at the top: the worker's handlers open tenant
    // transactions, and that module imports this one.
    const pass = import("@/jobs/outbox-worker")
      .then(({ drainOutbox }) => drainOutbox())
      .then(() => {}, err => logger.warn({ error: errorLine(err) }, "Could not start on queued work; the next sweep will"))
      .finally(() => running.delete(pass));
    running.add(pass);
  }
}

/** Resolves once this process has nothing in hand, for a script about to exit. */
export async function outboxIdle(): Promise<void> {
  while (running.size > 0)
    await Promise.all(running);
}
