import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db, { appPool, pool } from "@/db";
import { allocations, mpesaTransactions, outbox, payments, schools } from "@/db/schema";
import { runAsSchool } from "@/db/tenant-transaction";
import { drainOutbox } from "@/jobs/outbox-worker";
import { generateCallbackToken } from "@/lib/crypto";
import { lookalikesOf } from "@/lib/lookalike-payments";
import { resetC2bTokenCache } from "@/lib/mpesa-c2b";
import { allocateTransaction } from "@/lib/mpesa-matching";
import { mintVerificationCode } from "@/lib/verification";
import {
  backendPid,
  makeInvoice,
  makePayment,
  makeSchool,
  makeStream,
  makeStudent,
  resetDb,
  signInAt,
  tenantHeaders,
  waitForBlockedBackend,
} from "@/test/helpers";

/**
 * The reconciliation queue — what CLAUDE.md §5.8 calls the core bursar
 * workflow, not an edge case.
 *
 * A meaningful share of payments arrive with a reference that is not an
 * admission number, because parents type them wrong. The tests below are
 * mostly about the line between what the system may decide by itself and what
 * it must hand to a person: a wrong automatic allocation is worse than none,
 * since the money lands on another family's account and nobody is looking for
 * it.
 */
function jsonHeaders(subdomain: string, user: TestUser) {
  return { "content-type": "application/json", ...tenantHeaders(subdomain, user) };
}

function post(path: string, body: unknown, headers: Record<string, string>) {
  return app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
}

const CONFIRMATION = {
  TransactionType: "Pay Bill",
  TransID: "RKTQDM7W6S",
  TransTime: "20260115143045",
  TransAmount: "18000.00",
  BusinessShortCode: "600638",
  BillRefNumber: "2026/118",
  MSISDN: "254712345678",
  FirstName: "GRACE",
  LastName: "NJOROGE",
};

/** A school with a paybill, a class, and two children on the register. */
async function seed(subdomain: string) {
  const school = await makeSchool({ subdomain });
  const blue = await makeStream(school, 4, "Blue");
  const bursar = await signInAt(school.id, "bursar");
  const token = generateCallbackToken();

  await db
    .update(schools)
    .set({ mpesaShortcode: "600638", mpesaCallbackToken: token })
    .where(eq(schools.id, school.id));

  const wanjiku = await makeStudent(school, "2026/118", {
    givenName: "Wanjiku",
    streamId: blue.id,
  });
  const otieno = await makeStudent(school, "2026/205", {
    givenName: "Otieno",
    streamId: blue.id,
  });

  /** Delivers a confirmation exactly as Safaricom would. */
  async function confirm(overrides: Record<string, unknown> = {}) {
    await app.request(`/webhooks/mpesa/c2b/${token}/confirmation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...CONFIRMATION, ...overrides }),
    });
  }

  return { school, bursar, token, wanjiku, otieno, confirm };
}

describe("reconciliation", () => {
  beforeEach(async () => {
    await resetDb();
  });

  describe("automatic matching", () => {
    it("allocates a reference that is exactly an admission number", async () => {
      const { bursar, wanjiku, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "2026/118" });

      const res = await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      expect(await res.json()).toMatchObject({ examined: 1, allocated: 1 });

      const [payment] = await db.select().from(payments);
      expect(payment).toMatchObject({
        studentId: wanjiku.id,
        method: "mpesa",
        amountCents: 1_800_000,
        // The Safaricom receipt, so a bursar holding the parent's SMS can find
        // this row by the number the parent reads out.
        reference: "RKTQDM7W6S",
      });
    });

    it("allocates through a different separator", async () => {
      const { bursar, wanjiku, confirm } = await seed("alpha");
      // Same number, written how a phone keypad encourages.
      await confirm({ BillRefNumber: "2026-118" });

      await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      const [payment] = await db.select().from(payments);
      expect(payment.studentId).toBe(wanjiku.id);
    });

    it("leaves a reference it cannot resolve for a person", async () => {
      const { bursar, confirm } = await seed("alpha");
      // §8's demo case: `ADM 118` typed instead of `2026/118`. It is meant to
      // STAY unmatched — guessing here is how money lands on the wrong child.
      await confirm({ BillRefNumber: "ADM 118" });

      const res = await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      expect(await res.json()).toMatchObject({ allocated: 0, stillUnmatched: 1 });
      expect(await db.select().from(payments)).toHaveLength(0);
    });

    it("leaves a confirmation with no reference alone", async () => {
      const { bursar, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "" });

      const res = await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));
      expect(await res.json()).toMatchObject({ allocated: 0 });
    });

    it("is safe to run twice", async () => {
      const { bursar, confirm } = await seed("alpha");
      await confirm();

      await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));
      const second = await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      // The second pass sees nothing unmatched, so it allocates nothing —
      // and certainly does not pay twice.
      expect(await second.json()).toMatchObject({ examined: 0, allocated: 0 });
      expect(await db.select().from(payments)).toHaveLength(1);
    });

    it("passes over a payment that is being matched on arrival as it runs", async () => {
      const { school, bursar, wanjiku, confirm } = await seed("alpha");
      await confirm();
      await confirm({ TransID: "RKTQDM7W7T" });
      const [arriving] = await db.select().from(mpesaTransactions);

      // The matcher has the first one and has not finished; a bursar presses
      // the button. The sweep must wait and then leave it, not credit it too
      // and fail for the whole batch.
      let sweep: Promise<Response> | undefined;
      await runAsSchool(school.id, async (tx) => {
        await tx.select().from(mpesaTransactions).where(eq(mpesaTransactions.id, arriving.id)).for("update");
        await allocateTransaction(tx, { schoolId: school.id, transaction: arriving, studentId: wanjiku.id });

        const blocker = await backendPid(tx);
        sweep = Promise.resolve(post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar)));
        await waitForBlockedBackend(blocker);
      });

      const res = await sweep!;
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ examined: 1, allocated: 1 });
      expect(await db.select().from(payments)).toHaveLength(2);
    });

    it("picks up payments that arrived before the child was admitted", async () => {
      const { school, bursar, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "2026/999", TransID: "LATE001" });

      // Nobody to match yet.
      await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));
      expect(await db.select().from(payments)).toHaveLength(0);

      // The child is admitted a week later — a real sequence, since parents
      // pay the deposit before the paperwork.
      const late = await makeStudent(school, "2026/999", { givenName: "Latecomer" });

      const res = await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));
      expect(await res.json()).toMatchObject({ allocated: 1 });

      const [payment] = await db.select().from(payments);
      expect(payment.studentId).toBe(late.id);
    });

    it("never matches across schools", async () => {
      const alpha = await seed("alpha");
      const beta = await seed("beta");

      // Beta receives a payment quoting a reference that exists at both.
      await beta.confirm({ TransID: "BETA001" });
      await post("/mpesa/transactions/match", {}, jsonHeaders("beta", beta.bursar));

      const [payment] = await db.select().from(payments);
      expect(payment.schoolId).toBe(beta.school.id);
      expect(payment.studentId).not.toBe(alpha.wanjiku.id);
    });
  });

  describe("money somebody already typed in by hand", () => {
    /** The parent showed the receipt at the counter before Safaricom told us. */
    async function typedIn(reference = "M-Pesa rktqdm7w6s") {
      const ctx = await seed("alpha");
      const headers = jsonHeaders("alpha", ctx.bursar);
      const res = await post("/payments", {
        studentId: ctx.wanjiku.id,
        method: "cash",
        amountCents: 1_800_000,
        reference,
        receivedAt: "2026-01-15T12:00:00Z",
      }, { ...headers, "idempotency-key": "typed-in-by-hand" });
      expect(res.status).toBe(201);
      const first = await res.json();
      await ctx.confirm();
      const waiting = async () => (await db.select().from(mpesaTransactions))[0];
      return { ...ctx, headers, first, waiting };
    }
    const LIKE = "This looks like a payment recorded already: KES 18,000 with the reference M-Pesa rktqdm7w6s, for Wanjiku ";

    it("leaves the confirmation for a person, and says why", async () => {
      const { headers, waiting } = await typedIn();
      await drainOutbox();
      expect(await waiting()).toMatchObject({ status: "unmatched", statusReason: expect.stringContaining(LIKE) });

      const sweep = await post("/mpesa/transactions/match", {}, headers);
      expect(await sweep.json()).toMatchObject({ examined: 1, allocated: 0, stillUnmatched: 1 });
      expect(await db.select().from(payments)).toHaveLength(1);
    });

    it("matches by itself once the one typed in is reversed", async () => {
      const { headers, first, waiting } = await typedIn();
      await drainOutbox();
      await post(`/payments/${first.id}/reverse`, { reason: "It was M-Pesa" }, headers);

      const sweep = await post("/mpesa/transactions/match", {}, headers);
      expect(await sweep.json()).toMatchObject({ allocated: 1 });
      expect(await waiting()).toMatchObject({ status: "allocated", statusReason: null });
    });

    it("asks a bursar who matches it, whoever it is for, and takes the answer", async () => {
      const { school, headers, first, waiting, otieno } = await typedIn();
      const { id } = await waiting();
      const match = (body: object) => post(`/mpesa/transactions/${id}/allocate`, { studentId: otieno.id, ...body }, headers);

      const question = await match({});
      expect(question.status).toBe(422);
      const [issue] = (await question.json()).error.issues;
      expect(issue).toMatchObject({ path: ["notTheSameAs"], message: expect.stringContaining(LIKE), params: { paymentIds: [first.id] } });
      expect(await db.select().from(payments)).toHaveLength(1);

      expect((await match({ notTheSameAs: [first.id] })).status).toBe(200);
      expect(await db.select().from(payments)).toHaveLength(2);
      const admin = await signInAt(school.id, "admin");
      const { entries } = await (await app.request("/audit-log?action=mpesa.allocated", { headers: tenantHeaders("alpha", admin) })).json();
      expect(entries).toMatchObject([{
        summary: "Allocated KES 18,000 from 2026/118 by hand, though it looks like a payment recorded already",
        detail: { looksLike: [first.id] },
      }]);
    });

    it("does not hold back a payment for being the same amount on the same day", async () => {
      const { headers, confirm } = await typedIn("Cash");
      await confirm({ TransID: "RKTQDMZWAS" });
      const sweep = await post("/mpesa/transactions/match", {}, headers);
      expect(await sweep.json()).toMatchObject({ examined: 2, allocated: 2 });
    });

    it.each(["RKTQDMZWAS", "M-Pesa rktqdmzwas"])("asks about a receipt with no digit in it, typed in afterwards as %s", async (reference) => {
      const { bursar, otieno, confirm } = await seed("alpha");
      await confirm({ TransID: "RKTQDMZWAS" });
      await drainOutbox();
      const [matched] = await db.select().from(payments);
      const type = (body: object, key: string) => post(
        "/payments",
        { studentId: otieno.id, method: "cash", amountCents: 500_000, ...body },
        { ...jsonHeaders("alpha", bursar), "idempotency-key": key },
      );

      const question = await type({ reference }, "typed-in-by-hand-1");
      expect(question.status).toBe(422);
      expect((await question.json()).error.issues[0].params).toEqual({ paymentIds: [matched.id] });
      expect((await type({ reference: "M-Pesa" }, "typed-in-by-hand-2")).status).toBe(201);
    });

    it("waits for somebody who is typing it in at this moment", async () => {
      const { school, bursar, wanjiku, confirm } = await seed("alpha");
      await confirm();
      let sweep: Promise<Response> | undefined;
      await runAsSchool(school.id, async (tx) => {
        await lookalikesOf(tx, { schoolId: school.id, studentId: wanjiku.id, method: "cash", amountCents: 1_800_000, receivedAt: new Date() });
        const typing = await backendPid(tx);
        sweep = Promise.resolve(post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar)));
        expect(await waitForBlockedBackend(typing, 15_000)).toBe(true);
        await tx.insert(payments).values({
          schoolId: school.id,
          studentId: wanjiku.id,
          method: "cash",
          amountCents: 1_800_000,
          reference: "RKTQDM7W6S",
          receivedAt: new Date(),
          verificationCode: mintVerificationCode(),
        });
      });
      expect(await (await sweep!).json()).toMatchObject({ allocated: 0, stillUnmatched: 1 });
    }, 30_000);
  });

  describe("working through a backlog", () => {
    /** Confirmations at chosen times, so the sweep order is deterministic. */
    async function backlog(school: { id: string }, rows: Array<[string, string, string]>) {
      for (const [id, reference, at] of rows) {
        await db.insert(mpesaTransactions).values({
          schoolId: school.id,
          transactionId: id,
          shortcode: "600638",
          accountReference: reference,
          msisdn: "254712345678",
          amountCents: 100_000,
          transactedAt: new Date(at),
          rawPayload: {},
          status: "unmatched",
        });
      }
    }

    it("reaches a matchable payment sitting behind unmatchable ones", async () => {
      const { school, bursar } = await seed("alpha");
      await makeStudent(school, "2026/500", { givenName: "Reachable" });

      /*
       * The failure this exists to prevent.
       *
       * The rows at the front of a queue are there BECAUSE nothing could match
       * them. A bounded sweep that always restarted from the oldest re-examined
       * the same stuck batch every time, matched nothing, and still reported
       * that more remained — so "run again" did nothing, for ever, and a
       * payment behind them was never looked at.
       */
      await backlog(school, [
        ["T1", "GIBBERISH-A", "2026-01-01T08:00:00Z"],
        ["T2", "GIBBERISH-B", "2026-01-02T08:00:00Z"],
        ["T3", "GIBBERISH-C", "2026-01-03T08:00:00Z"],
        ["T4", "2026/500", "2026-01-04T08:00:00Z"],
      ]);

      // Walk the queue the way a client would, carrying the cursor.
      let after: string | undefined;
      let passes = 0;

      do {
        const body = await (await post(
          "/mpesa/transactions/match",
          after ? { after } : {},
          jsonHeaders("alpha", bursar),
        )).json();

        after = body.nextCursor ?? undefined;
        passes += 1;
      } while (after && passes < 10);

      // The matchable row was reached, and the sweep terminated.
      const paid = await db.select().from(payments);
      expect(paid).toHaveLength(1);
      expect(paid[0].reference).toBe("T4");
      expect(passes).toBeLessThan(10);
    });

    it("returns a cursor that moves, rather than repeating a batch", async () => {
      const { school, bursar } = await seed("alpha");
      await backlog(school, [
        ["U1", "NOPE-1", "2026-01-01T08:00:00Z"],
        ["U2", "NOPE-2", "2026-01-02T08:00:00Z"],
        ["U3", "NOPE-3", "2026-01-03T08:00:00Z"],
      ]);

      const first = await (await post(
        "/mpesa/transactions/match",
        {},
        jsonHeaders("alpha", bursar),
      )).json();

      // A batch of 200 swallows all three, so the sweep is done in one pass.
      expect(first.examined).toBe(3);
      expect(first.allocated).toBe(0);
      // `remaining` counts what a FURTHER pass would examine, not the size of
      // the queue — otherwise it never falls and always invites a useless
      // re-run.
      expect(first.remaining).toBe(0);
      expect(first.nextCursor).toBeNull();
    });

    it("starts from the oldest again once the sweep is finished", async () => {
      const { school, bursar } = await seed("alpha");
      await backlog(school, [["V1", "NOPE", "2026-01-01T08:00:00Z"]]);

      await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      // A confirmation that arrives later must be picked up by the next run,
      // which is why a finished sweep clears the cursor rather than parking at
      // the end of the queue.
      await makeStudent(school, "2026/777", { givenName: "New" });
      await backlog(school, [["V2", "2026/777", "2026-01-05T08:00:00Z"]]);

      const body = await (await post(
        "/mpesa/transactions/match",
        {},
        jsonHeaders("alpha", bursar),
      )).json();

      expect(body.allocated).toBe(1);
    });

    it("422s a cursor it cannot read", async () => {
      const { bursar } = await seed("alpha");

      const res = await post(
        "/mpesa/transactions/match",
        { after: "not-a-cursor" },
        jsonHeaders("alpha", bursar),
      );

      // A client looping on a cursor it cannot read would sweep the first
      // batch for ever and believe it was progressing.
      expect(res.status).toBe(422);
    });
  });

  describe("the queue", () => {
    it("shows unmatched payments with the money still sitting there", async () => {
      const { bursar, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "ADM 118", TransID: "A1" });
      await confirm({ BillRefNumber: "???", TransID: "A2", TransAmount: "5000" });

      const res = await app.request("/mpesa/transactions?status=unmatched", {
        headers: tenantHeaders("alpha", bursar),
      });

      const body = await res.json();
      expect(body.transactions).toHaveLength(2);
      expect(body.unmatchedCount).toBe(2);
      expect(body.unmatchedCents).toBe(1_800_000 + 500_000);
    });

    it("suggests the children a mistyped reference might mean", async () => {
      const { bursar, wanjiku, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "ADM 118" });

      const body = await (await app.request("/mpesa/transactions?status=unmatched", {
        headers: tenantHeaders("alpha", bursar),
      })).json();

      // Refuse to guess, then make guessing unnecessary: the near misses go in
      // front of the bursar rather than being applied silently.
      const suggested = body.transactions[0].suggestions;
      expect(suggested.map((s: { studentId: string }) => s.studentId)).toContain(wanjiku.id);
    });

    it("says whose account a matched payment went to, newest first", async () => {
      const { bursar, wanjiku, otieno, confirm } = await seed("alpha");
      await confirm({ TransID: "OLDER00001", TransTime: "20260110090000", BillRefNumber: "2026/118" });
      await confirm({ TransID: "NEWER00002", TransTime: "20260120090000", BillRefNumber: "2026/205" });
      await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      const body = await (await app.request("/mpesa/transactions?status=allocated", {
        headers: tenantHeaders("alpha", bursar),
      })).json();

      expect(body.transactions).toMatchObject([
        {
          transactionId: "NEWER00002",
          matchedTo: { studentId: otieno.id, admissionNumber: "2026/205", name: "Otieno Njoroge" },
        },
        {
          transactionId: "OLDER00001",
          matchedTo: { studentId: wanjiku.id, admissionNumber: "2026/118", name: "Wanjiku Njoroge" },
        },
      ]);
    });

    it("forgets who a payment was matched to once that is reversed", async () => {
      const { bursar, wanjiku, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "2026/118" });
      await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));
      const [payment] = await db.select().from(payments).where(eq(payments.studentId, wanjiku.id));
      await post(`/payments/${payment.id}/reverse`, { reason: "Wrong child" }, jsonHeaders("alpha", bursar));

      const body = await (await app.request("/mpesa/transactions", {
        headers: tenantHeaders("alpha", bursar),
      })).json();

      expect(body.transactions).toMatchObject([{ status: "unmatched", matchedTo: null }]);
    });

    it("withholds Safaricom's raw envelope from the list", async () => {
      const { bursar, confirm } = await seed("alpha");
      await confirm();

      const body = await (await app.request("/mpesa/transactions", {
        headers: tenantHeaders("alpha", bursar),
      })).json();

      expect(body.transactions[0]).not.toHaveProperty("rawPayload");
    });

    it("shows the envelope on the single-transaction view", async () => {
      const { bursar, confirm } = await seed("alpha");
      await confirm();
      const [row] = await db.select().from(mpesaTransactions);

      const body = await (await app.request(`/mpesa/transactions/${row.id}`, {
        headers: tenantHeaders("alpha", bursar),
      })).json();

      expect(body.rawPayload).toMatchObject({ TransID: "RKTQDM7W6S" });
    });

    it("403s a teacher", async () => {
      const { school, confirm } = await seed("alpha");
      await confirm();
      const teacher = await signInAt(school.id, "teacher");

      const res = await app.request("/mpesa/transactions", {
        headers: tenantHeaders("alpha", teacher),
      });

      expect(res.status).toBe(403);
    });

    it("shows one school none of another's payments", async () => {
      const alpha = await seed("alpha");
      await alpha.confirm();
      const beta = await seed("beta");

      const body = await (await app.request("/mpesa/transactions", {
        headers: tenantHeaders("beta", beta.bursar),
      })).json();

      expect(body.transactions).toEqual([]);
    });
  });

  describe("allocating by hand", () => {
    it("credits the payment to the child a bursar chose", async () => {
      const { bursar, otieno, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "ADM 205" });
      const [row] = await db.select().from(mpesaTransactions);

      const res = await post(
        `/mpesa/transactions/${row.id}/allocate`,
        { studentId: otieno.id },
        jsonHeaders("alpha", bursar),
      );

      expect(res.status).toBe(200);
      expect((await res.json()).status).toBe("allocated");

      const [payment] = await db.select().from(payments);
      expect(payment).toMatchObject({
        studentId: otieno.id,
        method: "mpesa",
        mpesaTransactionId: row.id,
      });
    });

    it("lands as a credit rather than guessing a term", async () => {
      const { bursar, otieno, confirm } = await seed("alpha");
      await confirm();
      const [row] = await db.select().from(mpesaTransactions);

      await post(
        `/mpesa/transactions/${row.id}/allocate`,
        { studentId: otieno.id },
        jsonHeaders("alpha", bursar),
      );

      // Which term a payment settles is a bursar's decision, recorded later as
      // an allocation. Guessing "the oldest unpaid invoice" is wrong every
      // time a parent pays in advance.
      const [payment] = await db.select().from(payments);
      expect(await db
        .select()
        .from(allocations)
        .where(eq(allocations.paymentId, payment.id)),
      ).toEqual([]);
    });

    it("409s a second allocation of the same money", async () => {
      const { bursar, wanjiku, otieno, confirm } = await seed("alpha");
      await confirm();
      const [row] = await db.select().from(mpesaTransactions);

      const body = { studentId: wanjiku.id };
      await post(`/mpesa/transactions/${row.id}/allocate`, body, jsonHeaders("alpha", bursar));
      const again = await post(
        `/mpesa/transactions/${row.id}/allocate`,
        { studentId: otieno.id },
        jsonHeaders("alpha", bursar),
      );

      // The double-click that would otherwise credit one M-Pesa receipt to two
      // families.
      expect(again.status).toBe(409);
      expect(await db.select().from(payments)).toHaveLength(1);
    });

    it("409s one the matcher takes while the bursar is choosing", async () => {
      const { school, bursar, wanjiku, otieno, confirm } = await seed("alpha");
      await confirm();
      const [row] = await db.select().from(mpesaTransactions);

      let request: Promise<Response> | undefined;
      await runAsSchool(school.id, async (tx) => {
        // As the matcher does: the confirmation is locked, then paid.
        await tx.select().from(mpesaTransactions).where(eq(mpesaTransactions.id, row.id)).for("update");
        const matcher = await backendPid(tx);
        request = Promise.resolve(post(
          `/mpesa/transactions/${row.id}/allocate`,
          { studentId: otieno.id },
          jsonHeaders("alpha", bursar),
        ));
        expect(await waitForBlockedBackend(matcher)).toBe(true);
        await allocateTransaction(tx, { schoolId: school.id, transaction: row, studentId: wanjiku.id });
      });

      expect((await request)?.status).toBe(409);
      expect(await db.select().from(payments)).toMatchObject([{ studentId: wanjiku.id }]);
    });

    it("422s a student from another school", async () => {
      const alpha = await seed("alpha");
      const beta = await seed("beta");
      await alpha.confirm();
      const [row] = await db.select().from(mpesaTransactions);

      const res = await post(
        `/mpesa/transactions/${row.id}/allocate`,
        { studentId: beta.wanjiku.id },
        jsonHeaders("alpha", alpha.bursar),
      );

      expect(res.status).toBe(422);
    });
  });

  describe("applying a payment to invoices", () => {
    /** A school with a bursar, one child billed, and a receipt in hand. */
    async function billedSeed(subdomain: string) {
      const school = await makeSchool({ subdomain });
      const blue = await makeStream(school, 4, "Blue");
      const bursar = await signInAt(school.id, "bursar");
      const kid = await makeStudent(school, "2026/118", {
        givenName: "Wanjiku",
        streamId: blue.id,
      });
      const invoice = await makeInvoice(school, kid, { totalCents: 1_800_000 });

      return { school, bursar, kid, invoice };
    }

    it("applies part of a payment and leaves the rest as credit", async () => {
      const { school, bursar, kid, invoice } = await billedSeed("alpha");
      const payment = await makePayment(school, kid, { amountCents: 2_000_000 });

      const res = await post(
        `/payments/${payment.id}/allocations`,
        { allocations: [{ invoiceId: invoice.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      );

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.allocations).toHaveLength(1);
      expect(body.allocations[0]).toMatchObject({
        paymentId: payment.id,
        invoiceId: invoice.id,
        studentId: kid.id,
        amountCents: 1_800_000,
        reversedAt: null,
      });
    });

    it("splits one receipt across several invoices in one request", async () => {
      // billedSeed already issued this child's Term 1 invoice; Term 2's is new.
      const { school, bursar, kid, invoice: termOne } = await billedSeed("alpha");
      const payment = await makePayment(school, kid, { amountCents: 3_000_000 });
      const termTwo = await makeInvoice(school, kid, { totalCents: 1_800_000, termIndex: 1 });

      const res = await post(
        `/payments/${payment.id}/allocations`,
        {
          allocations: [
            { invoiceId: termOne.id, amountCents: 1_800_000 },
            { invoiceId: termTwo.id, amountCents: 1_200_000 },
          ],
        },
        jsonHeaders("alpha", bursar),
      );

      // The whole point of the many-to-many: one receipt, two terms.
      expect(res.status).toBe(201);
      expect((await res.json()).allocations).toHaveLength(2);
    });

    it("refuses to spend more than the payment holds", async () => {
      const { school, bursar, kid, invoice } = await billedSeed("alpha");
      const payment = await makePayment(school, kid, { amountCents: 1_000_000 });

      const res = await post(
        `/payments/${payment.id}/allocations`,
        { allocations: [{ invoiceId: invoice.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      );

      expect(res.status).toBe(422);
    });

    it("refuses to settle an invoice beyond its total", async () => {
      const { school, bursar, kid, invoice } = await billedSeed("alpha");
      const first = await makePayment(school, kid, { amountCents: 1_500_000 });
      const second = await makePayment(school, kid, { amountCents: 1_500_000 });

      await post(
        `/payments/${first.id}/allocations`,
        { allocations: [{ invoiceId: invoice.id, amountCents: 1_500_000 }] },
        jsonHeaders("alpha", bursar),
      );

      // The invoice holds 1,800,000 and 1,500,000 is already applied; another
      // 500,000 would overpay THIS invoice. (Overpaying the account is fine —
      // that is a credit — but an allocation names one invoice.)
      const res = await post(
        `/payments/${second.id}/allocations`,
        { allocations: [{ invoiceId: invoice.id, amountCents: 500_000 }] },
        jsonHeaders("alpha", bursar),
      );

      expect(res.status).toBe(422);
    });

    it("refuses a voided invoice", async () => {
      const { school, bursar, kid, invoice } = await billedSeed("alpha");
      await post(`/invoices/${invoice.id}/void`, { reason: "duplicate" }, jsonHeaders("alpha", bursar));
      const payment = await makePayment(school, kid, { amountCents: 1_800_000 });

      const res = await post(
        `/payments/${payment.id}/allocations`,
        { allocations: [{ invoiceId: invoice.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      );

      expect(res.status).toBe(422);
    });

    it("refuses another child's invoice", async () => {
      const { school, bursar, kid } = await billedSeed("alpha");
      const sibling = await makeStudent(school, "2026/205", {
        givenName: "Otieno",
        streamId: (await makeStream(school, 4, "Green")).id,
      });
      const siblingInvoice = await makeInvoice(school, sibling, { totalCents: 1_800_000 });
      const payment = await makePayment(school, kid, { amountCents: 1_800_000 });

      const res = await post(
        `/payments/${payment.id}/allocations`,
        { allocations: [{ invoiceId: siblingInvoice.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      );

      // The service refuses with a readable 422; the three-column foreign keys
      // are what make it unrepresentable even if the service ever misses.
      expect(res.status).toBe(422);
      expect(await db.select().from(allocations)).toEqual([]);
    });

    it("refuses a reversed payment and 404s an unknown one", async () => {
      const { school, bursar, kid, invoice } = await billedSeed("alpha");
      const reversed = await makePayment(school, kid, { amountCents: 1_800_000 });
      await post(`/payments/${reversed.id}/reverse`, { reason: "wrong child" }, jsonHeaders("alpha", bursar));

      const refused = await post(
        `/payments/${reversed.id}/allocations`,
        { allocations: [{ invoiceId: invoice.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      );
      expect(refused.status).toBe(409);

      const missing = await post(
        "/payments/00000000-0000-4000-8000-000000000000/allocations",
        { allocations: [{ invoiceId: invoice.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      );
      expect(missing.status).toBe(404);
    });

    it("reverses an allocation and the money can go elsewhere", async () => {
      const { school, bursar, kid, invoice } = await billedSeed("alpha");
      const payment = await makePayment(school, kid, { amountCents: 1_800_000 });
      const [created] = (await (await post(
        `/payments/${payment.id}/allocations`,
        { allocations: [{ invoiceId: invoice.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      )).json()).allocations;

      const res = await post(
        `/allocations/${created.id}/reverse`,
        { reason: "Settled the wrong term" },
        jsonHeaders("alpha", bursar),
      );

      expect(res.status).toBe(200);
      expect((await res.json()).reversalReason).toBe("Settled the wrong term");

      // The money is back in the payment's unallocated pool: allocating it to
      // a DIFFERENT invoice now succeeds.
      const termTwo = await makeInvoice(school, kid, { totalCents: 1_800_000, termIndex: 1 });
      const moved = await post(
        `/payments/${payment.id}/allocations`,
        { allocations: [{ invoiceId: termTwo.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      );
      expect(moved.status).toBe(201);
    });

    it("409s a second reversal of the same allocation", async () => {
      const { school, bursar, kid, invoice } = await billedSeed("alpha");
      const payment = await makePayment(school, kid, { amountCents: 1_800_000 });
      const [created] = (await (await post(
        `/payments/${payment.id}/allocations`,
        { allocations: [{ invoiceId: invoice.id, amountCents: 1_800_000 }] },
        jsonHeaders("alpha", bursar),
      )).json()).allocations;

      await post(
        `/allocations/${created.id}/reverse`,
        { reason: "first" },
        jsonHeaders("alpha", bursar),
      );
      const again = await post(
        `/allocations/${created.id}/reverse`,
        { reason: "second" },
        jsonHeaders("alpha", bursar),
      );

      // The first reason wins; a double-click must not rewrite it.
      expect(again.status).toBe(409);
    });
  });

  describe("undoing a mis-allocation", () => {
    it("returns the money to the queue when its payment is reversed", async () => {
      const { bursar, wanjiku, otieno, confirm } = await seed("alpha");
      await confirm();
      const [row] = await db.select().from(mpesaTransactions);

      // Allocated to the wrong sibling.
      await post(
        `/mpesa/transactions/${row.id}/allocate`,
        { studentId: wanjiku.id },
        jsonHeaders("alpha", bursar),
      );
      const [payment] = await db.select().from(payments);

      await post(
        `/payments/${payment.id}/reverse`,
        { reason: "Allocated to the wrong sibling" },
        jsonHeaders("alpha", bursar),
      );

      /*
       * The property §5.8 promises: "because the raw row is never mutated,
       * mis-allocation is always reversible". Without returning the
       * transaction to the queue it would read `allocated` for ever while no
       * live payment existed — money that arrived, was acknowledged, and now
       * belongs to nobody.
       */
      const [after] = await db.select().from(mpesaTransactions);
      expect(after.status).toBe("unmatched");

      // And it can now be put where it belongs.
      const res = await post(
        `/mpesa/transactions/${row.id}/allocate`,
        { studentId: otieno.id },
        jsonHeaders("alpha", bursar),
      );
      expect(res.status).toBe(200);

      const live = (await db.select().from(payments)).filter(p => p.reversedAt === null);
      expect(live).toHaveLength(1);
      expect(live[0].studentId).toBe(otieno.id);
    });

    it("leaves it to a person, though its reference still names the same child", async () => {
      const { bursar, wanjiku, otieno, confirm } = await seed("alpha");
      await confirm();
      await drainOutbox();
      const [matched] = await db.select().from(payments);
      expect(matched.studentId).toBe(wanjiku.id);
      // The worker stopped before it recorded the job done, so it will run again.
      await db.update(outbox).set({ status: "pending", availableAt: new Date() });

      await post(
        `/payments/${matched.id}/reverse`,
        { reason: "Meant for Otieno" },
        jsonHeaders("alpha", bursar),
      );
      await drainOutbox();
      const swept = await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      // Either would only have repeated what the bursar just undid.
      expect(await swept.json()).toMatchObject({ examined: 0, allocated: 0, remaining: 0 });
      expect(await db.select().from(payments)).toHaveLength(1);
      const [waiting] = await db.select().from(mpesaTransactions);
      expect(waiting.status).toBe("unmatched");

      const byHand = await post(
        `/mpesa/transactions/${waiting.id}/allocate`,
        { studentId: otieno.id },
        jsonHeaders("alpha", bursar),
      );
      expect(byHand.status).toBe(200);
    });

    it("keeps the reversed payment on the record", async () => {
      const { bursar, wanjiku, confirm } = await seed("alpha");
      await confirm();
      const [row] = await db.select().from(mpesaTransactions);

      await post(
        `/mpesa/transactions/${row.id}/allocate`,
        { studentId: wanjiku.id },
        jsonHeaders("alpha", bursar),
      );
      const [payment] = await db.select().from(payments);
      await post(
        `/payments/${payment.id}/reverse`,
        { reason: "wrong child" },
        jsonHeaders("alpha", bursar),
      );

      // "Where did this KES 18,000 go" stays answerable.
      const all = await db.select().from(payments);
      expect(all).toHaveLength(1);
      expect(all[0].reversalReason).toBe("wrong child");
    });
  });

  describe("setting a payment aside", () => {
    it("rejects and re-queues without losing the row", async () => {
      const { bursar, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "RENT" });
      const [row] = await db.select().from(mpesaTransactions);

      const rejected = await post(
        `/mpesa/transactions/${row.id}/reject`,
        { reason: "Not school fees — landlord used the wrong paybill" },
        jsonHeaders("alpha", bursar),
      );
      expect((await rejected.json()).status).toBe("rejected");

      const requeued = await post(
        `/mpesa/transactions/${row.id}/requeue`,
        {},
        jsonHeaders("alpha", bursar),
      );
      expect((await requeued.json()).status).toBe("unmatched");

      expect(await db.select().from(mpesaTransactions)).toHaveLength(1);
    });

    it("does not put back one that was put back and matched a moment earlier", async () => {
      const { bursar, confirm } = await seed("alpha");
      await confirm({ BillRefNumber: "RENT" });
      const [row] = await db.select().from(mpesaTransactions);
      await db.update(mpesaTransactions).set({ status: "rejected", statusReason: "rent" }).where(eq(mpesaTransactions.id, row.id));

      let second!: Promise<Response>;
      await db.transaction(async (tx) => {
        // Somebody else puts it back and matches it.
        await tx.update(mpesaTransactions).set({ status: "allocated", statusReason: null }).where(eq(mpesaTransactions.id, row.id));
        const pid = await backendPid(tx);
        second = post(`/mpesa/transactions/${row.id}/requeue`, {}, jsonHeaders("alpha", bursar)) as Promise<Response>;
        expect(await waitForBlockedBackend(pid)).toBe(true);
      });

      expect((await second).status).toBe(409);
      const [after] = await db.select().from(mpesaTransactions);
      expect(after.status).toBe("allocated");
    });

    it("refuses to set aside money that is already allocated", async () => {
      const { bursar, wanjiku, confirm } = await seed("alpha");
      await confirm();
      const [row] = await db.select().from(mpesaTransactions);
      await post(
        `/mpesa/transactions/${row.id}/allocate`,
        { studentId: wanjiku.id },
        jsonHeaders("alpha", bursar),
      );

      const res = await post(
        `/mpesa/transactions/${row.id}/reject`,
        { reason: "changed my mind" },
        jsonHeaders("alpha", bursar),
      );

      // Otherwise the ledger would hold a payment whose source says it was
      // never accepted.
      expect(res.status).toBe(409);
    });

    it("does not auto-match a rejected confirmation", async () => {
      const { bursar, confirm } = await seed("alpha");
      await confirm();
      const [row] = await db.select().from(mpesaTransactions);
      await post(
        `/mpesa/transactions/${row.id}/reject`,
        { reason: "duplicate" },
        jsonHeaders("alpha", bursar),
      );

      const res = await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      expect(await res.json()).toMatchObject({ examined: 0, allocated: 0 });
    });
  });

  describe("m-Pesa settings", () => {
    it("403s a bursar — handling Daraja credentials is an admin act", async () => {
      const { school, bursar } = await seed("alpha");
      void school;

      const res = await app.request("/mpesa/settings", {
        headers: tenantHeaders("alpha", bursar),
      });

      expect(res.status).toBe(403);
    });

    it("stores credentials encrypted and never returns them", async () => {
      const { school } = await seed("alpha");
      const admin = await signInAt(school.id, "admin");

      const res = await app.request("/mpesa/settings", {
        method: "PUT",
        headers: jsonHeaders("alpha", admin),
        body: JSON.stringify({
          shortcode: "600638",
          consumerKey: "the-consumer-key",
          consumerSecret: "the-consumer-secret",
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.text();

      // A support session with a screen share must not be able to leak a
      // school's ability to transact.
      expect(body).not.toContain("the-consumer-secret");
      expect(body).not.toContain("the-consumer-key");
      expect(JSON.parse(body)).toMatchObject({
        shortcode: "600638",
        credentialsConfigured: true,
      });

      // And what landed in the column is ciphertext, not the secret.
      const [row] = await db
        .select({ credentials: schools.mpesaCredentials })
        .from(schools)
        .where(eq(schools.id, school.id));

      expect(row.credentials).not.toContain("the-consumer-secret");
      expect(row.credentials!.startsWith("v1.")).toBe(true);
    });

    it("keeps the callback token across a credential change", async () => {
      const { school } = await seed("alpha");
      const admin = await signInAt(school.id, "admin");

      const put = (secret: string) => app.request("/mpesa/settings", {
        method: "PUT",
        headers: jsonHeaders("alpha", admin),
        body: JSON.stringify({
          shortcode: "600638",
          consumerKey: "k",
          consumerSecret: secret,
        }),
      });

      const first = await (await put("first-secret")).json();
      const second = await (await put("rotated-secret")).json();

      /*
       * Rotating the token on every credential change would silently break the
       * URLs already registered with Safaricom — confirmations would arrive at
       * a path nobody answers to, and the school would find out when a parent
       * asked why a payment never showed.
       */
      expect(second.confirmationUrl).toBe(first.confirmationUrl);
      expect(second.confirmationUrl).toMatch(/\/webhooks\/mpesa\/c2b\/.+\/confirmation$/);
    });

    it("reports an unconfigured school honestly", async () => {
      const school = await makeSchool({ subdomain: "gamma" });
      const admin = await signInAt(school.id, "admin");

      const body = await (await app.request("/mpesa/settings", {
        headers: tenantHeaders("gamma", admin),
      })).json();

      expect(body).toMatchObject({
        shortcode: null,
        credentialsConfigured: false,
        confirmationUrl: null,
        urlRegistration: "not_registered",
        urlsRegisteredAt: null,
        urlRegistrationError: null,
      });
    });

    describe("registering the URLs with Safaricom", () => {
      beforeEach(() => resetC2bTokenCache());
      afterEach(() => vi.restoreAllMocks());

      /** Daraja's token endpoint answers; `onRegister` decides the rest. */
      function stubDaraja(onRegister: (sent: { ConfirmationURL: string; ShortCode: string }) => Response | Promise<Response>) {
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          if (String(input).includes("/oauth/"))
            return Response.json({ access_token: "token", expires_in: "3599" });
          return onRegister(JSON.parse(String(init?.body)));
        });
      }

      const accepted = () => Response.json({ ResponseCode: "0", ResponseDescription: "Success" });

      function configure(admin: TestUser, overrides: Record<string, unknown> = {}) {
        return app.request("/mpesa/settings", {
          method: "PUT",
          headers: jsonHeaders("gamma", admin),
          body: JSON.stringify({
            shortcode: "600638",
            consumerKey: "k",
            consumerSecret: "s",
            registerUrls: true,
            ...overrides,
          }),
        });
      }

      async function settings(admin: TestUser) {
        return (await app.request("/mpesa/settings", { headers: tenantHeaders("gamma", admin) })).json();
      }

      /** As time passing would: whatever is waiting to be retried is due. */
      const makeDue = () => db.update(outbox).set({ availableAt: new Date() });

      it("answers at once, and reports what Safaricom said later", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");
        const onRegister = vi.fn(accepted);
        stubDaraja(onRegister);

        const res = await configure(admin);
        expect(res.status).toBe(200);
        const saved = await res.json();
        expect(saved).toMatchObject({
          shortcode: "600638",
          credentialsConfigured: true,
          urlRegistration: "pending",
          urlsRegisteredAt: null,
        });
        // Safaricom is slow, and the person pressing save does not wait for it.
        expect(onRegister).not.toHaveBeenCalled();

        await drainOutbox();

        expect(onRegister).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          ShortCode: "600638",
          ConfirmationURL: saved.confirmationUrl,
        }));
        const after = await settings(admin);
        expect(after).toMatchObject({ urlRegistration: "registered", urlRegistrationError: null });
        expect(after.urlsRegisteredAt).not.toBeNull();
      });

      it("takes payments at the address from the start, and asks again when the answer is lost", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");

        // Safaricom registers the URL, and the connection drops before it says so.
        let registered = "";
        stubDaraja(({ ConfirmationURL }) => {
          registered = ConfirmationURL;
          throw new TypeError("fetch failed");
        });
        await configure(admin);
        expect(await drainOutbox()).toMatchObject({ retried: 1 });

        // It is posting real payments to that address from now on, so the
        // address has to answer whatever we made of the reply.
        const delivered = await app.request(new URL(registered).pathname, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(CONFIRMATION),
        });
        expect(delivered.status).toBe(200);
        expect(await db.select().from(mpesaTransactions)).toHaveLength(1);
        expect(await settings(admin)).toMatchObject({
          confirmationUrl: registered,
          urlRegistration: "pending",
          urlRegistrationError: "fetch failed",
        });

        vi.restoreAllMocks();
        stubDaraja(accepted);
        await makeDue();
        await drainOutbox();
        expect(await settings(admin)).toMatchObject({ urlRegistration: "registered" });
      });

      it("says so straight away when Safaricom refuses, and keeps the settings", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");
        stubDaraja(() => Response.json({ errorMessage: "Invalid ShortCode" }, { status: 400 }));

        await configure(admin);
        // Not retried for eight minutes first: a wrong paybill stays wrong.
        expect(await drainOutbox()).toMatchObject({ failed: 1, retried: 0 });

        expect(await settings(admin)).toMatchObject({
          shortcode: "600638",
          credentialsConfigured: true,
          urlRegistration: "failed",
          urlRegistrationError: "Invalid ShortCode",
        });
      });

      it("does not call the old number's registration the new number's", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");
        stubDaraja(accepted);
        await configure(admin);
        await drainOutbox();

        // New credentials for the same paybill change nothing Safaricom holds.
        const rotated = await (await configure(admin, { registerUrls: false, consumerSecret: "s2" })).json();
        expect(rotated.urlRegistration).toBe("registered");

        const moved = await (await configure(admin, { registerUrls: false, shortcode: "600777" })).json();
        expect(moved).toMatchObject({ urlRegistration: "not_registered", urlsRegisteredAt: null });
      });

      it("does not register a number nobody asked it to", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");
        const onRegister = vi.fn(accepted);
        stubDaraja(onRegister);

        // Registration was asked for on the first number only, and is still waiting.
        await configure(admin);
        await configure(admin, { registerUrls: false, shortcode: "600777" });
        expect(await drainOutbox()).toMatchObject({ skipped: 1 });

        expect(onRegister).not.toHaveBeenCalled();
        expect(await settings(admin)).toMatchObject({ urlRegistration: "not_registered" });
      });

      it("does not show the old number's refusal beside the new number", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");
        stubDaraja(() => Response.json({ errorMessage: "Invalid ShortCode" }, { status: 400 }));
        await configure(admin);
        await drainOutbox();

        const moved = await (await configure(admin, { registerUrls: false, shortcode: "600777" })).json();
        expect(moved).toMatchObject({ urlRegistration: "not_registered", urlRegistrationError: null });
        expect(await settings(admin)).toMatchObject({ urlRegistration: "not_registered", urlRegistrationError: null });
      });

      it("does not mark a number registered that was saved while Safaricom answered", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");
        stubDaraja(async ({ ShortCode }) => {
          expect(ShortCode).toBe("600638");
          await configure(admin, { registerUrls: false, shortcode: "600777" });
          return accepted();
        });
        await configure(admin);
        await drainOutbox();

        expect(await settings(admin)).toMatchObject({
          shortcode: "600777",
          urlRegistration: "not_registered",
        });
      });

      it("holds no database connection while it waits for Safaricom", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");

        const busy: number[] = [];
        stubDaraja(() => {
          for (const each of [appPool, pool])
            busy.push(each.totalCount - each.idleCount);
          return accepted();
        });
        await configure(admin);
        await drainOutbox();

        expect(busy).toEqual([0, 0]);
      });

      it("does not call Safaricom for settings it refused", async () => {
        const school = await makeSchool({ subdomain: "gamma" });
        const admin = await signInAt(school.id, "admin");
        const onRegister = vi.fn(accepted);
        stubDaraja(onRegister);

        expect((await configure(admin, { shortcode: "not-a-paybill" })).status).toBe(422);
        await drainOutbox();
        expect(onRegister).not.toHaveBeenCalled();
      });
    });

    it("422s a shortcode that is not digits", async () => {
      const { school } = await seed("alpha");
      const admin = await signInAt(school.id, "admin");

      const res = await app.request("/mpesa/settings", {
        method: "PUT",
        headers: jsonHeaders("alpha", admin),
        body: JSON.stringify({
          shortcode: "not-a-paybill",
          consumerKey: "k",
          consumerSecret: "s",
        }),
      });

      expect(res.status).toBe(422);
    });
  });

  describe("balances", () => {
    it("moves the child's balance once the payment is allocated", async () => {
      const { bursar, wanjiku, confirm } = await seed("alpha");
      await confirm();

      await post("/mpesa/transactions/match", {}, jsonHeaders("alpha", bursar));

      const body = await (await app.request("/balances", {
        headers: tenantHeaders("alpha", bursar),
      })).json();

      const row = body.balances.find(
        (b: { studentId: string }) => b.studentId === wanjiku.id,
      );
      // Nothing billed yet, so the family is in credit by what they paid.
      expect(row.paidCents).toBe(1_800_000);
      expect(row.balanceCents).toBe(-1_800_000);
    });
  });
});
