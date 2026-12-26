import { and, eq } from "drizzle-orm";

import { schools } from "@/db/schema";
import { runAsSchool } from "@/db/tenant-transaction";

import { MpesaError } from "./mpesa";
import { confirmationUrlFor, credentialsFor, registerC2bUrls, validationUrlFor } from "./mpesa-c2b";
import { PermanentFailure } from "./outbox";

/**
 * The outbox's `mpesa.register_urls`: points a school's paybill at us.
 *
 * Reads the settings as they are now, not as they were when it was queued, so
 * a paybill corrected in the meantime is the one that gets registered. Safe to
 * repeat: registering the same address again leaves Safaricom where it was.
 */
export async function registerSchoolUrls(job: { schoolId: string }): Promise<"done" | "skipped"> {
  const [school] = await runAsSchool(job.schoolId, tx => tx
    .select({
      name: schools.name,
      mpesaShortcode: schools.mpesaShortcode,
      mpesaCredentials: schools.mpesaCredentials,
      mpesaCallbackToken: schools.mpesaCallbackToken,
    })
    .from(schools)
    .limit(1));

  if (!school?.mpesaShortcode || !school.mpesaCredentials || !school.mpesaCallbackToken)
    return "skipped";

  try {
    await registerC2bUrls({
      shortcode: school.mpesaShortcode,
      credentials: credentialsFor(school),
      confirmationUrl: confirmationUrlFor(school.mpesaCallbackToken),
      validationUrl: validationUrlFor(school.mpesaCallbackToken),
    });
  }
  catch (err) {
    // Safaricom understood the request and said no: a wrong secret, or a
    // paybill these credentials do not own.
    if (err instanceof MpesaError && err.definitive)
      throw new PermanentFailure(err.message);
    throw err;
  }

  // Only if the settings are still the ones registered. A paybill changed
  // while Safaricom was answering has not been registered by this.
  await runAsSchool(job.schoolId, tx => tx
    .update(schools)
    .set({ mpesaUrlsRegisteredAt: new Date() })
    .where(and(
      eq(schools.mpesaShortcode, school.mpesaShortcode!),
      eq(schools.mpesaCallbackToken, school.mpesaCallbackToken!),
    )));
  return "done";
}
