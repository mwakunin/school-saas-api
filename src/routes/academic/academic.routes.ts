import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema, IdUUIDParamsSchema } from "stoker/openapi/schemas";

import {
  forbiddenSchema,
  notFoundSchema,
  unauthorizedSchema,
} from "@/lib/constants";
import { requireMembershipRole } from "@/middlewares/auth";

import {
  createAcademicYearSchema,
  createStreamSchema,
  createTermSchema,
  selectAcademicYearSchema,
  selectGradeLevelSchema,
  selectSchoolSchema,
  selectStreamSchema,
  selectTermSchema,
  updateAcademicYearSchema,
  updateSchoolSchema,
  updateStreamSchema,
  updateTermSchema,
} from "./academic.schemas";

/**
 * The academic spine, from inside one school.
 *
 * Every route here is mounted behind `tenantChain`, so `c.var.db` is a
 * transaction carrying `app.school_id` and the RLS policies do the scoping.
 * That is why no handler in this group writes a `where school_id = ...`
 * clause: not because it was forgotten, but because the database applies it
 * whether the handler remembers or not.
 */
const tags = ["Academic"];

/** Anyone with a role at the school may read its structure. */
const anyMember = requireMembershipRole("admin", "bursar", "teacher", "guardian");
/** Changing the shape of the school year is an administrative act. */
const adminOnly = requireMembershipRole("admin");

const errorResponses = {
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
  // One 404 covers both "no school at this address" and "no such record here".
  // Deliberately indistinguishable: a member of one school probing another's
  // ids must not be able to tell a record that exists elsewhere from one that
  // does not exist at all.
  [HttpStatusCodes.NOT_FOUND]: jsonContent(
    notFoundSchema,
    "No school at this address, or no such record in it",
  ),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Wrong role, or school suspended"),
};

export const getSchool = createRoute({
  tags,
  method: "get",
  path: "/school",
  summary: "The school this subdomain belongs to",
  middleware: [anyMember],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(selectSchoolSchema, "The current school"),
    ...errorResponses,
  },
});

export const updateSchool = createRoute({
  tags,
  method: "patch",
  path: "/school",
  summary: "Change the school's own details",
  description:
    "What documents printed from now on say about the school. Report cards and "
    + "certificates already finalised keep what they were finalised with.",
  middleware: [adminOnly],
  request: { body: jsonContentRequired(updateSchoolSchema, "The changes") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(selectSchoolSchema, "The school"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateSchoolSchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const listAcademicYears = createRoute({
  tags,
  method: "get",
  path: "/academic-years",
  summary: "Academic years",
  middleware: [anyMember],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.array(selectAcademicYearSchema),
      "Academic years, newest first",
    ),
    ...errorResponses,
  },
});

export const createAcademicYear = createRoute({
  tags,
  method: "post",
  path: "/academic-years",
  summary: "Open a new academic year",
  middleware: [adminOnly],
  request: {
    body: jsonContentRequired(createAcademicYearSchema, "The year to open"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(selectAcademicYearSchema, "The new year"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "That year already exists"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(createAcademicYearSchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const updateAcademicYear = createRoute({
  tags,
  method: "patch",
  path: "/academic-years/{id}",
  summary: "Make a year the current one",
  description:
    "A school sets the next year up while this one is still running, and moves "
    + "to it on the day. Clears the flag on the year that had it.",
  middleware: [adminOnly],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(updateAcademicYearSchema, "The change"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(selectAcademicYearSchema, "The year, now current"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("Another year was made current a moment ago"),
      "Two requests raced to make a year current",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateAcademicYearSchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const listTerms = createRoute({
  tags,
  method: "get",
  path: "/terms",
  summary: "Terms",
  description:
    "Every term the school has, oldest first. Narrow with `academicYearId` — "
    + "once a school has more than one year on file, 'term 3' no longer names "
    + "one term, and a caller matching on the number alone will pick whichever "
    + "year sorts first.",
  middleware: [anyMember],
  request: {
    query: z.object({ academicYearId: z.uuid().optional() }),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.array(selectTermSchema), "Terms in order"),
    ...errorResponses,
  },
});

export const createTerm = createRoute({
  tags,
  method: "post",
  path: "/terms",
  summary: "Add a term to a year",
  description:
    "Onboarding seeds three terms for a school's first year and none after it, "
    + "so this is how the second year onwards gets a calendar. Marking a term "
    + "current clears the flag on the others and makes its year the current "
    + "one, exactly as PATCH does.",
  middleware: [adminOnly],
  request: { body: jsonContentRequired(createTermSchema, "The term") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(selectTermSchema, "The new term"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("That term already exists"),
      "The year already has a term with this number",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(createTermSchema),
      "Validation error, or no such academic year",
    ),
    ...errorResponses,
  },
});

export const updateTerm = createRoute({
  tags,
  method: "patch",
  path: "/terms/{id}",
  summary: "Correct a term's dates, or mark it current",
  description:
    "The seeded boundaries are approximate — the Ministry publishes exact "
    + "dates each year and schools adjust them locally. Marking a term current "
    + "clears the flag on the others, so exactly one can hold it, and makes its "
    + "year the current one.",
  middleware: [adminOnly],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(updateTermSchema, "The changes"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(selectTermSchema, "The updated term"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("Another term was made current a moment ago"),
      "Two requests raced to make a term current",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateTermSchema),
      "Validation error, or dates out of order",
    ),
    ...errorResponses,
  },
});

export const listGradeLevels = createRoute({
  tags,
  method: "get",
  path: "/grade-levels",
  summary: "Grade 1-9",
  middleware: [anyMember],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.array(selectGradeLevelSchema),
      "Grade levels in teaching order",
    ),
    ...errorResponses,
  },
});

export const listStreams = createRoute({
  tags,
  method: "get",
  path: "/streams",
  summary: "Classes",
  middleware: [anyMember],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.array(selectStreamSchema),
      "Streams with their grade level",
    ),
    ...errorResponses,
  },
});

export const createStream = createRoute({
  tags,
  method: "post",
  path: "/streams",
  summary: "Create a class",
  middleware: [adminOnly],
  request: {
    body: jsonContentRequired(createStreamSchema, "The stream to create"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(selectStreamSchema, "The new stream"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "That grade already has a stream by this name for the year",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(createStreamSchema),
      "Validation error, or the grade level / year belongs to another school",
    ),
    ...errorResponses,
  },
});

export const updateStream = createRoute({
  tags,
  method: "patch",
  path: "/streams/{id}",
  summary: "Rename a class, or change its teacher",
  middleware: [adminOnly],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(updateStreamSchema, "The changes"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(selectStreamSchema, "The class"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("That grade already has a class by this name for the year"),
      "The name is taken",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateStreamSchema),
      "Validation error, or the teacher is not on the school's staff",
    ),
    ...errorResponses,
  },
});

export type GetSchoolRoute = typeof getSchool;
export type UpdateSchoolRoute = typeof updateSchool;
export type UpdateAcademicYearRoute = typeof updateAcademicYear;
export type UpdateStreamRoute = typeof updateStream;
export type ListAcademicYearsRoute = typeof listAcademicYears;
export type CreateAcademicYearRoute = typeof createAcademicYear;
export type ListTermsRoute = typeof listTerms;
export type CreateTermRoute = typeof createTerm;
export type UpdateTermRoute = typeof updateTerm;
export type ListGradeLevelsRoute = typeof listGradeLevels;
export type ListStreamsRoute = typeof listStreams;
export type CreateStreamRoute = typeof createStream;
