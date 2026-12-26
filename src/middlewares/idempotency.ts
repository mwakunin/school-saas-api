import type { Context } from "hono";

import { and, eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import { createHash } from "node:crypto";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppDb } from "@/db";
import type { TenantBindings } from "@/lib/types";

import { idempotentRequests } from "@/db/schema";
import { IDEMPOTENCY_HEADER } from "@/lib/constants";

/** Long enough to be unique (a uuid is 36), plain enough to log. */
const KEY_SHAPE = /^[\w.:-]{8,200}$/;

/**
 * For writes that must not happen twice: money recorded, texts sent.
 *
 * A double click, or a retry after the answer was lost on the way back, looks
 * exactly like a second payment. Nothing in the body can tell them apart — two
 * equal cash payments on one day are ordinary — so the caller says which it
 * is: one key per act, the same key when it tries that act again. The first
 * use does the work; every repeat is given the first answer.
 *
 * Required rather than optional. A caller that forgot it would otherwise get
 * the double payment, and nothing would say so.
 *
 * The claim is made in the request's own transaction, so it stands exactly
 * when the write does: a refused payment releases its key and can be corrected
 * under it. Two requests with one key at the same moment queue on the unique
 * index, and the second is answered with the first's result.
 *
 * Goes AFTER the role guard, so a caller who may not do this claims nothing.
 *
 * @param appliesTo which bodies need a key, for a route that can also preview.
 */
export function requireIdempotencyKey(appliesTo: (body: unknown) => boolean = () => true) {
  return createMiddleware<TenantBindings>(async (c, next) => {
    // Hono caches the body, so the route's own validator still reads it. A
    // body that is not JSON is that validator's to refuse, not this one's.
    const body = await c.req.json().catch(() => undefined);
    if (!appliesTo(body))
      return next();

    const key = c.req.header(IDEMPOTENCY_HEADER);
    if (!key || !KEY_SHAPE.test(key))
      return refuseKey(c, key);

    const claim = await claimKey(c, key);
    if (claim instanceof Response)
      return claim;

    await next();

    // An error status rolls the request back, and the claim with it.
    const answered = c.res;
    if (answered.status >= 400)
      return;

    await keepAnswer(c.var.db, claim, answered);

    // Work after the commit may replace the answer (the texts have now gone).
    // Registered last, so it runs once that work has finished.
    c.var.afterCommit(async (inTenant) => {
      if (c.res !== answered)
        await inTenant(tx => keepAnswer(tx, claim, c.res));
    });
  });
}

function refuseKey(c: Context<TenantBindings>, key: string | undefined) {
  return c.json({
    success: false as const,
    error: {
      name: "ZodError",
      issues: [{
        code: "custom" as const,
        path: [IDEMPOTENCY_HEADER],
        message: key
          ? "Use 8 to 200 letters, digits, or . _ : -"
          : "Send an Idempotency-Key header: a new one for each act, the same one to retry it",
      }],
    },
  }, HttpStatusCodes.UNPROCESSABLE_ENTITY);
}

/** The claim's id if this is the key's first use, else the answer to give instead. */
async function claimKey(c: Context<TenantBindings>, key: string): Promise<string | Response> {
  const db = c.var.db;
  const userId = c.var.user!.id;
  const request = `${c.req.method} ${c.req.path}`;
  const bodyHash = createHash("sha256").update(await c.req.text()).digest("hex");

  const [claimed] = await db
    .insert(idempotentRequests)
    .values({ schoolId: c.var.school.id, userId, key, request, bodyHash })
    .onConflictDoNothing()
    .returning({ id: idempotentRequests.id });

  if (claimed)
    return claimed.id;

  const [first] = await db
    .select()
    .from(idempotentRequests)
    .where(and(eq(idempotentRequests.userId, userId), eq(idempotentRequests.key, key)))
    .limit(1);

  // Replaying the first answer to a different request would tell a bursar that
  // the second family's money was recorded when it was not.
  if (!first?.answer || !first.status || first.request !== request || first.bodyHash !== bodyHash) {
    return c.json(
      { message: "This Idempotency-Key was already used for a different request. Use a new key for each act." },
      HttpStatusCodes.CONFLICT,
    );
  }

  return new Response(first.answer, {
    status: first.status,
    headers: { "content-type": "application/json", "idempotent-replayed": "true" },
  });
}

async function keepAnswer(db: AppDb, id: string, res: Response) {
  await db
    .update(idempotentRequests)
    .set({ status: res.status, answer: await res.clone().text() })
    .where(eq(idempotentRequests.id, id));
}
