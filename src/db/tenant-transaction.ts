import { sql } from "drizzle-orm";

import { nudgingAfterCommit } from "@/lib/outbox-nudge";

import type { AppDb } from ".";

import { appDb } from ".";

/**
 * Runs `fn` in a transaction on the runtime connection, scoped to one school.
 *
 * The only place a tenant transaction is opened (CLAUDE.md §4). `withTenant`
 * uses it for the request, and each outbox job opens its own. Work queued
 * inside it (lib/outbox.ts) is started once it has committed.
 *
 * The transaction is the mechanism, not an implementation detail. `set_config`
 * with `is_local = true` scopes the setting to the transaction, so it is
 * discarded on COMMIT or ROLLBACK and cannot outlive the work. A plain `SET`
 * on a pooled connection would persist and hand the next borrower of the
 * connection the previous tenant's identity — the exact cross-tenant leak the
 * policies exist to prevent, reintroduced by the code that sets them up.
 */
export function runAsSchool<T>(schoolId: string, fn: (tx: AppDb) => Promise<T>): Promise<T> {
  return nudgingAfterCommit(() => appDb.transaction(async (tx) => {
    // Parameterised, not interpolated: the value cannot escape into the statement.
    await tx.execute(sql`SELECT set_config('app.school_id', ${schoolId}, true)`);
    return fn(tx);
  }));
}
