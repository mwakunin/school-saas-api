import { and, eq } from "drizzle-orm";

import { smsMessages } from "@/db/schema";
import { runAsSchool } from "@/db/tenant-transaction";

import { errorLine } from "./error-summary";
import { logger } from "./logger";
import { PermanentFailure } from "./outbox";
import { sendSms, SmsError } from "./sms";

/**
 * Sends the texts that `routes/messaging` queued.
 *
 * Built around one fact: a text cannot be taken back, and the provider will
 * not say whether it already has one. So a message is marked `sending`, and
 * that is committed, before it is offered. Whatever happens next, the row says
 * whether it might have gone — and one that might have is never sent again.
 */

type Settled = Partial<typeof smsMessages.$inferInsert> & {
  status: "queued" | "sent" | "rejected" | "failed" | "unknown";
};

const INTERRUPTED = "Sending was interrupted. The text may have been sent.";

/** Records what became of a message, if this attempt is still the one sending it. */
async function settle(job: { schoolId: string; subjectId: string }, outcome: Settled) {
  await runAsSchool(job.schoolId, tx => tx
    .update(smsMessages)
    .set(outcome)
    .where(and(eq(smsMessages.id, job.subjectId), eq(smsMessages.status, "sending"))));
}

/** Marks the message `sending` and returns it, or nothing if it must not be sent. */
async function offer(job: { schoolId: string; subjectId: string }) {
  return runAsSchool(job.schoolId, async (tx) => {
    const [message] = await tx
      .select({ to: smsMessages.toPhone, body: smsMessages.body, status: smsMessages.status })
      .from(smsMessages)
      .where(eq(smsMessages.id, job.subjectId))
      .for("update");

    // An earlier attempt offered it and never recorded an answer.
    if (message?.status === "sending") {
      await tx
        .update(smsMessages)
        .set({ status: "unknown", statusReason: INTERRUPTED })
        .where(eq(smsMessages.id, job.subjectId));
      return undefined;
    }

    if (message?.status !== "queued")
      return undefined;

    await tx
      .update(smsMessages)
      .set({ status: "sending" })
      .where(eq(smsMessages.id, job.subjectId));
    return message;
  });
}

/** The outbox's `sms.send`: one message, offered at most once at a time. */
export async function sendQueuedSms(job: {
  schoolId: string;
  subjectId: string;
  finalAttempt: boolean;
}): Promise<"done" | "skipped"> {
  const message = await offer(job);
  if (!message)
    return "skipped";

  let result;
  try {
    result = await sendSms({ to: message.to, body: message.body });
  }
  catch (err) {
    const outcome = err instanceof SmsError ? err.outcome : "unknown";
    const statusReason = err instanceof Error ? err.message : "Send failed";

    if (outcome === "unknown") {
      logger.warn({ schoolId: job.schoolId, smsMessageId: job.subjectId, error: errorLine(err) }, "Cannot tell whether a text was sent");
      await settle(job, { status: "unknown", statusReason });
      return "done";
    }

    // It did not go. Put back for the next attempt, unless there is none.
    const givingUp = outcome === "refused" || job.finalAttempt;
    await settle(job, { status: givingUp ? "failed" : "queued", statusReason });
    throw outcome === "refused" ? new PermanentFailure(statusReason) : err;
  }

  await settle(job, {
    status: result.accepted ? "sent" : "rejected",
    statusReason: result.reason,
    providerMessageId: result.providerMessageId,
    // The provider's figure, not our estimate. `segments` is what the bursar
    // was warned of; this is what the school will be billed.
    costCents: result.costCents,
    sentAt: result.accepted ? new Date() : null,
  });
  return "done";
}

/** Nothing will try this again, so whatever the last attempt left is settled now. */
export async function settleAbandonedSms(job: { schoolId: string; subjectId: string }) {
  await settle(job, { status: "unknown", statusReason: INTERRUPTED });
  await runAsSchool(job.schoolId, tx => tx
    .update(smsMessages)
    .set({ status: "failed" })
    .where(and(eq(smsMessages.id, job.subjectId), eq(smsMessages.status, "queued"))));
}
