import pino from "pino";
import pretty from "pino-pretty";

import env from "@/env";

/**
 * Headers that carry a sign-in, removed before a line is written.
 *
 * hono-pino logs every request header, and a session cookie in a log is a
 * session anyone who can read the log may use.
 */
export const REDACTED_PATHS = [
  "req.headers.cookie",
  "req.headers.authorization",
  "res.headers[\"set-cookie\"]",
];

/**
 * The process's one logger: request lines (middlewares/pino-logger.ts), and
 * work done outside a request, such as the outbox worker.
 *
 * Log ids, never the people they belong to.
 */
export const logger = pino({
  level: env.LOG_LEVEL || "info",
  redact: { paths: REDACTED_PATHS, censor: "[redacted]" },
}, env.NODE_ENV === "production" ? undefined : pretty());
