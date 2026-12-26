import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db, { appPool } from "@/db";
import {
  enrollments,
  guardians,
  reportCards,
  smsMessages,
  studentGuardians,
} from "@/db/schema";
import * as smsModule from "@/lib/sms";
import { sentSms } from "@/lib/sms";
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
 * SMS to guardians, and the record of what it cost.
 *
 * Every test here is really about one property: a send spends a school's money
 * and cannot be recalled. So the preview has to be the default, the families
 * left out have to be visible, and a parent with two guardians linked must not
 * be billed for twice.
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

async function seed(subdomain: string) {
  const school = await makeSchool({ subdomain });
  const blue = await makeStream(school, 4, "Blue");
  const admin = await signInAt(school.id, "admin");
  const bursar = await signInAt(school.id, "bursar");
  const term = school.terms[0];

  const pupils: Array<{
    student: Awaited<ReturnType<typeof makeStudent>>;
    guardian: { id: string; phone: string };
    enrollmentId: string;
  }> = [];
  for (const [n, name] of [["2026/001", "Wanjiku"], ["2026/002", "Otieno"]] as const) {
    const student = await makeStudent(school, n, { givenName: name, streamId: blue.id });
    const [guardian] = await db
      .insert(guardians)
      .values({
        schoolId: school.id,
        name: `Parent of ${name}`,
        phone: `+2547200000${String(pupils.length + 1).padStart(2, "0")}`,
      })
      .returning();
    await db.insert(studentGuardians).values({
      schoolId: school.id,
      studentId: student.id,
      guardianId: guardian.id,
      isPrimary: true,
    });
    const [enrolment] = await db
      .select({ id: enrollments.id })
      .from(enrollments)
      .where(eq(enrollments.studentId, student.id));

    pupils.push({ student, guardian, enrollmentId: enrolment.id });
  }

  return { school, blue, admin, bursar, term, pupils, subdomain };
}

describe("messaging", () => {
  beforeEach(async () => {
    await resetDb();
    sentSms.length = 0;
  });

  describe("the preview", () => {
    it("sends nothing unless asked, and shows the cost first", async () => {
      const ctx = await seed("alpha");

      const preview = await (await post("/sms/fee-reminders", {
        minBalanceCents: 0,
      }, jsonHeaders("alpha", ctx.bursar))).json();

      /*
       * The default that matters.
       *
       * Every other write in this codebase does the thing you asked for. This
       * one cannot be undone and costs money per recipient, so a bursar who
       * mistypes a filter has to see the count before the bill.
       */
      expect(preview.dryRun).toBe(true);
      expect(preview.batchId).toBeNull();
      expect(preview.sent).toBe(0);
      expect(sentSms).toHaveLength(0);

      expect(preview.recipients).toBe(2);
      expect(preview.estimatedCostCents).toBeGreaterThan(0);

      // Class-list order, so the same call previews the same family twice
      // running — both children share a family name, so the given name decides.
      expect(preview.sample.map((m: { body: string }) => m.body).join(" "))
        .toContain("Otieno");
      expect(preview.sample[0].body).toContain("Otieno");
    });

    it("names the families it would skip rather than passing over them", async () => {
      const ctx = await seed("alpha");
      // A child with nobody linked — the case that is invisible otherwise, and
      // that turns "we texted everyone" into "everyone we had a number for".
      await makeStudent(ctx.school, "2026/003", {
        givenName: "Achieng",
        streamId: ctx.blue.id,
      });

      const preview = await (await post("/sms/fee-reminders", {
        minBalanceCents: 0,
      }, jsonHeaders("alpha", ctx.bursar))).json();

      expect(preview.skipped).toContainEqual({
        admissionNumber: "2026/003",
        reason: "no_guardian",
      });
    });
  });

  describe("sending", () => {
    it("writes a row per message with the provider's own cost", async () => {
      const ctx = await seed("alpha");

      const result = await (await post("/sms/fee-reminders", {
        minBalanceCents: 0,
        dryRun: false,
      }, jsonHeaders("alpha", ctx.bursar))).json();

      expect(result.sent).toBe(2);
      expect(sentSms).toHaveLength(2);

      const rows = await db.select().from(smsMessages);
      expect(rows).toHaveLength(2);
      // The provider's figure, not our estimate: this is what a school will be
      // billed, and the estimate is only for the warning beforehand.
      expect(rows[0].costCents).toBe(80);
      expect(rows[0].status).toBe("sent");
      expect(rows[0].providerMessageId).toBeTruthy();
      expect(rows[0].batchId).toBe(result.batchId);
    });

    it("puts the admission number in a fee reminder", async () => {
      const ctx = await seed("alpha");
      await makeInvoice(ctx.school, ctx.pupils[0].student, { totalCents: 1_500_000 });

      await post("/sms/fee-reminders", {
        dryRun: false,
      }, jsonHeaders("alpha", ctx.bursar));

      /*
       * The cheapest thing we can do about the unmatched queue.
       *
       * The admission number IS the M-Pesa account reference (§5.3), and most
       * of what lands in reconciliation is a reference typed from memory. A
       * parent copying it out of the text gets it right.
       */
      expect(sentSms[0].body).toContain("2026/001");
      expect(sentSms[0].body).toContain("15,000");
    });

    it("texts one guardian per child, not every guardian linked", async () => {
      const ctx = await seed("alpha");
      const [second] = await db
        .insert(guardians)
        .values({
          schoolId: ctx.school.id,
          name: "Second parent",
          phone: "+254720999999",
        })
        .returning();
      await db.insert(studentGuardians).values({
        schoolId: ctx.school.id,
        studentId: ctx.pupils[0].student.id,
        guardianId: second.id,
        isPrimary: false,
      });

      await post("/sms/fee-reminders", {
        minBalanceCents: 0,
        dryRun: false,
      }, jsonHeaders("alpha", ctx.bursar));

      // Two children, two messages — not three. Sending the same reminder to
      // both parents of one child is the complaint the guardians table exists
      // to prevent, and it would double the bill for the privilege.
      expect(sentSms).toHaveLength(2);
      expect(sentSms.map(m => m.to)).not.toContain("+254720999999");
    });

    it("skips families below the threshold", async () => {
      const ctx = await seed("alpha");
      await makeInvoice(ctx.school, ctx.pupils[0].student, { totalCents: 1_500_000 });

      const result = await (await post("/sms/fee-reminders", {
        dryRun: false,
      }, jsonHeaders("alpha", ctx.bursar))).json();

      // Chasing a family who owes nothing costs money and trust. Only the one
      // with an invoice gets a text.
      expect(result.sent).toBe(1);
      expect(result.skipped).toContainEqual({
        admissionNumber: "2026/002",
        reason: "no_balance",
      });
    });
  });

  describe("a send that is cut short, or repeated", () => {
    let release = () => {};
    afterEach(() => {
      // Even when the test failed: a send left waiting would hold up the next one.
      release();
      vi.restoreAllMocks();
    });

    const reminder = { minBalanceCents: 0, dryRun: false };

    it("has every message on record before the first one leaves", async () => {
      const ctx = await seed("alpha");
      const seenAtEachSend: Array<{ recorded: number; busy: number }> = [];

      // Read from another connection, which is what survives if this process
      // dies: it sees only what was committed.
      vi.spyOn(smsModule, "sendSms").mockImplementation(async ({ to }) => {
        const rows = await db.select().from(smsMessages);
        seenAtEachSend.push({
          recorded: rows.length,
          busy: appPool.totalCount - appPool.idleCount,
        });
        return { to, providerMessageId: "id", accepted: true, costCents: 80, reason: null };
      });

      await post("/sms/fee-reminders", reminder, jsonHeaders("alpha", ctx.bursar));

      /*
       * The rows used to be written in the request's own transaction, so none
       * was visible until every family had been texted. A crash, or a deploy,
       * halfway through took the record of who had been reached with it.
       *
       * And no connection is held while the provider is waited on: a pool of
       * ten would otherwise be ten sends away from stopping the API.
       */
      expect(seenAtEachSend).toEqual([
        { recorded: 2, busy: 0 },
        { recorded: 2, busy: 0 },
      ]);
    });

    it("keeps each family's outcome as it happens", async () => {
      const ctx = await seed("alpha");
      const statuses: string[][] = [];

      vi.spyOn(smsModule, "sendSms").mockImplementation(async ({ to }) => {
        const rows = await db.select().from(smsMessages);
        statuses.push(rows.map(r => r.status).sort());
        return { to, providerMessageId: "id", accepted: true, costCents: 80, reason: null };
      });

      await post("/sms/fee-reminders", reminder, jsonHeaders("alpha", ctx.bursar));

      expect(statuses).toEqual([["queued", "queued"], ["queued", "sent"]]);
    });

    it("texts nobody twice when the same send is repeated", async () => {
      const ctx = await seed("alpha");
      const headers = jsonHeaders("alpha", ctx.bursar);

      const first = await (await post("/sms/fee-reminders", reminder, headers)).json();
      const again = await (await post("/sms/fee-reminders", reminder, headers)).json();

      expect(first).toMatchObject({ sent: 2, pending: 0 });
      expect(again).toEqual(first);
      expect(sentSms).toHaveLength(2);
      expect(await db.select().from(smsMessages)).toHaveLength(2);
    });

    it("answers a repeat that arrives while the first is still sending", async () => {
      const ctx = await seed("alpha");
      const headers = jsonHeaders("alpha", ctx.bursar);

      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = () => {};
      const sending = new Promise<void>((resolve) => {
        started = resolve;
      });
      const spy = vi.spyOn(smsModule, "sendSms").mockImplementation(async ({ to }) => {
        started();
        await held;
        return { to, providerMessageId: "id", accepted: true, costCents: 80, reason: null };
      });

      const first = Promise.resolve(post("/sms/fee-reminders", reminder, headers));
      await sending;
      const repeat = await (await post("/sms/fee-reminders", reminder, headers)).json();

      // The bursar's browser gave up and tried again. It is told the batch is
      // on its way, not sent off to text everybody a second time.
      expect(repeat).toMatchObject({ recipients: 2, sent: 0, failed: 0, pending: 2 });

      release();
      const done = await (await first).json();
      expect(done).toMatchObject({ batchId: repeat.batchId, sent: 2, pending: 0 });
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it("will not send without a key, but will preview without one", async () => {
      const ctx = await seed("alpha");
      const { "idempotency-key": _fresh, ...headers } = jsonHeaders("alpha", ctx.bursar);

      const refused = await post("/sms/fee-reminders", reminder, headers);
      expect(refused.status).toBe(422);
      expect(sentSms).toHaveLength(0);

      const preview = await post("/sms/fee-reminders", { minBalanceCents: 0 }, headers);
      expect(preview.status).toBe(200);
    });

    it("lets a preview and the send that follows it share a key", async () => {
      const ctx = await seed("alpha");
      const headers = jsonHeaders("alpha", ctx.bursar);

      await post("/sms/fee-reminders", { minBalanceCents: 0 }, headers);
      const result = await (await post("/sms/fee-reminders", reminder, headers)).json();

      expect(result.sent).toBe(2);
    });
  });

  describe("results notices", () => {
    it("will not tell a parent to look at a report card that is not released", async () => {
      const ctx = await seed("alpha");

      const preview = await (await post("/sms/results-notice", {
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin))).json();

      /*
       * `releasedAt` gates parent visibility everywhere else, so honouring it
       * here keeps the text and the portal telling the same story. Sending
       * families to look at nothing is worse than not texting.
       */
      expect(preview.recipients).toBe(0);
      expect(preview.skipped.every((s: { reason: string }) => s.reason === "no_report_card"))
        .toBe(true);
    });

    it("reaches a family once the report card is released", async () => {
      const ctx = await seed("alpha");
      await db.insert(reportCards).values({
        schoolId: ctx.school.id,
        enrollmentId: ctx.pupils[0].enrollmentId,
        termId: ctx.term.id,
        snapshot: { learningAreas: [] },
        finalisedAt: new Date(),
        releasedAt: new Date(),
      });

      const result = await (await post("/sms/results-notice", {
        termId: ctx.term.id,
        dryRun: false,
      }, jsonHeaders("alpha", ctx.admin))).json();

      // The other child has no released card and is skipped with a reason, so
      // the two halves of the gate are visible in one answer.
      expect(result.sent).toBe(1);
      expect(sentSms[0].body).toContain("Wanjiku");
      expect(result.skipped).toEqual([
        { admissionNumber: "2026/002", reason: "no_report_card" },
      ]);
    });

    it("is the head's send, not the bursar's", async () => {
      const ctx = await seed("alpha");

      const res = await post("/sms/results-notice", {
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.bursar));

      expect(res.status).toBe(403);
    });
  });

  describe("when the provider fails", () => {
    it("records the failure and carries on to the next family", async () => {
      const ctx = await seed("alpha");

      /*
       * One bad number must not abandon the rest of the batch.
       *
       * Letting the send throw would leave the remaining families unmessaged
       * with no record of who was reached — and a bursar with no way to tell
       * which half to retry. The row is written before the provider is called
       * precisely so the failure survives as evidence.
       */
      const spy = vi.spyOn(smsModule, "sendSms").mockImplementationOnce(() => {
        throw new Error("Africa's Talking is unreachable");
      });

      const result = await (await post("/sms/fee-reminders", {
        minBalanceCents: 0,
        dryRun: false,
      }, jsonHeaders("alpha", ctx.bursar))).json();

      expect(result.failed).toBe(1);
      expect(result.sent).toBe(1);

      const rows = await db.select().from(smsMessages);
      expect(rows).toHaveLength(2);
      const failure = rows.find(r => r.status === "failed");
      expect(failure?.statusReason).toContain("unreachable");
      expect(failure?.costCents).toBeNull();

      spy.mockRestore();
    });
  });

  describe("what it cost", () => {
    it("totals the spend for a selection", async () => {
      const ctx = await seed("alpha");
      await post("/sms/fee-reminders", {
        minBalanceCents: 0,
        dryRun: false,
      }, jsonHeaders("alpha", ctx.bursar));

      const listed = await (await app.request("/sms", {
        headers: tenantHeaders("alpha", ctx.bursar),
      })).json();

      // "What are we spending on SMS" is the question §6 says this table
      // exists to answer, so the total travels with the list.
      expect(listed.total).toBe(2);
      expect(listed.totalCostCents).toBe(160);
    });

    it("reports nothing spent as zero rather than as unknown", async () => {
      const ctx = await seed("alpha");

      const listed = await (await app.request("/sms", {
        headers: tenantHeaders("alpha", ctx.bursar),
      })).json();

      // A null here would make "we have spent nothing" and "we cannot tell"
      // look the same on a screen.
      expect(listed.totalCostCents).toBe(0);
    });
  });

  describe("isolation", () => {
    it("shows one school none of another's messages", async () => {
      const alpha = await seed("alpha");
      const beta = await seed("beta");

      await post("/sms/fee-reminders", {
        minBalanceCents: 0,
        dryRun: false,
      }, jsonHeaders("beta", beta.bursar));

      const listed = await (await app.request("/sms", {
        headers: tenantHeaders("alpha", alpha.bursar),
      })).json();

      expect(listed.messages).toHaveLength(0);
      expect(await db.select().from(smsMessages).where(eq(smsMessages.schoolId, beta.school.id)))
        .toHaveLength(2);
    });
  });
});
