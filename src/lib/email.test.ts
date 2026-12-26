import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Sending through Resend, which the rest of the suite never does. */
const send = vi.hoisted(() => vi.fn());

vi.mock("resend", () => ({
  Resend: class {
    emails = { send };
  },
}));

const mail = { to: "someone@example.test", subject: "Hello", body: "Open http://localhost/x?token=abc", idempotencyKey: "one-email" };

async function sendEmailWith(settings: Record<string, string | undefined>) {
  vi.resetModules();
  vi.doMock("@/env", () => ({ default: settings }));
  return (await import("./email")).sendEmail(mail);
}

const PRODUCTION = { NODE_ENV: "production", RESEND_API_KEY: "re_x", RESEND_FROM_EMAIL: "school@example.test" };

describe("sending an email", () => {
  beforeEach(() => {
    send.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.doUnmock("@/env");
  });

  it("goes out from the school's configured address", async () => {
    send.mockResolvedValue({ data: { id: "1" }, error: null });
    await sendEmailWith(PRODUCTION);
    expect(send).toHaveBeenCalledWith(
      { from: "school@example.test", to: mail.to, subject: "Hello", text: mail.body },
      { idempotencyKey: "one-email" },
    );
  });

  it("reports a refusal without the address Resend quotes back", async () => {
    send.mockResolvedValue({ data: null, error: { name: "validation_error", message: "someone@example.test is not allowed" } });
    // The message ends up in outbox.last_error and in the log.
    await expect(sendEmailWith(PRODUCTION)).rejects.toThrow(/^Resend refused the message \(validation_error\)$/);
  });

  it("gives up on a provider that never answers, so the queue behind it moves on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    send.mockReturnValue(new Promise(() => {}));
    const sending = expect(sendEmailWith(PRODUCTION)).rejects.toThrow("Resend did not answer in time");
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(15_000);
    await sending;
  });

  it("prints it on a developer's machine with no provider, and refuses anywhere else", async () => {
    const printed = vi.spyOn(console, "warn").mockImplementation(() => {});
    await sendEmailWith({ NODE_ENV: "development" });
    expect(printed.mock.calls[0][0]).toContain("token=abc");
    await expect(sendEmailWith({ NODE_ENV: "production" })).rejects.toThrow("Email is not configured");
  });
});
