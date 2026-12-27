import { and, asc, count, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppDb } from "@/db";
import type { TenantRouteHandler } from "@/lib/types";

import {
  academicYears,
  allocations,
  enrollments,
  feeItems,
  feeStructures,
  gradeLevels,
  guardians,
  invoiceLines,
  invoices,
  payments,
  streams,
  studentGuardians,
  students,
  terms,
} from "@/db/schema";
import { recordAudit } from "@/lib/audit";
import {
  balanceFor,
  balancesFor,
  invoiceBalancesFor,
  outstandingByClass,
  recomputeInvoiceTotal,
} from "@/lib/balances";
import { BUSINESS_TIME_ZONE, businessDay, printedDay } from "@/lib/dates";
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db-errors";
import { kes } from "@/lib/kes";
import { releaseReversedTransaction } from "@/lib/mpesa-matching";
import { sendPdf } from "@/lib/pdf";
import { receiptDocument } from "@/lib/printed-documents";
import { mintVerificationCode } from "@/lib/verification";

import type {
  AddItemRoute,
  AddLineRoute,
  CreateStructureRoute,
  GenerateRoute,
  GetInvoiceRoute,
  GetReceiptRoute,
  ListBalancesRoute,
  ListClassBalancesRoute,
  ListInvoiceAllocationsRoute,
  ListInvoicesRoute,
  ListPaymentsRoute,
  ListStructuresRoute,
  RecordPaymentRoute,
  RemoveItemRoute,
  ReversePaymentRoute,
  StudentAccountRoute,
  UpdateItemRoute,
  VoidInvoiceRoute,
} from "./fees.routes";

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

async function structureDetail(db: AppDb, structureId: string) {
  const [structure] = await db
    .select()
    .from(feeStructures)
    .where(eq(feeStructures.id, structureId));

  if (!structure)
    return null;

  const items = await db
    .select()
    .from(feeItems)
    .where(eq(feeItems.feeStructureId, structureId))
    .orderBy(asc(feeItems.name));

  return {
    ...structure,
    items,
    // What a bulk run would actually bill: optional items are excluded, so
    // this is the figure to compare against last term's.
    mandatoryTotalCents: items
      .filter(i => !i.isOptional)
      .reduce((sum, i) => sum + i.amountCents, 0),
  };
}

/** The parts of a fee item worth keeping once it has been changed or removed. */
type FeeItemFacts = Pick<typeof feeItems.$inferSelect, "id" | "name" | "amountCents" | "isOptional">;

/** With its id: two fees may share a name and an amount. */
function feeFacts({ id, name, amountCents, isOptional }: FeeItemFacts): FeeItemFacts {
  return { id, name, amountCents, isOptional };
}

/**
 * Records a change to what the school charges.
 *
 * Fee items really are edited and deleted (CLAUDE.md §5.7: they are templates,
 * not records), so the entry is the only thing that still says what a fee was
 * before somebody lowered it the evening before a term was billed.
 */
async function recordFeeChange(
  db: AppDb,
  by: { schoolId: string; actorId: string },
  structureId: string,
  summary: string,
  detail: Record<string, unknown>,
) {
  await recordAudit(db, {
    ...by,
    action: "fees.changed",
    entityType: "fee_structure",
    entityId: structureId,
    summary,
    detail,
  });
}

async function invoiceDetail(db: AppDb, invoiceId: string) {
  const [detail] = await invoiceDetailsFor(db, [invoiceId]);
  return detail ?? null;
}

/**
 * Full detail for a set of invoices, in a fixed number of queries.
 *
 * Four queries whether the set holds one invoice or fifty. Called per invoice
 * instead, a page of fifty cost a hundred and fifty round trips — which is
 * what `listInvoices` was doing, and for the whole term rather than the page.
 *
 * Order follows `invoiceIds`, so a caller that has already sorted and paged
 * does not have to sort again.
 */
async function invoiceDetailsFor(db: AppDb, invoiceIds: string[]) {
  if (invoiceIds.length === 0)
    return [];

  const rows = await db
    .select()
    .from(invoices)
    .where(inArray(invoices.id, invoiceIds));

  const lines = await db
    .select()
    .from(invoiceLines)
    .where(inArray(invoiceLines.invoiceId, invoiceIds));

  const balances = await invoiceBalancesFor(db, invoiceIds);

  const linesByInvoice = new Map<string, typeof lines>();
  for (const line of lines) {
    const list = linesByInvoice.get(line.invoiceId) ?? [];
    list.push(line);
    linesByInvoice.set(line.invoiceId, list);
  }

  const byId = new Map(rows.map(r => [r.id, r]));

  return invoiceIds.flatMap((id) => {
    const invoice = byId.get(id);
    if (!invoice)
      return [];

    const balance = balances.get(id)!;

    return [{
      ...invoice,
      lines: linesByInvoice.get(id) ?? [],
      paidCents: balance.paidCents,
      outstandingCents: balance.outstandingCents,
    }];
  });
}

// ---------------------------------------------------------------------------
// Fee structures
// ---------------------------------------------------------------------------

export const listStructures: TenantRouteHandler<ListStructuresRoute> = async (c) => {
  const { termId } = c.req.valid("query");
  const db = c.var.db;

  const rows = await db
    .select({ id: feeStructures.id })
    .from(feeStructures)
    .where(termId ? eq(feeStructures.termId, termId) : undefined);

  const detailed = await Promise.all(rows.map(r => structureDetail(db, r.id)));

  return c.json(detailed.filter(s => s !== null), HttpStatusCodes.OK);
};

export const createStructure: TenantRouteHandler<CreateStructureRoute> = async (c) => {
  const body = c.req.valid("json");
  const db = c.var.db;
  const schoolId = c.var.school.id;

  try {
    const id = await db.transaction(async (tx) => {
      const [structure] = await tx
        .insert(feeStructures)
        .values({
          schoolId,
          termId: body.termId,
          gradeLevelId: body.gradeLevelId,
          boardingStatus: body.boardingStatus,
        })
        .returning();

      const items = await tx.insert(feeItems).values(body.items.map(item => ({
        schoolId,
        feeStructureId: structure.id,
        name: item.name,
        amountCents: item.amountCents,
        isOptional: item.isOptional,
      }))).returning();

      await recordFeeChange(
        tx,
        { schoolId: c.var.school.id, actorId: c.var.user!.id },
        structure.id,
        `Set ${body.boardingStatus} fees of ${body.items.length} items`,
        {
          change: "created",
          termId: body.termId,
          gradeLevelId: body.gradeLevelId,
          boardingStatus: body.boardingStatus,
          items: items.map(feeFacts),
        },
      );

      return structure.id;
    });

    return c.json((await structureDetail(db, id))!, HttpStatusCodes.CREATED);
  }
  catch (err) {
    if (isUniqueViolation(err)) {
      return c.json(
        { message: "That term, grade and boarding status already has a structure" },
        HttpStatusCodes.CONFLICT,
      );
    }
    if (isForeignKeyViolation(err)) {
      return c.json(
        fieldError(["termId"], "No such term or grade level at this school"),
        HttpStatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    throw err;
  }
};

export const addItem: TenantRouteHandler<AddItemRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const db = c.var.db;

  let added: typeof feeItems.$inferSelect;
  try {
    [added] = await db.insert(feeItems).values({
      schoolId: c.var.school.id,
      feeStructureId: id,
      name: body.name,
      amountCents: body.amountCents,
      isOptional: body.isOptional,
    }).returning();
  }
  catch (err) {
    if (isForeignKeyViolation(err)) {
      return c.json(
        { message: HttpStatusPhrases.NOT_FOUND },
        HttpStatusCodes.NOT_FOUND,
      );
    }
    throw err;
  }

  await recordFeeChange(
    db,
    { schoolId: c.var.school.id, actorId: c.var.user!.id },
    id,
    `Added the fee ${body.name} at ${kes(body.amountCents)}`,
    { change: "added", after: feeFacts(added) },
  );

  return c.json((await structureDetail(db, id))!, HttpStatusCodes.CREATED);
};

export const updateItem: TenantRouteHandler<UpdateItemRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const db = c.var.db;

  // Locked, so the figure recorded as the old one is the one this replaces.
  const [before] = await db
    .select()
    .from(feeItems)
    .where(eq(feeItems.id, id))
    .for("update");

  if (!before) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  // Deliberately does not touch invoices already generated: their lines are
  // copies, so a mid-year rise leaves last term's bills as printed.
  const [after] = await db
    .update(feeItems)
    .set(body)
    .where(eq(feeItems.id, id))
    .returning();

  await recordFeeChange(
    db,
    { schoolId: c.var.school.id, actorId: c.var.user!.id },
    before.feeStructureId,
    `Changed the fee ${before.name} from ${kes(before.amountCents)} to ${kes(after.amountCents)}`,
    { change: "updated", before: feeFacts(before), after: feeFacts(after) },
  );

  return c.json((await structureDetail(db, before.feeStructureId))!, HttpStatusCodes.OK);
};

export const removeItem: TenantRouteHandler<RemoveItemRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const db = c.var.db;

  const [removed] = await db
    .delete(feeItems)
    .where(eq(feeItems.id, id))
    .returning();

  if (!removed) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  await recordFeeChange(
    db,
    { schoolId: c.var.school.id, actorId: c.var.user!.id },
    removed.feeStructureId,
    `Removed the fee ${removed.name} of ${kes(removed.amountCents)}`,
    { change: "removed", before: feeFacts(removed) },
  );

  return c.json((await structureDetail(db, removed.feeStructureId))!, HttpStatusCodes.OK);
};

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

export const generate: TenantRouteHandler<GenerateRoute> = async (c) => {
  const body = c.req.valid("json");
  const db = c.var.db;
  const schoolId = c.var.school.id;

  // Invisible under RLS if it belongs to another school, so this doubles as
  // the tenant check.
  const findTerm = db
    .select({ id: terms.id })
    .from(terms)
    .where(eq(terms.id, body.termId));

  // One run per term at a time: the second waits here, then finds the first
  // one's invoices and skips them. It does not hold up anything that only
  // points at the term.
  const [term] = body.dryRun ? await findTerm : await findTerm.for("no key update");

  if (!term) {
    return c.json(
      fieldError(["termId"], "No such term at this school"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  /*
   * Who gets billed: actively enrolled students, by their OPEN enrollment.
   *
   * The open enrollment supplies both halves of the fee key — the grade level
   * (through the stream) and the boarding status. Reading either from anywhere
   * else would bill a child who moved up in September at last year's rate.
   */
  const roll = await db
    .select({
      studentId: students.id,
      admissionNumber: students.admissionNumber,
      givenName: students.givenName,
      familyName: students.familyName,
      gradeLevelId: streams.gradeLevelId,
      boardingStatus: enrollments.boardingStatus,
    })
    .from(students)
    .leftJoin(enrollments, and(
      eq(enrollments.studentId, students.id),
      isNull(enrollments.endedOn),
    ))
    .leftJoin(streams, eq(enrollments.streamId, streams.id))
    .where(eq(students.status, "active"))
    .orderBy(asc(students.familyName), asc(students.givenName));

  // The structures for this term, keyed by what identifies one.
  const structures = await db
    .select({
      id: feeStructures.id,
      gradeLevelId: feeStructures.gradeLevelId,
      boardingStatus: feeStructures.boardingStatus,
    })
    .from(feeStructures)
    .where(eq(feeStructures.termId, body.termId));

  const structureIds = structures.map(s => s.id);

  // Only mandatory items are billed in bulk. Transport and lunch are real
  // charges but only for the families that take them, and invoicing every
  // child for a bus they do not ride costs more trust than it collects.
  const items = structureIds.length > 0
    ? await db
        .select()
        .from(feeItems)
        .where(and(
          inArray(feeItems.feeStructureId, structureIds),
          eq(feeItems.isOptional, false),
        ))
    : [];

  const itemsByStructure = new Map<string, typeof items>();
  for (const item of items) {
    const list = itemsByStructure.get(item.feeStructureId) ?? [];
    list.push(item);
    itemsByStructure.set(item.feeStructureId, list);
  }

  const structureFor = new Map(
    structures.map(s => [`${s.gradeLevelId}:${s.boardingStatus}`, s.id]),
  );

  // Already invoiced for this term. Re-running a generation must be harmless:
  // a bursar who is unsure whether it completed will press it again.
  const existing = await db
    .select({ studentId: invoices.studentId })
    .from(invoices)
    .where(eq(invoices.termId, body.termId));

  const alreadyInvoiced = new Set(existing.map(r => r.studentId));

  const unbillable: Array<{
    studentId: string;
    admissionNumber: string;
    name: string;
    reason: "no_open_enrollment" | "no_fee_structure";
  }> = [];

  const toBill: Array<{
    studentId: string;
    lines: Array<{ description: string; amountCents: number }>;
    totalCents: number;
  }> = [];

  let skippedExisting = 0;

  for (const row of roll) {
    if (alreadyInvoiced.has(row.studentId)) {
      skippedExisting += 1;
      continue;
    }

    const name = `${row.givenName} ${row.familyName}`;

    // A student with no open enrollment is in no class, so there is no fee to
    // apply. Reported rather than skipped silently: the first anyone would
    // otherwise hear of it is a parent who was never billed.
    if (!row.gradeLevelId || !row.boardingStatus) {
      unbillable.push({
        studentId: row.studentId,
        admissionNumber: row.admissionNumber,
        name,
        reason: "no_open_enrollment",
      });
      continue;
    }

    const structureId = structureFor.get(
      `${row.gradeLevelId}:${row.boardingStatus}`,
    );

    if (!structureId) {
      unbillable.push({
        studentId: row.studentId,
        admissionNumber: row.admissionNumber,
        name,
        reason: "no_fee_structure",
      });
      continue;
    }

    const structureItems = itemsByStructure.get(structureId) ?? [];
    const lines = structureItems.map(i => ({
      // COPIED, not referenced (CLAUDE.md §5.7). When the school raises
      // tuition mid-year, this invoice must keep saying what it said.
      description: i.name,
      amountCents: i.amountCents,
    }));

    toBill.push({
      studentId: row.studentId,
      lines,
      totalCents: lines.reduce((sum, l) => sum + l.amountCents, 0),
    });
  }

  const totalBilledCents = toBill.reduce((sum, i) => sum + i.totalCents, 0);

  if (body.dryRun) {
    return c.json({
      created: toBill.length,
      skippedExisting,
      totalBilledCents,
      unbillable,
    }, HttpStatusCodes.OK);
  }

  if (toBill.length > 0) {
    await db.transaction(async (tx) => {
      const created = await tx
        .insert(invoices)
        .values(toBill.map(i => ({
          schoolId,
          studentId: i.studentId,
          termId: body.termId,
          totalCents: i.totalCents,
          issuedOn: body.issuedOn,
          dueOn: body.dueOn,
        })))
        .returning({ id: invoices.id, studentId: invoices.studentId });

      const invoiceIdByStudent = new Map(created.map(r => [r.studentId, r.id]));

      const allLines = toBill.flatMap(i =>
        i.lines.map(l => ({
          schoolId,
          invoiceId: invoiceIdByStudent.get(i.studentId)!,
          description: l.description,
          amountCents: l.amountCents,
        })),
      );

      if (allLines.length > 0)
        await tx.insert(invoiceLines).values(allLines);

      // One entry for the run, not one per child: it was one decision.
      await recordAudit(tx, {
        schoolId,
        actorId: c.var.user!.id,
        action: "invoices.generated",
        entityType: "term",
        entityId: body.termId,
        summary: `Invoiced ${toBill.length} pupils for ${kes(totalBilledCents)}`,
        detail: {
          created: toBill.length,
          totalBilledCents,
          skippedExisting,
          unbillable: unbillable.length,
          issuedOn: body.issuedOn,
        },
      });
    });
  }

  return c.json({
    created: toBill.length,
    skippedExisting,
    totalBilledCents,
    unbillable,
  }, HttpStatusCodes.OK);
};

export const listInvoices: TenantRouteHandler<ListInvoicesRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  const filters = [];
  if (query.termId)
    filters.push(eq(invoices.termId, query.termId));
  if (query.studentId)
    filters.push(eq(invoices.studentId, query.studentId));
  if (!query.includeVoided)
    filters.push(isNull(invoices.voidedAt));

  const where = filters.length > 0 ? and(...filters) : undefined;

  /*
   * `outstandingOnly` is applied in SQL, before paging.
   *
   * "Outstanding" is derived rather than stored (CLAUDE.md §3 rule 4), but
   * derived does not mean it has to be computed in JavaScript. Filtering the
   * page after fetching it returned a short page beside a total counting rows
   * the filter had removed; filtering in memory before paging fixed the
   * figures but loaded every invoice in the term to do it — a few hundred
   * invoices costing several hundred queries to render fifty.
   *
   * The subquery below sums the live allocations against each invoice, so
   * Postgres does the filtering and only the page is expanded. A voided
   * invoice is excluded outright: it owes nothing by definition, so it can
   * never be outstanding.
   */
  if (query.outstandingOnly) {
    const paidPerInvoice = db
      .select({
        invoiceId: allocations.invoiceId,
        paid: sql<string>`sum(${allocations.amountCents})`.as("paid"),
      })
      .from(allocations)
      .innerJoin(payments, and(
        eq(allocations.paymentId, payments.id),
        eq(allocations.schoolId, payments.schoolId),
      ))
      .where(and(
        isNull(allocations.reversedAt),
        isNull(payments.reversedAt),
      ))
      .groupBy(allocations.invoiceId)
      .as("paid_per_invoice");

    const matching = await db
      .select({ id: invoices.id })
      .from(invoices)
      .leftJoin(paidPerInvoice, eq(paidPerInvoice.invoiceId, invoices.id))
      .where(and(
        where,
        isNull(invoices.voidedAt),
        sql`${invoices.totalCents} - coalesce(${paidPerInvoice.paid}, 0) > 0`,
      ))
      .orderBy(desc(invoices.issuedOn));

    const page = matching.slice(query.offset, query.offset + query.limit);

    return c.json({
      invoices: await invoiceDetailsFor(db, page.map(r => r.id)),
      // Counts what the filter matched, so paging terminates where the caller
      // expects rather than where the unfiltered count says.
      total: matching.length,
    }, HttpStatusCodes.OK);
  }

  const [{ total }] = await db
    .select({ total: count() })
    .from(invoices)
    .where(where);

  const page = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(where)
    .orderBy(desc(invoices.issuedOn))
    .limit(query.limit)
    .offset(query.offset);

  return c.json({
    invoices: await invoiceDetailsFor(db, page.map(r => r.id)),
    total,
  }, HttpStatusCodes.OK);
};

export const getInvoice: TenantRouteHandler<GetInvoiceRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const invoice = await invoiceDetail(c.var.db, id);

  if (!invoice) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(invoice, HttpStatusCodes.OK);
};

export const addLine: TenantRouteHandler<AddLineRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const db = c.var.db;

  // Locked, so two lines added at once each record the total they really
  // changed, and neither lands on an invoice being voided.
  const [invoice] = await db
    .select({
      voidedAt: invoices.voidedAt,
      studentId: invoices.studentId,
      totalCents: invoices.totalCents,
    })
    .from(invoices)
    .where(eq(invoices.id, id))
    .for("update");

  if (!invoice) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (invoice.voidedAt) {
    return c.json(
      { message: "This invoice is voided" },
      HttpStatusCodes.CONFLICT,
    );
  }

  await db.transaction(async (tx) => {
    await tx.insert(invoiceLines).values({
      schoolId: c.var.school.id,
      invoiceId: id,
      description: body.description,
      amountCents: body.amountCents,
    });

    // In the same transaction, so the stored total and the lines can never be
    // seen disagreeing.
    const totalAfterCents = await recomputeInvoiceTotal(tx, id);

    await recordAudit(tx, {
      schoolId: c.var.school.id,
      actorId: c.var.user!.id,
      action: "invoice.adjusted",
      entityType: "invoice",
      entityId: id,
      summary: body.amountCents < 0
        ? `Took ${kes(-body.amountCents)} off an invoice: ${body.description}`
        : `Added ${kes(body.amountCents)} to an invoice: ${body.description}`,
      detail: {
        studentId: invoice.studentId,
        description: body.description,
        amountCents: body.amountCents,
        totalBeforeCents: invoice.totalCents,
        totalAfterCents,
      },
    });
  });

  return c.json((await invoiceDetail(db, id))!, HttpStatusCodes.CREATED);
};

export const voidInvoice: TenantRouteHandler<VoidInvoiceRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { reason } = c.req.valid("json");
  const db = c.var.db;

  const [invoice] = await db
    .select({ studentId: invoices.studentId, voidedAt: invoices.voidedAt })
    .from(invoices)
    .where(eq(invoices.id, id));

  if (!invoice) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (invoice.voidedAt) {
    return c.json(
      { message: "This invoice is already voided" },
      HttpStatusCodes.CONFLICT,
    );
  }

  await db
    .update(invoices)
    // The CHECK ties these together, so they move as a pair.
    .set({ voidedAt: new Date(), voidReason: reason })
    .where(eq(invoices.id, id));

  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "invoice.voided",
    entityType: "invoice",
    entityId: id,
    summary: `Voided an invoice: ${reason}`,
    detail: { studentId: invoice.studentId, reason },
  });

  return c.json((await invoiceDetail(db, id))!, HttpStatusCodes.OK);
};

export const listInvoiceAllocations: TenantRouteHandler<ListInvoiceAllocationsRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const db = c.var.db;

  const [invoice] = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(eq(invoices.id, id));

  if (!invoice) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  /*
   * The settlement history is the pair, not the allocation alone: WHAT was
   * applied is on the allocation, but HOW the money arrived — method,
   * reference, when — lives on the payment. Reversed payments stay in the
   * list with `paymentReversedAt` set, because a history that quietly
   * forgets a reversal is a history a bursar cannot reconcile against.
   */
  const rows = await db
    .select({
      id: allocations.id,
      schoolId: allocations.schoolId,
      studentId: allocations.studentId,
      paymentId: allocations.paymentId,
      invoiceId: allocations.invoiceId,
      amountCents: allocations.amountCents,
      allocatedBy: allocations.allocatedBy,
      allocatedAt: allocations.allocatedAt,
      reversedAt: allocations.reversedAt,
      reversalReason: allocations.reversalReason,
      method: payments.method,
      reference: payments.reference,
      receivedAt: payments.receivedAt,
      paymentReversedAt: payments.reversedAt,
    })
    .from(allocations)
    .innerJoin(payments, and(
      eq(allocations.paymentId, payments.id),
      eq(allocations.schoolId, payments.schoolId),
    ))
    .where(eq(allocations.invoiceId, id))
    .orderBy(asc(allocations.allocatedAt));

  return c.json({ allocations: rows }, HttpStatusCodes.OK);
};

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

/** A reference as two people would write the same one: `Slip 88-1` is `SLIP881`. */
const plainReference = (reference: string) => reference.replace(/[^A-Z0-9]/gi, "").toUpperCase();

/**
 * The payment this one looks like, if one is recorded already.
 *
 * A slip is recorded twice when two people work from one pile, or one person
 * comes back to it. The idempotency key does not help there, because each of
 * them means to record it. The family is then short by money that never came,
 * and nobody looks for it.
 *
 * The reference says it best, whoever it was recorded for and however: a bank
 * slip under a brother's name, or an M-Pesa receipt typed in as cash. One with
 * no digit in it is "cash" or "fees" and says nothing. Without two references
 * to tell them apart, it is the same amount for the same child on one day.
 */
async function lookalike(db: AppDb, payment: { studentId: string; method: string; amountCents: number; reference?: string; receivedAt: Date }) {
  const typed = plainReference(payment.reference ?? "");
  const reference = /\d/.test(typed) ? typed : "";
  const theirs = sql`upper(regexp_replace(coalesce(${payments.reference}, ''), '[^A-Za-z0-9]', '', 'g'))`;

  const [found] = await db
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
    .where(and(
      isNull(payments.reversedAt),
      or(
        reference ? sql`${theirs} = ${reference}` : undefined,
        and(
          eq(payments.studentId, payment.studentId),
          eq(payments.amountCents, payment.amountCents),
          eq(payments.method, payment.method as typeof payments.$inferSelect.method),
          sql`(${payments.receivedAt} AT TIME ZONE ${BUSINESS_TIME_ZONE})::date = ${businessDay(payment.receivedAt)}`,
          reference ? sql`${theirs} !~ '[0-9]'` : undefined,
        ),
      ),
    ))
    .orderBy(desc(payments.receivedAt))
    .limit(1);

  return found;
}

export const recordPayment: TenantRouteHandler<RecordPaymentRoute> = async (c) => {
  const body = c.req.valid("json");
  const db = c.var.db;
  const receivedAt = body.receivedAt ? new Date(body.receivedAt) : new Date();

  // One at a time at each school, so that two people with the same slip do not
  // both look before either has recorded it.
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`payments.record:${c.var.school.id}`}, 0))`);
  const twin = await lookalike(db, { ...body, receivedAt });

  if (twin && !body.recordAnyway) {
    const day = printedDay(businessDay(twin.receivedAt));
    return c.json(
      fieldError(
        ["recordAnyway"],
        `This looks like a payment recorded already: ${kes(twin.amountCents)}${twin.reference ? ` with the reference ${twin.reference}` : ""}, for ${twin.givenName} ${twin.familyName} (${twin.admissionNumber}) on ${day}.`,
      ),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  try {
    const [created] = await db
      .insert(payments)
      .values({
        schoolId: c.var.school.id,
        studentId: body.studentId,
        method: body.method,
        amountCents: body.amountCents,
        reference: body.reference,
        recordedBy: c.var.user!.id,
        receivedAt,
        // Printed on the receipt, so a parent's copy can be checked back
        // against us — including after a reversal, which is the case a
        // family most often turns up about.
        verificationCode: mintVerificationCode(),
      })
      .returning();

    await recordAudit(c.var.db, {
      schoolId: c.var.school.id,
      actorId: c.var.user!.id,
      action: "payment.recorded",
      entityType: "payment",
      entityId: created.id,
      summary: `Recorded ${body.method} payment of ${kes(body.amountCents)}${twin ? ", though it looks like one recorded already" : ""}`,
      detail: { studentId: body.studentId, ...(twin && { looksLike: twin.id }) },
    });

    return c.json(created, HttpStatusCodes.CREATED);
  }
  catch (err) {
    if (isForeignKeyViolation(err)) {
      return c.json(
        fieldError(["studentId"], "No such student at this school"),
        HttpStatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    throw err;
  }
};

export const listPayments: TenantRouteHandler<ListPaymentsRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  const filters = [];
  if (query.studentId)
    filters.push(eq(payments.studentId, query.studentId));
  if (query.invoiceId) {
    // A payment can settle several invoices now, so "which payments touched
    // this invoice" is a live allocation, not a column on the payment.
    filters.push(inArray(
      payments.id,
      db
        .select({ id: allocations.paymentId })
        .from(allocations)
        .where(and(
          eq(allocations.invoiceId, query.invoiceId),
          isNull(allocations.reversedAt),
        )),
    ));
  }
  if (!query.includeReversed)
    filters.push(isNull(payments.reversedAt));

  const where = filters.length > 0 ? and(...filters) : undefined;

  const [{ total }] = await db
    .select({ total: count() })
    .from(payments)
    .where(where);

  const rows = await db
    .select()
    .from(payments)
    .where(where)
    .orderBy(desc(payments.receivedAt))
    .limit(query.limit)
    .offset(query.offset);

  return c.json({ payments: rows, total }, HttpStatusCodes.OK);
};

export const getReceipt: TenantRouteHandler<GetReceiptRoute> = async (c) => {
  const [payment] = await c.var.db
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.id, c.req.valid("param").id));

  if (!payment)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  return sendPdf(c, await receiptDocument(c.var.db, payment));
};

export const reversePayment: TenantRouteHandler<ReversePaymentRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { reason } = c.req.valid("json");
  const db = c.var.db;

  const [payment] = await db
    .select({ reversedAt: payments.reversedAt })
    .from(payments)
    .where(eq(payments.id, id));

  if (!payment) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (payment.reversedAt) {
    return c.json(
      { message: "This payment is already reversed" },
      HttpStatusCodes.CONFLICT,
    );
  }

  const updated = await db.transaction(async (tx) => {
    /*
     * Reversed, not deleted: "where did this KES 15,000 go" has to stay
     * answerable, and the row is the only thing that can answer it.
     *
     * `reversedAt IS NULL` is part of the predicate rather than a check before
     * it. The read above narrows the common case to a clean 409, but two
     * bursars reversing the same receipt at once would both pass it — and the
     * second would overwrite the first's reason and timestamp, losing why the
     * money was actually reversed. Letting the UPDATE match nothing is what
     * makes that a conflict instead of a silent rewrite.
     */
    const [row] = await tx
      .update(payments)
      .set({ reversedAt: new Date(), reversalReason: reason })
      .where(and(eq(payments.id, id), isNull(payments.reversedAt)))
      .returning();

    if (!row)
      return null;

    /*
     * An M-Pesa payment reversed is a confirmation back in the queue.
     *
     * This is the pair that makes a mis-allocation recoverable: the payment
     * stays on the record as reversed, and the money Safaricom really sent
     * becomes allocatable again. Without it the confirmation would read
     * `allocated` for ever while no live payment existed — money that arrived,
     * was acknowledged, and now belongs to nobody.
     *
     * Same transaction as the reversal, so the two can never disagree.
     */
    if (row.mpesaTransactionId)
      await releaseReversedTransaction(tx, row.mpesaTransactionId);

    /*
     * Inside the transaction, so the log cannot outlive a rolled-back
     * reversal or go missing from one that stood.
     *
     * This is the entry CLAUDE.md §6 names first. "Who reversed this payment,
     * and why" is the question a head gets asked when a family says the money
     * left their phone, and the answer has to be in a screen.
     */
    await recordAudit(tx, {
      schoolId: c.var.school.id,
      actorId: c.var.user!.id,
      action: "payment.reversed",
      entityType: "payment",
      entityId: row.id,
      summary: `Reversed a payment of ${kes(row.amountCents)}: ${reason}`,
      detail: {
        studentId: row.studentId,
        reason,
        mpesaTransactionId: row.mpesaTransactionId,
      },
    });

    return row;
  });

  if (!updated) {
    return c.json(
      { message: "This payment was reversed by someone else a moment ago" },
      HttpStatusCodes.CONFLICT,
    );
  }

  return c.json(updated, HttpStatusCodes.OK);
};

// ---------------------------------------------------------------------------
// Balances
// ---------------------------------------------------------------------------

export const listBalances: TenantRouteHandler<ListBalancesRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  const filters = [eq(students.status, "active")];

  if (query.streamId || query.gradeLevelId) {
    const enrollmentFilters = [isNull(enrollments.endedOn)];
    if (query.streamId)
      enrollmentFilters.push(eq(enrollments.streamId, query.streamId));
    if (query.gradeLevelId)
      enrollmentFilters.push(eq(streams.gradeLevelId, query.gradeLevelId));

    const matching = db
      .select({ id: enrollments.studentId })
      .from(enrollments)
      .innerJoin(streams, eq(enrollments.streamId, streams.id))
      .where(and(...enrollmentFilters));

    filters.push(inArray(students.id, matching));
  }

  /*
   * The whole matching roll, not one page of it.
   *
   * `totalOutstandingCents` is a school-wide figure — it is what a head looks
   * at to answer "how much are we missing". Computing it from the current page
   * made it silently mean "how much the first 100 families owe", which is a
   * smaller number that looks equally plausible and is wrong by an amount
   * nobody can see. The page is applied to the rows returned; the total is not.
   */
  const roll = await db
    .select({
      id: students.id,
      admissionNumber: students.admissionNumber,
      givenName: students.givenName,
      familyName: students.familyName,
    })
    .from(students)
    .where(and(...filters))
    .orderBy(asc(students.familyName), asc(students.givenName));

  const balances = await balancesFor(db, roll.map(s => s.id));

  const rows = roll.map((s) => {
    const balance = balances.get(s.id);
    return {
      studentId: s.id,
      admissionNumber: s.admissionNumber,
      name: `${s.givenName} ${s.familyName}`,
      billedCents: balance?.billedCents ?? 0,
      paidCents: balance?.paidCents ?? 0,
      balanceCents: balance?.balanceCents ?? 0,
    };
  });

  const matching = query.owingOnly ? rows.filter(r => r.balanceCents > 0) : rows;

  return c.json({
    balances: matching.slice(query.offset, query.offset + query.limit),
    // Only debts count — families in credit must not net off against families
    // who owe, or the number a head reads is smaller than the money actually
    // missing.
    totalOutstandingCents: rows
      .filter(r => r.balanceCents > 0)
      .reduce((sum, r) => sum + r.balanceCents, 0),
  }, HttpStatusCodes.OK);
};

export const studentAccount: TenantRouteHandler<StudentAccountRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const db = c.var.db;

  const [student] = await db
    .select({
      id: students.id,
      admissionNumber: students.admissionNumber,
      givenName: students.givenName,
      familyName: students.familyName,
      status: students.status,
      gradeLevelName: gradeLevels.name,
      streamName: streams.name,
    })
    .from(students)
    .leftJoin(enrollments, and(
      eq(enrollments.studentId, students.id),
      isNull(enrollments.endedOn),
    ))
    .leftJoin(streams, eq(enrollments.streamId, streams.id))
    .leftJoin(gradeLevels, eq(streams.gradeLevelId, gradeLevels.id))
    .where(eq(students.id, id));

  if (!student)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  const contacts = await db
    .select({
      name: guardians.name,
      relationship: studentGuardians.relationship,
      phone: guardians.phone,
    })
    .from(studentGuardians)
    .innerJoin(guardians, eq(studentGuardians.guardianId, guardians.id))
    .where(and(eq(studentGuardians.studentId, id), eq(studentGuardians.receivesInvoices, true)))
    .orderBy(desc(studentGuardians.isPrimary), asc(guardians.name));

  const received = await db
    .select()
    .from(payments)
    .where(eq(payments.studentId, id))
    .orderBy(desc(payments.receivedAt), desc(payments.id));

  const standing = await db
    .select({
      id: allocations.id,
      paymentId: allocations.paymentId,
      invoiceId: allocations.invoiceId,
      amountCents: allocations.amountCents,
    })
    .from(allocations)
    .innerJoin(payments, eq(allocations.paymentId, payments.id))
    .where(and(
      eq(allocations.studentId, id),
      // Live only while both it and its payment stand, as in lib/balances.ts.
      isNull(allocations.reversedAt),
      isNull(payments.reversedAt),
    ))
    .orderBy(asc(allocations.allocatedAt), asc(allocations.id));

  // After the allocations, so the bill behind each one has been read too.
  const billed = await db
    .select({ id: invoices.id, year: academicYears.year, termNumber: terms.number })
    .from(invoices)
    .innerJoin(terms, eq(invoices.termId, terms.id))
    .innerJoin(academicYears, eq(terms.academicYearId, academicYears.id))
    .where(eq(invoices.studentId, id))
    .orderBy(asc(academicYears.year), asc(terms.number));

  const details = await invoiceDetailsFor(db, billed.map(i => i.id));
  const termOf = new Map(billed.map(({ id: invoiceId, ...term }) => [invoiceId, term]));
  const { billedCents, paidCents, balanceCents } = await balanceFor(db, id);

  return c.json({
    student: {
      id: student.id,
      admissionNumber: student.admissionNumber,
      name: `${student.givenName} ${student.familyName}`,
      status: student.status,
      gradeLevelName: student.gradeLevelName,
      streamName: student.streamName,
    },
    contacts,
    billedCents,
    paidCents,
    balanceCents,
    invoices: details.map(invoice => ({
      id: invoice.id,
      ...termOf.get(invoice.id)!,
      issuedOn: invoice.issuedOn,
      dueOn: invoice.dueOn,
      voidedAt: invoice.voidedAt?.toISOString() ?? null,
      totalCents: invoice.totalCents,
      paidCents: invoice.paidCents,
      outstandingCents: invoice.outstandingCents,
      lines: invoice.lines.map(({ id: lineId, description, amountCents }) => ({ id: lineId, description, amountCents })),
    })),
    payments: received.map((payment) => {
      const placed = standing.filter(a => a.paymentId === payment.id);
      return {
        id: payment.id,
        method: payment.method,
        amountCents: payment.amountCents,
        reference: payment.reference,
        receivedAt: payment.receivedAt.toISOString(),
        reversedAt: payment.reversedAt?.toISOString() ?? null,
        reversalReason: payment.reversalReason,
        unallocatedCents: payment.reversedAt
          ? 0
          : payment.amountCents - placed.reduce((sum, a) => sum + a.amountCents, 0),
        allocations: placed.map(a => ({
          id: a.id,
          invoiceId: a.invoiceId,
          ...termOf.get(a.invoiceId)!,
          amountCents: a.amountCents,
        })),
      };
    }),
  }, HttpStatusCodes.OK);
};

export const listClassBalances: TenantRouteHandler<ListClassBalancesRoute> = async (c) => {
  const query = c.req.valid("query");

  const classes = await outstandingByClass(c.var.db, {
    academicYearId: query.academicYearId,
    gradeLevelId: query.gradeLevelId,
  });

  return c.json({
    classes,
    // Summed from the classes returned, so the header and the rows below it
    // can never disagree about what is being shown.
    totalOutstandingCents: classes.reduce((n, r) => n + r.outstandingCents, 0),
    totalOwingCount: classes.reduce((n, r) => n + r.owingCount, 0),
    totalStudentCount: classes.reduce((n, r) => n + r.studentCount, 0),
  }, HttpStatusCodes.OK);
};
