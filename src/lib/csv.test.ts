import { describe, expect, it } from "vitest";

import { parseCsv } from "./csv";

const fields = (text: string) => parseCsv(text).map(r => r.fields);

describe("reading a CSV file", () => {
  it.each([
    ["plain rows", "a,b\n1,2", [["a", "b"], ["1", "2"]]],
    ["what Excel saves", "\uFEFFa,b\r\n1,2\r\n", [["a", "b"], ["1", "2"]]],
    ["semicolons, where the comma is a decimal point", "a;b\n1,5;2", [["a", "b"], ["1,5", "2"]]],
    ["cells copied from a sheet", "a\tb\n1\t2", [["a", "b"], ["1", "2"]]],
    ["quotes around a comma, a quote and a line break", "a,b\n\"x, \"\"y\"\"\nz\",2", [["a", "b"], ["x, \"y\"\nz", "2"]]],
    ["an apostrophe or a quote inside a word", "a\nNg'ang'a\n6\" ruler", [["a"], ["Ng'ang'a"], ["6\" ruler"]]],
    ["empty cells", "a,b,c\n1,,\n,\"\",3", [["a", "b", "c"], ["1", "", ""], ["", "", "3"]]],
    ["spaces around a cell", " a , b \n 1 ,2 ", [["a", "b"], ["1", "2"]]],
    ["blank rows above the headings", "\r\n\t\t\r\na;b\r\n1,5;2", [["a", "b"], ["1,5", "2"]]],
    ["nothing", "", []],
  ])("reads %s", (_what, text, expected) => {
    expect(fields(text)).toEqual(expected);
  });

  it("drops blank rows and keeps the numbers of the rest", () => {
    expect(parseCsv("a,b\n\n1,2\n,,\n3,4\n,,\n,,").map(r => r.row)).toEqual([1, 3, 5]);
  });

  it.each([
    ["a quote never closed", "a\n1\n\"2", 3],
    ["text after a closing quote", "a\n\"1\"x", 2],
  ])("names the row with %s", (_what, text, row) => {
    expect(() => parseCsv(text)).toThrow(expect.objectContaining({ name: "CsvError", row }));
  });
});
