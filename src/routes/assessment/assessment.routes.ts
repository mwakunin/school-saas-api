import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema, IdUUIDParamsSchema } from "stoker/openapi/schemas";

import {
  forbiddenSchema,
  notFoundSchema,
  pdfContent,
  unauthorizedSchema,
} from "@/lib/constants";
import { requireMembershipRole } from "@/middlewares/auth";

import {
  assessmentDetailSchema,
  assessmentSchema,
  computeResultsResultSchema,
  computeResultsSchema,
  createAssessmentSchema,
  finaliseReportCardSchema,
  issueCertificateSchema,
  listAssessmentsQuerySchema,
  listCertificatesQuerySchema,
  listedReportCardSchema,
  listReportCardsQuerySchema,
  meritListEntrySchema,
  meritListQuerySchema,
  printableReportCardSchema,
  reportCardSchema,
  saveScoresResultSchema,
  saveScoresSchema,
  termResultSchema,
  transitionCertificateDetailSchema,
  transitionCertificateSchema,
  updateAssessmentSchema,
  updateReportCardSchema,
} from "./assessment.schemas";

const tags = ["Assessment"];

/** Marks are a teacher's job — this is the one area where they write. */
const teaching = requireMembershipRole("admin", "teacher");
const anyStaff = requireMembershipRole("admin", "bursar", "teacher");
/** Finalising and releasing a report card is the head's act, not a teacher's. */
const adminOnly = requireMembershipRole("admin");

const errorResponses = {
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
  [HttpStatusCodes.NOT_FOUND]: jsonContent(
    notFoundSchema,
    "No school at this address, or no such record in it",
  ),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Wrong role, or school suspended"),
};

export const listAssessments = createRoute({
  tags,
  method: "get",
  path: "/assessments",
  summary: "Assessments in a term",
  middleware: [anyStaff],
  request: { query: listAssessmentsQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.array(assessmentSchema), "Assessments"),
    ...errorResponses,
  },
});

export const createAssessment = createRoute({
  tags,
  method: "post",
  path: "/assessments",
  summary: "Set an exam, project or observation",
  middleware: [teaching],
  request: { body: jsonContentRequired(createAssessmentSchema, "The assessment") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(assessmentDetailSchema, "The new assessment"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(createAssessmentSchema),
      "Validation error, or the term, area or stream belongs to another school",
    ),
    ...errorResponses,
  },
});

export const getAssessment = createRoute({
  tags,
  method: "get",
  path: "/assessments/{id}",
  summary: "One assessment with its marks",
  middleware: [anyStaff],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(assessmentDetailSchema, "The assessment"),
    ...errorResponses,
  },
});

export const updateAssessment = createRoute({
  tags,
  method: "patch",
  path: "/assessments/{id}",
  summary: "Correct how an assessment was set up",
  description:
    "Its name, kind, total, weight and day, while parents cannot see it yet. "
    + "The total cannot go below a mark already entered.",
  middleware: [teaching],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(updateAssessmentSchema, "What changes"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(assessmentDetailSchema, "The assessment"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "The assessment is published or removed; undo that before changing it",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateAssessmentSchema),
      "Validation error, or a total the marks already entered do not fit",
    ),
    ...errorResponses,
  },
});

export const saveScores = createRoute({
  tags,
  method: "put",
  path: "/assessments/{id}/scores",
  summary: "Save the marks grid",
  description:
    "The whole grid in one request, in one transaction. Thirty pupils through "
    + "thirty requests is what makes a marks screen miserable, and a "
    + "half-saved grid is worse than a failed one.\n\n"
    + "Re-submitting replaces what was there, because correcting a mistyped "
    + "mark is the normal case. An absent pupil carries no mark and no level — "
    + "an absence is not a zero, and storing it as one drags a mean down for a "
    + "paper the child never sat.\n\n"
    + "With `was` on an entry, a mark or comment that somebody else has changed since "
    + "refuses the whole grid, so that no one's work is replaced unseen.",
  middleware: [teaching],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(saveScoresSchema, "The grid"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(saveScoresResultSchema, "What was saved"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "The assessment is published or removed, or somebody else changed one of these marks",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(saveScoresSchema),
      "Validation error, or an enrolment or competency that is not this school's",
    ),
    ...errorResponses,
  },
});

export const publishAssessment = createRoute({
  tags,
  method: "post",
  path: "/assessments/{id}/publish",
  summary: "Let parents see it",
  description:
    "Until this, marks are invisible outside the staffroom. Teachers enter "
    + "over days and correct as they go; a parent watching a half-entered exam "
    + "would ring about a mark that is about to change.",
  middleware: [teaching],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(assessmentDetailSchema, "Published"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "Already published, or removed"),
    ...errorResponses,
  },
});

export const unpublishAssessment = createRoute({
  tags,
  method: "post",
  path: "/assessments/{id}/unpublish",
  summary: "Withdraw it from parents to correct a mark",
  middleware: [teaching],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(assessmentDetailSchema, "Withdrawn"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "Not published"),
    ...errorResponses,
  },
});

export const voidAssessment = createRoute({
  tags,
  method: "post",
  path: "/assessments/{id}/void",
  summary: "Remove one that was set up by mistake",
  description:
    "Takes it off the lists, and nobody can mark or publish it any more. It is "
    + "not deleted, and its marks stay with it, so `restore` puts it back. One "
    + "that is published has to be unpublished first.",
  middleware: [teaching],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(assessmentDetailSchema, "Removed"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "Published, or removed already"),
    ...errorResponses,
  },
});

export const restoreAssessment = createRoute({
  tags,
  method: "post",
  path: "/assessments/{id}/restore",
  summary: "Put back an assessment that was removed",
  middleware: [teaching],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(assessmentDetailSchema, "Back on the lists, with its marks"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "It was not removed"),
    ...errorResponses,
  },
});

// --- Results ---

export const computeResults = createRoute({
  tags,
  method: "post",
  path: "/term-results/compute",
  summary: "Work out the term's results and positions",
  description:
    "Recomputed from the marks each time rather than accumulated, so "
    + "correcting a mark moves the report that follows from it. Only published "
    + "assessments count.\n\n"
    + "Positions are ranked here, from the whole cohort at once, and then "
    + "frozen into the report card at finalisation — class rank is the most "
    + "contested number on a Kenyan report card, and one that silently moved "
    + "would be indefensible.",
  middleware: [adminOnly],
  request: { body: jsonContentRequired(computeResultsSchema, "Which term") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(computeResultsResultSchema, "What was computed"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(computeResultsSchema),
      "Validation error, or the term belongs to another school",
    ),
    ...errorResponses,
  },
});

export const listTermResults = createRoute({
  tags,
  method: "get",
  path: "/term-results",
  summary: "Computed results for a term",
  middleware: [anyStaff],
  request: {
    query: z.object({
      termId: z.uuid(),
      enrollmentId: z.uuid().optional(),
      streamId: z.uuid().optional(),
    }),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.array(termResultSchema), "Results"),
    ...errorResponses,
  },
});

// --- Report cards ---

export const finaliseReportCard = createRoute({
  tags,
  method: "post",
  path: "/report-cards/finalise",
  summary: "Freeze a report card",
  description:
    "Snapshots the computed content as it stands, so reprinting in two years "
    + "produces the same document — after a mark was corrected, after the "
    + "class was renamed, after the fee structure changed (CLAUDE.md §3 rule "
    + "7). Until it is released it can be made again; after that the database "
    + "refuses any change to it.\n\n"
    + "Positions are included only if the school publishes them.",
  middleware: [adminOnly],
  request: { body: jsonContentRequired(finaliseReportCardSchema, "Which child, which term") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(reportCardSchema, "The frozen report card"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "Already finalised"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(finaliseReportCardSchema),
      "Validation error, or nothing has been computed for this child yet",
    ),
    ...errorResponses,
  },
});

export const remakeReportCard = createRoute({
  tags,
  method: "post",
  path: "/report-cards/{id}/remake",
  summary: "Make a report card again from the results as they are now",
  description:
    "For when a mark was put right, or a name corrected, after the card was "
    + "made. The comments and attendance written on it stay. Only until it is "
    + "released: what the parents have does not change under them.",
  middleware: [adminOnly],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(reportCardSchema, "As it is now"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "Released already"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(IdUUIDParamsSchema),
      "Not an id, or nothing is computed for this child any more",
    ),
    ...errorResponses,
  },
});

export const updateReportCard = createRoute({
  tags,
  method: "patch",
  path: "/report-cards/{id}",
  summary: "Write the comments and attendance on a report card",
  description:
    "Until it is released. The results on it are frozen already and stay so; "
    + "these are what people write on it afterwards. A class teacher writes on "
    + "their own class's cards, and only an administrator writes the head's "
    + "comment.\n\n"
    + "With `was`, what somebody else has written since is not replaced.",
  middleware: [teaching],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(updateReportCardSchema, "What to change"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(reportCardSchema, "As it is now"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "Released already, or somebody else wrote there"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateReportCardSchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const releaseReportCard = createRoute({
  tags,
  method: "post",
  path: "/report-cards/{id}/release",
  summary: "Let guardians see it",
  middleware: [adminOnly],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(reportCardSchema, "Released"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "Not finalised, or already released",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(IdUUIDParamsSchema),
      "Not an id, or what is on the card has changed since it was made",
    ),
    ...errorResponses,
  },
});

export const getReportCard = createRoute({
  tags,
  method: "get",
  path: "/report-cards/{id}",
  summary: "One report card, as it was frozen",
  middleware: [anyStaff],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(printableReportCardSchema, "The report card"),
    ...errorResponses,
  },
});

export const getReportCardPdf = createRoute({
  tags,
  method: "get",
  path: "/report-cards/{id}/pdf",
  summary: "Print a report card",
  description: "From the frozen snapshot, so a reprint says what the first one said.",
  middleware: [anyStaff],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: pdfContent("The report card, with its QR"),
    ...errorResponses,
  },
});

export const getClassReportCardsPdf = createRoute({
  tags,
  method: "get",
  path: "/report-cards/pdf",
  summary: "Print a class's report cards",
  description: "Every card made for the class in one document, by family name, each on its own pages.",
  middleware: [anyStaff],
  request: { query: z.object({ termId: z.uuid(), streamId: z.uuid() }) },
  responses: {
    [HttpStatusCodes.OK]: pdfContent("The report cards, each with its QR"),
    ...errorResponses,
  },
});

export const listReportCards = createRoute({
  tags,
  method: "get",
  path: "/report-cards",
  summary: "Report cards for a term",
  middleware: [anyStaff],
  request: { query: listReportCardsQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.array(listedReportCardSchema), "Report cards"),
    ...errorResponses,
  },
});

export const meritList = createRoute({
  tags,
  method: "get",
  path: "/merit-list",
  summary: "Rank a class or a grade",
  description:
    "The cohort ordered on the mean of their learning-area means. Refused at "
    + "a school whose `showsPositions` is off — some schools have moved away "
    + "from ranking children under CBE, and producing the list anyway would "
    + "leave it one query away from a screen that decided to show it.",
  middleware: [anyStaff],
  request: { query: meritListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.array(meritListEntrySchema),
      "Ranked, best first",
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("This school does not publish positions"),
      "The school does not rank children",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(meritListQuerySchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const issueCertificate = createRoute({
  tags,
  method: "post",
  path: "/transition-certificates",
  summary: "Issue a transition certificate",
  description:
    "For the two points a CBE learner moves on: Grade 6 to junior school and "
    + "Grade 9 to senior school. The milestone is derived from the grade's "
    + "sequence, never passed in. Frozen at issue like a report card — a "
    + "certificate reprinted years later for a child applying somewhere has to "
    + "say what it said when it was issued.",
  middleware: [adminOnly],
  request: {
    body: jsonContentRequired(issueCertificateSchema, "Who, and for which term"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(
      transitionCertificateDetailSchema,
      "The certificate, with its QR",
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("Already issued"),
      "This child already has one for this milestone",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(issueCertificateSchema),
      "Not a transition year, or nothing computed to certify",
    ),
    ...errorResponses,
  },
});

export const listCertificates = createRoute({
  tags,
  method: "get",
  path: "/transition-certificates",
  summary: "Certificates issued",
  middleware: [anyStaff],
  request: { query: listCertificatesQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.array(transitionCertificateSchema),
      "Certificates, newest first",
    ),
    ...errorResponses,
  },
});

export const getCertificate = createRoute({
  tags,
  method: "get",
  path: "/transition-certificates/{id}",
  summary: "One certificate, ready to print",
  middleware: [anyStaff],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      transitionCertificateDetailSchema,
      "The frozen certificate and its QR",
    ),
    ...errorResponses,
  },
});

export const getCertificatePdf = createRoute({
  tags,
  method: "get",
  path: "/transition-certificates/{id}/pdf",
  summary: "Print a transition certificate",
  middleware: [anyStaff],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: pdfContent("The certificate, with its QR"),
    ...errorResponses,
  },
});

export type ListAssessmentsRoute = typeof listAssessments;
export type MeritListRoute = typeof meritList;
export type UpdateAssessmentRoute = typeof updateAssessment;
export type IssueCertificateRoute = typeof issueCertificate;
export type ListCertificatesRoute = typeof listCertificates;
export type GetCertificateRoute = typeof getCertificate;
export type GetCertificatePdfRoute = typeof getCertificatePdf;
export type CreateAssessmentRoute = typeof createAssessment;
export type GetAssessmentRoute = typeof getAssessment;
export type SaveScoresRoute = typeof saveScores;
export type PublishAssessmentRoute = typeof publishAssessment;
export type UnpublishAssessmentRoute = typeof unpublishAssessment;
export type VoidAssessmentRoute = typeof voidAssessment;
export type RestoreAssessmentRoute = typeof restoreAssessment;
export type ComputeResultsRoute = typeof computeResults;
export type ListTermResultsRoute = typeof listTermResults;
export type FinaliseReportCardRoute = typeof finaliseReportCard;
export type RemakeReportCardRoute = typeof remakeReportCard;
export type UpdateReportCardRoute = typeof updateReportCard;
export type ReleaseReportCardRoute = typeof releaseReportCard;
export type GetReportCardRoute = typeof getReportCard;
export type GetReportCardPdfRoute = typeof getReportCardPdf;
export type GetClassReportCardsPdfRoute = typeof getClassReportCardsPdf;
export type ListReportCardsRoute = typeof listReportCards;
