import { createTenantRouter } from "@/lib/create-app";
import { withMembership, withTenant } from "@/middlewares/tenant";

import * as handlers from "./assessment.handlers";
import * as routes from "./assessment.routes";

const router = createTenantRouter();

router.use(withTenant);
router.use(withMembership);

router
  .openapi(routes.listAssessments, handlers.listAssessments)
  .openapi(routes.createAssessment, handlers.createAssessment)
  .openapi(routes.getAssessment, handlers.getAssessment)
  .openapi(routes.updateAssessment, handlers.updateAssessment)
  .openapi(routes.saveScores, handlers.saveScores)
  .openapi(routes.publishAssessment, handlers.publishAssessment)
  .openapi(routes.unpublishAssessment, handlers.unpublishAssessment)
  .openapi(routes.voidAssessment, handlers.voidAssessment)
  .openapi(routes.restoreAssessment, handlers.restoreAssessment)
  .openapi(routes.computeResults, handlers.computeResults)
  .openapi(routes.listTermResults, handlers.listTermResults)
  // Before /report-cards/{id}, so "finalise" and "pdf" are never parsed as ids.
  .openapi(routes.finaliseReportCard, handlers.finaliseReportCard)
  .openapi(routes.getClassReportCardsPdf, handlers.getClassReportCardsPdf)
  .openapi(routes.listReportCards, handlers.listReportCards)
  .openapi(routes.getReportCard, handlers.getReportCard)
  .openapi(routes.getReportCardPdf, handlers.getReportCardPdf)
  .openapi(routes.remakeReportCard, handlers.remakeReportCard)
  .openapi(routes.updateReportCard, handlers.updateReportCard)
  .openapi(routes.releaseReportCard, handlers.releaseReportCard)
  .openapi(routes.meritList, handlers.meritList)
  // Before /transition-certificates/{id}, same reason as the report cards
  // above: a literal path segment must not be parsed as an id.
  .openapi(routes.issueCertificate, handlers.issueCertificate)
  .openapi(routes.listCertificates, handlers.listCertificates)
  .openapi(routes.getCertificate, handlers.getCertificate)
  .openapi(routes.getCertificatePdf, handlers.getCertificatePdf);

export default router;
