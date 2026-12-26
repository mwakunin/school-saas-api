import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema, IdUUIDParamsSchema } from "stoker/openapi/schemas";

import { forbiddenSchema, notFoundSchema, unauthorizedSchema } from "@/lib/constants";
import { requireMembershipRole } from "@/middlewares/auth";
import {
  createInvitationSchema,
  invitationRefusalSchema,
  invitationSchema,
  listInvitationsQuerySchema,
} from "@/routes/invitations/invitations.schemas";

import {
  grantStaffSchema,
  listStaffQuerySchema,
  meSchema,
  staffMemberSchema,
  updateStaffSchema,
} from "./staff.schemas";

/**
 * A school running its own access.
 *
 * The superadmin plane grants the FIRST membership, because a school that has
 * just been created has no admin to do it. Everything after that belongs here:
 * needing the platform operator to add a bursar is the kind of dependency that
 * turns a product into a service.
 */
const tags = ["Staff"];
const adminOnly = requireMembershipRole("admin");
const anyMember = requireMembershipRole("admin", "bursar", "teacher", "guardian");

const errorResponses = {
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not an admin here"),
  [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "No school at this address"),
};

export const me = createRoute({
  tags,
  method: "get",
  path: "/me",
  summary: "Who is signed in, and what they are at this school",
  description:
    "What a page needs before it can draw itself: the school's name, and which "
    + "screens this person has.",
  middleware: [anyMember],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(meSchema, "The signed-in person"),
    ...errorResponses,
  },
});

export const listStaff = createRoute({
  tags,
  method: "get",
  path: "/memberships",
  summary: "Who may act at this school",
  middleware: [adminOnly],
  request: { query: listStaffQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.array(staffMemberSchema), "Memberships"),
    ...errorResponses,
  },
});

export const grantStaff = createRoute({
  tags,
  method: "post",
  path: "/memberships",
  summary: "Give someone a role here",
  description:
    "The account must already exist; `POST /invitations` is for someone new. "
    + "Idempotent, and a person may hold several "
    + "roles at one school — a teacher who is also a parent is one login with "
    + "two memberships, which is why role lives here and not on the user.",
  middleware: [adminOnly],
  request: { body: jsonContentRequired(grantStaffSchema, "Who, and as what") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(staffMemberSchema, "The membership"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(grantStaffSchema),
      "Validation error, or nobody has signed up with that address",
    ),
    ...errorResponses,
  },
});

export const updateStaff = createRoute({
  tags,
  method: "patch",
  path: "/memberships/{id}",
  summary: "Revoke or restore access",
  description:
    "Deactivating takes effect on the next request. The last active admin "
    + "cannot be deactivated — a school that locked itself out would need the "
    + "platform operator to get back in, which is the dependency this whole "
    + "route group exists to remove.",
  middleware: [adminOnly],
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(updateStaffSchema, "The change"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(staffMemberSchema, "The membership"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("This is the school's last admin"),
      "Removing it would lock the school out",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateStaffSchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const inviteStaff = createRoute({
  tags,
  method: "post",
  path: "/invitations",
  summary: "Invite someone to join the staff",
  description:
    "Emails them a link that works for a week. They need no account first: "
    + "accepting sets one up, or adds the role to the one they have. Whether "
    + "they already have an account is not said, because it is not this "
    + "school's to know.",
  middleware: [adminOnly],
  request: { body: jsonContentRequired(createInvitationSchema, "Who, and as what") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(invitationSchema, "Invited; the email is on its way"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      invitationRefusalSchema,
      "They already have this role, or an open invitation",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(createInvitationSchema),
      "Validation error",
    ),
    ...errorResponses,
  },
});

export const listInvitations = createRoute({
  tags,
  method: "get",
  path: "/invitations",
  summary: "Invitations nobody has answered yet",
  middleware: [adminOnly],
  request: { query: listInvitationsQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.array(invitationSchema), "Newest first"),
    ...errorResponses,
  },
});

export const resendInvitation = createRoute({
  tags,
  method: "post",
  path: "/invitations/{id}/resend",
  summary: "Send an invitation again",
  description: "The same link, good for another week. Also revives one that ran out.",
  middleware: [adminOnly],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(invitationSchema, "The email is on its way"),
    [HttpStatusCodes.CONFLICT]: jsonContent(invitationRefusalSchema, "Already accepted or withdrawn"),
    ...errorResponses,
  },
});

export const revokeInvitation = createRoute({
  tags,
  method: "post",
  path: "/invitations/{id}/revoke",
  summary: "Withdraw an invitation",
  description: "Its link stops working at once. For one sent to the wrong address.",
  middleware: [adminOnly],
  request: { params: IdUUIDParamsSchema },
  responses: {
    [HttpStatusCodes.NO_CONTENT]: { description: "Withdrawn" },
    [HttpStatusCodes.CONFLICT]: jsonContent(invitationRefusalSchema, "Already accepted or withdrawn"),
    ...errorResponses,
  },
});

export type MeRoute = typeof me;
export type ListStaffRoute = typeof listStaff;
export type GrantStaffRoute = typeof grantStaff;
export type UpdateStaffRoute = typeof updateStaff;
export type InviteStaffRoute = typeof inviteStaff;
export type ListInvitationsRoute = typeof listInvitations;
export type ResendInvitationRoute = typeof resendInvitation;
export type RevokeInvitationRoute = typeof revokeInvitation;
