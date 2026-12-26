import { and, eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AfterCommit, AppBindings, TenantBindings } from "@/lib/types";

import db from "@/db";
import { memberships, schools } from "@/db/schema";
import { runAsSchool } from "@/db/tenant-transaction";
import env from "@/env";
import { subdomainFrom } from "@/lib/subdomain";

/**
 * Tenant resolution, in three steps that must happen in this order:
 *
 *   withTenant      Host header -> school. Opens the transaction that carries
 *                   `app.school_id`, which is what every RLS policy reads.
 *   withMembership  this user's role AT this school.
 *   requireMembershipRole(...)  authorization, in lib/../middlewares/auth.ts
 *
 * Handlers then use `c.var.db` and never import the module-level connection.
 */

/**
 * Resolves a subdomain to a school, on the OWNER connection.
 *
 * This is the one read in the whole request path that deliberately bypasses
 * row-level security, and it has to: the policy on `schools` is
 * `id = app_current_school()`, and the id is precisely what is not known yet.
 * A tenant-scoped connection cannot perform its own bootstrap.
 *
 * It is safe because of what it is, not because of where it sits: it selects
 * three non-secret columns for the single school the request is already
 * addressed to by name, and returns nothing else. It cannot be steered to
 * another tenant's rows, and it never touches `mpesa_credentials`.
 *
 * Keep it the only such read. `db-access.test.ts` asserts that the owner
 * connection is imported by an allowlist of files, and this is on it.
 */
async function resolveSchool(subdomain: string) {
  const [row] = await db
    .select({
      id: schools.id,
      name: schools.name,
      status: schools.status,
    })
    .from(schools)
    .where(eq(schools.subdomain, subdomain))
    .limit(1);

  return row;
}

/**
 * Resolves the school from the subdomain and opens the tenant transaction.
 *
 * `runAsSchool` sets `app.school_id` for the transaction and no longer, which
 * is what every policy reads. Holding it open across `await next()` also makes
 * each request atomic: a handler that throws halfway through leaves nothing
 * behind.
 *
 * Work left with `c.var.afterCommit` runs once that transaction has committed
 * and given its connection back.
 */
export const withTenant = createMiddleware<TenantBindings>(async (c, next) => {
  const subdomain = subdomainFrom(c.req.header("host"), env.ROOT_DOMAIN);

  if (!subdomain) {
    return c.json(
      { message: "No school found for this address" },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  const school = await resolveSchool(subdomain);

  // Unknown subdomain and suspended school are answered differently on
  // purpose: a suspended school's staff need to know why they are locked out,
  // whereas an unknown one must not confirm whether it exists.
  if (!school) {
    return c.json(
      { message: "No school found for this address" },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (school.status === "suspended") {
    return c.json(
      { message: "This school's account is suspended. Please contact support." },
      HttpStatusCodes.FORBIDDEN,
    );
  }

  /*
   * One transaction per request, however many routers register this.
   *
   * Every tenant router mounts at `/` and registers its middleware at `/*`, so
   * this runs once for each router mounted at or before the matched route —
   * and without this guard each of those opened ANOTHER top-level transaction
   * on another pooled connection. Measured: a request to `/memberships`, the
   * ninth router, held nine connections; `/school`, the first, held one. With
   * a default pool of ten, two concurrent requests to a late route exhausted
   * it and returned "timeout exceeded when trying to connect".
   *
   * That is a load-bearing bug rather than an inefficiency: it caps the whole
   * application at roughly one in-flight request. Returning early keeps the
   * first transaction — the one whose `tx` every handler already reads from
   * `c.var.db` — and makes the rest no-ops.
   */
  if (c.var.db)
    return next();

  const afterCommit: AfterCommit[] = [];

  const committed = await runAsSchool(school.id, async (tx) => {
    c.set("school", school);
    c.set("db", tx);
    c.set("afterCommit", work => void afterCommit.push(work));

    await next();

    /*
     * A handler that returns 4xx/5xx without throwing would otherwise commit
     * whatever it wrote first. Rolling back on an error status keeps "the
     * request failed" and "nothing was persisted" the same statement, which
     * is what makes a half-finished fee allocation impossible.
     *
     * Thrown errors already roll back — this is only for the returned kind.
     */
    if (c.res.status >= 400)
      throw new RollbackOnErrorStatus(c.res.status);

    return true;
  }).catch((err) => {
    // The rollback did its job; the response the handler built still stands.
    if (err instanceof RollbackOnErrorStatus)
      return false;
    throw err;
  });

  if (!committed)
    return;

  for (const work of afterCommit) {
    const answer = await work(fn => runAsSchool(school.id, fn));
    if (answer)
      c.res = answer;
  }
});

/** Internal signal: unwind the transaction but keep the handler's response. */
class RollbackOnErrorStatus extends Error {
  constructor(readonly status: number) {
    super(`Rolled back on ${status}`);
    this.name = "RollbackOnErrorStatus";
  }
}

/**
 * Loads the signed-in user's membership at the resolved school.
 *
 * Runs on the tenant connection, so the membership row is itself subject to
 * RLS — a user's membership at some *other* school is invisible here and
 * cannot be mistaken for authorization at this one.
 *
 * Requires `withTenant` and `withSession` to have run.
 */
export const withMembership = createMiddleware<TenantBindings>(async (c, next) => {
  // Same reasoning as `withTenant`: this is registered at `/*` by several
  // routers, and re-running it would re-query the same memberships.
  if (c.var.membership)
    return next();

  const user = c.var.user;

  if (!user) {
    return c.json(
      { message: "Not signed in" },
      HttpStatusCodes.UNAUTHORIZED,
    );
  }

  const rows = await c.var.db
    .select({
      id: memberships.id,
      role: memberships.role,
      schoolId: memberships.schoolId,
    })
    .from(memberships)
    .where(and(
      eq(memberships.userId, user.id),
      eq(memberships.isActive, true),
    ));

  /*
   * Loads the membership; does NOT refuse. `requireMembershipRole` refuses.
   *
   * This used to 404 here, which made the two inseparable — and that broke the
   * parent portal, where the whole point of `POST /portal/claim` is that a
   * parent arrives with no membership and the claim is what grants them one.
   * Behind a rejecting `withMembership` the route was unreachable by anybody
   * who needed it.
   *
   * The 404 has moved rather than gone: an empty role set is refused by the
   * guard with NOT_FOUND, so a signed-in stranger still cannot tell a school
   * that exists from one that does not. Every tenant route carries a guard, so
   * nothing becomes reachable that was not before — except the routes that
   * deliberately ask only for a session.
   *
   * One person may hold several roles at one school (§5.1 keeps a teacher who
   * is also a parent on one login), so this is a set and authorization asks
   * whether it intersects what a route allows.
   */
  c.set("membership", {
    schoolId: c.var.school.id,
    roles: rows.map(r => r.role),
  });

  await next();
});

/** Convenience for mounting: session, then tenant, then membership. */
export const tenantChain = [withTenant, withMembership] as const;

export type { AppBindings };
