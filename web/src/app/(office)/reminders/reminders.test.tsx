import { screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";

import { fakeApi, Leavable, show } from "@/test/fake-api";
import { went } from "@/test/setup";

import Reminders from "./page";

const school = {
  "GET /academic-years": { status: 200, body: [{ id: "year", year: 2026, isCurrent: true }] },
  "GET /balances/by-class": { status: 200, body: { classes: [
    { streamId: "blue", streamName: "Blue", gradeLevelId: "g4", gradeLevelName: "Grade 4" },
  ] } },
};
const preview = {
  dryRun: true,
  batchId: null,
  recipients: 2,
  queued: 0,
  estimatedSegments: 2,
  estimatedCostCents: 160,
  sample: [{ to: "+254700700185", body: "Dear parent" }],
  skipped: [{ admissionNumber: "2026/009", reason: "no_guardian" }],
};
const SEND = "POST /sms/fee-reminders";

it("sends what was looked at, and nothing before", async () => {
  const calls = fakeApi({
    ...school,
    [SEND]: ({ body }) => ({ status: 200, body: (body as { dryRun: boolean }).dryRun ? preview : { ...preview, dryRun: false, batchId: "batch-1" } }),
  });
  const { user } = show(<Reminders />);

  await user.selectOptions(await screen.findByLabelText("Who to remind"), "Grade 4 Blue");
  await user.click(screen.getByRole("button", { name: "See who would get it" }));
  await screen.findByText(/2 texts, about KES 1.60/);
  expect(screen.getByText(/1 pupil have no parent|1 pupil has no parent/)).toBeTruthy();
  const looked = calls.filter(call => call.to === SEND);
  expect(looked).toMatchObject([{ key: null, body: { dryRun: true, streamId: "blue" } }]);

  await user.click(screen.getByRole("button", { name: "Send 2 texts" }));
  await waitFor(() => expect(went.push).toHaveBeenCalledWith("/reminders/batch-1"));
  const sent = calls.filter(call => call.to === SEND).at(-1)!;
  expect(sent.key).toBeTruthy();
  expect(sent.body).toEqual({ ...(looked[0]!.body as object), dryRun: false });
});

it("sends the same texts again after no answer, even when the page was left", async () => {
  let presses = 0;
  const calls = fakeApi({
    ...school,
    [SEND]: ({ body }) => (body as { dryRun: boolean }).dryRun
      ? { status: 200, body: preview }
      : (presses += 1) === 1 ? "nothing" : { status: 200, body: { ...preview, dryRun: false, batchId: "batch-1" } },
  });
  const { user } = show(<Leavable><Reminders /></Leavable>);

  await user.selectOptions(await screen.findByLabelText("Who to remind"), "Grade 4 Blue");
  await user.click(screen.getByRole("button", { name: "See who would get it" }));
  await user.click(await screen.findByRole("button", { name: "Send 2 texts" }));
  await screen.findByText(/may or may not be on their way/);
  await user.click(screen.getByRole("button", { name: "Go elsewhere" }));
  await user.click(screen.getByRole("button", { name: "Come back" }));

  await screen.findByText(/may or may not be on their way/);
  expect(screen.getByLabelText<HTMLSelectElement>("Who to remind").value).toBe("blue");
  await user.click(screen.getByRole("button", { name: "Send it again" }));
  await waitFor(() => expect(went.push).toHaveBeenCalledWith("/reminders/batch-1"));
  const sent = calls.filter(call => call.key);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
});

it("has to be looked at again after any change", async () => {
  fakeApi({ ...school, [SEND]: { status: 200, body: preview } });
  const { user } = show(<Reminders />);

  await user.click(await screen.findByRole("button", { name: "See who would get it" }));
  await screen.findByRole("button", { name: "Send 2 texts" });
  await user.type(screen.getByLabelText("The text"), " Asante.");

  expect(screen.queryByRole("button", { name: /^Send/ })).toBeNull();
});

it("warns that a long dash makes every text cost more", async () => {
  fakeApi(school);
  const { user } = show(<Reminders />);

  const words = await screen.findByLabelText("The text");
  expect(screen.queryByText(/three times as much/)).toBeNull();
  await user.type(words, " Asante — ofisi");
  expect(screen.getByText(/three times as much with — in it/)).toBeTruthy();
});
