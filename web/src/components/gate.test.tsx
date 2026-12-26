import { screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";

import { fakeApi, show } from "@/test/fake-api";
import { went } from "@/test/setup";

import { Gate } from "./gate";

const me = (...roles: string[]) => ({ status: 200, body: { name: "Peter Owino", roles, school: { id: "s", name: "Mwangaza Junior Academy" } } });

it("lets the office in", async () => {
  fakeApi({ "GET /me": me("teacher", "bursar") });
  show(<Gate>the books</Gate>);
  expect(await screen.findByText("the books")).toBeTruthy();
});

it("sends somebody signed out to sign in, and back to where they were going", async () => {
  fakeApi({ "GET /me": { status: 401, body: { message: "Unauthorized" } } });
  window.history.replaceState(null, "", "/pupils?q=wan");
  show(<Gate>the books</Gate>);
  await waitFor(() => expect(went.replace).toHaveBeenCalledWith("/sign-in?next=%2Fpupils%3Fq%3Dwan"));
  expect(screen.queryByText("the books")).toBeNull();
});

it("tells a parent these screens are not theirs, and draws none of them", async () => {
  fakeApi({ "GET /me": me("guardian") });
  show(<Gate>the books</Gate>);
  expect(await screen.findByText(/These screens are for the school's office/)).toBeTruthy();
  expect(screen.queryByText("the books")).toBeNull();
});

it("says so when there is no school at the address", async () => {
  fakeApi({ "GET /me": { status: 404, body: { message: "No school found for this address" } } });
  show(<Gate>the books</Gate>);
  expect(await screen.findByRole("heading", { name: "No school here" })).toBeTruthy();
});
