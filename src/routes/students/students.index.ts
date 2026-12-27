import { createTenantRouter } from "@/lib/create-app";
import { withMembership, withTenant } from "@/middlewares/tenant";

import * as importHandlers from "./student-import.handlers";
import * as importRoutes from "./student-import.routes";
import * as handlers from "./students.handlers";
import * as routes from "./students.routes";

const router = createTenantRouter();

router.use(withTenant);
router.use(withMembership);

router
  .openapi(routes.list, handlers.list)
  .openapi(routes.roll, handlers.roll)
  .openapi(routes.create, handlers.create)
  .openapi(importRoutes.importStudents, importHandlers.importStudents)
  // Before /students/{id}, so `guardians` is never parsed as an id.
  .openapi(routes.listGuardians, handlers.listGuardians)
  .openapi(routes.createGuardian, handlers.createGuardian)
  .openapi(routes.getGuardian, handlers.getGuardian)
  .openapi(routes.updateGuardian, handlers.updateGuardian)
  .openapi(routes.linkGuardianAccount, handlers.linkGuardianAccount)
  .openapi(routes.unlinkGuardianAccount, handlers.unlinkGuardianAccount)
  .openapi(routes.getOne, handlers.getOne)
  .openapi(routes.update, handlers.update)
  .openapi(routes.exitStudent, handlers.exitStudent)
  .openapi(routes.readmit, handlers.readmit)
  .openapi(routes.enroll, handlers.enroll)
  .openapi(routes.linkGuardian, handlers.linkGuardian)
  .openapi(routes.updateGuardianLink, handlers.updateGuardianLink)
  .openapi(routes.unlinkGuardian, handlers.unlinkGuardian);

export default router;
