import { Resend } from "resend";

import env from "@/env";

/**
 * Transactional email: address verification, password resets and invitations.
 */

/** Both halves are required together, so one check covers the feature. */
export const emailEnabled = Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL);

/**
 * How long to wait for Resend.
 *
 * Its client sets no limit, and the outbox works through its jobs in turn: one
 * request that never came back would hold up everything queued behind it.
 */
const SEND_TIMEOUT_MS = 15_000;

const client = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;

export interface EmailMessage {
  to: string;
  subject: string;
  body: string;
  /**
   * The same for every attempt at one email. Resend then delivers it once,
   * though its answer to the first attempt never came.
   */
  idempotencyKey?: string;
}

/** Test seam: mail captured instead of sent when NODE_ENV=test. */
export const sentEmails: EmailMessage[] = [];

/** Its message names the kind of failure only: Resend's own can quote the address. */
export class EmailError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "EmailError";
  }
}

export async function sendEmail(input: EmailMessage): Promise<void> {
  if (env.NODE_ENV === "test") {
    sentEmails.push(input);
    return;
  }

  if (!client || !env.RESEND_FROM_EMAIL) {
    // Without a provider, a developer still needs the link inside. Production
    // cannot get here: env.ts requires RESEND_* there.
    if (env.NODE_ENV === "development") {
      console.warn(`[dev] Email to ${input.to}: ${input.subject}\n${input.body}`);
      return;
    }
    throw new EmailError("Email is not configured (RESEND_API_KEY / RESEND_FROM_EMAIL)");
  }

  const sending = client.emails.send({
    from: env.RESEND_FROM_EMAIL,
    to: input.to,
    subject: input.subject,
    text: input.body,
  }, { idempotencyKey: input.idempotencyKey });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EmailError("Resend did not answer in time")), SEND_TIMEOUT_MS);
  });

  try {
    const { error } = await Promise.race([sending, deadline]);
    if (error)
      throw new EmailError(`Resend refused the message (${error.name})`, error);
  }
  finally {
    clearTimeout(timer);
  }
}
