import { and, count, desc, eq, inArray } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppDb } from "@/db";
import type { TenantRouteHandler } from "@/lib/types";

import { auditLog, enrollments, students, user } from "@/db/schema";

import type { ListAuditRoute } from "./audit.routes";

export const listAudit: TenantRouteHandler<ListAuditRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  const filters = [];
  if (query.action)
    filters.push(eq(auditLog.action, query.action as never));
  if (query.entityType)
    filters.push(eq(auditLog.entityType, query.entityType));
  if (query.entityId)
    filters.push(eq(auditLog.entityId, query.entityId));
  if (query.actorId)
    filters.push(eq(auditLog.actorId, query.actorId));

  const where = filters.length > 0 ? and(...filters) : undefined;

  const [{ total }] = await db
    .select({ total: count() })
    .from(auditLog)
    .where(where);

  /*
   * The actor's name joined in, not just their id.
   *
   * `user` is global rather than tenant-scoped, so this join reaches outside
   * the school — which is safe because the id being resolved is one this
   * school's own log put there. A screen showing `f7bCmzho...` answers nobody's
   * question, and the whole value of this table is that a head can read it.
   */
  const entries = await db
    .select({
      id: auditLog.id,
      schoolId: auditLog.schoolId,
      actorId: auditLog.actorId,
      actorName: user.name,
      action: auditLog.action,
      entityType: auditLog.entityType,
      entityId: auditLog.entityId,
      summary: auditLog.summary,
      detail: auditLog.detail,
      at: auditLog.at,
    })
    .from(auditLog)
    .leftJoin(user, eq(auditLog.actorId, user.id))
    .where(where)
    /*
     * The id breaks a tie. Older entries carry the time their request began,
     * so all of one request's share it exactly. Ordering on `at` alone leaves
     * those rows in whatever order the plan happens to produce, and a reader
     * paging through would see some twice and miss others.
     */
    .orderBy(desc(auditLog.at), desc(auditLog.id))
    .limit(query.limit)
    .offset(query.offset);

  const pupilOf = await pupilsIn(db, entries.map(entry => entry.detail));

  return c.json(
    { entries: entries.map(entry => ({ ...entry, pupil: pupilOf(entry.detail) })), total },
    HttpStatusCodes.OK,
  );
};

/**
 * Whom each entry is about, from the ids its detail holds.
 *
 * "Reversed a payment of KES 15,000" sends a head to look the payment up.
 * The name is read now rather than written into the entry, so it is the one on
 * the register today.
 */
async function pupilsIn(db: AppDb, details: unknown[]) {
  const idsAt = (key: "studentId" | "enrollmentId") => [...new Set(details.flatMap(detail => idAt(detail, key) ?? []))];
  const pupil = {
    id: students.id,
    admissionNumber: students.admissionNumber,
    givenName: students.givenName,
    familyName: students.familyName,
  };

  const direct = await db.select(pupil).from(students).where(inArray(students.id, idsAt("studentId")));
  const enrolled = await db
    .select({ enrollmentId: enrollments.id, ...pupil })
    .from(enrollments)
    .innerJoin(students, eq(enrollments.studentId, students.id))
    .where(inArray(enrollments.id, idsAt("enrollmentId")));

  const found = new Map([
    ...direct.map(row => [row.id, row] as const),
    ...enrolled.map(row => [row.enrollmentId, row] as const),
  ].map(([id, row]) => [id, { id: row.id, name: `${row.givenName} ${row.familyName}`, admissionNumber: row.admissionNumber }]));

  return (detail: unknown) => found.get(idAt(detail, "studentId") ?? idAt(detail, "enrollmentId") ?? "") ?? null;
}

function idAt(detail: unknown, key: string): string | null {
  const value = (detail as Record<string, unknown> | null)?.[key];
  return typeof value === "string" ? value : null;
}
