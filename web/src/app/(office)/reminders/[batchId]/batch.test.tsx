import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { fakeApi, show } from "@/test/fake-api";

import Batch from "./page";

vi.mock("next/navigation", () => ({ useParams: () => ({ batchId: "batch-1" }) }));

const text = (id: string, status: string, statusReason: string | null = null) => ({
  id,
  toPhone: "+254700700425",
  body: "Dear parent",
  status,
  statusReason,
  studentId: "tabitha",
  queuedAt: "2026-12-26T17:36:00Z",
});

function batchOf(...messages: ReturnType<typeof text>[]) {
  const byStatus: Record<string, number> = {};
  for (const { status } of messages)
    byStatus[status] = (byStatus[status] ?? 0) + 1;
  fakeApi({ "GET /sms": { status: 200, body: { messages, total: messages.length, totalCostCents: 80, byStatus } } });
  show(<Batch />);
}

it("counts only the texts that went, and says why the others did not", async () => {
  batchOf(text("a", "delivered"), text("b", "sent"), text("c", "failed", "The number is not in use"));
  expect(await screen.findByRole("heading", { name: "2 of 3 texts sent" })).toBeTruthy();
  expect(screen.getByText("The number is not in use")).toBeTruthy();
});

it("does not call it sent when nothing went", async () => {
  batchOf(text("a", "failed"), text("b", "rejected"));
  expect(await screen.findByRole("heading", { name: "None of these texts was sent" })).toBeTruthy();
});

it("says how many are still to go", async () => {
  batchOf(text("a", "delivered"), text("b", "queued"));
  expect(await screen.findByRole("heading", { name: "1 text still to go" })).toBeTruthy();
});
