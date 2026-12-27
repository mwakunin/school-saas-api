import { screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { Account } from "@/lib/account";
import { fakeApi, show } from "@/test/fake-api";

import PupilAccount from "./page";

vi.mock("next/navigation", () => ({ useParams: () => ({ id: "mark" }) }));

const bill = (termNumber: number, outstandingCents: number) => ({
  id: `bill-${termNumber}`,
  year: 2026,
  termNumber,
  issuedOn: "2026-01-05",
  dueOn: null,
  voidedAt: null,
  totalCents: 2_500_000,
  paidCents: 2_500_000 - outstandingCents,
  outstandingCents,
  lines: [],
});
const placed = { id: "part-1", invoiceId: "bill-1", year: 2026, termNumber: 1, amountCents: 1_000_000 };
const payment = {
  id: "pay-1",
  method: "cash" as const,
  amountCents: 3_000_000,
  reference: null,
  receivedAt: "2026-06-01T09:00:00Z",
  reversedAt: null as string | null,
  reversalReason: null as string | null,
  unallocatedCents: 2_000_000,
  allocations: [placed],
};
const account: Account = {
  student: { id: "mark", admissionNumber: "2019/006", name: "Mark Noor", status: "active", gradeLevelName: "Grade 8", streamName: "East" },
  contacts: [],
  billedCents: 5_000_000,
  paidCents: 3_000_000,
  balanceCents: 2_000_000,
  invoices: [bill(1, 1_500_000), bill(2, 2_500_000)],
  payments: [payment],
};
const reversed: Account = { ...account, payments: [{ ...payment, reversedAt: "2026-06-02T09:00:00Z", reversalReason: "Bounced", unallocatedCents: 0, allocations: [] }] };
const ACCOUNT = "GET /students/mark/account";
const REVERSE = "POST /payments/pay-1/reverse";

async function reverseIt(user: ReturnType<typeof show>["user"]) {
  await user.click(await screen.findByRole("button", { name: "Reverse" }));
  await user.type(screen.getByLabelText("Why, for the record"), "Bounced");
  await user.click(screen.getByRole("button", { name: "Reverse the payment" }));
}

it.each([
  ["got no answer", "nothing" as const],
  ["was beaten to it", { status: 409, body: { message: "This payment is already reversed" } }],
])("shows a reversal that was done, though this one %s", async (_, said) => {
  let now = account;
  fakeApi({
    [ACCOUNT]: () => ({ status: 200, body: now }),
    [REVERSE]: () => {
      now = reversed;
      return said;
    },
  });
  const { user } = show(<PupilAccount />);
  await reverseIt(user);

  expect(await screen.findByText(/^Reversed on 2 Jun 2026/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Reverse the payment" })).toBeNull();
});

it("says a reversal may be done when nothing came back, and can be pressed again", async () => {
  fakeApi({ [ACCOUNT]: { status: 200, body: account }, [REVERSE]: "nothing" });
  const { user } = show(<PupilAccount />);
  await reverseIt(user);

  expect((await screen.findByRole("alert")).textContent).toMatch(/may or may not be done/);
  expect(screen.getByRole("button", { name: "Reverse the payment" })).toBeTruthy();
});

it("offers the terms a payment has not gone to, since the API refuses the others", async () => {
  const calls = fakeApi({ [ACCOUNT]: { status: 200, body: account }, "POST /payments/pay-1/allocations": { status: 201, body: {} } });
  const { user } = show(<PupilAccount />);

  await user.click(await screen.findByRole("button", { name: "Put it to a term" }));
  expect(screen.queryByLabelText("Term 1, 2026")).toBeNull();
  expect(screen.getByText(/To put more to Term 1, 2026, take it off there first/)).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("Term 2, 2026").value).toBe("20,000");
  await user.click(screen.getByRole("button", { name: "Put it to these terms" }));
  await waitFor(() => expect(calls.find(call => call.to.endsWith("/allocations"))?.body)
    .toEqual({ allocations: [{ invoiceId: "bill-2", amountCents: 2_000_000 }] }));
});

it("does not offer to place it when every bill that is owed has part of it", async () => {
  fakeApi({ [ACCOUNT]: { status: 200, body: { ...account, invoices: [bill(1, 1_500_000)] } } });
  show(<PupilAccount />);
  await screen.findByText(/is a credit, not put to a term/);
  expect(screen.queryByRole("button", { name: "Put it to a term" })).toBeNull();
});
