import { describe, expect, it } from "vitest";

import { answer, NoAnswer, Refusal, refusalFrom, said } from "./answer";

describe("what the API said", () => {
  it("is shown as it was put", () => {
    expect(refusalFrom(409, { message: "Somebody has already matched this payment" }).message)
      .toBe("Somebody has already matched this payment");
  });

  it("names every field that was wrong, once each", () => {
    expect(refusalFrom(422, { error: { issues: [{ message: "Too long" }, { message: "Too long" }, { message: "Not a date" }] } }).message)
      .toBe("Too long Not a date");
  });

  it("is put in words when it only repeats the status", () => {
    expect(refusalFrom(403, { message: "Forbidden" }).message).toBe("Your role at this school does not include this.");
    expect(refusalFrom(418, null).message).toBe("The school system refused this.");
  });

  it("says nothing was saved only when the API itself answered", () => {
    const fault = refusalFrom(500, { message: "Internal Server Error", requestId: "abc" });
    expect(fault).toBeInstanceOf(Refusal);
    expect(fault.message).toMatch(/nothing was saved.*abc/);
    // From the proxy in front of it. The API may have finished the work.
    expect(refusalFrom(502, null)).toBeInstanceOf(NoAnswer);
    expect(refusalFrom(504, "<html>")).toBeInstanceOf(NoAnswer);
  });
});

it("is no answer when the connection drops", async () => {
  await expect(answer(Promise.reject(new TypeError("Failed to fetch")))).rejects.toBeInstanceOf(NoAnswer);
});

it("does not show a person our own faults", () => {
  expect(said(new TypeError("x is undefined"))).toBe("This page has a fault. Load it again.");
});
