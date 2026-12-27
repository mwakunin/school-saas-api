import { screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";

import { fakeApi, show } from "@/test/fake-api";

import AddPupils from "./page";

const LOAD = "POST /students/import";
const CSV = "admission_number,given_name,family_name,admitted_on,grade\n1,Amina,Hassan,2026-01-06,Grade 1\n";
const sheet = () => new File([CSV], "grade 1.csv", { type: "text/csv" });
const fine = {
  students: 1,
  boarders: 0,
  guardians: { added: 0, alreadyHere: 0 },
  classes: [{ name: "Grade 1 Blue", students: 1 }],
  problems: [] as object[],
  warnings: [] as object[],
};

it("loads the sheet that was checked, and only when asked", async () => {
  const calls = fakeApi({ [LOAD]: { status: 200, body: fine } });
  const { user } = show(<AddPupils />);

  await user.upload(screen.getByLabelText("Your sheet"), sheet());
  await screen.findByText("grade 1.csv is ready: 1 pupil");
  expect(calls.map(call => call.body)).toEqual([{ csv: CSV, dryRun: true }]);

  await user.click(screen.getByRole("button", { name: "Load 1 pupil" }));
  await screen.findByRole("heading", { name: "1 pupil is on the register" });
  expect(calls.at(-1)!.body).toEqual({ csv: CSV, dryRun: false });
});

it("offers no way to load a sheet with something to put right", async () => {
  fakeApi({ [LOAD]: { status: 200, body: { ...fine, problems: [{ row: 2, column: "grade", message: "Not a grade here" }] } } });
  const { user } = show(<AddPupils />);

  await user.upload(screen.getByLabelText("Your sheet"), sheet());
  await screen.findByText("1 thing to put right in grade 1.csv");
  expect(screen.getByText("Not a grade here")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Load/ })).toBeNull();
});

it("does not send somebody to correct a sheet that may have been loaded", async () => {
  let loaded = false;
  fakeApi({ [LOAD]: ({ body }) => {
    if (!(body as { dryRun: boolean }).dryRun) {
      loaded = true;
      return "nothing";
    }
    return { status: 200, body: loaded ? { ...fine, problems: [{ row: 2, column: "admission_number", message: "1 is already on the register" }] } : fine };
  } });
  const { user } = show(<AddPupils />);

  await user.upload(screen.getByLabelText("Your sheet"), sheet());
  await user.click(await screen.findByRole("button", { name: "Load 1 pupil" }));
  await screen.findByText("1 is already on the register");
  expect(screen.getByText(/the sheet was loaded, and there is nothing to correct/)).toBeTruthy();
  expect(screen.queryByText(/Nothing has been loaded/)).toBeNull();
  expect(screen.queryByText(/to put right/)).toBeNull();
});

it("checks the sheet again when loading it got no answer", async () => {
  const calls = fakeApi({ [LOAD]: ({ body }) => (body as { dryRun: boolean }).dryRun ? { status: 200, body: fine } : "nothing" });
  const { user } = show(<AddPupils />);

  await user.upload(screen.getByLabelText("Your sheet"), sheet());
  await user.click(await screen.findByRole("button", { name: "Load 1 pupil" }));
  await screen.findByText(/may or may not be loaded/);
  await waitFor(() => expect(calls.map(call => (call.body as { dryRun: boolean }).dryRun)).toEqual([true, false, true]));
});
