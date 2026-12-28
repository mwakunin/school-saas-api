import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, IdUUIDParamsSchema } from "stoker/openapi/schemas";

import {
  forbiddenSchema,
  notFoundSchema,
  unauthorizedSchema,
} from "@/lib/constants";
import { requireMembershipRole } from "@/middlewares/auth";

import {
  allocationSchema,
  recordAllocationsSchema,
  reverseAllocationSchema,
} from "../fees/fees.schemas";
import {
  allocateSchema,
  configureMpesaSchema,
  listTransactionsQuerySchema,
  mpesaSettingsSchema,
  rejectSchema,
  runMatcherResultSchema,
  runMatcherSchema,
  transactionDetailSchema,
  transactionSchema,
} from "./reconciliation.schemas";

const tags = ["Reconciliation"];

/** Money, so the same audience as fees: bursar and admin, never a teacher. */
const money = requireMembershipRole("admin", "bursar");
/** Corrections of record — reversing an allocation — sit with fees' own. */
const seniorMoney = requireMembershipRole("admin", "bursar");
/** Handling a school's Safaricom credentials is an administrative act. */
const adminOnly = requireMembershipRole("admin");

const errorResponses = {
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
  [HttpStatusCodes.NOT_FOUND]: jsonContent(
    notFoundSchema,
    "No school at this address, or no such record in it",
  ),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Wrong role, or school suspended"),
};

export const listTransactions = createRoute({
  tags,
  method: "get",
  path: "/mpesa/transactions",
  summary: "The reconciliation queue",
  description:
    "Unmatched payments first — parents type the reference wrong constantly, "
    + "and this is the screen where that gets resolved. Each row carries the "
    + "students whose admission number resembles what was typed, as "
    + "suggestions rather than decisions.",
  middleware: [money],
  request: { query: listTransactionsQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.object({
        transactions: z.array(transactionSchema),
        total: z.number().int(),
        /** How much money is sitting unallocated, across the whole school. */
        unmatchedCount: z.number().int(),
        unmatchedCents: z.number().int(),
      }),
      "The queue",
    ),
    ...errorResponses,
  },
});

export const getTransaction = createRoute({
  tags,
  method: "get",
  path: "/mpesa/transactions/{id}",
  summary: "One confirmation, including Safaricom's raw envelope",
  middleware: [money],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(transactionDetailSchema, "The confirmation"),
    ...errorResponses,
  },
});

export const allocate = createRoute({
  tags,
  method: "post",
  path: "/mpesa/transactions/{id}/allocate",
  summary: "Match a payment to a child",
  description:
    "Creates the ledger entry and marks the confirmation allocated, in one "
    + "transaction. The raw confirmation is not altered — reversing the "
    + "payment later returns it to the queue, which is what makes a wrong "
    + "allocation recoverable.\n\n"
    + "When the receipt was already typed in by hand, the answer is 422 on "
    + "`notTheSameAs`, as for `POST /payments`. If it is the same money, set "
    + "this confirmation aside or reverse the other payment first.",
  middleware: [money],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(allocateSchema, "Which child"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(transactionDetailSchema, "The allocated confirmation"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "Already allocated, or rejected",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(allocateSchema),
      "Validation error, the student belongs to another school, or it looks like a payment recorded already",
    ),
    ...errorResponses,
  },
});

export const recordAllocations = createRoute({
  tags,
  method: "post",
  path: "/payments/{id}/allocations",
  summary: "Apply a payment to one or more invoices",
  description:
    "The second act after recording: naming which term(s) the money settles. "
    + "A payment may be split across several invoices, but it can never "
    + "over-spend itself, and an invoice cannot be settled beyond its total — "
    + "both enforced inside the caller's transaction, so the request applies "
    + "whole or not at all. What remains unallocated stays a credit on the "
    + "student's account.",
  middleware: [money],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(recordAllocationsSchema, "The invoices and amounts"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(
      z.object({ allocations: z.array(allocationSchema) }),
      "What was allocated, in the order requested",
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "The payment was reversed, or vanished, before the money could be applied",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(recordAllocationsSchema),
      "The allocation exceeds the payment or an invoice, or names another "
      + "child's invoice, or a voided one",
    ),
    ...errorResponses,
  },
});

export const reverseAllocation = createRoute({
  tags,
  method: "post",
  path: "/allocations/{id}/reverse",
  summary: "Un-apply one allocation",
  description:
    "The money returns to the payment's unallocated balance, ready to be "
    + "allocated elsewhere — the payment itself is untouched. Nothing is "
    + "deleted: the reversal carries its reason, so the correction is on the "
    + "record too.",
  middleware: [seniorMoney],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(reverseAllocationSchema, "Why"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(allocationSchema, "The reversed allocation"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "Already reversed"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(reverseAllocationSchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const reject = createRoute({
  tags,
  method: "post",
  path: "/mpesa/transactions/{id}/reject",
  summary: "Set a confirmation aside",
  description:
    "For a payment that is not school fees, or a duplicate Safaricom sent "
    + "twice under different receipts. Nothing is deleted — the row stays, so "
    + "a payment set aside by mistake can be explained and re-queued.",
  middleware: [money],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(rejectSchema, "Why"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(transactionDetailSchema, "The rejected confirmation"),
    [HttpStatusCodes.CONFLICT]: jsonContent(notFoundSchema, "Already allocated"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(rejectSchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const requeue = createRoute({
  tags,
  method: "post",
  path: "/mpesa/transactions/{id}/requeue",
  summary: "Return a rejected confirmation to the queue",
  middleware: [money],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(transactionDetailSchema, "Back in the queue"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "Only a rejected confirmation can be re-queued",
    ),
    ...errorResponses,
  },
});

export const runMatcher = createRoute({
  tags,
  method: "post",
  path: "/mpesa/transactions/match",
  summary: "Re-run automatic matching over the queue",
  description:
    "Worth running after the register changes: a child admitted late, or an "
    + "admission number corrected, turns yesterday's unmatched payments into "
    + "today's matches without anyone re-keying them. Only allocates what is "
    + "unambiguous, and leaves for a person a payment somebody reversed, or "
    + "one that was already recorded by hand.\n\n"
    + "Sweeps a bounded batch and returns a cursor. Pass it back as `after` to "
    + "continue — a queue deeper than one batch needs more than one call, and "
    + "the cursor is what stops each call re-examining the same unmatchable "
    + "rows at the front of it.",
  middleware: [money],
  request: {
    body: jsonContentRequired(runMatcherSchema, "Where to resume from"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(runMatcherResultSchema, "What it matched"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(runMatcherSchema),
      "Validation error, or an unreadable cursor",
    ),
    ...errorResponses,
  },
});

// --- Settings ---

export const getMpesaSettings = createRoute({
  tags,
  method: "get",
  path: "/mpesa/settings",
  summary: "This school's M-Pesa configuration",
  description:
    "Returns the URLs to register with Safaricom. Credentials are never "
    + "returned — only whether they are set.",
  middleware: [adminOnly],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(mpesaSettingsSchema, "The configuration"),
    ...errorResponses,
  },
});

export const configureMpesa = createRoute({
  tags,
  method: "put",
  path: "/mpesa/settings",
  summary: "Set this school's paybill and Daraja credentials",
  description:
    "The school's own shortcode — money never routes through ours. "
    + "Credentials are encrypted at rest and cannot be read back. With "
    + "`registerUrls`, Safaricom is asked to send payments here once the "
    + "settings are saved; `urlRegistration` on `GET /mpesa/settings` says "
    + "what it answered.",
  middleware: [adminOnly],
  request: {
    body: jsonContentRequired(configureMpesaSchema, "Paybill and credentials"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(mpesaSettingsSchema, "The stored configuration"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(configureMpesaSchema),
      "Validation error, or encryption is not configured",
    ),
    ...errorResponses,
  },
});

export type ListTransactionsRoute = typeof listTransactions;
export type GetTransactionRoute = typeof getTransaction;
export type AllocateRoute = typeof allocate;
export type RecordAllocationsRoute = typeof recordAllocations;
export type ReverseAllocationRoute = typeof reverseAllocation;
export type RejectRoute = typeof reject;
export type RequeueRoute = typeof requeue;
export type RunMatcherRoute = typeof runMatcher;
export type GetMpesaSettingsRoute = typeof getMpesaSettings;
export type ConfigureMpesaRoute = typeof configureMpesa;
