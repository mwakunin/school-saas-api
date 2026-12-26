import createClient from "openapi-fetch";

import type { paths } from "./schema";

/**
 * The one way this app talks to the API. `schema.d.ts` is made from the API's
 * own description (`pnpm codegen`), so a change there is a type error here.
 *
 * Always this page's own address: the API reads the school from it, and the
 * session cookie belongs to it.
 */
export const api = createClient<paths>({
  baseUrl: typeof window === "undefined" ? "/api" : `${window.location.origin}/api`,
  // A connection that hangs is the same as no answer, and says so sooner.
  fetch: request => globalThis.fetch(request, { signal: AbortSignal.timeout(60_000) }),
});
