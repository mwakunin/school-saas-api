import type { Content, ContentSection, ContextPageSize, DynamicContent } from "pdfmake/interfaces";

import { eq, sql } from "drizzle-orm";
import pdfmake from "pdfmake";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppDb } from "@/db";
import type { SeededSchool } from "@/test/helpers";

import app from "@/app";
import db, { appPool } from "@/db";
import { enrollments, payments, reportCards, transitionCertificates } from "@/db/schema";
import { runAsSchool } from "@/db/tenant-transaction";
import {
  backendPid,
  makeAllocation,
  makeInvoice,
  makePayment,
  makeSchool,
  makeStream,
  makeStudent,
  resetDb,
  signInAt,
  tenantHeaders,
  waitForBlockedBackend,
} from "@/test/helpers";

import type { CertificateSnapshot, ReportCardSnapshot } from "./assessment";
import type { PrintedDocument } from "./pdf";

import { printedDay, todayInBusinessZone } from "./dates";
import { certificateDocument, receiptDocument, reportCardDocument } from "./printed-documents";

/** Every string on the page, in order. */
function textOf(node: unknown): string[] {
  if (typeof node === "string")
    return [node];
  if (Array.isArray(node))
    return node.flatMap(textOf);
  if (node === null || typeof node !== "object")
    return [];
  const { text, stack, columns, table } = node as { text?: unknown; stack?: unknown; columns?: unknown; table?: { body: unknown } };
  return [text, stack, columns, table?.body].flatMap(textOf);
}
/** On the connection a request has, which sees one school. */
function draw<T extends { schoolId: string }>(document: (db: AppDb, row: T) => Promise<PrintedDocument>, row: T) {
  return runAsSchool(row.schoolId, tx => document(tx, row));
}
const page = ({ definition }: PrintedDocument) => textOf(definition.content);
const footer = ({ definition }: PrintedDocument) => (definition.footer as (page: number, of: number) => Content)(1, 2);
const header = ({ definition }: PrintedDocument, current: number) => textOf((definition.header as (page: number, of: number) => Content)(current, 2));

const heading = { name: "St Mary's Primary", county: "Nakuru", postalAddress: "P.O. Box 120-20100", phone: "+254712345678" };

const cardSnapshot: ReportCardSnapshot = {
  school: heading,
  student: { id: "", admissionNumber: "2026/118", name: "Wanjirũ Ng'ang'a" },
  class: { streamId: "", streamName: "Blue", gradeLevelName: "Grade 4" },
  term: { id: "", number: 1, startsOn: "2026-01-06", endsOn: "2026-04-03" },
  showsPositions: true,
  levelReduction: "mode_ties_low",
  learningAreas: [
    {
      name: "Mathematics",
      sequence: 1,
      meanScore: 72.5,
      overallLevel: "meeting",
      streamPosition: 3,
      gradePosition: 5,
      outOf: 28,
      competencies: [{ title: "Fractions", code: "1.2", level: "exceeding" }, { title: "Length", code: null, level: "below_expectation" }],
    },
    { name: "Music", sequence: 2, meanScore: null, overallLevel: null, streamPosition: null, gradePosition: null, outOf: null, competencies: [] },
  ],
  finalisedAt: "2026-04-03T09:00:00Z",
};

async function setup() {
  const school = await makeSchool({ subdomain: "alpha", name: "Renamed Academy" });
  const blue = await makeStream(school, 6, "Blue");
  const student = await makeStudent(school, "2026/118", { streamId: blue.id });
  const [placement] = await db.select().from(enrollments).where(eq(enrollments.studentId, student.id));
  return { school, student, placement };
}

async function makeCard(ctx: Awaited<ReturnType<typeof setup>>, overrides: Partial<ReportCardSnapshot> = {}, releasedAt: Date | null = new Date()) {
  const [card] = await db.insert(reportCards).values({
    schoolId: ctx.school.id,
    enrollmentId: ctx.placement.id,
    termId: ctx.school.terms[0].id,
    snapshot: { ...cardSnapshot, ...overrides },
    classTeacherComment: "A strong term.",
    attendancePresent: 58,
    attendanceTotal: 62,
    finalisedAt: new Date(),
    releasedAt,
    verificationCode: "abcdefghijklmnopqrstuvwxyzA",
  }).returning();
  return card;
}

async function makeCertificate(ctx: Awaited<ReturnType<typeof setup>>) {
  const snapshot: CertificateSnapshot = {
    school: heading,
    milestone: "grade_6",
    student: { name: "Wanjirũ Ng'ang'a", admissionNumber: "2026/118", upiNumber: null, dateOfBirth: "2014-03-05" },
    completed: { gradeLevelName: "Grade 6", streamName: "Blue", termNumber: 3 },
    levelReduction: "lowest",
    learningAreas: [{ name: "Mathematics", sequence: 1, meanScore: 61, overallLevel: "approaching" }],
    headComment: "We wish her well.",
    issuedAt: "2026-11-01T09:00:00Z",
  };
  const [certificate] = await db.insert(transitionCertificates).values({
    schoolId: ctx.school.id,
    enrollmentId: ctx.placement.id,
    termId: ctx.school.terms[2].id,
    milestone: "grade_6",
    snapshot,
    verificationCode: "zyxwvutsrqponmlkjihgfedcbaZ",
    // Already the 2nd in Kenya.
    issuedAt: new Date("2026-11-01T22:00:00Z"),
  }).returning();
  return certificate;
}

describe("printed documents", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("a report card", () => {
    it("prints what was frozen, not what the school is called today", async () => {
      const card = await makeCard(await setup());
      const doc = await draw(reportCardDocument, card);

      expect(page(doc)).toEqual([
        "St Mary's Primary",
        "P.O. Box 120-20100 · Nakuru · +254712345678",
        "Report card",
        "Term 1, 2026",
        ...["Name", "Wanjirũ Ng'ang'a", "Admission number", "2026/118", "Class", "Grade 4 Blue", "Attendance", "58 of 62 days"],
        ...["Learning area", "Mean score", "Level", "Position in class", "In grade"],
        ...["Mathematics", "72.5", "Meeting expectation", "3 of 28", "5"],
        ...["Music", "–", "–", "–", "–"],
        ...["Mathematics", "Level", "1.2 Fractions", "Exceeding expectation", "Length", "Below expectation"],
        "The level for a learning area is the one reached most often in its sub-strands. A tie takes the lower level.",
        ...["Class teacher's comment", "A strong term."],
        ...["Class teacher", "Head teacher"],
      ]);
      expect(doc.fileName).toBe("report-card-2026/118-Term 1, 2026");
    });

    it("says nothing about positions at a school that does not rank", async () => {
      const card = await makeCard(await setup(), { showsPositions: false });
      const text = page(await draw(reportCardDocument, card));
      expect(text).not.toContain("Position in class");
      expect(text).not.toContain("3 of 28");
    });

    it("carries the code that proves it, on every page", async () => {
      const card = await makeCard(await setup());
      const url = "/verify/abcdefghijklmnopqrstuvwxyzA";
      expect(footer(await draw(reportCardDocument, card))).toMatchObject({
        columns: [{ qr: expect.stringContaining(url) }, { stack: [{}, { text: expect.stringContaining(url) }] }, { text: "Page 1 of 2" }],
      });
    });

    it("says it is not released yet, and carries no code until it is", async () => {
      const doc = await draw(reportCardDocument, await makeCard(await setup(), {}, null));
      expect(doc.definition.watermark).toMatchObject({ text: "NOT RELEASED" });
      expect(page(doc)).toContain("The school has not released this report card yet. Its comments and attendance can still change.");
      expect(footer(doc)).toMatchObject({ columns: [{ text: "" }, { text: "Page 1 of 2" }] });
    });

    it("says whose it is on every page after the first", async () => {
      const doc = await draw(reportCardDocument, await makeCard(await setup()));
      expect(header(doc, 1)).toEqual([]);
      expect(header(doc, 2)).toEqual(["St Mary's Primary · Report card, Term 1, 2026 · Wanjirũ Ng'ang'a · 2026/118"]);
    });

    it("finalised before the heading was kept, prints the school as it is", async () => {
      const card = await makeCard(await setup(), { school: undefined });
      expect(page(await draw(reportCardDocument, card))[0]).toBe("Renamed Academy");
    });
  });

  it("prints a certificate from its snapshot", async () => {
    const certificate = await makeCertificate(await setup());
    const text = page(await draw(certificateDocument, certificate));

    expect(text[0]).toBe("St Mary's Primary");
    expect(text).toContain("This is to certify that Wanjirũ Ng'ang'a has completed Grade 6 and moves on to junior school.");
    expect(text).toEqual(expect.arrayContaining(["5 Mar 2014", "2 Nov 2026", "Approaching expectation", "We wish her well."]));
    expect(text).not.toContain("UPI number");
  });

  describe("a receipt", () => {
    async function paid(school: SeededSchool, student: { id: string }) {
      const invoices = [
        await makeInvoice(school, student, { termIndex: 0, totalCents: 1_000_000 }),
        await makeInvoice(school, student, { termIndex: 1, totalCents: 1_000_000 }),
      ];
      const payment = await makePayment(school, student, { amountCents: 1_500_000, receivedAt: new Date("2026-02-03T22:00:00Z") });
      return { invoices, payment };
    }

    it("shows the terms it went towards, what is left over, and the balance today", async () => {
      const { school, student } = await setup();
      const { invoices, payment } = await paid(school, student);
      await makeAllocation(school, payment, invoices[1], { amountCents: 200_000 });
      await makeAllocation(school, payment, invoices[0], { amountCents: 1_000_000 });
      await makeAllocation(school, payment, invoices[1], { amountCents: 100_000, reversedAt: new Date() });

      const doc = await draw(receiptDocument, payment);

      expect(page(doc).slice(1)).toEqual([
        "",
        "Receipt",
        // 10 pm UTC on the 3rd.
        "4 Feb 2026",
        ...["For", expect.any(String), "Admission number", "2026/118", "Amount", "KES 15,000", "Paid by", "Cash"],
        ...["Paid towards", "Amount"],
        ...["Fees for term 1, 2026", "KES 10,000"],
        ...["Fees for term 2, 2026", "KES 2,000"],
        ...["Kept on the account for later fees", "KES 3,000"],
        `Balance on ${printedDay(todayInBusinessZone())}: KES 5,000`,
      ]);
      expect(doc.definition.watermark).toBeUndefined();
    });

    it("says so when the family is in credit", async () => {
      const { school, student } = await setup();
      const payment = await makePayment(school, student, { amountCents: 100_000 });
      expect(page(await draw(receiptDocument, payment)).at(-1)).toMatch(/^Credit on .*: KES 1,000$/);
    });

    it("prints REVERSED across one that no longer counts", async () => {
      const { school, student } = await setup();
      const { payment } = await paid(school, student);
      const [reversed] = await db.update(payments)
        .set({ reversedAt: new Date("2026-02-10T09:00:00Z"), reversalReason: "Cheque bounced" })
        .where(eq(payments.id, payment.id))
        .returning();

      const doc = await draw(receiptDocument, reversed);

      expect(doc.definition.watermark).toMatchObject({ text: "REVERSED" });
      expect(page(doc)).toContain("This payment was reversed on 10 Feb 2026 and no longer counts. Cheque bounced");
      expect(page(doc)).not.toContain("Paid towards");
    });

    it("reversed while it is being made, still agrees with its own balance", async () => {
      const { school, student } = await setup();
      const { payment } = await paid(school, student);
      const bursar = await signInAt(school.id, "bursar");
      const drawn = vi.spyOn(pdfmake, "createPdf");

      let receipt!: Promise<Response>;
      let reversal!: Promise<unknown>;
      await db.transaction(async (tx) => {
        // Stops the receipt after it has read the payment and before the balance.
        await tx.execute(sql`LOCK TABLE allocations IN ACCESS EXCLUSIVE MODE`);
        const pid = await backendPid(tx);
        receipt = app.request(`/payments/${payment.id}/receipt`, { headers: tenantHeaders("alpha", bursar) }) as Promise<Response>;
        expect(await waitForBlockedBackend(pid)).toBe(true);

        reversal = db.update(payments).set({ reversedAt: new Date(), reversalReason: "Cheque bounced" }).where(eq(payments.id, payment.id)).then();
        await Promise.race([reversal, new Promise(resolve => setTimeout(resolve, 300))]);
      });
      expect((await receipt).status).toBe(200);
      await reversal;

      const text = textOf(drawn.mock.calls[0][0].content);
      expect(text).toContain("Paid towards");
      expect(text.at(-1)).toMatch(/^Balance on .*: KES 5,000$/);
    });
  });

  it("opens for the staff whose work it is, at their own school", async () => {
    const ctx = await setup();
    const elsewhere = await makeSchool({ subdomain: "beta" });
    const paths = {
      card: `/report-cards/${(await makeCard(ctx)).id}/pdf`,
      certificate: `/transition-certificates/${(await makeCertificate(ctx)).id}/pdf`,
      receipt: `/payments/${(await makePayment(ctx.school, ctx.student, { amountCents: 100_000 })).id}/receipt`,
    };
    const bursar = await signInAt(ctx.school.id, "bursar");
    const teacher = await signInAt(ctx.school.id, "teacher");
    const outsider = await signInAt(elsewhere.id, "admin");
    const open = (path: string, person = bursar, subdomain = "alpha") => app.request(path, { headers: tenantHeaders(subdomain, person) });

    for (const path of Object.values(paths)) {
      const res = await open(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-disposition")).toMatch(/^inline; filename="[a-z]+-[\w-]+\.pdf"$/i);
      expect((await res.text()).slice(0, 5)).toBe("%PDF-");
      expect((await open(path, outsider, "beta")).status, path).toBe(404);
    }
    expect((await open(paths.receipt, teacher)).status).toBe(403);
  });

  it("prints a class's report cards together, each numbered for itself", async () => {
    const ctx = await setup();
    const strands = Array.from({ length: 90 }, (_, i) => ({ title: `Strand ${i}`, code: null, level: "meeting" as const }));
    // Long enough for a second page.
    await makeCard(ctx, { learningAreas: [{ ...cardSnapshot.learningAreas[0], competencies: strands }] });
    const abel = await makeStudent(ctx.school, "2026/119", { streamId: ctx.placement.streamId, givenName: "Abel", familyName: "Abdi" });
    const [placed] = await db.select().from(enrollments).where(eq(enrollments.studentId, abel.id));
    await db.insert(reportCards).values({
      schoolId: ctx.school.id,
      enrollmentId: placed.id,
      termId: ctx.school.terms[0].id,
      snapshot: { ...cardSnapshot, student: { id: abel.id, admissionNumber: "2026/119", name: "Abel Abdi" } },
      finalisedAt: new Date(),
      verificationCode: "bbcdefghijklmnopqrstuvwxyzB",
    });

    const createPdf = pdfmake.createPdf.bind(pdfmake);
    const drawn: string[] = [];
    vi.spyOn(pdfmake, "createPdf").mockImplementation((definition) => {
      const sections = (definition.content as ContentSection[]).map(({ header, footer, ...rest }) => ({
        ...rest,
        header: (page: number, of: number, size: ContextPageSize) => {
          const part = (header as DynamicContent)(page, of, size);
          drawn.push(...textOf(part).map(text => `top of ${page}: ${text}`));
          return part;
        },
        footer: (page: number, of: number, size: ContextPageSize) => {
          const part = (footer as DynamicContent)(page, of, size);
          drawn.push(...textOf(part).filter(text => text.startsWith("Page")).map(text => `foot of ${page}: ${text}`));
          return part;
        },
      }));
      return createPdf({ ...definition, content: sections });
    });

    const teacher = await signInAt(ctx.school.id, "teacher");
    const open = (streamId: string) =>
      app.request(`/report-cards/pdf?termId=${ctx.school.terms[0].id}&streamId=${streamId}`, { headers: tenantHeaders("alpha", teacher) });
    const res = await open(ctx.placement.streamId);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("Report-cards-Grade-4-Blue-Term-1");
    expect((await res.text()).slice(0, 5)).toBe("%PDF-");

    // By family name, and the second child's pages start again from one.
    const last = drawn.slice(drawn.findLastIndex(line => line.startsWith("top of")));
    expect(last).toEqual([
      expect.stringMatching(/^top of 4: .*Wanjirũ/),
      "foot of 1: Page 1 of 1",
      "foot of 2: Page 1 of 3",
      "foot of 3: Page 2 of 3",
      "foot of 4: Page 3 of 3",
    ]);

    const green = await makeStream(ctx.school, 6, "Green");
    expect((await open(green.id)).status).toBe(404);
  });

  describe("drawing the page", () => {
    async function openReceipt() {
      const { school, student } = await setup();
      const payment = await makePayment(school, student, { amountCents: 100_000 });
      const bursar = await signInAt(school.id, "bursar");
      return app.request(`/payments/${payment.id}/receipt`, { headers: tenantHeaders("alpha", bursar) });
    }

    it("waits until the request has given its database connection back", async () => {
      const createPdf = pdfmake.createPdf.bind(pdfmake);
      const held: number[] = [];
      vi.spyOn(pdfmake, "createPdf").mockImplementation((definition) => {
        held.push(appPool.totalCount - appPool.idleCount);
        return createPdf(definition);
      });

      expect((await openReceipt()).status).toBe(200);
      expect(held).toEqual([0]);
    });

    it("answers with an error when it fails, not an empty document", async () => {
      vi.spyOn(pdfmake, "createPdf").mockImplementation(() => {
        throw new Error("no room on the page");
      });
      expect((await openReceipt()).status).toBe(500);
    });
  });
});
