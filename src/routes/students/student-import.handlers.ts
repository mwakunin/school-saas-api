import { sql } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { TenantRouteHandler } from "@/lib/types";

import { recordAudit } from "@/lib/audit";
import { isUniqueViolation } from "@/lib/db-errors";

import type { ImportStudentsRoute } from "./student-import.routes";

import { planImport, writeImport } from "./student-import";

export const importStudents: TenantRouteHandler<ImportStudentsRoute> = async (c) => {
  const { csv, dryRun } = c.req.valid("json");
  const db = c.var.db;
  const schoolId = c.var.school.id;

  // One load at a time in a school. Two sheets that share a parent would each
  // find nobody on file, and add them twice.
  if (!dryRun)
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`students.import:${schoolId}`}, 0))`);

  const plan = await planImport(db, schoolId, csv);
  const { report } = plan;
  if (dryRun)
    return c.json({ dryRun, ...report }, HttpStatusCodes.OK);

  if (report.problems.length > 0) {
    return c.json({
      success: false as const,
      error: {
        name: "ZodError",
        issues: report.problems.map(({ row, column, message }) => ({
          code: "custom" as const,
          path: ["csv", String(row), ...(column === null ? [] : [column])],
          message,
        })),
      },
    }, HttpStatusCodes.UNPROCESSABLE_ENTITY);
  }

  try {
    await db.transaction(tx => writeImport(tx, plan));
  }
  catch (err) {
    // Admitted at the counter since the check above.
    if (isUniqueViolation(err)) {
      return c.json(
        { message: "One of these children was admitted a moment ago. Preview the file again" },
        HttpStatusCodes.CONFLICT,
      );
    }
    throw err;
  }

  await recordAudit(db, {
    schoolId,
    actorId: c.var.user!.id,
    action: "students.imported",
    entityType: "school",
    entityId: schoolId,
    summary: `Imported ${report.students} students from a spreadsheet`,
    detail: {
      students: report.students,
      guardiansAdded: report.guardians.added,
      classes: report.classes,
      warnings: report.warnings.length,
    },
  });

  return c.json({ dryRun, ...report }, HttpStatusCodes.OK);
};
