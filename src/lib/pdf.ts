import type { Context } from "hono";
import type { TDocumentDefinitions } from "pdfmake/interfaces";

import { createRequire } from "node:module";
import pdfmake from "pdfmake";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { TenantBindings } from "./types";

/**
 * PDFs, without a browser to draw them.
 *
 * Roboto is embedded from pdfmake's own copy. The fonts every PDF reader has
 * built in cover only Western European letters, and a name like Mũthoni would
 * print with a gap in it.
 *
 * pdfmake will fetch a URL or read a file that a page names. Pages here are
 * text, tables and a QR code, so both are shut except for the four fonts: a
 * page built from what somebody typed can never become a request to an
 * internal address.
 */
const require = createRequire(import.meta.url);

const ROBOTO = {
  normal: require.resolve("pdfmake/fonts/Roboto/Roboto-Regular.ttf"),
  bold: require.resolve("pdfmake/fonts/Roboto/Roboto-Medium.ttf"),
  italics: require.resolve("pdfmake/fonts/Roboto/Roboto-Italic.ttf"),
  bolditalics: require.resolve("pdfmake/fonts/Roboto/Roboto-MediumItalic.ttf"),
};
const FONT_FILES = new Set(Object.values(ROBOTO));

pdfmake.setFonts({ Roboto: ROBOTO });
pdfmake.setUrlAccessPolicy(() => false);
pdfmake.setLocalAccessPolicy(path => FONT_FILES.has(path));

export interface PrintedDocument {
  /** Without `.pdf`. Anything a file name should not hold becomes a dash. */
  fileName: string;
  definition: TDocumentDefinitions;
}

/**
 * Answers a request with the document, to open in the browser and print.
 *
 * Only says what to draw. `withTenant` draws it once the request has given its
 * database connection back: drawing takes up to half a second and needs no
 * database, and a text saying report cards are out sends every parent here at
 * once.
 */
export function sendPdf(c: Context<TenantBindings>, document: PrintedDocument) {
  c.set("toPrint", document);
  return c.body(null, HttpStatusCodes.OK);
}

/** The finished answer to a request that called `sendPdf`. */
export async function drawPdf(c: Context<TenantBindings>, { fileName, definition }: PrintedDocument) {
  const bytes = await pdfmake.createPdf(definition).getBuffer();

  return c.body(new Uint8Array(bytes), HttpStatusCodes.OK, {
    "content-type": "application/pdf",
    "content-disposition": `inline; filename="${fileName.replace(/[^\w-]+/g, "-")}.pdf"`,
    // A child's record, often opened on an office computer several people use.
    "cache-control": "no-store",
  });
}
