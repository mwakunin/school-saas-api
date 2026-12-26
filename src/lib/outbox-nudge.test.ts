import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import db from "@/db";
import { outbox } from "@/db/schema";
import { runAsSchool } from "@/db/tenant-transaction";
import { makeSchool, resetDb } from "@/test/helpers";

import { enqueue } from "./outbox";
import { nudgingAfterCommit } from "./outbox-nudge";

describe("starting on queued work", () => {
  beforeEach(async () => {
    await resetDb();
  });

  const jobsFor = (schoolId: string, count: number) => Array.from({ length: count }, () => ({
    schoolId,
    operation: "sms.send" as const,
    subjectId: randomUUID(),
  }));

  it("starts once the work is committed, and says how much there is", async () => {
    const school = await makeSchool();
    let committedWhenStarted: Promise<unknown[]> | undefined;
    const nudge = vi.fn(() => {
      committedWhenStarted = db.select().from(outbox).execute();
    });

    // The owner transaction the webhook uses.
    await nudgingAfterCommit(
      () => db.transaction(tx => enqueue(tx, jobsFor(school.id, 3))),
      nudge,
    );

    expect(nudge).toHaveBeenCalledExactlyOnceWith(3);
    // Another connection can already see them. Started any earlier, the worker
    // would look, find nothing, and leave them for the next sweep.
    expect(await committedWhenStarted).toHaveLength(3);
  });

  it("starts nothing when the work was rolled back, or there was none", async () => {
    const school = await makeSchool();
    const nudge = vi.fn();

    await expect(nudgingAfterCommit(() => db.transaction(async (tx) => {
      await enqueue(tx, jobsFor(school.id, 1));
      throw new Error("the change was refused");
    }), nudge)).rejects.toThrow("the change was refused");
    await nudgingAfterCommit(() => db.transaction(tx => enqueue(tx, [])), nudge);

    expect(nudge).not.toHaveBeenCalled();
    expect(await db.select().from(outbox)).toHaveLength(0);
  });

  it("queues more jobs at once than one INSERT may carry", async () => {
    const school = await makeSchool();

    // Eleven thousand rows is over the parameter limit in one statement.
    await runAsSchool(school.id, tx => enqueue(tx, jobsFor(school.id, 2_500)));

    expect(await db.$count(outbox)).toBe(2_500);
  });
});
