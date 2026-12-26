import { screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { Bill, Payment } from "@/lib/account";
import { fakeApi, show } from "@/test/fake-api";

import { PlacePayment } from "./place-payment";

const bill = (termNumber: number, outstandingCents: number): Bill => ({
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

const payment: Payment = {
  id: "pay-1",
  method: "cash",
  amountCents: 3_000_000,
  reference: null,
  receivedAt: "2026-06-01T09:00:00Z",
  reversedAt: null,
  reversalReason: null,
  unallocatedCents: 3_000_000,
  allocations: [],
};

const PLACE = "POST /payments/pay-1/allocations";

it("starts with the oldest term and saves only the terms that get something", async () => {
  const calls = fakeApi({ [PLACE]: { status: 201, body: {} } });
  const onDone = vi.fn();
  const { user } = show(<PlacePayment payment={payment} bills={[bill(1, 1_000_000), bill(2, 2_500_000), bill(3, 2_500_000)]} onDone={onDone} />);

  expect(screen.getByLabelText<HTMLInputElement>("Term 1, 2026").value).toBe("10,000");
  expect(screen.getByLabelText<HTMLInputElement>("Term 2, 2026").value).toBe("20,000");
  expect(screen.getByLabelText<HTMLInputElement>("Term 3, 2026").value).toBe("");
  await user.click(screen.getByRole("button", { name: "Put it to these terms" }));

  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(calls[0]!.body).toEqual({
    allocations: [{ invoiceId: "bill-1", amountCents: 1_000_000 }, { invoiceId: "bill-2", amountCents: 2_000_000 }],
  });
});

it("will not put more to a term than it needs, or than was paid", async () => {
  const calls = fakeApi({});
  const { user } = show(<PlacePayment payment={payment} bills={[bill(1, 1_000_000), bill(2, 2_500_000)]} onDone={vi.fn()} />);

  await user.clear(screen.getByLabelText("Term 1, 2026"));
  await user.type(screen.getByLabelText("Term 1, 2026"), "10,001");
  expect(screen.getByText("Only KES 10,000 is left on this bill.")).toBeTruthy();

  await user.clear(screen.getByLabelText("Term 1, 2026"));
  await user.type(screen.getByLabelText("Term 1, 2026"), "10,000");
  await user.clear(screen.getByLabelText("Term 2, 2026"));
  await user.type(screen.getByLabelText("Term 2, 2026"), "25,000");
  expect(screen.getByText("That is KES 5,000 more than there is.")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Put it to these terms" }));
  expect(calls).toHaveLength(0);
});
