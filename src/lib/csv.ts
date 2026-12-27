/** One record of a sheet, and the row a spreadsheet shows it on. */
export interface CsvRecord {
  row: number;
  fields: string[];
}

export class CsvError extends Error {
  constructor(readonly row: number, message: string) {
    super(message);
    this.name = "CsvError";
  }
}

const SEPARATORS = [",", ";", "\t"];

/**
 * A sheet saved as CSV, or copied straight out of a spreadsheet.
 *
 * RFC 4180, with two allowances for what Excel really produces: a mark at the
 * start of the file, and semicolons or tabs in place of commas, whichever the
 * headings use most. Blank rows are dropped, but the others keep the number
 * they have in the sheet, so a problem names the row to correct.
 */
export function parseCsv(text: string): CsvRecord[] {
  const source = text.replace(/^\uFEFF/, "");
  const separator = separatorOf(source);

  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let state: "plain" | "quoted" | "closed" = "plain";

  const endField = () => {
    record.push(field);
    field = "";
    state = "plain";
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
  };

  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];

    if (state === "quoted") {
      if (c !== "\"") {
        field += c;
      }
      else if (source[i + 1] === "\"") {
        field += c;
        i += 1;
      }
      else {
        state = "closed";
      }
    }
    else if (c === separator) {
      endField();
    }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && source[i + 1] === "\n")
        i += 1;
      endRecord();
    }
    else if (state === "closed") {
      throw new CsvError(records.length + 1, "has text straight after a closing quote");
    }
    else if (c === "\"" && field === "") {
      state = "quoted";
    }
    else {
      field += c;
    }
  }

  if (state === "quoted")
    throw new CsvError(records.length + 1, "has an opening quote that is never closed");
  if (field !== "" || record.length > 0)
    endRecord();

  return records
    .map((fields, i) => ({ row: i + 1, fields: fields.map(f => f.trim()) }))
    .filter(r => r.fields.some(f => f !== ""));
}

function separatorOf(source: string): string {
  // From the first thing written: a sheet may start with blank rows.
  const headings = /\S.*/.exec(source)?.[0] ?? "";
  const count = (separator: string) => headings.split(separator).length;
  return SEPARATORS.reduce((best, s) => count(s) > count(best) ? s : best);
}
