import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema } from "stoker/openapi/schemas";

import {
  forbiddenSchema,
  notFoundSchema,
  unauthorizedSchema,
} from "@/lib/constants";
import { requireMembershipRole } from "@/middlewares/auth";

import { IMPORT_COLUMNS } from "./student-import";

const importSchema = z.object({
  /** The file's text, or cells copied from a spreadsheet. */
  csv: z.string().min(1).max(2_000_000),
  /** As with texts, the preview is what you get unless you ask for the rest. */
  dryRun: z.boolean().default(true),
});

const noteSchema = z.object({
  /** As the spreadsheet numbers it: the headings are row 1. */
  row: z.number().int(),
  /** Null when it is about the whole row, or the file. */
  column: z.string().nullable(),
  message: z.string(),
});

export const importStudents = createRoute({
  tags: ["Students"],
  method: "post",
  path: "/students/import",
  summary: "Admit students from a spreadsheet",
  description:
    `Takes a CSV with a heading row. Columns, in any order: ${IMPORT_COLUMNS.join(", ")}. `
    + "The first five are required. Each child is admitted into one of this "
    + "year's classes, which must exist already; `stream` may be blank where a "
    + "grade has one class. A guardian with the same name and number as one on "
    + "file, or on another row, is one person.\n\n"
    + "Shows what it would do until `dryRun` is false. Then it loads every row, "
    + "or none: any problem is a 422 naming the row and column.",
  middleware: [requireMembershipRole("admin", "bursar")],
  request: { body: jsonContentRequired(importSchema, "The sheet") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.object({
        dryRun: z.boolean(),
        students: z.number().int(),
        boarders: z.number().int(),
        guardians: z.object({ added: z.number().int(), alreadyHere: z.number().int() }),
        classes: z.array(z.object({ name: z.string(), students: z.number().int() })),
        problems: z.array(noteSchema),
        warnings: z.array(noteSchema),
      }),
      "What was loaded, or would be",
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("One of these children was admitted a moment ago. Preview the file again"),
      "The register changed during the load",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(importSchema),
      "What to correct. The path is `csv`, the row, and the column",
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Wrong role, or school suspended"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "No school at this address"),
  },
});

export type ImportStudentsRoute = typeof importStudents;
