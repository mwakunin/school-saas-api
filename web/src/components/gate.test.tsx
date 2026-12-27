import { useQuery } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";

import { answer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { signIn } from "@/lib/api/auth";
import { SESSION_CHANNEL } from "@/lib/session";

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

/** A page that holds what the office may see. */
function Books() {
  const books = useQuery({ queryKey: ["books"], queryFn: () => answer(api.GET("/academic-years")), retry: false });
  return <p>{books.data ? "the books" : "nothing yet"}</p>;
}

it("lets go of everything when somebody else signs in on another tab", async () => {
  let person = "bursar";
  let asked = 0;
  fakeApi({
    "GET /me": () => ({ ...me(person), body: { ...me(person).body, name: person } }),
    "GET /academic-years": () => ({ status: (asked += 1) === 1 ? 200 : 500, body: [] }),
  });
  show(<Gate><Books /></Gate>);
  await screen.findByText("the books");

  person = "admin";
  const other = new BroadcastChannel(SESSION_CHANNEL);
  other.postMessage(null);

  // The same role, so only a fresh start tells one person's work from another's.
  await screen.findByText("nothing yet");
  other.close();
  expect(screen.queryByText("the books")).toBeNull();
});

it("tells the other tabs when somebody signs in", async () => {
  fakeApi({ "POST /auth/sign-in/email": { status: 200, body: {} } });
  const other = new BroadcastChannel(SESSION_CHANNEL);
  const told = new Promise(resolve => other.addEventListener("message", () => resolve("told")));
  await signIn("bursar@demo.school", "a-password");
  expect(await told).toBe("told");
  other.close();
});

it("asks again who this is when something it shows is refused", async () => {
  let asked = 0;
  fakeApi({
    "GET /me": () => me((asked += 1) === 1 ? "bursar" : "guardian"),
    "GET /academic-years": { status: 403, body: { message: "Forbidden" } },
  });
  show(<Gate><Books /></Gate>);
  expect(await screen.findByText(/These screens are for the school's office/)).toBeTruthy();
});

it("does not say who is signed in when signing out gets no answer", async () => {
  fakeApi({ "GET /me": me("guardian"), "POST /auth/sign-out": "nothing" });
  const { user } = show(<Gate>the books</Gate>);
  await user.click(await screen.findByRole("button", { name: "Sign out" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("may still be signed in");
  expect(alert.textContent).not.toContain("You are still signed in");
});

it("says so when there is no school at the address", async () => {
  fakeApi({ "GET /me": { status: 404, body: { message: "No school found for this address" } } });
  show(<Gate>the books</Gate>);
  expect(await screen.findByRole("heading", { name: "No school here" })).toBeTruthy();
});
