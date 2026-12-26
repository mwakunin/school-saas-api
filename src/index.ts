import { serve } from "@hono/node-server";

import app from "./app";
import env from "./env";
import { startOutboxSweep } from "./jobs/outbox-sweep";
import { drainOutbox } from "./jobs/outbox-worker";
import { errorLine } from "./lib/error-summary";
import { logger } from "./lib/logger";

startOutboxSweep({
  drain: drainOutbox,
  onError: err => logger.warn({ error: errorLine(err) }, "Could not work through the outbox; the next sweep will try again"),
});

const port = env.PORT;
// eslint-disable-next-line no-console
console.log(`Server is running on port http://localhost:${port}`);

serve({
  fetch: app.fetch,
  port,
});
