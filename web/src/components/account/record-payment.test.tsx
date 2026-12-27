import { screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";

import { SESSION_CHANNEL } from "@/lib/session";
import { fakeApi, Leavable, show } from "@/test/fake-api";

import { RecordPayment } from "./record-payment";

const mark = {
  id: "8a5fae5e-0f0b-4a56-9f0c-3a9b0e2f0001",
  admissionNumber: "2019/006",
  name: "Mark Noor",
  status: "active",
  gradeLevelName: "Grade 8",
  streamName: "East",
} as const;

const recorded = { status: 201, body: { id: "pay-1" } };

function open() {
  const onDone = vi.fn();
  const onCancel = vi.fn();
  return { onDone, onCancel, ...show(<RecordPayment student={mark} onDone={onDone} onCancel={onCancel} />) };
}

it("records what was typed, once, however often it is pressed", async () => {
  const calls = fakeApi({ "POST /payments": recorded });
  const { user, onDone } = open();

  await user.type(screen.getByLabelText("Amount in shillings"), "12,000");
  await user.selectOptions(screen.getByLabelText("How it was paid"), "Cheque");
  await user.type(screen.getByLabelText("Cheque number"), " 000412 ");
  await user.dblClick(screen.getByRole("button", { name: /^Record KES\s12,000$/ }));

  await waitFor(() => expect(onDone).toHaveBeenCalledWith("pay-1"));
  expect(calls).toHaveLength(1);
  expect(calls[0]!.key).toMatch(/^[\da-f-]{36}$/);
  expect(calls[0]!.body).toMatchObject({ studentId: mark.id, method: "cheque", amountCents: 1_200_000, reference: "000412" });
});

it("sends nothing until the amount is one, and goes to the field", async () => {
  const calls = fakeApi({});
  const { user } = open();

  await user.type(screen.getByLabelText("Amount in shillings"), "12.50");
  await user.click(screen.getByRole("button", { name: /^Record/ }));

  expect(calls).toHaveLength(0);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Amount in shillings")));
  expect(screen.getByText(/whole shillings/)).toBeTruthy();
});

it("sends exactly the same payment again when the first got no answer", async () => {
  let presses = 0;
  const calls = fakeApi({ "POST /payments": () => (presses += 1) === 1 ? "nothing" : recorded });
  const { user, onDone } = open();

  await user.type(screen.getByLabelText("Amount in shillings"), "12000");
  await user.click(screen.getByRole("button", { name: /^Record/ }));
  await screen.findByText(/may or may not be recorded/);

  // Changing it now would be a second payment, not the same one again.
  expect(screen.getByLabelText("Amount in shillings").matches(":disabled")).toBe(true);

  await new Promise(resolve => setTimeout(resolve, 5));
  await user.click(screen.getByRole("button", { name: "Send it again" }));
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(calls).toHaveLength(2);
  // The time in it too: the API answers 409 to a key that comes back with another body.
  expect(calls[1]).toEqual(calls[0]);
});

it("stays in doubt when the second try is only refused", async () => {
  let presses = 0;
  const calls = fakeApi({
    "POST /payments": () => {
      presses += 1;
      return presses === 1 ? "nothing" : presses === 2 ? { status: 429, body: { message: "Too many requests" } } : recorded;
    },
  });
  const { user, onDone } = open();

  await user.type(screen.getByLabelText("Amount in shillings"), "12000");
  await user.click(screen.getByRole("button", { name: /^Record/ }));
  await user.click(await screen.findByRole("button", { name: "Send it again" }));
  await screen.findByText("Too many requests");
  await user.click(screen.getByRole("button", { name: "Send it again" }));

  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(calls[2]).toEqual(calls[0]);
});

/** The account page, which opens and closes the form. */
function Page() {
  const [open, setOpen] = useState(true);
  return open
    ? <RecordPayment student={mark} onDone={() => setOpen(false)} onCancel={() => setOpen(false)} />
    : <button type="button" onClick={() => setOpen(true)}>Record a payment</button>;
}

it("is still in doubt when it is closed and opened again", async () => {
  let presses = 0;
  const calls = fakeApi({ "POST /payments": () => (presses += 1) === 1 ? "nothing" : recorded });
  const { user } = show(<Page />);

  await user.type(screen.getByLabelText("Amount in shillings"), "12000");
  await user.selectOptions(screen.getByLabelText("How it was paid"), "Cheque");
  await user.type(screen.getByLabelText("Cheque number"), "000412");
  await user.click(screen.getByRole("button", { name: /^Record/ }));
  await user.click(await screen.findByRole("button", { name: "Close and look at the account" }));
  await user.click(screen.getByRole("button", { name: "Record a payment" }));

  // It says what is in doubt, and offers no way to make a second payment of it.
  await screen.findByText(/KES\s12,000 may or may not be recorded/);
  expect(screen.getByLabelText<HTMLInputElement>("Amount in shillings").value).toBe("12,000");
  expect(screen.getByLabelText<HTMLInputElement>("Cheque number").value).toBe("000412");
  expect(screen.getByLabelText("Amount in shillings").matches(":disabled")).toBe(true);
  await user.click(screen.getByRole("button", { name: "Send it again" }));
  await user.click(await screen.findByRole("button", { name: "Record a payment" }));
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);

  // Settled, so the next one starts empty.
  expect(screen.getByLabelText<HTMLInputElement>("Amount in shillings").value).toBe("");
});

it("is in doubt when the page was left before the answer came", async () => {
  let presses = 0;
  const calls = fakeApi({ "POST /payments": () => (presses += 1) === 1 ? new Promise(() => {}) : recorded });
  const { user } = show(<Leavable><Page /></Leavable>);

  await user.type(screen.getByLabelText("Amount in shillings"), "12000");
  await user.click(screen.getByRole("button", { name: /^Record/ }));
  await user.click(screen.getByRole("button", { name: "Go elsewhere" }));
  await user.click(screen.getByRole("button", { name: "Come back" }));
  await user.click(screen.getByRole("button", { name: "Send it again" }));

  await screen.findByRole("button", { name: "Record a payment" });
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
});

it("does not hand one person's payment to the next to sign in", async () => {
  fakeApi({ "POST /payments": "nothing" });
  const { user } = show(<Page />);
  await user.type(screen.getByLabelText("Amount in shillings"), "12000");
  await user.click(screen.getByRole("button", { name: /^Record/ }));
  await user.click(await screen.findByRole("button", { name: "Close and look at the account" }));

  const other = new BroadcastChannel(SESSION_CHANNEL);
  other.postMessage(null);
  await new Promise(resolve => setTimeout(resolve, 50));
  other.close();

  await user.click(screen.getByRole("button", { name: "Record a payment" }));
  expect(screen.getByLabelText<HTMLInputElement>("Amount in shillings").value).toBe("");
});

it("asks before the page is left while it is in doubt", async () => {
  fakeApi({ "POST /payments": "nothing" });
  const { user } = open();
  const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

  await user.type(screen.getByLabelText("Amount in shillings"), "12000");
  expect(asks()).toBe(false);
  await user.click(screen.getByRole("button", { name: /^Record/ }));
  await screen.findByText(/may or may not be recorded/);
  expect(asks()).toBe(true);
});

it("can be corrected after a refusal", async () => {
  let presses = 0;
  const calls = fakeApi({
    "POST /payments": () => (presses += 1) === 1 ? { status: 422, body: { message: "That is more than anybody pays" } } : recorded,
  });
  const { user, onDone } = open();

  const amount = screen.getByLabelText("Amount in shillings");
  await user.type(amount, "120000");
  await user.click(screen.getByRole("button", { name: /^Record/ }));
  await screen.findByText("That is more than anybody pays");
  await user.clear(amount);
  await user.type(amount, "12000");
  await user.click(screen.getByRole("button", { name: /^Record/ }));

  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(calls.map(call => (call.body as { amountCents: number }).amountCents)).toEqual([12_000_000, 1_200_000]);
});
