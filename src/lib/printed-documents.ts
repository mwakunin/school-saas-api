import type { Content } from "pdfmake/interfaces";

import { and, asc, eq, isNull } from "drizzle-orm";

import type { AppDb } from "@/db";
import type {
  reportCards,
  transitionCertificates,
} from "@/db/schema";

import {
  academicYears,
  allocations,
  invoices,
  payments,
  schools,
  students,
  terms,
} from "@/db/schema";

import type { CertificateSnapshot, LevelReduction, PerformanceLevel, ReportCardSnapshot } from "./assessment";
import type { PrintedDocument } from "./pdf";
import type { SchoolHeading } from "./printed-page";

import { balanceFor } from "./balances";
import { businessDay, printedDay, todayInBusinessZone } from "./dates";
import { kes } from "./kes";
import { boundPages, printedPage, remark, signatures, table } from "./printed-page";

/**
 * What each document says on paper.
 *
 * Report cards and certificates are drawn from their snapshot, so a reprint
 * says what the first one said (CLAUDE.md §3 rule 7). A receipt has no
 * snapshot: what it states is on the payment, which is reversed and never
 * edited. What the money went towards and what is still owed do move, so those
 * are printed with the day they were true.
 */

export const LEVELS: Record<PerformanceLevel, string> = {
  exceeding: "Exceeding expectation",
  meeting: "Meeting expectation",
  approaching: "Approaching expectation",
  below_expectation: "Below expectation",
};

/** So the paper says which rule gave its levels, whatever the rule is now. */
const LEVEL_RULES: Record<LevelReduction, string> = {
  mode_ties_low: "The level for a learning area is the one reached most often in its sub-strands. A tie takes the lower level.",
  mode_ties_high: "The level for a learning area is the one reached most often in its sub-strands. A tie takes the higher level.",
  lowest: "The level for a learning area is the lowest one reached in its sub-strands.",
};

const METHODS: Record<typeof payments.$inferSelect["method"], string> = {
  mpesa: "M-Pesa",
  bank: "Bank",
  cash: "Cash",
  cheque: "Cheque",
};

const levelRule = (rule: LevelReduction): Content => ({ text: LEVEL_RULES[rule], fontSize: 8, color: "#555555", margin: [0, 0, 0, 12] });

const NOTHING = "–";
const level = (value: PerformanceLevel | null) => (value ? LEVELS[value] : NOTHING);
const mark = (value: number | null) => (value === null ? NOTHING : String(value));

export async function reportCardDocument(db: AppDb, card: typeof reportCards.$inferSelect): Promise<PrintedDocument> {
  const snapshot = card.snapshot as ReportCardSnapshot;
  const { student, learningAreas, showsPositions } = snapshot;
  const term = await termName(db, card.termId);

  const results = learningAreas.map(area => [
    area.name,
    mark(area.meanScore),
    level(area.overallLevel),
    ...(showsPositions
      ? [area.streamPosition === null ? NOTHING : `${area.streamPosition} of ${area.outOf}`, mark(area.gradePosition)]
      : []),
  ]);
  const headings = ["Learning area", "Mean score", "Level", ...(showsPositions ? ["Position in class", "In grade"] : [])];

  const breakdown = learningAreas.filter(area => area.competencies.length > 0).map((area): Content =>
    table([area.name, "Level"], area.competencies.map(c => [[c.code, c.title].filter(Boolean).join(" "), level(c.level)])));

  return {
    fileName: `report-card-${student.admissionNumber}-${term}`,
    definition: printedPage({
      school: snapshot.school ?? await schoolHeading(db, card.schoolId),
      title: "Report card",
      subtitle: term,
      fields: [
        ["Name", student.name],
        ["Admission number", student.admissionNumber],
        ["Class", `${snapshot.class.gradeLevelName} ${snapshot.class.streamName}`],
        ["Attendance", card.attendanceTotal === null ? null : `${card.attendancePresent} of ${card.attendanceTotal} days`],
      ],
      body: [
        table(headings, results),
        ...breakdown,
        ...(learningAreas.some(area => area.overallLevel) ? [levelRule(snapshot.levelReduction)] : []),
        ...remark("Class teacher's comment", card.classTeacherComment),
        ...remark("Head teacher's comment", card.headComment),
        signatures("Class teacher", "Head teacher"),
      ],
      // The code would vouch for comments that can still change.
      verificationCode: card.releasedAt && card.verificationCode,
      invalid: card.releasedAt
        ? undefined
        : {
            stamp: "NOT RELEASED",
            reason: "The school has not released this report card yet. Its comments and attendance can still change.",
          },
    }),
  };
}

/** A class's cards in one document, in the order given. */
export async function classReportCardsDocument(db: AppDb, cards: (typeof reportCards.$inferSelect)[]): Promise<PrintedDocument> {
  const documents: PrintedDocument[] = [];
  for (const card of cards)
    documents.push(await reportCardDocument(db, card));

  const [{ class: { gradeLevelName, streamName } }] = cards.map(card => card.snapshot as ReportCardSnapshot);
  const title = `Report cards, ${gradeLevelName} ${streamName}, ${await termName(db, cards[0].termId)}`;
  return {
    fileName: title,
    definition: boundPages(title, documents.map(document => document.definition)),
  };
}

export async function certificateDocument(db: AppDb, certificate: typeof transitionCertificates.$inferSelect): Promise<PrintedDocument> {
  const snapshot = certificate.snapshot as CertificateSnapshot;
  const { student, completed, learningAreas } = snapshot;
  const next = certificate.milestone === "grade_6" ? "junior school" : "senior school";
  const term = await termName(db, certificate.termId);

  return {
    fileName: `certificate-${student.admissionNumber}-${completed.gradeLevelName}`,
    definition: printedPage({
      school: snapshot.school ?? await schoolHeading(db, certificate.schoolId),
      title: "Transition certificate",
      subtitle: term,
      fields: [
        ["Name", student.name],
        ["Admission number", student.admissionNumber],
        ["UPI number", student.upiNumber],
        ["Date of birth", student.dateOfBirth && printedDay(student.dateOfBirth)],
        ["Class", `${completed.gradeLevelName} ${completed.streamName}`],
        ["Issued", printedDay(businessDay(certificate.issuedAt))],
      ],
      body: [
        { text: `This is to certify that ${student.name} has completed ${completed.gradeLevelName} and moves on to ${next}.`, fontSize: 12, margin: [0, 0, 0, 12] },
        table(["Learning area", "Mean score", "Level"], learningAreas.map(a => [a.name, mark(a.meanScore), level(a.overallLevel)])),
        ...(learningAreas.some(area => area.overallLevel) ? [levelRule(snapshot.levelReduction)] : []),
        ...remark("Head teacher's comment", snapshot.headComment),
        signatures("Head teacher"),
      ],
      verificationCode: certificate.verificationCode,
    }),
  };
}

/**
 * Holds the payment while it reads the rest. A reversal between the two would
 * print a receipt that still stands beside a balance that no longer counts it.
 */
export async function receiptDocument(db: AppDb, { id }: { id: string }): Promise<PrintedDocument> {
  const [payment] = await db.select().from(payments).where(eq(payments.id, id)).for("share");
  const [student] = await db
    .select({ givenName: students.givenName, familyName: students.familyName, admissionNumber: students.admissionNumber })
    .from(students)
    .where(eq(students.id, payment.studentId));

  const received = businessDay(payment.receivedAt);
  const standing = payment.reversedAt ? [] : await standingOf(db, payment);

  return {
    fileName: `receipt-${student.admissionNumber}-${received}`,
    definition: printedPage({
      school: await schoolHeading(db, payment.schoolId),
      title: "Receipt",
      subtitle: printedDay(received),
      fields: [
        ["For", `${student.givenName} ${student.familyName}`],
        ["Admission number", student.admissionNumber],
        ["Amount", kes(payment.amountCents)],
        ["Paid by", METHODS[payment.method]],
        ["Reference", payment.reference],
      ],
      body: standing,
      verificationCode: payment.verificationCode,
      invalid: payment.reversedAt
        ? {
            stamp: "REVERSED",
            reason: `This payment was reversed on ${printedDay(businessDay(payment.reversedAt))} and no longer counts. ${payment.reversalReason}`,
          }
        : undefined,
    }),
  };
}

/** The terms the money went towards, and what the child's account owes today. */
async function standingOf(db: AppDb, payment: typeof payments.$inferSelect): Promise<Content[]> {
  const settled = await db
    .select({ number: terms.number, year: academicYears.year, amountCents: allocations.amountCents })
    .from(allocations)
    .innerJoin(invoices, eq(allocations.invoiceId, invoices.id))
    .innerJoin(terms, eq(invoices.termId, terms.id))
    .innerJoin(academicYears, eq(terms.academicYearId, academicYears.id))
    .where(and(eq(allocations.paymentId, payment.id), isNull(allocations.reversedAt)))
    .orderBy(asc(academicYears.year), asc(terms.number), asc(allocations.allocatedAt));

  const credit = payment.amountCents - settled.reduce((sum, a) => sum + a.amountCents, 0);
  const { balanceCents } = await balanceFor(db, payment.studentId);

  return [
    table(["Paid towards", "Amount"], [
      ...settled.map(a => [`Fees for term ${a.number}, ${a.year}`, kes(a.amountCents)]),
      ...(credit > 0 ? [["Kept on the account for later fees", kes(credit)]] : []),
    ]),
    {
      text: `${balanceCents < 0 ? "Credit" : "Balance"} on ${printedDay(todayInBusinessZone())}: ${kes(Math.abs(balanceCents))}`,
      bold: true,
      alignment: "right",
    },
  ];
}

async function termName(db: AppDb, termId: string): Promise<string> {
  const [term] = await db
    .select({ number: terms.number, year: academicYears.year })
    .from(terms)
    .innerJoin(academicYears, eq(terms.academicYearId, academicYears.id))
    .where(eq(terms.id, termId));

  return `Term ${term.number}, ${term.year}`;
}

/**
 * The school as it is now: for a receipt, and for a card or certificate frozen
 * before snapshots kept the heading.
 */
export async function schoolHeading(db: AppDb, schoolId: string): Promise<SchoolHeading> {
  const [school] = await db
    .select({ name: schools.name, county: schools.county, postalAddress: schools.postalAddress, phone: schools.phone })
    .from(schools)
    .where(eq(schools.id, schoolId));

  return school;
}
