/**
 * The text of a saved spreadsheet. Excel's plain "CSV" is Windows-1252 rather
 * than UTF-8, and read as UTF-8 it turns "Achieng’" into a broken name nobody
 * notices until it is on a report card.
 */
export function sheetText(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** The headings the import reads (POST /students/import), the five it needs first. */
export const COLUMNS = [
  "admission_number",
  "given_name",
  "family_name",
  "admitted_on",
  "grade",
  "stream",
  "boarding",
  "middle_names",
  "date_of_birth",
  "sex",
  "upi_number",
  "birth_cert_number",
  "previous_school",
  "guardian_name",
  "guardian_phone",
  "guardian_relationship",
  "guardian_email",
  "second_guardian_name",
  "second_guardian_phone",
  "second_guardian_relationship",
  "second_guardian_email",
] as const;

export const NEEDED = COLUMNS.slice(0, 5);
