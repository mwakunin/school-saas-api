import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { counted } from "./counted";
import { atTime, onDay, receivedOn, today } from "./dates";
import { centsTyped, kes, shillings } from "./money";
import { nextPage } from "./next-page";
import { phone } from "./phone";
import { dearCharacters, USUAL_WORDS } from "./reminders";
import { sharedEnding } from "./shared-digits";
import { COLUMNS, sheetText } from "./sheet";
import { oldestFirst } from "./split";

describe("money", () => {
  it("is shown in shillings, with cents only when there are some", () => {
    expect(kes(7_500_000)).toBe("KES\u00A075,000");
    expect(kes(67_840)).toBe("KES\u00A0678.40");
    expect(shillings(123_456_700)).toBe("1,234,567");
  });

  it.each([
    ["12000", 1_200_000],
    ["12,000", 1_200_000],
    ["12 000", 1_200_000],
    [" KES 12,000 ", 1_200_000],
    ["Ksh. 500", 50_000],
    ["500.00", 50_000],
  ])("reads %j as typed", (typed, cents) => {
    expect(centsTyped(typed)).toBe(cents);
  });

  // 1,20 and 12,00 are a missing digit, and guessing would bank the wrong amount.
  it.each(["", "12.50", "1,20", "12,00", "-500", "5k", "1e4", "99999999999999999"])("does not guess at %j", (typed) => {
    expect(centsTyped(typed)).toBeNull();
  });
});

describe("dates", () => {
  it("does not move a day that has no time", () => {
    expect(onDay("2026-05-01")).toBe("1 May 2026");
  });

  it("says an instant in Nairobi's time", () => {
    expect(atTime("2026-05-01T22:30:00Z")).toBe("2 May 2026, 01:30");
    expect(onDay("2026-05-01T22:30:00Z")).toBe("2 May 2026");
    expect(today(new Date("2026-05-01T22:30:00Z"))).toBe("2026-05-02");
  });

  it("records today as now, and an earlier day as that day", () => {
    const now = new Date("2026-05-01T22:30:00Z");
    expect(receivedOn("2026-05-02", now)).toBe(now.toISOString());
    expect(receivedOn("2026-04-30", now)).toBe("2026-04-30T09:00:00.000Z");
  });
});

it("says a phone number the way it is read out", () => {
  expect(phone("+254712345678")).toBe("0712\u00A0345\u00A0678");
  expect(phone("254712345678")).toBe("0712\u00A0345\u00A0678");
  // Safaricom sends some numbers masked.
  expect(phone("2547*****678")).toBe("2547*****678");
});

it("counts in words", () => {
  expect(counted(1, "pupil", "pupils")).toBe("1 pupil");
  expect(counted(1204, "pupil", "pupils")).toBe("1,204 pupils");
});

describe("where to go after signing in", () => {
  it("is a page of this app", () => {
    expect(nextPage("/pupils?q=wan")).toBe("/pupils?q=wan");
    expect(nextPage(null)).toBe("/");
  });

  it.each(["https://evil.example/", "//evil.example/x", "/\\evil.example", "/\t/evil.example", "javascript:alert(1)", "/\\/evil.example", "/a/..//evil.example", "/.//evil.example", "/a/..\\/evil.example"])("is never somewhere else: %j", (wanted) => {
    expect(nextPage(wanted)).toBe("/");
  });
});

describe("what a typed account and an admission number share", () => {
  const say = (typed: string, admissionNumber: string) => sharedEnding(typed, admissionNumber)
    .map(parts => parts.map(part => (part.shared ? `[${part.text}]` : part.text)).join(""));

  it("is the digits both end in", () => {
    expect(say("ADM 118", "2026/118")).toEqual(["ADM [118]", "2026/[118]"]);
    expect(say("2014/044", "2024/044")).toEqual(["201[4]/[044]", "202[4]/[044]"]);
    expect(say("\u{1F4B0}118", "2026/118")).toEqual(["\u{1F4B0}[118]", "2026/[118]"]);
  });

  it("is nothing when one digit agrees, which is chance", () => {
    expect(say("ADM 8", "2026/118")).toEqual(["ADM 8", "2026/118"]);
    expect(say("Mary", "2026/118")).toEqual(["Mary", "2026/118"]);
    expect(say("", "2026/118")).toEqual(["", "2026/118"]);
  });
});

describe("splitting a payment between terms", () => {
  const bills = [{ id: "one", outstandingCents: 300 }, { id: "two", outstandingCents: 500 }, { id: "three", outstandingCents: 500 }];

  it("fills the oldest first and stops when the money does", () => {
    expect([...oldestFirst(600, bills)]).toEqual([["one", 300], ["two", 300]]);
  });

  it("leaves over what the bills do not need", () => {
    expect([...oldestFirst(5_000, bills)].reduce((sum, [, cents]) => sum + cents, 0)).toBe(1_300);
  });
});

describe("a saved spreadsheet", () => {
  it("is read as UTF-8, and as Excel's older kind when it is not", () => {
    expect(sheetText(new TextEncoder().encode("Achieng’").buffer as ArrayBuffer)).toBe("Achieng’");
    expect(sheetText(new Uint8Array([...new TextEncoder().encode("Achieng"), 0x92]).buffer)).toBe("Achieng’");
  });

  it("has the columns the API reads", () => {
    const described = readFileSync("src/lib/api/schema.d.ts", "utf8").match(/Columns, in any order: ([\w, ]+)\./)?.[1];
    expect(COLUMNS.toSorted()).toEqual(described?.split(", ").toSorted());
  });
});

it("finds the characters that make a text cost more", () => {
  expect(dearCharacters(USUAL_WORDS)).toEqual([]);
  expect(dearCharacters("“Pay” — today, please — thank you")).toEqual(["“", "”", "—"]);
});
