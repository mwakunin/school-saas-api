import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { payments, students } from "@/db/schema";

import { BUSINESS_TIME_ZONE, businessDay, printedDay } from "./dates";
import { kes } from "./kes";

/** A reference as two people would write the same one: `Slip 88-1` is `SLIP881`. */
const plainReference = (reference: string) => reference.replace(/[^A-Z0-9]/gi, "").toUpperCase();

export type Lookalike = Awaited<ReturnType<typeof lookalikesOf>>[number];

/**
 * The payments this one looks like, of those recorded already.
 *
 * A slip is recorded twice when two people work from one pile, or one person
 * comes back to it. The idempotency key does not help there, because each of
 * them means to record it. An M-Pesa payment is recorded twice when somebody
 * types its receipt in as cash and Safaricom's confirmation comes later. The
 * family is then short by money that never came, and nobody looks for it.
 *
 * The reference says it best, whoever it was recorded for and however: a bank
 * slip under a brother's name, or an M-Pesa receipt typed in as cash. One with
 * no digit in it is "cash" or "fees" and says nothing, unless it is an M-Pesa
 * receipt. Without two references to tell them apart, it is the same amount
 * for the same child on one day.
 *
 * Looking takes a lock that is held until the caller's transaction ends, so
 * that two people with the same slip do not both look before either has
 * recorded it. Whoever holds a confirmation's row takes this one after it.
 */
export async function lookalikesOf(db: AppDb, payment: {
  schoolId: string;
  studentId: string;
  method: typeof payments.$inferSelect.method;
  amountCents: number;
  reference?: string;
  receivedAt: Date;
}) {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`payments.record:${payment.schoolId}`}, 0))`);

  const typed = plainReference(payment.reference ?? "");
  const theirs = sql`upper(regexp_replace(coalesce(${payments.reference}, ''), '[^A-Za-z0-9]', '', 'g'))`;
  const tells = /\d/.test(typed);

  const alike = payment.method === "mpesa"
    // Safaricom never gives two payments one receipt, so only one typed in by
    // hand can be this one. People write more than that: `M-Pesa RKTQDM7W6S`.
    ? and(ne(payments.method, "mpesa"), sql`strpos(${theirs}, ${typed}) > 0`)
    : or(
        tells ? sql`${theirs} = ${typed}` : undefined,
        and(eq(payments.method, "mpesa"), sql`${theirs} <> ''`, sql`strpos(${typed}, ${theirs}) > 0`),
        and(
          eq(payments.studentId, payment.studentId),
          eq(payments.amountCents, payment.amountCents),
          eq(payments.method, payment.method),
          sql`(${payments.receivedAt} AT TIME ZONE ${BUSINESS_TIME_ZONE})::date = ${businessDay(payment.receivedAt)}`,
          tells ? sql`${theirs} !~ '[0-9]'` : undefined,
        ),
      );

  return db
    .select({
      id: payments.id,
      amountCents: payments.amountCents,
      reference: payments.reference,
      receivedAt: payments.receivedAt,
      givenName: students.givenName,
      familyName: students.familyName,
      admissionNumber: students.admissionNumber,
    })
    .from(payments)
    .innerJoin(students, eq(payments.studentId, students.id))
    .where(and(isNull(payments.reversedAt), alike))
    .orderBy(desc(payments.receivedAt), desc(payments.id));
}

export function looksLike(earlier: Lookalike): string {
  const reference = earlier.reference ? ` with the reference ${earlier.reference}` : "";
  return `This looks like a payment recorded already: ${kes(earlier.amountCents)}${reference}, for `
    + `${earlier.givenName} ${earlier.familyName} (${earlier.admissionNumber}) on ${printedDay(businessDay(earlier.receivedAt))}.`;
}

/**
 * The 422 that asks whether it is another payment.
 *
 * Two children can be paid for with one slip, so this is a question and not a
 * refusal. The answer names the payments it is about, and not just "yes":
 * another one like it can be recorded while somebody is reading the question,
 * and that one they have not been asked about.
 */
export function askAbout(lookalikes: Lookalike[], notTheSameAs: string[]) {
  const unseen = lookalikes.find(earlier => !notTheSameAs.includes(earlier.id));
  return unseen && {
    success: false as const,
    error: {
      issues: [{
        code: "custom" as const,
        path: ["notTheSameAs"],
        message: looksLike(unseen),
        params: { paymentIds: lookalikes.map(earlier => earlier.id) },
      }],
      name: "ZodError",
    },
  };
}
