import { Hono } from "hono";
import { pinoLogger } from "hono-pino";
import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";

import { REDACTED_PATHS } from "./logger";

describe("the request log", () => {
  it("leaves out whatever would sign somebody in", async () => {
    let written = "";
    const app = new Hono();
    app.use(pinoLogger({
      pino: pino({ redact: { paths: REDACTED_PATHS, censor: "[redacted]" } }, new Writable({
        write(chunk, _encoding, done) {
          written += String(chunk);
          done();
        },
      })),
    }));
    app.get("/", c => c.text("ok", 200, { "set-cookie": "session=fresh-secret" }));

    await app.request("/", {
      headers: { "cookie": "session=old-secret", "authorization": "Bearer api-secret", "x-kept": "kept" },
    });

    expect(written).toContain("kept");
    expect(written).not.toContain("secret");
  });
});
