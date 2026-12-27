import type { Column, Content, ContentSection, ContextPageSize, TableCell, TDocumentDefinitions } from "pdfmake/interfaces";

import { verificationUrlFor } from "./verification";

/** The school at the top of the page. */
export interface SchoolHeading {
  name: string;
  county: string | null;
  postalAddress: string | null;
  phone: string | null;
}

export interface PrintedPage {
  school: SchoolHeading;
  title: string;
  /** Opposite the title: the term, or the day. */
  subtitle: string;
  /**
   * Who and what it is about, starting with the child's name and admission
   * number. One with no value is left out.
   */
  fields: [label: string, value: string | null | undefined][];
  body: Content[];
  /** Null on a payment recorded before receipts carried one, and on a card not released yet. */
  verificationCode: string | null;
  /** For a document that does not count: not any more, or not yet. */
  invalid?: { stamp: string; reason: string };
}

const MARGIN = 40;
const QR_SIZE = 64;
const LINE_WIDTH = 220;
const GREY = "#555555";
const RED = "#b00020";

/** The page every document shares: school, title, content, and the QR that proves it. */
export function printedPage(page: PrintedPage): TDocumentDefinitions {
  const { school, verificationCode, invalid } = page;
  const fields = page.fields.filter(([, value]) => value);
  const [[, name], [, admissionNumber]] = fields;

  return {
    info: { title: `${page.title}, ${page.subtitle}` },
    pageSize: "A4",
    pageMargins: [MARGIN, MARGIN, MARGIN, 100],
    defaultStyle: { font: "Roboto", fontSize: 10 },
    watermark: invalid ? { text: invalid.stamp, color: RED, opacity: 0.15, bold: true } : undefined,
    content: [
      { text: school.name, fontSize: 16, bold: true },
      { text: [school.postalAddress, school.county, school.phone].filter(Boolean).join(" · "), color: GREY, margin: [0, 0, 0, 16] },
      {
        columns: [
          { width: "*", text: page.title, fontSize: 14, bold: true },
          { width: "auto", text: page.subtitle, fontSize: 12 },
        ],
        margin: [0, 0, 0, 12],
      },
      ...(invalid ? [{ text: invalid.reason, bold: true, color: RED, margin: [0, 0, 0, 12] } satisfies Content] : []),
      {
        table: { widths: ["auto", "*"], body: fields.map(([label, value]) => [{ text: label, color: GREY }, value!]) },
        layout: "noBorders",
        margin: [0, 0, 0, 12],
      },
      ...page.body,
    ],
    // A page that comes loose from the first still says whose it is.
    header: current => current === 1
      ? null
      : {
          text: [school.name, `${page.title}, ${page.subtitle}`, name, admissionNumber].join(" · "),
          margin: [MARGIN, 14, MARGIN, 0],
          color: GREY,
          fontSize: 8,
        },
    footer: (current, count) => ({
      margin: [MARGIN, 10, MARGIN, 0],
      columns: [
        ...(verificationCode ? qrColumns(verificationUrlFor(verificationCode)) : [{ width: "*", text: "" }]),
        { width: "auto", margin: [0, 8, 0, 0], text: `Page ${current} of ${count}`, color: GREY, fontSize: 8 },
      ],
    }),
  };
}

/**
 * Several documents as one, to print together. Each starts on a new page and
 * keeps its own header, footer and page numbers, so once they are apart
 * nothing shows they were printed together.
 */
export function boundPages(title: string, documents: TDocumentDefinitions[]): TDocumentDefinitions {
  const [{ pageSize, pageMargins, defaultStyle }] = documents;
  return {
    info: { title },
    pageSize,
    pageMargins,
    defaultStyle,
    content: documents.map(({ content, header, footer, watermark }): ContentSection => {
      /*
       * pdfmake counts pages through the whole file. It draws every header and
       * then every footer, and does both again each time it lays the pages out
       * afresh, so the headers find out which pages are this document's and a
       * header after a footer starts over.
       */
      let pages: number[] = [];
      let counted = false;
      const own = (part: typeof header, page: number, size: ContextPageSize) =>
        typeof part === "function" ? part(pages.indexOf(page) + 1, pages.length, size) : part;

      return {
        section: content,
        watermark: watermark ?? null,
        header: (page, _, size) => {
          if (counted) {
            pages = [];
            counted = false;
          }
          pages.push(page);
          return own(header, page, size);
        },
        footer: (page, _, size) => {
          counted = true;
          return own(footer, page, size);
        },
      };
    }),
  };
}

function qrColumns(url: string): Column[] {
  return [
    // M survives the folding a paper in a school bag gets.
    { width: QR_SIZE + 8, qr: url, fit: QR_SIZE, eccLevel: "M" },
    {
      width: "*",
      margin: [0, 8, 0, 0],
      stack: [
        { text: "Scan to check this document is genuine", bold: true, fontSize: 9 },
        { text: url, color: GREY, fontSize: 8 },
      ],
    },
  ];
}

/** A table whose first column takes the room and whose rows never break across pages. */
export function table(headings: string[], rows: string[][]): Content {
  const cells = (texts: string[], bold = false): TableCell[] =>
    texts.map((text, i) => ({ text, bold, ...(i === 0 ? {} : { alignment: "right", noWrap: true }) }));

  return {
    table: {
      headerRows: 1,
      keepWithHeaderRows: 1,
      dontBreakRows: true,
      widths: headings.map((_, i) => (i === 0 ? "*" : "auto")),
      body: [cells(headings, true), ...rows.map(row => cells(row))],
    },
    layout: "lightHorizontalLines",
    margin: [0, 0, 0, 12],
  };
}

/** Text under a small heading, or nothing when there is no text. */
export function remark(label: string, text: string | null | undefined): Content[] {
  return text
    ? [{ stack: [{ text: label, color: GREY }, text], margin: [0, 0, 0, 8] }]
    : [];
}

/** Lines to sign on, side by side and never split from their labels. */
export function signatures(...labels: string[]): Content {
  return {
    unbreakable: true,
    columnGap: 32,
    columns: labels.map(label => ({
      width: LINE_WIDTH,
      stack: [
        { canvas: [{ type: "line", x1: 0, y1: 0, x2: LINE_WIDTH, y2: 0, lineWidth: 0.5 }], margin: [0, 40, 0, 4] },
        { text: label, color: GREY },
      ],
    })),
  };
}
