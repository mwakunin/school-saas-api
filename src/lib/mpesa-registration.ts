import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";

import { schools } from "@/db/schema";
import { runAsSchool } from "@/db/tenant-transaction";

import { MpesaError } from "./mpesa";
import { confirmationUrlFor, credentialsFor, registerC2bUrls, validationUrlFor } from "./mpesa-c2b";
import { PermanentFailure } from "./outbox";

/**
 * What a registration job is about: one paybill of one school.
 *
 * Asking Safaricom to post a paybill's payments here is agreed to one number
 * at a time, so the job and its answer belong to the number, not the school. A
 * number has no row of its own, so its id is worked out from the two.
 */
export function registrationSubject(schoolId: string, shortcode: string): string {
  const hash = createHash("sha256").update(`${schoolId}/${shortcode}`).digest("hex");
  return hash.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
}

/**
 * The outbox's `mpesa.register_urls`: points a school's paybill at us.
 *
 * Reads the credentials as they are now, so a secret corrected in the meantime
 * is the one that gets used. The number is the one it was queued for: when the
 * school has moved to another since, nobody asked for that one, and there is
 * nothing to do. Safe to repeat: registering the same address again leaves
 * Safaricom where it was.
 */
export async function registerSchoolUrls(job: {
  schoolId: string;
  subjectId: string;
}): Promise<"done" | "skipped"> {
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

  if (registrationSubject(job.schoolId, school.mpesaShortcode) !== job.subjectId)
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
