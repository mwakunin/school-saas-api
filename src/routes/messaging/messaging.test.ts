import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db, { appPool, pool } from "@/db";
import {
  enrollments,
  guardians,
  outbox,
  reportCards,
  smsMessages,
  studentGuardians,
  user as userTable,
} from "@/db/schema";
import { drainOutbox, MAX_ATTEMPTS } from "@/jobs/outbox-worker";
import * as smsModule from "@/lib/sms";
import { sentSms, SmsError } from "@/lib/sms";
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

type Seeded = Awaited<ReturnType<typeof seed>>;

/** Sends fee reminders for real, and waits for them to have gone. */
async function sendReminders(ctx: Seeded, body: Record<string, unknown> = {}) {
  const res = await post("/sms/fee-reminders", { dryRun: false, ...body }, jsonHeaders(ctx.subdomain, ctx.bursar));
  await drainOutbox();
  return res.json();
}

/** One batch as the bursar's screen reads it. */
async function batch(ctx: Seeded, batchId: string, status?: string) {
  const res = await app.request(`/sms?batchId=${batchId}${status ? `&status=${status}` : ""}`, {
    headers: tenantHeaders(ctx.subdomain, ctx.bursar),
  });
  return res.json();
}

describe("messaging", () => {
  beforeEach(async () => {
    await resetDb();
    sentSms.length = 0;
  });

  describe("every send there has been", () => {
    const list = async (subdomain: string, as: TestUser, query = "") => {
      const res = await app.request(`/sms/batches${query}`, { headers: tenantHeaders(subdomain, as) });
      expect(res.status).toBe(200);
      return res.json();
    };

    it("is one line each, newest first, with who sent it and where it got to", async () => {
      const ctx = await seed("alpha");
      expect(await list("alpha", ctx.bursar)).toEqual({ batches: [], total: 0 });
      await db.update(userTable).set({ name: "Akinyi Bursar" }).where(eq(userTable.id, ctx.bursar.id));
      await db.update(userTable).set({ name: "Mutua Head" }).where(eq(userTable.id, ctx.admin.id));

      const first = await sendReminders(ctx, { minBalanceCents: 0 });
      await post("/sms/fee-reminders", { minBalanceCents: 0 }, jsonHeaders("alpha", ctx.bursar));
      const res = await post("/sms/results-notice", { termId: ctx.term.id, releasedOnly: false, message: "Results are out for {name}.", dryRun: false }, jsonHeaders("alpha", ctx.admin));
      const second = await res.json();

      const { batches, total } = await list("alpha", ctx.bursar);
      // The preview in between is not one: nothing was sent.
      expect(total).toBe(2);
      expect(batches).toEqual([
        { batchId: second.batchId, kind: "results", queuedAt: expect.any(String), requestedByName: "Mutua Head", messages: 2, costCents: 0, byStatus: { queued: 2 }, sample: expect.stringContaining("Results are out for") },
        { batchId: first.batchId, kind: "fees", queuedAt: expect.any(String), requestedByName: "Akinyi Bursar", messages: 2, costCents: 160, byStatus: { sent: 2 }, sample: expect.stringContaining("KES") },
      ]);

      expect((await list("alpha", ctx.bursar, "?kind=fees")).batches.map((one: { batchId: string }) => one.batchId)).toEqual([first.batchId]);
      expect(await list("alpha", ctx.bursar, "?limit=1&offset=1")).toMatchObject({ total: 2, batches: [{ batchId: first.batchId }] });

      const beta = await seed("beta");
      expect(await list("beta", beta.admin)).toEqual({ batches: [], total: 0 });
    });

    it("is for staff", async () => {
      const ctx = await seed("alpha");
      const parent = await signInAt(ctx.school.id, "guardian");
      expect((await app.request("/sms/batches", { headers: tenantHeaders("alpha", parent) })).status).toBe(403);
    });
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
      expect(preview.queued).toBe(0);
      await drainOutbox();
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
    it("answers once the messages are queued, and sends them after", async () => {
      const ctx = await seed("alpha");

      const result = await (await post("/sms/fee-reminders", {
        minBalanceCents: 0,
        dryRun: false,
      }, jsonHeaders("alpha", ctx.bursar))).json();

      // Four hundred of these take minutes, which no browser waits for.
      expect(result).toMatchObject({ recipients: 2, queued: 2 });
      expect(sentSms).toHaveLength(0);
      expect(await batch(ctx, result.batchId)).toMatchObject({ byStatus: { queued: 2 } });

      await drainOutbox();

      expect(sentSms).toHaveLength(2);
      expect(await batch(ctx, result.batchId)).toMatchObject({
        total: 2,
        byStatus: { sent: 2 },
        totalCostCents: 160,
      });
    });

    it("writes a row per message with the provider's own cost", async () => {
      const ctx = await seed("alpha");

      const result = await sendReminders(ctx, { minBalanceCents: 0 });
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

    it("fits the usual reminder in one unit", async () => {
      /*
       * One character outside the plain alphabet drops a unit from 160
       * characters to 70, so a dash in the usual words charged every school
       * three times over for every family.
       */
      const ctx = await seed("alpha");

      const preview = await (await post("/sms/fee-reminders", {
        minBalanceCents: 0,
      }, jsonHeaders("alpha", ctx.bursar))).json();

      expect(preview.estimatedSegments).toBe(preview.recipients);
    });

    it("puts the admission number in a fee reminder", async () => {
      const ctx = await seed("alpha");
      await makeInvoice(ctx.school, ctx.pupils[0].student, { totalCents: 1_500_000 });

      await sendReminders(ctx);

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

      await sendReminders(ctx, { minBalanceCents: 0 });

      // Two children, two messages — not three. Sending the same reminder to
      // both parents of one child is the complaint the guardians table exists
      // to prevent, and it would double the bill for the privilege.
      expect(sentSms).toHaveLength(2);
      expect(sentSms.map(m => m.to)).not.toContain("+254720999999");
    });

    it("tells nobody about fees who was recorded as not getting the bills", async () => {
      const ctx = await seed("alpha");
      const [first, second] = ctx.pupils;
      const [aunt] = await db
        .insert(guardians)
        .values({ schoolId: ctx.school.id, name: "Aunt", phone: "+254720888888" })
        .returning();
      // The aunt is the first to call, and the father pays.
      await db.update(studentGuardians).set({ isPrimary: false }).where(eq(studentGuardians.studentId, first.student.id));
      await db.insert(studentGuardians).values({
        schoolId: ctx.school.id,
        studentId: first.student.id,
        guardianId: aunt.id,
        isPrimary: true,
        receivesInvoices: false,
      });
      await db.update(studentGuardians).set({ receivesInvoices: false }).where(eq(studentGuardians.studentId, second.student.id));

      const result = await sendReminders(ctx, { minBalanceCents: 0 });

      expect(sentSms.map(m => m.to)).toEqual([first.guardian.phone]);
      expect(result.skipped).toContainEqual({ admissionNumber: "2026/002", reason: "no_guardian" });
    });

    it("skips families below the threshold", async () => {
      const ctx = await seed("alpha");
      await makeInvoice(ctx.school, ctx.pupils[0].student, { totalCents: 1_500_000 });

      const result = await sendReminders(ctx);

      // Chasing a family who owes nothing costs money and trust. Only the one
      // with an invoice gets a text.
      expect(result.queued).toBe(1);
      expect(sentSms).toHaveLength(1);
      expect(result.skipped).toContainEqual({
        admissionNumber: "2026/002",
        reason: "no_balance",
      });
    });
  });

  describe("a send that goes wrong, or is repeated", () => {
    afterEach(() => vi.restoreAllMocks());

    const reminder = { minBalanceCents: 0, dryRun: false };

    /** As time passing would: whatever is waiting to be retried is due. */
    const makeDue = () => db.update(outbox).set({ availableAt: new Date() });

    /** The first message meets `failure`; every other one goes. */
    function firstMeets(failure: () => never) {
      const really = smsModule.sendSms;
      return vi.spyOn(smsModule, "sendSms")
        .mockImplementationOnce(failure)
        .mockImplementation(really);
    }

    it("is on record as being sent before it leaves, with no connection held", async () => {
      const ctx = await seed("alpha");
      const atEachSend: Array<{ statuses: string[]; busy: number[] }> = [];

      // Read from another connection, which is what survives if this process
      // dies: it sees only what was committed.
      vi.spyOn(smsModule, "sendSms").mockImplementation(async ({ to }) => {
        const busy = [appPool, pool].map(each => each.totalCount - each.idleCount);
        const rows = await db.select().from(smsMessages);
        atEachSend.push({ statuses: rows.map(r => r.status).sort(), busy });
        return { to, providerMessageId: "id", accepted: true, costCents: 80, reason: null };
      });

      await sendReminders(ctx, reminder);

      /*
       * `sending` is what tells the next attempt that a text may already have
       * gone. And a pool of ten connections would otherwise be ten sends away
       * from stopping the API.
       */
      expect(atEachSend).toEqual([
        { statuses: ["queued", "sending"], busy: [0, 0] },
        { statuses: ["sending", "sent"], busy: [0, 0] },
      ]);
    });

    it("tries again when the text cannot have gone, and still reaches everyone else", async () => {
      const ctx = await seed("alpha");
      firstMeets(() => {
        throw new SmsError("Could not reach Africa's Talking", "not_sent");
      });

      const { batchId } = await sendReminders(ctx, reminder);
      expect(sentSms).toHaveLength(1);
      const waiting = await batch(ctx, batchId, "queued");
      expect(waiting.byStatus).toEqual({ queued: 1 });
      expect(waiting.messages[0].statusReason).toBe("Could not reach Africa's Talking");

      await makeDue();
      await drainOutbox();

      const after = await batch(ctx, batchId);
      expect(after.byStatus).toEqual({ sent: 2 });
      // What went wrong before it went right is no longer worth reporting.
      expect(after.messages.map((m: { statusReason: unknown }) => m.statusReason)).toEqual([null, null]);
      expect(new Set(sentSms.map(m => m.to)).size).toBe(2);
    });

    it("never sends again what may already have gone", async () => {
      const ctx = await seed("alpha");
      const spy = firstMeets(() => {
        throw new SmsError("No answer from Africa's Talking. The text may have been sent.", "unknown");
      });

      const { batchId } = await sendReminders(ctx, reminder);
      await makeDue();
      await drainOutbox();

      /*
       * A timeout is not a failure. The family may be reading the text now,
       * and a second one is the mistake nobody can take back, so the row says
       * what is true and a person decides.
       */
      expect(spy).toHaveBeenCalledTimes(2);
      expect((await batch(ctx, batchId)).byStatus).toEqual({ sent: 1, unknown: 1 });
    });

    it("treats an error it does not recognise as one that may have gone", async () => {
      const ctx = await seed("alpha");
      firstMeets(() => {
        throw new Error("something nobody planned for");
      });

      const { batchId } = await sendReminders(ctx, reminder);

      expect((await batch(ctx, batchId)).byStatus).toEqual({ sent: 1, unknown: 1 });
    });

    it("does not send again after a stop between sending and recording it", async () => {
      const ctx = await seed("alpha");
      const spy = vi.spyOn(smsModule, "sendSms");
      await post("/sms/fee-reminders", reminder, jsonHeaders("alpha", ctx.bursar));

      // As a crash leaves it: offered, claimed once, its lease run out.
      const [interrupted] = await db.select().from(smsMessages).limit(1);
      await db.update(smsMessages).set({ status: "sending" }).where(eq(smsMessages.id, interrupted.id));
      await db.update(outbox).set({ attempts: 1 }).where(eq(outbox.subjectId, interrupted.id));
      await drainOutbox();

      expect(spy).toHaveBeenCalledTimes(1);
      const [after] = await db.select().from(smsMessages).where(eq(smsMessages.id, interrupted.id));
      expect(after).toMatchObject({
        status: "unknown",
        statusReason: "Sending was interrupted. The text may have been sent.",
      });
    });

    it("settles a message whose last attempt was cut short", async () => {
      const ctx = await seed("alpha");
      await post("/sms/fee-reminders", reminder, jsonHeaders("alpha", ctx.bursar));
      const [first, second] = await db.select().from(smsMessages);
      // One stopped while the provider had it; one before it was offered.
      await db.update(smsMessages).set({ status: "sending" }).where(eq(smsMessages.id, first.id));
      await db.update(outbox).set({ attempts: MAX_ATTEMPTS });

      await drainOutbox();

      expect(sentSms).toHaveLength(0);
      const rows = await db.select().from(smsMessages);
      expect(rows.find(r => r.id === first.id)?.status).toBe("unknown");
      expect(rows.find(r => r.id === second.id)?.status).toBe("failed");
    });

    it("settles a message when the last attempt fails before offering it", async () => {
      const ctx = await seed("alpha");
      const { batchId } = await (await post("/sms/fee-reminders", reminder, jsonHeaders("alpha", ctx.bursar))).json();
      await db.update(outbox).set({ attempts: MAX_ATTEMPTS - 1 });

      await drainOutbox({ handlers: {
        "sms.send": async () => {
          throw new Error("the database went away");
        },
      } });

      expect((await batch(ctx, batchId)).byStatus).toEqual({ failed: 2 });
    });

    it.each([
      { was: "sending", becomes: "unknown", attempts: MAX_ATTEMPTS },
      { was: "sending", becomes: "unknown", attempts: MAX_ATTEMPTS - 1 },
      { was: "queued", becomes: "failed", attempts: MAX_ATTEMPTS },
      { was: "queued", becomes: "failed", attempts: MAX_ATTEMPTS - 1 },
    ] as const)("keeps at it until a message left $was after $attempts attempts is settled", async ({ was, becomes, attempts }) => {
      const ctx = await seed("alpha");
      const { batchId } = await (await post("/sms/fee-reminders", reminder, jsonHeaders("alpha", ctx.bursar))).json();
      await db.update(smsMessages).set({ status: was });
      await db.update(outbox).set({ attempts });

      // Nothing can be recorded about a message for as long as this lasts.
      await pool.query("REVOKE UPDATE ON sms_messages FROM school_app");
      try {
        await drainOutbox();
      }
      finally {
        await pool.query("GRANT UPDATE ON sms_messages TO school_app");
      }
      expect((await batch(ctx, batchId)).byStatus).toEqual({ [was]: 2 });

      await makeDue();
      await drainOutbox();

      expect((await batch(ctx, batchId)).byStatus).toEqual({ [becomes]: 2 });
      expect((await db.select().from(outbox)).map(row => row.status)).toEqual(["failed", "failed"]);
      expect(sentSms).toHaveLength(0);
    });

    it("says so once it stops trying", async () => {
      const ctx = await seed("alpha");
      const down = vi.spyOn(smsModule, "sendSms").mockImplementation(async () => {
        throw new SmsError("Could not reach Africa's Talking", "not_sent");
      });

      const { batchId } = await sendReminders(ctx, reminder);
      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
        await makeDue();
        await drainOutbox();
      }

      expect(down).toHaveBeenCalledTimes(2 * MAX_ATTEMPTS);
      const after = await batch(ctx, batchId);
      expect(after.byStatus).toEqual({ failed: 2 });
      expect(after.messages[0].costCents).toBeNull();
    });

    it("does not keep trying what the provider will never accept", async () => {
      const ctx = await seed("alpha");
      const spy = vi.spyOn(smsModule, "sendSms").mockImplementation(async () => {
        throw new SmsError("Africa's Talking returned 401", "refused");
      });

      const { batchId } = await sendReminders(ctx, reminder);

      // The bursar learns that nothing went now, rather than in eight minutes.
      expect(spy).toHaveBeenCalledTimes(2);
      const after = await batch(ctx, batchId);
      expect(after.byStatus).toEqual({ failed: 2 });
      expect(after.messages[0].statusReason).toBe("Africa's Talking returned 401");
    });

    it("texts nobody twice when the same send is repeated", async () => {
      const ctx = await seed("alpha");
      const headers = jsonHeaders("alpha", ctx.bursar);

      const first = await (await post("/sms/fee-reminders", reminder, headers)).json();
      const before = await (await post("/sms/fee-reminders", reminder, headers)).json();
      await drainOutbox();
      const after = await (await post("/sms/fee-reminders", reminder, headers)).json();
      await drainOutbox();

      // The bursar's browser gave up and tried again, before and after they
      // went. Each time it is told about the one batch.
      expect(first).toMatchObject({ queued: 2 });
      expect(before).toEqual(first);
      expect(after).toEqual(first);
      expect(sentSms).toHaveLength(2);
      expect(await db.select().from(smsMessages)).toHaveLength(2);
    });

    it("will not send without a key, but will preview without one", async () => {
      const ctx = await seed("alpha");
      const { "idempotency-key": _fresh, ...headers } = jsonHeaders("alpha", ctx.bursar);

      const refused = await post("/sms/fee-reminders", reminder, headers);
      expect(refused.status).toBe(422);
      await drainOutbox();
      expect(sentSms).toHaveLength(0);

      const preview = await post("/sms/fee-reminders", { minBalanceCents: 0 }, headers);
      expect(preview.status).toBe(200);
    });

    it("lets a preview and the send that follows it share a key", async () => {
      const ctx = await seed("alpha");
      const headers = jsonHeaders("alpha", ctx.bursar);

      await post("/sms/fee-reminders", { minBalanceCents: 0 }, headers);
      const result = await (await post("/sms/fee-reminders", reminder, headers)).json();

      expect(result.queued).toBe(2);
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

      await drainOutbox();

      // The other child has no released card and is skipped with a reason, so
      // the two halves of the gate are visible in one answer.
      expect(result.queued).toBe(1);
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

  describe("what it cost", () => {
    it("totals the spend for a selection", async () => {
      const ctx = await seed("alpha");
      await sendReminders(ctx, { minBalanceCents: 0 });

      const listed = await (await app.request("/sms", {
        headers: tenantHeaders("alpha", ctx.bursar),
      })).json();

      // "What are we spending on SMS" is the question §6 says this table
      // exists to answer, so the total travels with the list.
      expect(listed.total).toBe(2);
      expect(listed.totalCostCents).toBe(160);
    });

    it("shows each text of a batch once, however it is paged through", async () => {
      const ctx = await seed("alpha");
      const batchId = crypto.randomUUID();
      // Written together, so they were all queued at the same moment.
      const rows = await db.insert(smsMessages).values(Array.from({ length: 40 }, (_, i) => ({
        schoolId: ctx.school.id,
        toPhone: `+2547200001${String(i).padStart(2, "0")}`,
        body: "Dear parent",
        batchId,
        kind: "fees" as const,
      }))).returning({ id: smsMessages.id });

      const seen: string[] = [];
      for (let offset = 0; offset < 40; offset += 7) {
        const { messages } = await (await app.request(`/sms?batchId=${batchId}&limit=7&offset=${offset}`, {
          headers: tenantHeaders("alpha", ctx.bursar),
        })).json();
        seen.push(...messages.map((m: { id: string }) => m.id));
      }

      expect(seen).toEqual(rows.map(r => r.id).toSorted());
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

      await sendReminders(beta, { minBalanceCents: 0 });

      const listed = await (await app.request("/sms", {
        headers: tenantHeaders("alpha", alpha.bursar),
      })).json();

      expect(listed.messages).toHaveLength(0);
      expect(await db.select().from(smsMessages).where(eq(smsMessages.schoolId, beta.school.id)))
        .toHaveLength(2);
    });
  });
});
