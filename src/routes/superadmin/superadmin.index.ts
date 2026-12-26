import { createRouter } from "@/lib/create-app";

import * as handlers from "./superadmin.handlers";
import * as routes from "./superadmin.routes";

const router = createRouter()
  .openapi(routes.list, handlers.list)
  .openapi(routes.create, handlers.create)
  .openapi(routes.setStatus, handlers.setStatus)
  .openapi(routes.grantMembership, handlers.grantMembership)
  .openapi(routes.inviteStaff, handlers.inviteStaff)
  .openapi(routes.listInvitations, handlers.listInvitations)
  .openapi(routes.resendInvitation, handlers.resendInvitation)
  .openapi(routes.revokeInvitation, handlers.revokeInvitation);

export default router;
