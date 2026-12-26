import type { MiddlewareHandler } from "hono";

/**
 * Holds an answer until `ms` have passed since the request arrived, so the
 * wait says nothing about the work behind it.
 *
 * Work that runs longer is not cut short, so a route behind this must keep
 * slow outside calls out of its answer.
 */
export function answerNoSoonerThan(ms: number): MiddlewareHandler {
  return async (_c, next) => {
    const arrived = performance.now();
    await next();
    const left = ms - (performance.now() - arrived);
    if (left > 0)
      await new Promise(resolve => setTimeout(resolve, left));
  };
}
