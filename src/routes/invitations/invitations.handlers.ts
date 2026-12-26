import * as HttpStatusCodes from "stoker/http-status-codes";

import type { TenantRouteHandler } from "@/lib/types";

import * as invitations from "@/lib/invitations";

import type { AcceptInvitationRoute } from "./invitations.routes";

import { refuseInvitation } from "./invitations.shared";

export const acceptInvitation: TenantRouteHandler<AcceptInvitationRoute> = async (c) => {
  const { token, password } = c.req.valid("json");

  try {
    const accepted = await invitations.acceptInvitation(c.var.db, {
      schoolId: c.var.school.id,
      token,
      password,
    });
    return c.json({ schoolName: c.var.school.name, ...accepted }, HttpStatusCodes.OK);
  }
  catch (err) {
    return refuseInvitation(c, err) as never;
  }
};
