import type { AddressInfo } from "node:net";

import { once } from "node:events";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What a failed send says about whether the text went.
 *
 * Everything that retries a text rests on this answer: "not sent" is sent
 * again, and a family gets the same text twice if that was wrong.
 */
vi.mock("@/env", () => ({
  default: { NODE_ENV: "production", AT_ENV: "sandbox", AT_USERNAME: "u", AT_API_KEY: "k" },
}));

const { sendSms, SmsError } = await import("./sms");

const send = () => sendSms({ to: "+254700000001", body: "Hello" }).then(() => null, (err: unknown) => err);

describe("a text the provider did not confirm", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [429, "not_sent"],
    [503, "not_sent"],
    [401, "refused"],
    [400, "refused"],
    [500, "unknown"],
    [502, "unknown"],
    [504, "unknown"],
  ])("answered %i is %s", async (status, outcome) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<html>", { status }));

    const err = await send();

    expect(err).toBeInstanceOf(SmsError);
    expect(err).toMatchObject({ outcome, message: `Africa's Talking returned ${status}` });
  });

  it("was not sent if nothing was listening", async () => {
    // A real refused connection, so the error has the shape Node gives it: a
    // port that was free a moment ago, and that nothing has taken since.
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, "close");

    const really = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => really(`http://127.0.0.1:${port}/`, init));

    expect(await send()).toMatchObject({ outcome: "not_sent" });
  });

  it("was not sent if the name did not resolve", async () => {
    const really = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => really("http://nowhere.invalid/", init));

    expect(await send()).toMatchObject({ outcome: "not_sent" });
  });

  it("may have been sent if the connection was lost, or the wait ran out", async () => {
    const spy = vi.spyOn(globalThis, "fetch");

    spy.mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    }));
    expect(await send()).toMatchObject({ outcome: "unknown" });

    spy.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    expect(await send()).toMatchObject({ outcome: "unknown" });
  });

  it("may have been sent if the answer cannot be read", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not json", { status: 200 }));

    expect(await send()).toMatchObject({ outcome: "unknown" });
  });
});
