import { createTenantRouter } from "@/lib/create-app";
import { withTenant } from "@/middlewares/tenant";

import * as handlers from "./invitations.handlers";
import * as routes from "./invitations.routes";

/**
 * Accepting an invitation: a school, but nobody signed in yet.
 *
 * Kept apart from the routes that send them (routes/staff), whose router asks
 * for a session on every path. The middleware names its one path so that it
 * runs for nothing else.
 */
const router = createTenantRouter();

router.use("/invitations/accept", withTenant);
router.openapi(routes.acceptInvitation, handlers.acceptInvitation);

export default router;
