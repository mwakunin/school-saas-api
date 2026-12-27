import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db, { appPool } from "@/db";
import { auditLog, enrollments } from "@/db/schema";
import { recordAudit } from "@/lib/audit";
import { pgErrorCode } from "@/lib/db-errors";
import {
  makeInvoice,
  makeSchool,
  makeStream,
  makeStudent,
  resetDb,
  signInAt,
  tenantHeaders,
} from "@/test/helpers";

/**
 * Who changed a mark, who reversed a payment, who released a report card.
 *
 * CLAUDE.md §6 names those three and calls this both a safeguard and a sales
 * point. It is only either if two things hold: the entry commits with the
 * action it describes, and nobody — including the application — can go back
 * and change it afterwards.
 */
/** A fresh idempotency key per call: each one is its own act, never a retry. */
function jsonHeaders(subdomain: string, user: TestUser) {
  return {
    "content-type": "application/json",
    "idempotency-key": crypto.randomUUID(),
    ...tenantHeaders(subdomain, user),
  };
}

function post(path: string, body: unknown, headers: Record<string, string>) {
  return app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
}

interface Entry {
  actorId: string;
  entityId: string;
  summary: string;
  detail: Record<string, any>;
}

/** The trail for one kind of act, newest first, as a head reads it. */
async function entries(subdomain: string, admin: TestUser, action: string): Promise<Entry[]> {
  const res = await app.request(`/audit-log?action=${action}`, {
    headers: tenantHeaders(subdomain, admin),
  });
  return (await res.json()).entries;
}

async function seed(subdomain: string) {
  const school = await makeSchool({ subdomain });
  const blue = await makeStream(school, 4, "Blue");
  const admin = await signInAt(school.id, "admin");
  const bursar = await signInAt(school.id, "bursar");
  const student = await makeStudent(school, "2026/001", {
    givenName: "Wanjiku",
    streamId: blue.id,
  });

  return { school, blue, admin, bursar, student, subdomain };
}

describe("audit log", () => {
  beforeEach(async () => {
    await resetDb();
  });

  describe("what it records", () => {
    it("names who reversed a payment and why", async () => {
      const ctx = await seed("alpha");

      const payment = await (await post("/payments", {
        studentId: ctx.student.id,
        method: "cash",
        amountCents: 500_000,
      }, jsonHeaders("alpha", ctx.bursar))).json();

      await post(`/payments/${payment.id}/reverse`, {
        reason: "Recorded against the wrong child",
      }, jsonHeaders("alpha", ctx.bursar));

      const listed = await (await app.request(
        `/audit-log?entityType=payment&entityId=${payment.id}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      const reversal = listed.entries.find(
        (e: { action: string }) => e.action === "payment.reversed",
      );

      // "Who reversed this, and why" is what a head is asked when a family
      // says the money left their phone. The answer has to be in a screen.
      expect(reversal).toBeDefined();
      expect(reversal.actorId).toBe(ctx.bursar.id);
      expect(reversal.summary).toContain("wrong child");
      expect(reversal.detail.reason).toBe("Recorded against the wrong child");
    });

    it("names the child an entry is about, however it points at them", async () => {
      const ctx = await seed("alpha");
      const headers = jsonHeaders("alpha", ctx.bursar);
      await post("/payments", { studentId: ctx.student.id, method: "cash", amountCents: 500_000 }, headers);
      const invoice = await makeInvoice(ctx.school, ctx.student, { totalCents: 1_500_000 });
      await post(`/invoices/${invoice.id}/void`, { reason: "Raised twice" }, headers);
      const [placement] = await db.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.studentId, ctx.student.id));
      const entry = { schoolId: ctx.school.id, entityType: "report_card", summary: "Released a report card" };
      await db.insert(auditLog).values([
        { ...entry, action: "report_card.released", detail: { enrollmentId: placement.id } },
        { ...entry, action: "sms.queued" },
      ]);

      const { entries } = await (await app.request("/audit-log", { headers: tenantHeaders("alpha", ctx.admin) })).json();
      const named = Object.fromEntries(entries.map((e: { action: string; pupil: { admissionNumber: string } | null }) => [e.action, e.pupil?.admissionNumber ?? null]));

      expect(named).toEqual({
        "payment.recorded": "2026/001",
        "invoice.voided": "2026/001",
        "report_card.released": "2026/001",
        "sms.queued": null,
      });
    });

    it("records the invoice void alongside it", async () => {
      const ctx = await seed("alpha");
      const invoice = await makeInvoice(ctx.school, ctx.student, { totalCents: 1_500_000 });

      await post(`/invoices/${invoice.id}/void`, {
        reason: "Duplicate of the term's real invoice",
      }, jsonHeaders("alpha", ctx.bursar));

      const listed = await (await app.request("/audit-log?action=invoice.voided", {
        headers: tenantHeaders("alpha", ctx.admin),
      })).json();

      expect(listed.entries).toHaveLength(1);
      expect(listed.entries[0].entityId).toBe(invoice.id);
    });

    it("records a discount with what the invoice came to before and after", async () => {
      const ctx = await seed("alpha");
      const invoice = await makeInvoice(ctx.school, ctx.student, { totalCents: 1_500_000 });

      const res = await post(`/invoices/${invoice.id}/lines`, {
        description: "Bursary",
        amountCents: -1_400_000,
      }, jsonHeaders("alpha", ctx.bursar));
      expect(res.status).toBe(201);

      const [entry] = await entries("alpha", ctx.admin, "invoice.adjusted");

      // Forgiving fees moves money exactly as reversing a payment does, and is
      // quieter: nothing leaves the till for anybody to miss.
      expect(entry.entityId).toBe(invoice.id);
      expect(entry.actorId).toBe(ctx.bursar.id);
      expect(entry.summary).toContain("Bursary");
      expect(entry.detail).toEqual({
        studentId: ctx.student.id,
        description: "Bursary",
        amountCents: -1_400_000,
        totalBeforeCents: 1_500_000,
        totalAfterCents: 100_000,
      });
    });

    it("records every change to a fee, with the old figure", async () => {
      const ctx = await seed("alpha");
      const grade4 = ctx.school.gradeLevels.find(g => g.sequence === 4)!;

      const structure = await (await post("/fee-structures", {
        termId: ctx.school.terms[0].id,
        gradeLevelId: grade4.id,
        boardingStatus: "day",
        items: [{ name: "Tuition", amountCents: 1_500_000 }],
      }, jsonHeaders("alpha", ctx.bursar))).json();

      const withLunch = await (await post(`/fee-structures/${structure.id}/items`, {
        name: "Lunch",
        amountCents: 300_000,
        isOptional: true,
      }, jsonHeaders("alpha", ctx.bursar))).json();
      const item = (name: string) =>
        withLunch.items.find((i: { name: string }) => i.name === name);

      await app.request(`/fee-items/${item("Tuition").id}`, {
        method: "PATCH",
        headers: jsonHeaders("alpha", ctx.bursar),
        body: JSON.stringify({ amountCents: 1_200_000 }),
      });
      await app.request(`/fee-items/${item("Lunch").id}`, {
        method: "DELETE",
        headers: jsonHeaders("alpha", ctx.bursar),
      });

      const recorded = await entries("alpha", ctx.admin, "fees.changed");
      expect(recorded).toHaveLength(4);
      expect(recorded.every(e => e.entityId === structure.id)).toBe(true);

      // An invoice copies the fee when it is made, so the entry is the only
      // place that still says what the fee was.
      const lowered = recorded.find(e => e.detail.change === "updated")!;
      expect(lowered.detail.before).toMatchObject({ name: "Tuition", amountCents: 1_500_000 });
      expect(lowered.detail.after).toMatchObject({ name: "Tuition", amountCents: 1_200_000 });

      const removed = recorded.find(e => e.detail.change === "removed")!;
      expect(removed.detail.before).toMatchObject({ name: "Lunch", amountCents: 300_000 });

      // Two fees may share a name and an amount, so only the id says which.
      expect(lowered.detail.after.id).toBe(item("Tuition").id);
      expect(removed.detail.before.id).toBe(item("Lunch").id);
      const [added, created] = ["added", "created"].map(change =>
        recorded.find(e => e.detail.change === change)!);
      expect(added.detail.after.id).toBe(item("Lunch").id);
      expect(created.detail.items[0].id).toBe(item("Tuition").id);
    });

    it("records a term's invoicing once, and a preview of it not at all", async () => {
      const ctx = await seed("alpha");
      const grade4 = ctx.school.gradeLevels.find(g => g.sequence === 4)!;
      await post("/fee-structures", {
        termId: ctx.school.terms[0].id,
        gradeLevelId: grade4.id,
        boardingStatus: "day",
        items: [{ name: "Tuition", amountCents: 1_500_000 }],
      }, jsonHeaders("alpha", ctx.bursar));

      const run = (dryRun: boolean) => post("/invoices/generate", {
        termId: ctx.school.terms[0].id,
        issuedOn: "2026-01-06",
        dryRun,
      }, jsonHeaders("alpha", ctx.bursar));

      await run(true);
      expect(await entries("alpha", ctx.admin, "invoices.generated")).toHaveLength(0);

      await run(false);
      // Nobody is left to bill, so the second press did nothing worth recording.
      await run(false);

      const recorded = await entries("alpha", ctx.admin, "invoices.generated");
      expect(recorded).toHaveLength(1);
      expect(recorded[0].entityId).toBe(ctx.school.terms[0].id);
      expect(recorded[0].detail).toMatchObject({ created: 1, totalBilledCents: 1_500_000 });
    });

    it("records a paybill change with both numbers and neither secret", async () => {
      const ctx = await seed("alpha");
      const configure = (shortcode: string) => app.request("/mpesa/settings", {
        method: "PUT",
        headers: jsonHeaders("alpha", ctx.admin),
        body: JSON.stringify({
          shortcode,
          consumerKey: "a-consumer-key",
          consumerSecret: "a-consumer-secret",
          registerUrls: false,
        }),
      });

      expect((await configure("600111")).status).toBe(200);
      expect((await configure("600222")).status).toBe(200);

      const recorded = await entries("alpha", ctx.admin, "mpesa.settings_changed");
      expect(recorded).toHaveLength(2);

      // Whoever controls this number receives every parent's fees.
      const [latest] = recorded;
      expect(latest.actorId).toBe(ctx.admin.id);
      expect(latest.summary).toContain("600111");
      expect(latest.summary).toContain("600222");
      expect(latest.detail).toEqual({ shortcodeBefore: "600111", shortcodeAfter: "600222" });
      expect(JSON.stringify(recorded)).not.toContain("a-consumer");
    });

    it("lists changes in the order they were made, not the order requests began", async () => {
      /*
       * Two people save the paybill. The one who started first waits for the
       * other, so theirs is the change that stands, and it must read as the
       * latest.
       */
      const ctx = await seed("alpha");
      const change = (summary: string) => ({
        schoolId: ctx.school.id,
        action: "mpesa.settings_changed" as const,
        entityType: "school",
        summary,
      });

      await db.transaction(async (startedFirst) => {
        await startedFirst.execute(sql`select now()`);
        await db.transaction(startedSecond => recordAudit(startedSecond, change("made first")));
        await recordAudit(startedFirst, change("made last"));
      });

      const recorded = await entries("alpha", ctx.admin, "mpesa.settings_changed");
      expect(recorded.map(e => e.summary)).toEqual(["made last", "made first"]);
    });

    it("resolves the actor to a name, not an opaque id", async () => {
      const ctx = await seed("alpha");
      const invoice = await makeInvoice(ctx.school, ctx.student, { totalCents: 1_500_000 });
      await post(`/invoices/${invoice.id}/void`, {
        reason: "Duplicate",
      }, jsonHeaders("alpha", ctx.bursar));

      const listed = await (await app.request("/audit-log", {
        headers: tenantHeaders("alpha", ctx.admin),
      })).json();

      // A screen showing `f7bCmzho...` answers nobody's question, and being
      // readable by a head is the whole value of the table.
      expect(listed.entries[0]).toHaveProperty("actorName");
    });
  });

  describe("what makes it evidence", () => {
    it("cannot be edited by the runtime role", async () => {
      const ctx = await seed("alpha");
      const invoice = await makeInvoice(ctx.school, ctx.student, { totalCents: 1_500_000 });
      await post(`/invoices/${invoice.id}/void`, {
        reason: "Duplicate",
      }, jsonHeaders("alpha", ctx.bursar));

      const [entry] = await db.select().from(auditLog);

      /*
       * On the runtime connection, which is what the application actually
       * uses. A log the app can rewrite is evidence of nothing — and the
       * person who wishes an entry said something different is precisely the
       * person who must not be able to change it. The privilege simply is not
       * granted, so no handler bug can either.
       */
      const client = await appPool.connect();
      try {
        await client.query("SELECT set_config('app.school_id', $1, false)", [ctx.school.id]);

        const edit = await client
          .query(`UPDATE audit_log SET summary = 'nothing happened' WHERE id = $1`, [entry.id])
          .then(() => null, (e: unknown) => e);
        expect(pgErrorCode(edit)).toBe("42501");

        const remove = await client
          .query(`DELETE FROM audit_log WHERE id = $1`, [entry.id])
          .then(() => null, (e: unknown) => e);
        expect(pgErrorCode(remove)).toBe("42501");
      }
      finally {
        client.release();
      }

      const [unchanged] = await db.select().from(auditLog).where(eq(auditLog.id, entry.id));
      expect(unchanged.summary).toBe(entry.summary);
    });

    it("does not survive an action that was rolled back", async () => {
      const ctx = await seed("alpha");

      /*
       * The entry commits with the change or not at all.
       *
       * `withTenant` rolls the request transaction back on an error status, so
       * a failed reversal must leave no trace claiming it happened. An audit
       * log that recorded attempts as facts would be worse than none.
       */
      const res = await post("/payments/00000000-0000-0000-0000-000000000000/reverse", {
        reason: "Nothing to reverse",
      }, jsonHeaders("alpha", ctx.bursar));

      expect(res.status).toBe(404);

      const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(auditLog);
      expect(n).toBe(0);
    });
  });

  describe("who may read it", () => {
    it("is the head's, not the bursar's", async () => {
      const ctx = await seed("alpha");

      // The people it is a check ON must not be the ones browsing it for what
      // was noticed.
      const res = await app.request("/audit-log", {
        headers: tenantHeaders("alpha", ctx.bursar),
      });
      expect(res.status).toBe(403);
    });

    it("shows one school none of another's entries", async () => {
      const alpha = await seed("alpha");
      const beta = await seed("beta");

      const invoice = await makeInvoice(beta.school, beta.student, { totalCents: 1_500_000 });
      await post(`/invoices/${invoice.id}/void`, {
        reason: "Duplicate",
      }, jsonHeaders("beta", beta.bursar));

      const listed = await (await app.request("/audit-log", {
        headers: tenantHeaders("alpha", alpha.admin),
      })).json();

      expect(listed.entries).toHaveLength(0);
      expect(listed.total).toBe(0);
    });
  });
});
