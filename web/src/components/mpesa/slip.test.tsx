import { screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import Mpesa from "@/app/(office)/mpesa/page";
import type { Transaction } from "@/lib/mpesa";
import { fakeApi, show } from "@/test/fake-api";

import { Slip } from "./slip";

const paid = (typed: string | null, suggestions: Transaction["suggestions"] = []): Transaction => ({
  id: "tx-1",
  schoolId: "school",
  transactionId: "SJ461CB76",
  shortcode: "600000",
  accountReference: typed,
  msisdn: "254722583019",
  payerName: "Nathan Abdi",
  amountCents: 480_000,
  transactedAt: "2026-12-19T13:00:00Z",
  status: "unmatched",
  statusReason: null,
  receivedAt: "2026-12-19T13:00:05Z",
  suggestions,
  matchedTo: null,
});

const faith = { studentId: "faith", admissionNumber: "2026/118", name: "Faith Lemayian", balanceCents: 2_312_700 };

it("puts the payment on the account of the pupil that was pressed", async () => {
  const calls = fakeApi({ "POST /mpesa/transactions/tx-1/allocate": { status: 201, body: {} } });
  const onDone = vi.fn();
  const { user } = show(<Slip transaction={paid("ADM 118", [faith])} onDone={onDone} />);

  await user.click(screen.getByRole("button", { name: "Match to Faith" }));

  await waitFor(() => expect(onDone).toHaveBeenCalledWith({ text: "KES\u00A04,800 is on Faith Lemayian's account.", pupilId: "faith" }));
  expect(calls[0]!.body).toEqual({ studentId: "faith" });
});

it("finds a pupil nobody suggested", async () => {
  const calls = fakeApi({
    "GET /students": { status: 200, body: { students: [{ id: "elijah", givenName: "Elijah", familyName: "Kirui", admissionNumber: "2024/017", status: "active", currentEnrollment: null }] } },
    "POST /mpesa/transactions/tx-1/allocate": { status: 201, body: {} },
  });
  const { user } = show(<Slip transaction={paid("ELIJAH KIRUI")} onDone={vi.fn()} />);

  await user.click(screen.getByRole("button", { name: "Find the pupil" }));
  await user.type(screen.getByLabelText("Find the pupil"), "kirui");
  await user.click(await screen.findByRole("button", { name: /Elijah Kirui/ }));

  await waitFor(() => expect(calls.at(-1)).toMatchObject({ to: "POST /mpesa/transactions/tx-1/allocate", body: { studentId: "elijah" } }));
});

it("says why it was refused, and leaves the payment where it is", async () => {
  fakeApi({ "POST /mpesa/transactions/tx-1/allocate": { status: 409, body: { message: "Somebody has already matched this payment" } } });
  const onDone = vi.fn();
  const { user } = show(<Slip transaction={paid("ADM 118", [faith])} onDone={onDone} />);

  await user.click(screen.getByRole("button", { name: "Match to Faith" }));

  expect((await screen.findByRole("alert")).textContent).toBe("Somebody has already matched this payment");
  expect(onDone).not.toHaveBeenCalled();
});

it("says what happened when somebody else matched it first", async () => {
  let taken = false;
  fakeApi({
    "GET /mpesa/transactions": () => ({ status: 200, body: {
      transactions: taken ? [] : [paid("ADM 118", [faith])],
      total: taken ? 0 : 1,
      unmatchedCount: taken ? 0 : 1,
      unmatchedCents: taken ? 0 : 480_000,
    } }),
    "POST /mpesa/transactions/tx-1/allocate": () => {
      taken = true;
      return { status: 409, body: { message: "This payment is already allocated. Reverse the payment to move it." } };
    },
  });
  const { user } = show(<Mpesa />);

  await user.click(await screen.findByRole("button", { name: "Match to Faith" }));

  await screen.findByText(/is not waiting any more/);
  expect(screen.queryByRole("button", { name: "Match to Faith" })).toBeNull();
});

it("does not say it is unmatched when the match got no answer", async () => {
  fakeApi({ "POST /mpesa/transactions/tx-1/allocate": "nothing" });
  const { user } = show(<Slip transaction={paid("ADM 118", [faith])} onDone={vi.fn()} />);
  await user.click(screen.getByRole("button", { name: "Match to Faith" }));
  const { textContent } = await screen.findByRole("alert");
  expect(textContent).toContain("may already be matched");
  expect(textContent).not.toContain("it is not matched");
});

it("shows a payment that arrives while the page is open", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let arrived = false;
  fakeApi({ "GET /mpesa/transactions": () => ({ status: 200, body: {
    transactions: arrived ? [paid("ADM 118", [faith])] : [],
    total: arrived ? 1 : 0,
    unmatchedCount: arrived ? 1 : 0,
    unmatchedCents: arrived ? 480_000 : 0,
  } }) });
  show(<Mpesa />);
  await screen.findByText(/Nothing is waiting/);
  arrived = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await screen.findByRole("button", { name: "Match to Faith" })).toBeTruthy();
  vi.useRealTimers();
});

it("does not say a blank account looks like none of ours", () => {
  show(<Slip transaction={paid(null)} onDone={vi.fn()} />);
  expect(screen.getByText(/They typed no account number/)).toBeTruthy();
});

it("sets a payment aside only with a reason", async () => {
  const calls = fakeApi({ "POST /mpesa/transactions/tx-1/reject": { status: 200, body: {} } });
  const onDone = vi.fn();
  const { user } = show(<Slip transaction={paid("SHOP RENT")} onDone={onDone} />);

  await user.click(screen.getByRole("button", { name: "Set aside" }));
  await user.click(screen.getByRole("button", { name: "Set it aside" }));
  expect(calls).toHaveLength(0);

  await user.type(screen.getByLabelText("Why, for the record"), "Canteen rent");
  await user.click(screen.getByRole("button", { name: "Set it aside" }));
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(calls[0]!.body).toEqual({ reason: "Canteen rent" });
});
