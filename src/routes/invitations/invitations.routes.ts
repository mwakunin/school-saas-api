import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { rateLimits } from "@/middlewares/rate-limit";

import {
  acceptedInvitationSchema,
  acceptInvitationSchema,
  invitationRefusalSchema,
} from "./invitations.schemas";

export const acceptInvitation = createRoute({
  tags: ["Staff"],
  method: "post",
  path: "/invitations/accept",
  summary: "Accept an invitation",
  description:
    "Called with the token from the emailed link, at the school's own address. "
    + "No session: the token is the authority. Someone new sends the password "
    + "they choose; without one the answer is a 422 with the code "
    + "`password_required`. Someone who already has an account keeps their "
    + "password and gains the role. Either way they sign in next.",
  middleware: [rateLimits.invitation()],
  request: { body: jsonContentRequired(acceptInvitationSchema, "The link's token") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(acceptedInvitationSchema, "Accepted"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(z.object({ message: z.string() }), "The school is suspended"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(invitationRefusalSchema, "Not a valid link at this school, or withdrawn"),
    [HttpStatusCodes.CONFLICT]: jsonContent(invitationRefusalSchema, "Already accepted, or being set up by another request"),
    [HttpStatusCodes.GONE]: jsonContent(invitationRefusalSchema, "Run out"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      z.union([invitationRefusalSchema, createErrorSchema(acceptInvitationSchema)]),
      "A password is needed, or is too short",
    ),
  },
});

export type AcceptInvitationRoute = typeof acceptInvitation;
