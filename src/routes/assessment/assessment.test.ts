import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db from "@/db";
import {
  assessments,
  assessmentScores,
  competencies,
  enrollments,
  learningAreas,
  reportCards,
  schools,
  streams,
  students,
  termResults,
  terms,
} from "@/db/schema";
import { todayInBusinessZone } from "@/lib/dates";
import { isCheckViolation, pgConstraintName } from "@/lib/db-errors";
import {
  backendPid,
  dayFromNow,
  makeSchool,
  makeStream,
  makeStudent,
  resetDb,
  signInAt,
  tenantHeaders,
  waitForBlockedBackend,
} from "@/test/helpers";

/**
 * The CBE grading flow, end to end.
 *
 * Two systems run side by side: percentage exams that produce a mark and a
 * position, and competency judgements that produce a level per sub-strand.
 * Most of what follows is about them staying distinct — the failure mode is a
 * report card that averages one into the other and reads plausibly while
 * saying something nobody meant.
 */
function jsonHeaders(subdomain: string, user: TestUser) {
  return { "content-type": "application/json", ...tenantHeaders(subdomain, user) };
}

function post(path: string, body: unknown, headers: Record<string, string>) {
  return app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
}

function patch(path: string, body: unknown, headers: Record<string, string>) {
  return app.request(path, { method: "PATCH", headers, body: JSON.stringify(body) });
}

function put(path: string, body: unknown, headers: Record<string, string>) {
  return app.request(path, { method: "PUT", headers, body: JSON.stringify(body) });
}

/** A school with a curriculum, a class, and three children in it. */
async function seed(subdomain: string) {
  const school = await makeSchool({ subdomain });
  const blue = await makeStream(school, 4, "Blue");
  const admin = await signInAt(school.id, "admin");
  const teacher = await signInAt(school.id, "teacher");
  const term = school.terms[0];

  await post("/curriculum/seed", { phase: "primary" }, jsonHeaders(subdomain, admin));

  // Scoped by school: this runs on the OWNER connection, which is exempt from
  // RLS, so a bare name lookup would pick whichever school seeded first.
  const [maths] = await db
    .select()
    .from(learningAreas)
    .where(and(
      eq(learningAreas.schoolId, school.id),
      eq(learningAreas.name, "Mathematics"),
    ));

  const area = await (await app.request(`/learning-areas/${maths.id}`, {
    headers: tenantHeaders(subdomain, admin),
  })).json();

  const subStrands = area.strands.flatMap(
    (s: { children: Array<{ id: string; title: string }> }) => s.children,
  );

  const pupils = [];
  for (const [n, name] of [
    ["2026/001", "Wanjiku"],
    ["2026/002", "Otieno"],
    ["2026/003", "Chebet"],
  ] as const) {
    const student = await makeStudent(school, n, {
      givenName: name,
      streamId: blue.id,
    });
    const [enrolment] = await db
      .select()
      .from(enrollments)
      .where(eq(enrollments.studentId, student.id));
    pupils.push({ student, enrolmentId: enrolment.id });
  }

  return { school, blue, admin, teacher, term, maths, subStrands, pupils, subdomain };
}

async function makeAssessment(
  ctx: Awaited<ReturnType<typeof seed>>,
  overrides: Record<string, unknown> = {},
) {
  const res = await post("/assessments", {
    termId: ctx.term.id,
    learningAreaId: ctx.maths.id,
    streamId: ctx.blue.id,
    title: "Opener Exam",
    kind: "exam",
    maxScore: 100,
    ...overrides,
  }, jsonHeaders(ctx.subdomain, ctx.teacher));

  return res.json();
}

/**
 * A class with one marked, published exam — the state most of what follows
 * needs before it can assert anything. At module scope because term results,
 * merit lists and report cards all start here.
 */
async function withMarks(subdomain: string) {
  const ctx = await seed(subdomain);
  const assessment = await makeAssessment(ctx);

  await put(`/assessments/${assessment.id}/scores`, {
    scores: [
      { enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 90 },
      { enrollmentId: ctx.pupils[1].enrolmentId, rawScore: 70 },
      { enrollmentId: ctx.pupils[2].enrolmentId, rawScore: 50 },
    ],
  }, jsonHeaders(subdomain, ctx.teacher));
  await post(`/assessments/${assessment.id}/publish`, {}, jsonHeaders(subdomain, ctx.teacher));

  return { ...ctx, assessment };
}

describe("assessment", () => {
  beforeEach(async () => {
    await resetDb();
  });

  describe("the curriculum a school starts from", () => {
    it("seeds learning areas with a strand tree", async () => {
      const { admin, maths, subdomain } = await seed("alpha");

      const area = await (await app.request(`/learning-areas/${maths.id}`, {
        headers: tenantHeaders(subdomain, admin),
      })).json();

      expect(area.name).toBe("Mathematics");
      expect(area.strands).toHaveLength(2);
      expect(area.strands[0].children).toHaveLength(2);
    });

    it("marks seeded strands as placeholders rather than pretending", async () => {
      const { admin, maths, subdomain } = await seed("alpha");

      const area = await (await app.request(`/learning-areas/${maths.id}`, {
        headers: tenantHeaders(subdomain, admin),
      })).json();

      // A teacher must be able to tell the starter set from their school's own
      // curriculum, rather than assuming these are KICD's published designs.
      expect(area.strands[0].isPlaceholder).toBe(true);
    });

    it("gives junior school the areas primary does not have", async () => {
      const school = await makeSchool({ subdomain: "beta" });
      const admin = await signInAt(school.id, "admin");

      await post("/curriculum/seed", { phase: "junior" }, jsonHeaders("beta", admin));

      const areas = await (await app.request("/learning-areas", {
        headers: tenantHeaders("beta", admin),
      })).json();
      const names = areas.map((a: { name: string }) => a.name);

      // The reason `phase` exists rather than a grade number.
      expect(names).toContain("Integrated Science");
      expect(names).toContain("Pre-Technical Studies");
      expect(names).not.toContain("Environmental Activities");
    });

    it("is safe to re-run and keeps the school's edits", async () => {
      const { admin, maths, subdomain } = await seed("alpha");

      await app.request(`/learning-areas/${maths.id}`, {
        method: "PATCH",
        headers: jsonHeaders(subdomain, admin),
        body: JSON.stringify({ name: "Mathematics (Upper)" }),
      });

      const again = await (await post(
        "/curriculum/seed",
        { phase: "primary" },
        jsonHeaders(subdomain, admin),
      )).json();

      // The renamed area no longer matches by name, so it is re-created — but
      // the school's edit survives untouched, which is the property that
      // matters.
      const areas = await (await app.request("/learning-areas", {
        headers: tenantHeaders(subdomain, admin),
      })).json();
      expect(areas.map((a: { name: string }) => a.name)).toContain("Mathematics (Upper)");
      expect(again.skippedExisting).toBeGreaterThan(0);
    });

    it("puts the school's own words where a placeholder was", async () => {
      const { admin, teacher, subStrands, subdomain } = await seed("alpha");
      const change = (user: TestUser) => app.request(`/competencies/${subStrands[0].id}`, {
        method: "PATCH",
        headers: jsonHeaders(subdomain, user),
        body: JSON.stringify({ title: "Whole numbers" }),
      });

      expect((await change(teacher)).status).toBe(403);
      const area = await (await change(admin)).json();

      expect(area.strands[0].children[0]).toMatchObject({ title: "Whole numbers", code: "1.1", isPlaceholder: false });
      expect(area.strands[0].children[1].isPlaceholder).toBe(true);

      const elsewhere = await makeSchool({ subdomain: "beta" });
      const stranger = await signInAt(elsewhere.id, "admin");
      const res = await app.request(`/competencies/${subStrands[0].id}`, {
        method: "PATCH",
        headers: jsonHeaders("beta", stranger),
        body: JSON.stringify({ title: "Theirs" }),
      });
      expect(res.status).toBe(404);
    });

    it("names the field when an area is added twice, rather than falling over", async () => {
      const { admin, subdomain } = await seed("alpha");

      // The commonest way to hit the name index: a school that seeded, then
      // added a subject it thought was missing. `updateArea` already answered
      // for this; creating did not, so it came back a 500.
      const res = await post("/learning-areas", {
        name: "mathematics",
        code: "MAT2",
        sequence: 31,
      }, jsonHeaders(subdomain, admin));

      expect(res.status).toBe(422);
      expect((await res.json()).error.issues[0].path).toEqual(["name"]);
    });

    it("refuses to remove a learning area that has been assessed", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);
      await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 70 }],
      }, jsonHeaders("alpha", ctx.teacher));

      const res = await app.request(`/learning-areas/${ctx.maths.id}`, {
        method: "DELETE",
        headers: tenantHeaders("alpha", ctx.admin),
      });

      // Removing it would take a child's marks with it.
      expect(res.status).toBe(409);
    });
  });

  describe("entering marks", () => {
    it("saves the whole grid in one request", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);

      const res = await put(`/assessments/${assessment.id}/scores`, {
        scores: ctx.pupils.map((p, i) => ({
          enrollmentId: p.enrolmentId,
          rawScore: 60 + i * 10,
        })),
      }, jsonHeaders("alpha", ctx.teacher));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ saved: 3 });
      expect(await db.select().from(assessmentScores)).toHaveLength(3);
    });

    it("corrects rather than duplicates when the grid is re-submitted", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);
      const grid = (score: number) => ({
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: score }],
      });

      await put(`/assessments/${assessment.id}/scores`, grid(70), jsonHeaders("alpha", ctx.teacher));
      await put(`/assessments/${assessment.id}/scores`, grid(75), jsonHeaders("alpha", ctx.teacher));

      /*
       * The NULLS NOT DISTINCT unique is what makes this work.
       *
       * On the percentage path `competency_id` is null, and Postgres treats
       * nulls as distinct by default — so an ordinary unique would have let a
       * corrected mark become a second row, and the child would have two marks
       * for one paper.
       */
      const rows = await db.select().from(assessmentScores);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].rawScore)).toBe(75);
    });

    it("refuses a mark above the paper's total", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx, { maxScore: 50 });

      const res = await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 500 }],
      }, jsonHeaders("alpha", ctx.teacher));

      // A doubled digit, every time.
      expect(res.status).toBe(422);
    });

    it("refuses a mark alongside an absence", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);

      const res = await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 0, isAbsent: true }],
      }, jsonHeaders("alpha", ctx.teacher));

      // An absence is not a zero: storing it as one drags a mean down for a
      // paper the child never sat, and afterwards they are indistinguishable.
      expect(res.status).toBe(422);
    });

    it("saves nothing when one row of the grid is bad", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);

      await put(`/assessments/${assessment.id}/scores`, {
        scores: [
          { enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 70 },
          { enrollmentId: "4651e634-a530-4484-9b09-9616a28f35e3", rawScore: 80 },
        ],
      }, jsonHeaders("alpha", ctx.teacher));

      // A partly saved grid is worse than a failed one: a teacher cannot tell
      // which rows landed, and re-entering risks doubling the ones that did.
      expect(await db.select().from(assessmentScores)).toHaveLength(0);
    });

    it("403s a bursar, who has no business entering marks", async () => {
      const ctx = await seed("alpha");
      const bursar = await signInAt(ctx.school.id, "bursar");
      const assessment = await makeAssessment(ctx);

      const res = await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 70 }],
      }, jsonHeaders("alpha", bursar));

      expect(res.status).toBe(403);
    });
  });

  describe("correcting how an assessment was set up", () => {
    it("changes what is given and leaves the rest", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx, { weight: 2 });

      const res = await patch(`/assessments/${assessment.id}`, {
        title: "Mid-term Exam",
        maxScore: 50,
        weight: null,
      }, jsonHeaders("alpha", ctx.teacher));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        title: "Mid-term Exam",
        maxScore: 50,
        weight: null,
        kind: "exam",
        streamId: ctx.blue.id,
      });
    });

    it("refuses a weight too small to be kept", async () => {
      const ctx = await seed("alpha");
      const headers = jsonHeaders("alpha", ctx.teacher);
      const { id, ...assessment } = await makeAssessment(ctx, { weight: 0.01 });
      expect(assessment.weight).toBe("0.01");

      expect((await patch(`/assessments/${id}`, { weight: 0.004 }, headers)).status).toBe(422);
      const { termId, learningAreaId, title, kind } = assessment;
      expect((await post("/assessments", { termId, learningAreaId, title, kind, weight: 0.004 }, headers)).status).toBe(422);
    });

    it("keeps the total at or above the highest mark entered", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);
      const headers = jsonHeaders("alpha", ctx.teacher);
      await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 62 }],
      }, headers);

      const low = await patch(`/assessments/${assessment.id}`, { maxScore: 60 }, headers);
      expect(low.status).toBe(422);
      expect((await low.json()).error.issues[0].message).toContain("already has 62");
      // Without a total there is nothing for 62 to be out of.
      expect((await patch(`/assessments/${assessment.id}`, { maxScore: null }, headers)).status).toBe(422);
      expect((await patch(`/assessments/${assessment.id}`, { maxScore: 62 }, headers)).status).toBe(200);
    });

    it("does not put a total on levels already given", async () => {
      const ctx = await seed("alpha");
      const observation = await makeAssessment(ctx, { kind: "observation", maxScore: undefined });
      const headers = jsonHeaders("alpha", ctx.teacher);
      await put(`/assessments/${observation.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, competencyId: ctx.subStrands[0].id, level: "meeting" }],
      }, headers);

      expect((await patch(`/assessments/${observation.id}`, { maxScore: 30 }, headers)).status).toBe(422);
    });

    it("409s a published one, and 404s another school's", async () => {
      const ctx = await withMarks("alpha");
      const beta = await seed("beta");

      expect((await patch(`/assessments/${ctx.assessment.id}`, { title: "X" }, jsonHeaders("alpha", ctx.teacher))).status).toBe(409);
      expect((await patch(`/assessments/${ctx.assessment.id}`, { title: "X" }, jsonHeaders("beta", beta.teacher))).status).toBe(404);
    });
  });

  describe("publishing", () => {
    it("keeps unpublished marks out of the term result", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);
      await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 80 }],
      }, jsonHeaders("alpha", ctx.teacher));

      const before = await (await post("/term-results/compute", {
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin))).json();

      // Teachers enter over days and correct as they go; a mean that moved
      // under a parent looking at it is the complaint this prevents.
      expect(before.results).toBe(0);

      await post(`/assessments/${assessment.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));

      const after = await (await post("/term-results/compute", {
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin))).json();
      expect(after.results).toBe(1);
    });

    it("stops serving results built from a withdrawn assessment", async () => {
      const ctx = await withMarks("alpha");
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const before = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[0].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();
      expect(Number(before[0].meanScore)).toBe(90);

      await post(`/assessments/${ctx.assessment.id}/unpublish`, {}, jsonHeaders("alpha", ctx.teacher));

      /*
       * Withdrawing has to actually withdraw.
       *
       * `term_results` was computed while the assessment was published and
       * nothing recomputes it until somebody asks — so the row stood, and
       * `/term-results` and the parent portal both kept serving a mean built
       * from marks that had just been pulled back from view. The whole reason
       * to unpublish is that parents stop seeing them.
       *
       * Absent, not corrected: absent reads as "not marked yet", stale reads
       * as fact. Recomputing restores whatever is still published.
       */
      const after = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[0].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();
      expect(after).toHaveLength(0);
    });

    it("waits for a recompute rather than being overwritten by it", async () => {
      const ctx = await withMarks("alpha");
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      /*
       * A recompute reads every published assessment and then writes results
       * over many seconds. A withdrawal landing inside that window clears the
       * stale rows and has them written straight back — from marks read while
       * the assessment was still published — so it returns 200 and changes
       * nothing a parent can see.
       *
       * `computeTermResults` takes the term row; this holds the same lock and
       * checks the withdrawal waits for it. FOR NO KEY UPDATE rather than FOR
       * UPDATE, because assessments and results reference the term and their
       * foreign keys take FOR KEY SHARE on it — holding the stronger lock
       * would make the request block whether or not the handler took one.
       */
      const holderPid = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();

      const holder = db.transaction(async (tx) => {
        const pid = await backendPid(tx);
        await tx.execute(
          sql`SELECT 1 FROM terms WHERE id = ${ctx.term.id} FOR NO KEY UPDATE`,
        );
        holderPid.resolve(pid);
        await release.promise;
      });

      const pid = await holderPid.promise;

      /*
       * Everything after this runs in a `finally`.
       *
       * The first version released the holder only on the happy path, so one
       * failed assertion left an open transaction holding a row lock and a
       * pooled connection — and every test after it timed out in its hook.
       * A flaky assertion should fail one test, not the rest of the file.
       */
      let pending: Promise<Response> | null = null;
      try {
        pending = Promise.resolve(
          post(`/assessments/${ctx.assessment.id}/unpublish`, {}, jsonHeaders("alpha", ctx.teacher)),
        );

        // A generous window, because the whole suite is running around this.
        expect(await waitForBlockedBackend(pid, 15_000)).toBe(true);
      }
      finally {
        release.resolve();
        await holder;
      }

      expect((await pending!).status).toBe(200);
    }, 30_000);

    it("closes a published assessment to edits", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);
      await post(`/assessments/${assessment.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));

      const res = await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 90 }],
      }, jsonHeaders("alpha", ctx.teacher));

      // Withdrawing first makes the change deliberate, and visible.
      expect(res.status).toBe(409);

      await post(`/assessments/${assessment.id}/unpublish`, {}, jsonHeaders("alpha", ctx.teacher));
      const retry = await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 90 }],
      }, jsonHeaders("alpha", ctx.teacher));
      expect(retry.status).toBe(200);
    });

    it("makes a concurrent publish wait rather than landing mid-save", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);

      /*
       * The published check is only worth something if the answer cannot
       * change between reading it and writing the marks.
       *
       * READ COMMITTED gives every statement its own snapshot, so a publish
       * committing in that gap left the save going ahead into an assessment
       * parents had already been shown — and nothing afterwards recorded that
       * it happened, because both requests returned success.
       *
       * Racing two requests and hoping to land in the window would be a test
       * that mostly passes either way. Instead an uncommitted publish is held
       * open, which is the real thing: the same row, the same lock, taken by
       * the same statement `publishAssessment` runs.
       */
      const publishing = Promise.withResolvers<void>();
      const commit = Promise.withResolvers<void>();

      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`
          UPDATE assessments SET published_at = now() WHERE id = ${assessment.id}
        `);
        publishing.resolve();
        await commit.promise;
      });

      await publishing.promise;

      const save = Promise.resolve(put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 90 }],
      }, jsonHeaders("alpha", ctx.teacher)));

      /*
       * Note what does NOT hold this up on its own. The scores insert takes
       * `FOR KEY SHARE` on the parent assessment through the foreign key, and
       * that does not conflict with the `FOR NO KEY UPDATE` an ordinary column
       * update takes — so without the lock on the read, this request sails
       * straight past an in-flight publish.
       */
      const settledEarly = await Promise.race([
        save.then(() => true),
        new Promise<false>(r => setTimeout(() => r(false), 300)),
      ]);

      expect(settledEarly).toBe(false);

      commit.resolve();
      await holder;

      // And having waited, it sees the publish that won and refuses — rather
      // than writing marks into an assessment parents can already read.
      expect((await save).status).toBe(409);
    });
  });

  describe("term results", () => {
    it("computes a mean and ranks the class", async () => {
      const ctx = await withMarks("alpha");

      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const results = await (await app.request(
        `/term-results?termId=${ctx.term.id}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      const byEnrolment = Object.fromEntries(
        results.map((r: { enrollmentId: string }) => [r.enrollmentId, r]),
      );

      expect(Number(byEnrolment[ctx.pupils[0].enrolmentId].meanScore)).toBe(90);
      expect(byEnrolment[ctx.pupils[0].enrolmentId].streamPosition).toBe(1);
      expect(byEnrolment[ctx.pupils[2].enrolmentId].streamPosition).toBe(3);
      expect(byEnrolment[ctx.pupils[0].enrolmentId].outOf).toBe(3);
    });

    it("refuses a reduction rule this code cannot apply", async () => {
      const ctx = await withMarks("alpha");
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      /*
       * Deliberately reaching past the API, on the owner connection, because
       * no route can do this — `computeResults` validates against a Zod enum.
       * The constraint is there for the paths that are not the API: a backfill,
       * a hand-run correction, a fourth rule added to the enum without a
       * migration.
       *
       * It matters because `reduceLevels` treats an unrecognised rule as
       * `mode_ties_low` SILENTLY, so the row would be labelled with a policy
       * that did not produce it — and `finaliseReportCard` copies that label
       * verbatim into a snapshot and freezes it.
       */
      const err = await db.update(termResults)
        .set({ levelReduction: "mean" as never })
        .where(eq(termResults.schoolId, ctx.school.id))
        .then(() => null, (e: unknown) => e);

      // Named rather than merely "something failed", so this keeps testing the
      // constraint it is about and not whichever one happens to fire next.
      expect(isCheckViolation(err)).toBe(true);
      expect(pgConstraintName(err)).toBe("term_results_level_reduction_known");
    });

    it("skips an absence rather than counting it as zero", async () => {
      const ctx = await seed("alpha");
      const first = await makeAssessment(ctx, { title: "Opener" });
      const second = await makeAssessment(ctx, { title: "Midterm" });

      await put(`/assessments/${first.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 80 }],
      }, jsonHeaders("alpha", ctx.teacher));
      await put(`/assessments/${second.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, isAbsent: true }],
      }, jsonHeaders("alpha", ctx.teacher));

      await post(`/assessments/${first.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${second.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const results = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[0].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      // 80, not 40. Counting the missed paper as zero would halve a mark for
      // an exam the child never sat.
      expect(Number(results[0].meanScore)).toBe(80);
    });

    it("weights a big paper more heavily than a small one", async () => {
      const ctx = await seed("alpha");
      const cat = await makeAssessment(ctx, { title: "CAT", maxScore: 30, weight: 1 });
      const final = await makeAssessment(ctx, { title: "End term", maxScore: 100, weight: 3 });

      // 100% on the CAT, 60% on the end-term.
      await put(`/assessments/${cat.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 30 }],
      }, jsonHeaders("alpha", ctx.teacher));
      await put(`/assessments/${final.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 60 }],
      }, jsonHeaders("alpha", ctx.teacher));

      await post(`/assessments/${cat.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${final.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const results = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[0].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      // (100×1 + 60×3) / 4 = 70. A paper out of 30 and one out of 100 combine
      // on the same footing because each becomes a percentage first.
      expect(Number(results[0].meanScore)).toBe(70);
    });

    it("takes the mode of competency judgements, never the mean", async () => {
      const ctx = await seed("alpha");
      const observation = await makeAssessment(ctx, {
        title: "Project",
        kind: "observation",
        maxScore: undefined,
      });

      // Exceeding in one sub-strand, below expectation in the other.
      await put(`/assessments/${observation.id}/scores`, {
        scores: [
          {
            enrollmentId: ctx.pupils[0].enrolmentId,
            competencyId: ctx.subStrands[0].id,
            level: "exceeding",
          },
          {
            enrollmentId: ctx.pupils[0].enrolmentId,
            competencyId: ctx.subStrands[1].id,
            level: "below_expectation",
          },
        ],
      }, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${observation.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const results = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[0].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      // Averaging would say "meeting" — a level the child reached in nothing.
      expect(results[0].overallLevel).not.toBe("meeting");
      expect(results[0].overallLevel).toBe("below_expectation");
      // And no mean, because an observation carries no mark.
      expect(results[0].meanScore).toBeNull();
    });

    it("follows a corrected mark", async () => {
      const ctx = await withMarks("alpha");
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      await post(`/assessments/${ctx.assessment.id}/unpublish`, {}, jsonHeaders("alpha", ctx.teacher));
      await put(`/assessments/${ctx.assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[2].enrolmentId, rawScore: 95 }],
      }, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${ctx.assessment.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const results = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[2].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      // Recomputed rather than accumulated: the child who was last is now first.
      expect(Number(results[0].meanScore)).toBe(95);
      expect(results[0].streamPosition).toBe(1);
    });
  });

  describe("who was in a class during a term", () => {
    const rollOf = async (ctx: Awaited<ReturnType<typeof seed>>, term: number) =>
      app.request(`/streams/${ctx.blue.id}/roll?termId=${ctx.school.terms[term].id}`, {
        headers: tenantHeaders(ctx.subdomain, ctx.teacher),
      });

    it("lists a child in every term they were there for, and in no other", async () => {
      const ctx = await seed("alpha");
      const [leaver] = ctx.pupils;
      const exitedOn = ctx.school.terms[0].endsOn;
      await post(`/students/${leaver.student.id}/exit`, { status: "transferred_out", exitedOn }, jsonHeaders("alpha", ctx.admin));

      const first = await (await rollOf(ctx, 0)).json();
      expect(first).toHaveLength(3);
      expect(first.find((p: { enrollmentId: string }) => p.enrollmentId === leaver.enrolmentId)).toMatchObject({
        studentId: leaver.student.id,
        admissionNumber: "2026/001",
        givenName: "Wanjiku",
        endedOn: exitedOn,
      });
      expect(await (await rollOf(ctx, 1)).json()).toHaveLength(2);
    });

    it("404s a class at another school", async () => {
      const ctx = await seed("alpha");
      const beta = await seed("beta");
      expect((await rollOf({ ...ctx, blue: beta.blue }, 0)).status).toBe(404);
    });
  });

  describe("children who left mid-term", () => {
    it("still gets a result for the term they were present for", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);

      await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 80 }],
      }, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${assessment.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));

      // Transfers out after sitting the exam — CLAUDE.md §8 asks for exactly
      // this case in the demo data.
      await post(`/students/${ctx.pupils[0].student.id}/exit`, {
        status: "transferred_out",
        exitedOn: "2026-02-20",
      }, jsonHeaders("alpha", ctx.admin));

      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const results = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[0].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      /*
       * Selecting only currently-open enrolments skipped them entirely: their
       * marks sat in the database with nothing computed from them, so no
       * report card could be produced for a term they were taught in.
       */
      expect(results).toHaveLength(1);
      expect(Number(results[0].meanScore)).toBe(80);
    });

    it("leaves out a child who was never there during the term", async () => {
      const ctx = await seed("alpha");

      // Enrolled only in term 3; term 1 should not see them.
      const late = await makeStudent(ctx.school, "2026/900", { givenName: "Later" });
      const { enrollments } = await import("@/db/schema");
      await db.insert(enrollments).values({
        schoolId: ctx.school.id,
        studentId: late.id,
        streamId: ctx.blue.id,
        boardingStatus: "day",
        startedOn: ctx.school.terms[2].startsOn,
      });

      const body = await (await post(
        "/term-results/compute",
        { termId: ctx.term.id },
        jsonHeaders("alpha", ctx.admin),
      )).json();

      // Overlap, not "everyone ever enrolled".
      expect(body.enrolments).toBe(3);
    });
  });

  describe("recomputing after a withdrawal", () => {
    it("removes a result that nothing published stands behind any more", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);

      await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 80 }],
      }, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${assessment.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const before = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[0].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();
      expect(before).toHaveLength(1);

      // The assessment is withdrawn — a mark was wrong and is being redone.
      await post(`/assessments/${assessment.id}/unpublish`, {}, jsonHeaders("alpha", ctx.teacher));

      /*
       * `cleared` is 0 now, and that is the improvement rather than a
       * regression.
       *
       * This used to be the only thing that removed the stale figure, which
       * left it standing from the withdrawal until somebody thought to
       * recompute — and the parent portal reads these rows. Unpublishing now
       * clears them itself, so by the time a recompute runs there is nothing
       * left to find. Recompute keeps the same behaviour as a backstop.
       */
      const recompute = await (await post(
        "/term-results/compute",
        { termId: ctx.term.id },
        jsonHeaders("alpha", ctx.admin),
      )).json();
      expect(recompute.cleared).toBe(0);

      const after = await (await app.request(
        `/term-results?termId=${ctx.term.id}&enrollmentId=${ctx.pupils[0].enrolmentId}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();
      expect(after).toEqual([]);
    });
  });

  describe("removing one that was made by mistake", () => {
    async function mistaken() {
      const ctx = await seed("alpha");
      const exam = await makeAssessment(ctx);
      const teacher = jsonHeaders("alpha", ctx.teacher);
      const score = { scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 80 }] };
      await put(`/assessments/${exam.id}/scores`, score, teacher);
      return {
        ctx,
        exam,
        teacher,
        act: (what: "void" | "restore" | "publish" | "unpublish", headers = teacher) => post(`/assessments/${exam.id}/${what}`, {}, headers),
        mark: () => put(`/assessments/${exam.id}/scores`, score, teacher),
        rename: () => patch(`/assessments/${exam.id}`, { title: "Another name" }, teacher),
        listed: async (query = "") => (await (await app.request(`/assessments?termId=${ctx.term.id}${query}`, { headers: teacher })).json()).map((one: { id: string }) => one.id),
      };
    }

    it("takes it off the lists with its marks, and puts it back with them", async () => {
      const { ctx, exam, act, mark, rename, listed } = await mistaken();

      const removed = await act("void");
      expect(removed.status).toBe(200);
      expect((await removed.json()).voidedAt).toEqual(expect.any(String));
      expect(await listed()).toEqual([]);
      expect(await listed("&voided=true")).toEqual([exam.id]);

      // Nothing is done to it while it is away, and nothing is lost.
      for (const attempt of [mark, rename, () => act("publish")]) {
        const res = await attempt();
        expect(res.status).toBe(409);
        expect((await res.json()).message).toMatch(/was removed. Put it back/);
      }
      expect((await act("void")).status).toBe(409);
      expect(await db.select().from(assessmentScores)).toHaveLength(1);

      const back = await act("restore");
      expect(back.status).toBe(200);
      expect((await back.json()).voidedAt).toBeNull();
      expect((await act("restore")).status).toBe(409);
      expect(await listed()).toEqual([exam.id]);
      expect(await listed("&voided=true")).toEqual([]);
      expect((await mark()).status).toBe(200);
      expect((await act("publish")).status).toBe(200);

      const { entries } = await (await app.request("/audit-log?entityType=assessment", { headers: jsonHeaders("alpha", ctx.admin) })).json();
      expect(entries.map((entry: { summary: string }) => entry.summary)).toEqual(expect.arrayContaining([
        "Removed \"Opener Exam\", Mathematics, with 1 mark on it",
        "Put back \"Opener Exam\", Mathematics, with 1 mark on it",
      ]));
    });

    it("leaves one that counts until it is opened again", async () => {
      const { exam, act } = await mistaken();
      await act("publish");
      const refused = await act("void");
      expect(refused.status).toBe(409);
      expect((await refused.json()).message).toMatch(/Open it again before you remove it/);
      await expect(db.update(assessments).set({ voidedAt: new Date() }).where(eq(assessments.id, exam.id))).rejects.toSatisfy(
        (error: unknown) => isCheckViolation(error) && pgConstraintName(error) === "assessments_voided_is_unpublished",
      );
      await act("unpublish");
      expect((await act("void")).status).toBe(200);
    });

    it("is not another school's to remove", async () => {
      const { exam, act } = await mistaken();
      const beta = await seed("beta");
      expect((await act("void", jsonHeaders("beta", beta.teacher))).status).toBe(404);
      await act("void");
      expect((await act("restore", jsonHeaders("beta", beta.teacher))).status).toBe(404);
      const [kept] = await db.select().from(assessments).where(eq(assessments.id, exam.id));
      expect(kept.voidedAt).not.toBeNull();
    });
  });

  describe("the marks grid", () => {
    it("reports how many marks it corrected, not how many were sent", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);
      const grid = (scores: Array<[string, number]>) => ({
        scores: scores.map(([enrollmentId, rawScore]) => ({ enrollmentId, rawScore })),
      });

      const first = await (await put(
        `/assessments/${assessment.id}/scores`,
        grid([[ctx.pupils[0].enrolmentId, 70], [ctx.pupils[1].enrolmentId, 60]]),
        jsonHeaders("alpha", ctx.teacher),
      )).json();

      // Nothing existed, so nothing was corrected.
      expect(first).toMatchObject({ saved: 2, updated: 0 });

      const second = await (await put(
        `/assessments/${assessment.id}/scores`,
        grid([[ctx.pupils[0].enrolmentId, 75], [ctx.pupils[2].enrolmentId, 50]]),
        jsonHeaders("alpha", ctx.teacher),
      )).json();

      // One replaced, one new. Counting returned rows made this always equal
      // `saved`, so the field said "how many were submitted" while claiming to
      // say "how many replaced an existing mark".
      expect(second).toMatchObject({ saved: 2, updated: 1 });
    });

    it("says in the history whose mark changed, and what it was", async () => {
      const ctx = await seed("alpha");
      const exam = await makeAssessment(ctx);
      const project = await makeAssessment(ctx, { title: "Project", kind: "observation", maxScore: undefined });
      const [wanjiku, otieno, chebet] = ctx.pupils.map(pupil => pupil.enrolmentId);
      const strand = ctx.subStrands[0];
      const save = async (id: string, scores: object[], as = ctx.teacher) =>
        (await put(`/assessments/${id}/scores`, { scores }, jsonHeaders("alpha", as))).json();
      const history = async (query = "") => {
        const res = await app.request(`/audit-log?${query}`, { headers: tenantHeaders("alpha", ctx.admin) });
        return (await res.json()).entries as { action: string; summary: string; entityId: string; pupil: { name: string } | null; detail: unknown }[];
      };

      await save(exam.id, [{ enrollmentId: wanjiku, rawScore: 45 }, { enrollmentId: otieno, rawScore: 60 }, { enrollmentId: chebet, isAbsent: true }]);
      await save(project.id, [{ enrollmentId: wanjiku, competencyId: strand.id, level: "approaching" }]);
      expect((await history()).map(entry => entry.summary)).toEqual([
        "Entered 1 mark in \"Project\", Mathematics",
        "Entered 3 marks in \"Opener Exam\", Mathematics",
      ]);

      // The whole grid again, with one mark put right, by somebody else.
      expect(await save(exam.id, [{ enrollmentId: wanjiku, rawScore: 54 }, { enrollmentId: otieno, rawScore: 60 }, { enrollmentId: chebet, isAbsent: true }], ctx.admin))
        .toEqual({ saved: 3, updated: 1 });
      const [latest, ...older] = await history();
      expect(older).toHaveLength(2);
      expect(latest).toMatchObject({
        action: "mark.changed",
        summary: "Changed a mark from 45 to 54 in \"Opener Exam\", Mathematics",
        pupil: { name: expect.stringContaining("Wanjiku") },
        detail: { assessmentId: exam.id, enrollmentId: wanjiku, from: { rawScore: "45.00" }, to: { rawScore: "54.00" } },
      });
      // Nobody else's mark became that of whoever pressed Save.
      const entered = new Map((await db.select().from(assessmentScores).where(eq(assessmentScores.assessmentId, exam.id))).map(row => [row.enrollmentId, row.enteredBy]));
      expect(entered.get(wanjiku)).not.toBe(entered.get(otieno));

      await save(exam.id, [{ enrollmentId: wanjiku, isAbsent: true }, { enrollmentId: otieno, rawScore: 60, comment: "Neat" }, { enrollmentId: chebet, rawScore: 0 }]);
      await save(project.id, [{ enrollmentId: wanjiku, competencyId: strand.id, level: "meeting" }]);
      await save(project.id, [{ enrollmentId: wanjiku, competencyId: strand.id }]);
      expect((await history("action=mark.changed")).map(entry => entry.summary).toSorted()).toEqual([
        `Changed "${strand.title}" from Approaching expectation to Meeting expectation in "Project", Mathematics`,
        `Changed "${strand.title}" from Meeting expectation to no mark in "Project", Mathematics`,
        "Changed a mark from 45 to 54 in \"Opener Exam\", Mathematics",
        "Changed a mark from 54 to absent in \"Opener Exam\", Mathematics",
        "Changed a mark from absent to 0 in \"Opener Exam\", Mathematics",
        "Changed the comment on a mark in \"Opener Exam\", Mathematics",
      ].toSorted());
      // Everything one mark has been.
      expect(await history(`entityId=${latest.entityId}`)).toHaveLength(2);

      // Sent again as it is, by a lost answer or a second press, it says nothing.
      const said = (await history()).length;
      await save(exam.id, [{ enrollmentId: chebet, rawScore: 0 }]);
      expect(await history()).toHaveLength(said);
    });

    it("does not put one teacher's mark over another's that they have not seen", async () => {
      const ctx = await seed("alpha");
      const exam = await makeAssessment(ctx);
      const [wanjiku, otieno, chebet] = ctx.pupils.map(pupil => pupil.enrolmentId);
      const save = (scores: object[], as = ctx.teacher) => put(`/assessments/${exam.id}/scores`, { scores }, jsonHeaders("alpha", as));
      const nothing = { rawScore: null, level: null, isAbsent: false };
      const saw = (rawScore: number) => ({ ...nothing, rawScore });
      const marks = async () => Object.fromEntries((await db.select().from(assessmentScores)).map(row => [row.enrollmentId, row.rawScore === null ? null : Number(row.rawScore)]));

      await save([{ enrollmentId: wanjiku, rawScore: 45, was: nothing }, { enrollmentId: otieno, rawScore: 60, was: nothing }]);
      // The office puts one right while the teacher still has the sheet open.
      await save([{ enrollmentId: wanjiku, rawScore: 54, was: saw(45) }], ctx.admin);

      const refused = await save([{ enrollmentId: wanjiku.toUpperCase(), rawScore: 48, was: saw(45) }, { enrollmentId: chebet, rawScore: 30, was: nothing }]);
      expect(refused.status).toBe(409);
      expect((await refused.json()).message).toMatch(/Somebody else changed one of these marks/);
      // Not even the mark nobody else touched.
      expect(await marks()).toEqual({ [wanjiku]: 54, [otieno]: 60 });

      // The same mark as theirs, one they did not touch, and one they were shown.
      expect((await save([{ enrollmentId: wanjiku, rawScore: 54, was: saw(45) }, { enrollmentId: otieno, rawScore: 61, was: saw(60) }])).status).toBe(200);
      expect((await save([{ enrollmentId: wanjiku, rawScore: 48, was: saw(54) }])).status).toBe(200);
      // Their own, from a save whose answer never came.
      expect((await save([{ enrollmentId: wanjiku, rawScore: 49, was: saw(54) }])).status).toBe(200);

      // A comment is on the same row, and saving a mark would take it away.
      expect((await save([{ enrollmentId: wanjiku, rawScore: 49, comment: "Try the last one again", was: { ...saw(49), comment: null } }], ctx.admin)).status).toBe(200);
      expect((await save([{ enrollmentId: wanjiku, rawScore: 50, was: { ...saw(49), comment: null } }])).status).toBe(409);
      expect((await save([{ enrollmentId: wanjiku, rawScore: 50, comment: "Try the last one again", was: { ...saw(49), comment: "Try the last one again" } }])).status).toBe(200);
      expect(await marks()).toEqual({ [wanjiku]: 50, [otieno]: 61 });
    });

    it("takes the last value when a pupil appears twice in one grid", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);

      const res = await put(`/assessments/${assessment.id}/scores`, {
        scores: [
          { enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 40 },
          { enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 65 },
        ],
      }, jsonHeaders("alpha", ctx.teacher));

      // A single statement cannot touch one conflict target twice, so the grid
      // is collapsed first — a repeated row is a correction, not a failure.
      expect(res.status).toBe(200);
      const rows = await db.select().from(assessmentScores);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].rawScore)).toBe(65);
    });
  });

  describe("report cards", () => {
    async function computed(subdomain: string) {
      const ctx = await seed(subdomain);
      const exam = await makeAssessment(ctx);
      const observation = await makeAssessment(ctx, {
        title: "Project",
        kind: "observation",
        maxScore: undefined,
      });

      await put(`/assessments/${exam.id}/scores`, {
        scores: ctx.pupils.map((p, i) => ({
          enrollmentId: p.enrolmentId,
          rawScore: 90 - i * 20,
        })),
      }, jsonHeaders(subdomain, ctx.teacher));

      await put(`/assessments/${observation.id}/scores`, {
        scores: [
          {
            enrollmentId: ctx.pupils[0].enrolmentId,
            competencyId: ctx.subStrands[0].id,
            level: "exceeding",
          },
          {
            enrollmentId: ctx.pupils[0].enrolmentId,
            competencyId: ctx.subStrands[1].id,
            level: "exceeding",
          },
        ],
      }, jsonHeaders(subdomain, ctx.teacher));

      await post(`/assessments/${exam.id}/publish`, {}, jsonHeaders(subdomain, ctx.teacher));
      await post(`/assessments/${observation.id}/publish`, {}, jsonHeaders(subdomain, ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders(subdomain, ctx.admin));

      return ctx;
    }

    it("freezes the computed content into a snapshot", async () => {
      const ctx = await computed("alpha");

      const res = await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
        classTeacherComment: "A strong term.",
      }, jsonHeaders("alpha", ctx.admin));

      expect(res.status).toBe(201);
      const card = await res.json();
      const snapshot = card.snapshot;

      expect(snapshot.student.admissionNumber).toBe("2026/001");
      expect(snapshot.class.gradeLevelName).toBe("Grade 4");
      // The heading too, or a school that renames itself reprints old cards
      // under a name they were never issued under.
      expect(snapshot.school.name).toBe(ctx.school.name);

      const maths = snapshot.learningAreas.find(
        (a: { name: string }) => a.name === "Mathematics",
      );
      expect(maths.meanScore).toBe(90);
      expect(maths.streamPosition).toBe(1);
      // The per-sub-strand breakdown is the BODY of a CBE report card; the
      // mean and position are the summary strip above it.
      expect(maths.competencies).toHaveLength(2);
      expect(maths.overallLevel).toBe("exceeding");
    });

    it("prints the strands in the order of the curriculum", async () => {
      const ctx = await seed("alpha");
      // Two strands with the same number, which the curriculum puts by title,
      // and an id for the second that would put it first.
      const values = { schoolId: ctx.school.id, learningAreaId: ctx.maths.id };
      await db.insert(competencies).values([
        { ...values, id: "ffffffff-ffff-4fff-8fff-ffffffffffff", title: "Angles", sequence: 90 },
        { ...values, id: "00000000-0000-4000-8000-000000000000", title: "Bearings", sequence: 90 },
      ]);
      ctx.subStrands.push(...await db.insert(competencies).values([
        { ...values, parentId: "ffffffff-ffff-4fff-8fff-ffffffffffff", title: "Measuring angles", sequence: 2 },
        // And two that only their ids tell apart.
        { ...values, id: "11111111-1111-4111-8111-111111111111", code: "first", parentId: "00000000-0000-4000-8000-000000000000", title: "Reading a compass", sequence: 1 },
        { ...values, id: "22222222-2222-4222-8222-222222222222", code: "second", parentId: "00000000-0000-4000-8000-000000000000", title: "Reading a compass", sequence: 1 },
      ]).returning());

      const observation = await makeAssessment(ctx, { title: "Project", kind: "observation", maxScore: undefined });
      await put(`/assessments/${observation.id}/scores`, {
        scores: ctx.subStrands.toReversed().map((strand: { id: string }) => ({ enrollmentId: ctx.pupils[0].enrolmentId, competencyId: strand.id, level: "meeting" })),
      }, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${observation.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const card = await (await post("/report-cards/finalise", { enrollmentId: ctx.pupils[0].enrolmentId, termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin))).json();
      const maths = card.snapshot.learningAreas.find((area: { name: string }) => area.name === "Mathematics");
      const named = (strand: { title: string; code: string | null }) => [strand.title, strand.code];
      const inOrder = ctx.subStrands.map(named);
      expect(inOrder.length).toBeGreaterThan(3);
      expect(maths.competencies.map(named)).toEqual(inOrder);
    });

    it("does not change when the marks behind it change", async () => {
      const ctx = await computed("alpha");
      const card = await (await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin))).json();

      // A mark is corrected after the report card was issued.
      const assessments = await (await app.request(
        `/assessments?termId=${ctx.term.id}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();
      const exam = assessments.find((a: { title: string }) => a.title === "Opener Exam");

      await post(`/assessments/${exam.id}/unpublish`, {}, jsonHeaders("alpha", ctx.teacher));
      await put(`/assessments/${exam.id}/scores`, {
        scores: [{ enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 10 }],
      }, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${exam.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const reread = await (await app.request(`/report-cards/${card.id}`, {
        headers: tenantHeaders("alpha", ctx.admin),
      })).json();

      /*
       * CLAUDE.md §3 rule 7. Reprinting a 2026 report card in 2028 must produce
       * the same document — the parent is holding a copy, and a figure that
       * quietly changed would make every other figure on it suspect.
       */
      const maths = reread.snapshot.learningAreas.find(
        (a: { name: string }) => a.name === "Mathematics",
      );
      expect(maths.meanScore).toBe(90);
    });

    it("refuses to rewrite a released snapshot at the database level", async () => {
      const ctx = await computed("alpha");
      const card = await (await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin))).json();
      const change = (set: Partial<typeof reportCards.$inferInsert>) =>
        db.update(reportCards).set(set).where(eq(reportCards.id, card.id));

      // Before its release it can be made again, but for the same child.
      await expect(change({ enrollmentId: ctx.pupils[1].enrolmentId })).rejects.toThrow();
      await expect(change({ finalisedAt: null, verificationCode: null })).rejects.toThrow();
      expect((await post(`/report-cards/${card.id}/release`, {}, jsonHeaders("alpha", ctx.admin))).status).toBe(200);

      // Not a convention — a trigger. The snapshot is the printed document.
      await expect(change({ snapshot: { tampered: true } })).rejects.toThrow();
      // And taking the release back would only open it again.
      await expect(change({ releasedAt: null })).rejects.toThrow();
      await expect(change({ verificationCode: "another" })).rejects.toThrow();
    });

    describe("made again before the parents have it", () => {
      /** Two finished cards, one written on, and a way to put a mark right. */
      async function made() {
        const ctx = await computed("alpha");
        const admin = jsonHeaders("alpha", ctx.admin);
        const teacher = jsonHeaders("alpha", ctx.teacher);
        const cards: { id: string; verificationCode: string }[] = [];
        for (const { enrolmentId } of ctx.pupils.slice(0, 2)) {
          cards.push(await (await post("/report-cards/finalise", {
            enrollmentId: enrolmentId,
            termId: ctx.term.id,
            classTeacherComment: "A strong term.",
            attendancePresent: 58,
            attendanceTotal: 62,
          }, admin)).json());
        }
        const [exam] = (await (await app.request(`/assessments?termId=${ctx.term.id}`, { headers: admin })).json())
          .filter((one: { title: string }) => one.title === "Opener Exam");

        return {
          ctx,
          admin,
          teacher,
          cards,
          exam,
          act: (id: string, act: "remake" | "release", headers = admin) => post(`/report-cards/${id}/${act}`, {}, headers),
          compute: () => post("/term-results/compute", { termId: ctx.term.id }, admin),
          putRight: async (pupil: number, rawScore: number) => {
            await post(`/assessments/${exam.id}/unpublish`, {}, teacher);
            await put(`/assessments/${exam.id}/scores`, { scores: [{ enrollmentId: ctx.pupils[pupil].enrolmentId, rawScore }] }, teacher);
            await post(`/assessments/${exam.id}/publish`, {}, teacher);
            await post("/term-results/compute", { termId: ctx.term.id }, admin);
          },
          /** A second subject for the first and the third pupil, finished and not worked out yet. */
          english: async () => {
            const [area] = await db.select().from(learningAreas).where(and(eq(learningAreas.schoolId, ctx.school.id), eq(learningAreas.name, "English")));
            const paper = await makeAssessment(ctx, { title: "English paper", learningAreaId: area.id });
            await put(`/assessments/${paper.id}/scores`, { scores: [0, 2].map(pupil => ({ enrollmentId: ctx.pupils[pupil].enrolmentId, rawScore: 60 })) }, teacher);
            await post(`/assessments/${paper.id}/publish`, {}, teacher);
            return { area, paper };
          },
          outdated: async () => {
            const listed = await (await app.request(`/report-cards?termId=${ctx.term.id}`, { headers: teacher })).json();
            return cards.map(card => listed.find((one: { id: string }) => one.id === card.id).isOutdated);
          },
        };
      }
      const mathsOn = (card: { snapshot: { learningAreas: { name: string }[] } }) => card.snapshot.learningAreas.find(area => area.name === "Mathematics");

      it("takes a mark that was put right, and keeps what people wrote", async () => {
        const { admin, cards: [card], act, putRight, outdated } = await made();
        expect(await outdated()).toEqual([false, false]);

        // The first of three, now last, so the second is first.
        await putRight(0, 10);
        expect(await outdated()).toEqual([true, true]);
        const refused = await act(card.id, "release");
        expect(refused.status).toBe(422);
        expect((await refused.json()).error.issues[0].message).toMatch(/Make it again first/);

        const res = await act(card.id, "remake");
        expect(res.status).toBe(200);
        const remade = await res.json();
        expect(mathsOn(remade)).toMatchObject({ meanScore: 10, streamPosition: 3, overallLevel: "exceeding" });
        expect(remade).toMatchObject({ id: card.id, classTeacherComment: "A strong term.", attendancePresent: 58, attendanceTotal: 62, releasedAt: null });
        expect(remade.verificationCode).not.toBe(card.verificationCode);
        expect(await outdated()).toEqual([false, true]);

        const { entries } = await (await app.request("/audit-log?action=report_card.remade", { headers: admin })).json();
        expect(entries).toMatchObject([{ summary: "Made a report card for term 1 again", entityId: card.id, pupil: { admissionNumber: "2026/001" } }]);
      });

      it("leaves a card alone once the parents have it", async () => {
        const { cards: [card, other], act, putRight, outdated } = await made();
        const released = await (await act(card.id, "release")).json();
        await putRight(0, 10);

        // What they have says what it said, and nobody is told to make it again.
        expect(await outdated()).toEqual([false, true]);
        expect((await act(card.id, "remake")).status).toBe(409);
        const [now] = await db.select().from(reportCards).where(eq(reportCards.id, card.id));
        expect(now.snapshot).toEqual(released.snapshot);

        expect((await act(other.id, "remake")).status).toBe(200);
        expect((await act(other.id, "release")).status).toBe(200);
      });

      it("notices a name that was corrected, and a school that stops ranking", async () => {
        const { ctx, cards: [card], act, outdated } = await made();
        await db.update(students).set({ familyName: "Kamau" }).where(eq(students.id, ctx.pupils[0].student.id));
        expect(await outdated()).toEqual([true, false]);
        expect((await (await act(card.id, "remake")).json()).snapshot.student.name).toMatch(/Kamau$/);
        await db.update(schools).set({ showsPositions: false }).where(eq(schools.id, ctx.school.id));
        expect(await outdated()).toEqual([true, true]);
      });

      it("has nothing to make it from while the marks are taken back", async () => {
        const { ctx, teacher, cards: [, card], exam, act, compute } = await made();
        // Otieno has only the exam.
        await post(`/assessments/${exam.id}/unpublish`, {}, teacher);
        await compute();
        for (const what of ["remake", "release"] as const)
          expect((await act(card.id, what)).status).toBe(422);
        const [kept] = await db.select().from(reportCards).where(eq(reportCards.id, card.id));
        expect(mathsOn(kept as never)).toMatchObject({ meanScore: 70 });
        expect(kept.enrollmentId).toBe(ctx.pupils[1].enrolmentId);
      });

      it("waits for a subject that was taken back, or finished late, to be worked out again", async () => {
        const { ctx, admin, teacher, cards: [card, other], exam, act, compute, english } = await made();
        const third = () => post("/report-cards/finalise", { enrollmentId: ctx.pupils[2].enrolmentId, termId: ctx.term.id }, admin);
        const allRefused = async () => {
          for (const res of [await act(card.id, "remake"), await act(card.id, "release"), await third()]) {
            expect(res.status).toBe(422);
            expect((await res.json()).error.issues[0].message).toMatch(/Work out the results again first/);
          }
        };
        const subjects = ({ snapshot }: { snapshot: { learningAreas: { name: string }[] } }) => snapshot.learningAreas.map(area => area.name).toSorted();

        // Finished after the results were worked out: a card would go out without it.
        await english();
        await allRefused();
        await compute();
        expect(subjects(await (await act(card.id, "remake")).json())).toEqual(["English", "Mathematics"]);
        // It is not one of this child's subjects, so the card stands as it was made.
        expect((await act(other.id, "release")).status).toBe(200);

        await post(`/assessments/${exam.id}/unpublish`, {}, teacher);
        await allRefused();
        await post(`/assessments/${exam.id}/publish`, {}, teacher);
        await allRefused();

        await compute();
        expect((await third()).status).toBe(201);
        expect(subjects(await (await act(card.id, "release")).json())).toEqual(["English", "Mathematics"]);
      });

      it("holds nothing up for marks finished before any results, or in another term", async () => {
        const { ctx, teacher, cards: [card], act } = await made();
        const later = await makeAssessment(ctx, { title: "Next term", termId: ctx.school.terms[1].id });
        await post(`/assessments/${later.id}/publish`, {}, teacher);
        expect((await db.select().from(terms).where(eq(terms.schoolId, ctx.school.id))).map(term => term.resultsDueSince)).toEqual([null, null, null]);
        expect((await act(card.id, "release")).status).toBe(200);
      });

      it("minds the order of the subjects, not their numbers", async () => {
        const { ctx, cards: [card], act, compute, english, outdated } = await made();
        const { area } = await english();
        const number = (id: string, sequence: number) => db.update(learningAreas).set({ sequence }).where(eq(learningAreas.id, id));
        await number(area.id, 10);
        await number(ctx.maths.id, 20);
        await compute();
        await act(card.id, "remake");

        await number(ctx.maths.id, 30);
        expect(await outdated()).toEqual([false, false]);
        await number(ctx.maths.id, 5);
        expect(await outdated()).toEqual([true, false]);
      });

      it("knows a card and a child by an id in capitals too", async () => {
        const { ctx, admin, cards: [card], act, putRight } = await made();
        await putRight(0, 10);
        expect((await act(card.id.toUpperCase(), "release")).status).toBe(422);
        expect((await act(card.id.toUpperCase(), "remake")).status).toBe(200);
        expect((await act(card.id.toUpperCase(), "release")).status).toBe(200);

        const third = await post("/report-cards/finalise", { enrollmentId: ctx.pupils[2].enrolmentId.toUpperCase(), termId: ctx.term.id }, admin);
        expect(third.status).toBe(201);
      });

      it("waits for a school that is turning positions off", async () => {
        const { ctx, cards: [card], act } = await made();
        const holderPid = Promise.withResolvers<number>();
        const commit = Promise.withResolvers<void>();
        const holder = db.transaction(async (tx) => {
          await tx.update(schools).set({ showsPositions: false }).where(eq(schools.id, ctx.school.id));
          holderPid.resolve(await backendPid(tx));
          await commit.promise;
        });

        let pending: Promise<Response>;
        try {
          const pid = await holderPid.promise;
          pending = Promise.resolve(act(card.id, "release"));
          expect(await waitForBlockedBackend(pid, 15_000)).toBe(true);
        }
        finally {
          commit.resolve();
          await holder;
        }
        // The card has the ranks on it.
        expect((await pending).status).toBe(422);
      }, 30_000);

      it("is the head's to do, at their own school", async () => {
        const { teacher, cards: [card], act } = await made();
        expect((await act(card.id, "remake", teacher)).status).toBe(403);
        const elsewhere = await seed("beta");
        expect((await act(card.id, "remake", jsonHeaders("beta", elsewhere.admin))).status).toBe(404);
      });
    });

    it("lists one class's cards, or one child's", async () => {
      const ctx = await computed("alpha");
      const headers = jsonHeaders("alpha", ctx.admin);
      for (const pupil of ctx.pupils.slice(0, 2))
        await post("/report-cards/finalise", { enrollmentId: pupil.enrolmentId, termId: ctx.term.id }, headers);
      const green = await makeStream(ctx.school, 4, "Green");
      const listed = async (more: string) =>
        (await (await app.request(`/report-cards?termId=${ctx.term.id}${more}`, { headers })).json()) as { enrollmentId: string }[];

      expect(await listed(`&streamId=${ctx.blue.id}`)).toHaveLength(2);
      expect(await listed(`&streamId=${green.id}`)).toHaveLength(0);
      const own = await listed(`&enrollmentId=${ctx.pupils[1].enrolmentId}`);
      expect(own.map(card => card.enrollmentId)).toEqual([ctx.pupils[1].enrolmentId]);
    });

    it("does not put one person's words over another's, and records what was written", async () => {
      const ctx = await computed("alpha");
      const admin = jsonHeaders("alpha", ctx.admin);
      const card = await (await post("/report-cards/finalise", { enrollmentId: ctx.pupils[0].enrolmentId, termId: ctx.term.id }, admin)).json();
      const write = (body: object) => patch(`/report-cards/${card.id}`, body, admin);
      const now = async () => (await db.select().from(reportCards).where(eq(reportCards.id, card.id)))[0];

      expect((await write({ classTeacherComment: "A strong term.", was: { classTeacherComment: null } })).status).toBe(200);

      // Typed on a page that was opened before that was saved.
      const refused = await write({ classTeacherComment: "Could do better.", headComment: "Promoted.", was: { classTeacherComment: null, headComment: null } });
      expect(refused.status).toBe(409);
      expect((await refused.json()).message).toMatch(/Somebody else wrote on this report card/);
      expect(await now()).toMatchObject({ classTeacherComment: "A strong term.", headComment: null });

      // Another box, the same words, or having seen theirs: none of it is in the way.
      expect((await write({ headComment: "Promoted.", was: { headComment: null } })).status).toBe(200);
      expect((await write({ classTeacherComment: "A strong term.", was: { classTeacherComment: null } })).status).toBe(200);
      expect((await write({ classTeacherComment: "Could do better.", attendancePresent: 58, attendanceTotal: 62, was: { classTeacherComment: "A strong term.", attendancePresent: null, attendanceTotal: null } })).status).toBe(200);

      const { entries } = await (await app.request("/audit-log?action=report_card.written", { headers: admin })).json();
      expect(entries).toMatchObject([
        {
          summary: "Wrote the class teacher's comment and the attendance on a report card for term 1, in place of \"A strong term.\"",
          entityId: card.id,
          pupil: { admissionNumber: "2026/001" },
          detail: {
            from: { classTeacherComment: "A strong term.", attendancePresent: null, attendanceTotal: null },
            to: { classTeacherComment: "Could do better.", attendancePresent: 58, attendanceTotal: 62 },
          },
        },
        { summary: "Wrote the head's comment on a report card for term 1" },
        { summary: "Wrote the class teacher's comment on a report card for term 1" },
      ]);
    });

    it("takes the comments of the class teacher and the head, until the parents have it", async () => {
      const ctx = await computed("alpha");
      const admin = jsonHeaders("alpha", ctx.admin);
      const teacher = jsonHeaders("alpha", ctx.teacher);
      const card = await (await post("/report-cards/finalise", { enrollmentId: ctx.pupils[0].enrolmentId, termId: ctx.term.id }, admin)).json();
      const write = (body: object, headers = teacher) => patch(`/report-cards/${card.id}`, body, headers);

      // Somebody else's class.
      expect((await write({ classTeacherComment: "A strong term." })).status).toBe(403);
      const { userId } = await (await app.request("/me", { headers: teacher })).json();
      await db.update(streams).set({ classTeacherId: userId }).where(eq(streams.id, ctx.blue.id));
      const written = await write({ classTeacherComment: "A strong term.", attendancePresent: 58, attendanceTotal: 62 });
      expect(written.status).toBe(200);
      expect(await written.json()).toMatchObject({ classTeacherComment: "A strong term.", attendancePresent: 58, attendanceTotal: 62, snapshot: card.snapshot });

      expect((await write({ headComment: "Promoted." })).status).toBe(403);
      expect((await write({ headComment: "Promoted." }, admin)).status).toBe(200);
      expect((await write({ attendancePresent: 63 })).status).toBe(422);
      expect((await write({ attendanceTotal: null })).status).toBe(422);
      expect((await write({})).status).toBe(422);
      const cleared = await (await write({ attendancePresent: null, attendanceTotal: null })).json();
      expect(cleared).toMatchObject({ attendancePresent: null, attendanceTotal: null, classTeacherComment: "A strong term.", headComment: "Promoted." });

      await post(`/report-cards/${card.id}/release`, {}, admin);
      expect((await write({ headComment: "Changed since." }, admin)).status).toBe(409);
      const elsewhere = await seed("beta");
      expect((await write({ headComment: "Not ours." }, jsonHeaders("beta", elsewhere.admin))).status).toBe(404);
    });

    it("omits positions entirely for a school that does not rank children", async () => {
      const ctx = await computed("alpha");
      await db
        .update(schools)
        .set({ showsPositions: false })
        .where(eq(schools.id, ctx.school.id));

      const card = await (await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin))).json();

      const maths = card.snapshot.learningAreas.find(
        (a: { name: string }) => a.name === "Mathematics",
      );

      // Some schools have moved away from ranking under CBE. Honouring that
      // means the rank is not in the frozen document at all, rather than being
      // hidden one query away from a screen that decides to show it.
      expect(card.snapshot.showsPositions).toBe(false);
      expect(maths.streamPosition).toBeNull();
    });

    it("records the reduction rule that actually produced the levels", async () => {
      const ctx = await seed("alpha");
      const observation = await makeAssessment(ctx, {
        title: "Project",
        kind: "observation",
        maxScore: undefined,
      });

      await put(`/assessments/${observation.id}/scores`, {
        scores: [
          {
            enrollmentId: ctx.pupils[0].enrolmentId,
            competencyId: ctx.subStrands[0].id,
            level: "exceeding",
          },
          {
            enrollmentId: ctx.pupils[0].enrolmentId,
            competencyId: ctx.subStrands[1].id,
            level: "approaching",
          },
        ],
      }, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${observation.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));

      // Computed with `lowest`, not the default.
      await post("/term-results/compute", {
        termId: ctx.term.id,
        levelReduction: "lowest",
      }, jsonHeaders("alpha", ctx.admin));

      const card = await (await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin))).json();

      /*
       * Hardcoding the default meant a school computing with `lowest` got a
       * frozen document claiming `mode_ties_low` — the snapshot misdescribing
       * its own contents, which is worse than not recording the rule at all.
       */
      expect(card.snapshot.levelReduction).toBe("lowest");

      const maths = card.snapshot.learningAreas.find(
        (a: { name: string }) => a.name === "Mathematics",
      );
      expect(maths.overallLevel).toBe("approaching");
    });

    it("422s attendance given as half a pair", async () => {
      const ctx = await computed("alpha");

      const res = await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
        attendancePresent: 42,
      }, jsonHeaders("alpha", ctx.admin));

      // The database CHECK refuses it either way; without the schema rule that
      // arrived as a 500 rather than a message naming the field.
      expect(res.status).toBe(422);
    });

    it("422s a child attending more days than the term had", async () => {
      const ctx = await computed("alpha");

      const res = await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
        attendancePresent: 90,
        attendanceTotal: 60,
      }, jsonHeaders("alpha", ctx.admin));

      expect(res.status).toBe(422);
    });

    it("will not release something that was never frozen", async () => {
      const ctx = await computed("alpha");
      const card = await (await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin))).json();

      const released = await post(
        `/report-cards/${card.id}/release`,
        {},
        jsonHeaders("alpha", ctx.admin),
      );
      expect(released.status).toBe(200);
      expect((await released.json()).releasedAt).not.toBeNull();

      // Twice is a conflict, not a silent second release.
      const again = await post(
        `/report-cards/${card.id}/release`,
        {},
        jsonHeaders("alpha", ctx.admin),
      );
      expect(again.status).toBe(409);
    });

    it("409s a second finalisation", async () => {
      const ctx = await computed("alpha");
      const body = {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
      };

      await post("/report-cards/finalise", body, jsonHeaders("alpha", ctx.admin));
      const again = await post("/report-cards/finalise", body, jsonHeaders("alpha", ctx.admin));

      expect(again.status).toBe(409);
    });

    it("422s a child with nothing computed yet", async () => {
      const ctx = await seed("alpha");

      const res = await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.admin));

      // An empty report card is worse than none: it looks like a judgement.
      expect(res.status).toBe(422);
    });

    it("403s a teacher finalising", async () => {
      const ctx = await computed("alpha");

      const res = await post("/report-cards/finalise", {
        enrollmentId: ctx.pupils[0].enrolmentId,
        termId: ctx.term.id,
      }, jsonHeaders("alpha", ctx.teacher));

      expect(res.status).toBe(403);
    });
  });

  describe("merit lists", () => {
    it("ranks the class on the mean of its subject means", async () => {
      const ctx = await withMarks("alpha");
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const list = await (await app.request(
        `/merit-list?termId=${ctx.term.id}&streamId=${ctx.blue.id}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      expect(list).toHaveLength(3);
      expect(list[0].position).toBe(1);
      expect(list[0].name).toContain("Wanjiku");
      expect(list[2].position).toBe(3);

      // Descending, and the figure is the mean of the area means rather than
      // of raw marks — otherwise whichever subject set the most papers would
      // quietly weight the whole list.
      expect(list[0].overallMean).toBeGreaterThan(list[2].overallMean);
    });

    it("gives two children on the same mean the same position", async () => {
      const ctx = await seed("alpha");
      const assessment = await makeAssessment(ctx);
      await put(`/assessments/${assessment.id}/scores`, {
        scores: [
          { enrollmentId: ctx.pupils[0].enrolmentId, rawScore: 90 },
          { enrollmentId: ctx.pupils[1].enrolmentId, rawScore: 70 },
          { enrollmentId: ctx.pupils[2].enrolmentId, rawScore: 70 },
        ],
      }, jsonHeaders("alpha", ctx.teacher));
      await post(`/assessments/${assessment.id}/publish`, {}, jsonHeaders("alpha", ctx.teacher));
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      const list = await (await app.request(
        `/merit-list?termId=${ctx.term.id}&streamId=${ctx.blue.id}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      )).json();

      /*
       * 1, 2, 2 — the way SQL `rank()` does it everywhere else in the product.
       *
       * Numbering them 1, 2, 3 put two identical marks in different places and
       * let the alphabet decide which child came second. Position is the most
       * contested number on a Kenyan report card; a rank a parent can disprove
       * by reading the two marks beside it is worse than no rank at all.
       */
      expect(list.map((r: { position: number }) => r.position)).toEqual([1, 2, 2]);
      expect(list[1].overallMean).toBe(list[2].overallMean);
    });

    it("insists on ranking one class or one grade, never neither", async () => {
      const ctx = await withMarks("alpha");
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));

      // With neither, this ranked the whole school — a list putting a Grade 1
      // above a Grade 9 on marks out of different papers.
      const unscoped = await app.request(`/merit-list?termId=${ctx.term.id}`, {
        headers: tenantHeaders("alpha", ctx.admin),
      });
      expect(unscoped.status).toBe(422);

      // With both, the second silently did nothing.
      const both = await app.request(
        `/merit-list?termId=${ctx.term.id}&streamId=${ctx.blue.id}`
        + `&gradeLevelId=${ctx.school.gradeLevels[3].id}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      );
      expect(both.status).toBe(422);
    });

    it("refuses at a school that has stopped ranking children", async () => {
      const ctx = await withMarks("alpha");
      await post("/term-results/compute", { termId: ctx.term.id }, jsonHeaders("alpha", ctx.admin));
      await db.update(schools)
        .set({ showsPositions: false })
        .where(eq(schools.id, ctx.school.id));

      const res = await app.request(
        `/merit-list?termId=${ctx.term.id}&streamId=${ctx.blue.id}`,
        { headers: tenantHeaders("alpha", ctx.admin) },
      );

      /*
       * Refused rather than returned unranked.
       *
       * §5.6 keeps positions out of a report card snapshot entirely at such a
       * school rather than nulling them at render time. A merit list IS the
       * ranking, so handing one over — in any order — would give a head back
       * exactly the thing they decided not to publish.
       */
      expect(res.status).toBe(409);
    });
  });

  describe("transition certificates", () => {
    async function readyForCertificate(subdomain: string, gradeSequence: number) {
      const school = await makeSchool({ subdomain });
      const stream = await makeStream(school, gradeSequence, "East");
      const admin = await signInAt(school.id, "admin");
      const teacher = await signInAt(school.id, "teacher");

      /*
       * Close term 3 before certifying it.
       *
       * The seeded term 3 runs to late October, so every certificate test here
       * was quietly issuing a "completed year" for a year still in progress —
       * and nothing complained, which is how the missing guard survived. The
       * fixture now does what a school does: the year ends, then the
       * certificates go out.
       */
      const [term] = await db
        .update(terms)
        .set({ endsOn: dayFromNow(-1) })
        .where(eq(terms.id, school.terms[2].id))
        .returning();

      await post("/curriculum/seed", { phase: "junior" }, jsonHeaders(subdomain, admin));
      const [area] = await db
        .select()
        .from(learningAreas)
        .where(and(
          eq(learningAreas.schoolId, school.id),
          eq(learningAreas.name, "Mathematics"),
        ));

      const student = await makeStudent(school, "2020/007", {
        givenName: "Chebet",
        streamId: stream.id,
      });
      const [enrolment] = await db
        .select()
        .from(enrollments)
        .where(eq(enrollments.studentId, student.id));

      const assessment = await (await post("/assessments", {
        termId: term.id,
        learningAreaId: area.id,
        streamId: stream.id,
        title: "End of Term",
        kind: "exam",
        maxScore: 100,
      }, jsonHeaders(subdomain, teacher))).json();

      await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: enrolment.id, rawScore: 71 }],
      }, jsonHeaders(subdomain, teacher));
      await post(`/assessments/${assessment.id}/publish`, {}, jsonHeaders(subdomain, teacher));
      await post("/term-results/compute", { termId: term.id }, jsonHeaders(subdomain, admin));

      return { school, admin, term, enrolment, assessment, subdomain };
    }

    it("waits for marks finished after the results were worked out", async () => {
      const { school, admin, term, enrolment, assessment } = await readyForCertificate("alpha", 9);
      const headers = jsonHeaders("alpha", admin);
      const issue = () => post("/transition-certificates", { enrollmentId: enrolment.id, termId: term.id }, headers);
      const [english] = await db.select().from(learningAreas).where(and(eq(learningAreas.schoolId, school.id), eq(learningAreas.name, "English")));
      const paper = await (await post("/assessments", { termId: term.id, learningAreaId: english.id, streamId: assessment.streamId, title: "English paper", kind: "exam", maxScore: 100 }, headers)).json();
      await put(`/assessments/${paper.id}/scores`, { scores: [{ enrollmentId: enrolment.id, rawScore: 60 }] }, headers);
      await post(`/assessments/${paper.id}/publish`, {}, headers);

      const refused = await issue();
      expect(refused.status).toBe(422);
      expect((await refused.json()).error.issues[0].message).toMatch(/Work out the results again first/);

      await post("/term-results/compute", { termId: term.id }, headers);
      const issued = await issue();
      expect(issued.status).toBe(201);
      expect(JSON.stringify((await issued.json()).snapshot)).toContain("English");
    });

    it("issues one at Grade 9, with a QR that verifies publicly", async () => {
      const ctx = await readyForCertificate("alpha", 9);

      const res = await post("/transition-certificates", {
        enrollmentId: ctx.enrolment.id,
        termId: ctx.term.id,
        headComment: "We wish her well in senior school.",
      }, jsonHeaders("alpha", ctx.admin));

      expect(res.status).toBe(201);
      const certificate = await res.json();

      // Derived from the grade's sequence, never passed in (§5.2).
      expect(certificate.milestone).toBe("grade_9");
      expect(certificate.snapshot.school.name).toBe(ctx.school.name);
      expect(certificate.verificationQrSvg).toContain("<svg");

      const verified = await (await app.request(`/verify/${certificate.verificationCode}`)).json();
      expect(verified.documentType).toBe("transition_certificate");
      expect(verified.student.admissionNumber).toBe("2020/007");
    });

    it("refuses while term 3 is still running", async () => {
      const ctx = await readyForCertificate("zeta", 9);
      // Put the closing date back in the future: the term is under way again.
      await db
        .update(terms)
        .set({ endsOn: dayFromNow(30) })
        .where(eq(terms.id, ctx.term.id));

      const res = await post("/transition-certificates", {
        enrollmentId: ctx.enrolment.id,
        termId: ctx.term.id,
      }, jsonHeaders("zeta", ctx.admin));

      /*
       * Week two of term 3 is not a completed year.
       *
       * Naming the term was only half the guard: a certificate issued now is
       * built from an opener CAT and asserts the child finished Grade 9. Same
       * misrepresentation as issuing from term 1, less obvious, and just as
       * impossible to replace afterwards.
       */
      expect(res.status).toBe(422);
      expect((await res.json()).error.issues[0].message).toContain("runs until");
    });

    it("issues on the last day of term, when they are actually handed out", async () => {
      const ctx = await readyForCertificate("eta", 9);

      /*
       * Kenya's today, matching the handler — `dayFromNow(0)` is UTC's.
       *
       * Kenya is UTC+3, so its date is the same as UTC's or one day AHEAD,
       * never behind. Between 21:00 and midnight UTC the two differ, and this
       * test would have been setting the closing day to what is already
       * YESTERDAY in Nairobi — passing, but no longer testing the boundary it
       * names. An off-by-one in the handler (`>=` rather than `>`) would have
       * gone unnoticed for three hours out of every twenty-four.
       */
      await db
        .update(terms)
        .set({ endsOn: todayInBusinessZone() })
        .where(eq(terms.id, ctx.term.id));

      const res = await post("/transition-certificates", {
        enrollmentId: ctx.enrolment.id,
        termId: ctx.term.id,
      }, jsonHeaders("eta", ctx.admin));

      // The closing day counts: that is when the leavers' assembly happens and
      // the end-of-term papers are already marked.
      expect(res.status).toBe(201);
    });

    it("refuses to certify a year that is not finished", async () => {
      const ctx = await readyForCertificate("epsilon", 9);
      const [termOne] = ctx.school.terms.filter(t => t.number === 1);

      const res = await post("/transition-certificates", {
        enrollmentId: ctx.enrolment.id,
        termId: termOne.id,
      }, jsonHeaders("epsilon", ctx.admin));

      /*
       * A certificate says the learner COMPLETED the level, so term 1 results
       * would present a third of the year as the whole of it — on a document
       * the family hands to the next school, where nobody will question it.
       *
       * Refused rather than warned about, because the snapshot is frozen and
       * there is one per child per milestone: an early issue can never be
       * replaced.
       */
      expect(res.status).toBe(422);
      expect((await res.json()).error.issues[0].message).toContain("term 3");
    });

    it("refuses a grade that is not a transition year", async () => {
      const ctx = await readyForCertificate("beta", 7);

      const res = await post("/transition-certificates", {
        enrollmentId: ctx.enrolment.id,
        termId: ctx.term.id,
      }, jsonHeaders("beta", ctx.admin));

      // Grade 6 and Grade 9 are the two points a CBE learner moves on, and the
      // two a family needs paperwork for. Grade 7 is mid-junior-school.
      expect(res.status).toBe(422);
      expect((await res.json()).error.issues[0].message).toContain("Grade 6 and Grade 9");
    });

    it("refuses a second certificate for the same milestone", async () => {
      const ctx = await readyForCertificate("gamma", 6);
      const body = { enrollmentId: ctx.enrolment.id, termId: ctx.term.id };

      expect((await post("/transition-certificates", body, jsonHeaders("gamma", ctx.admin))).status)
        .toBe(201);

      // A reissue is a reprint of the frozen document, never a second one
      // saying something different — which is the whole point of freezing it.
      const again = await post("/transition-certificates", body, jsonHeaders("gamma", ctx.admin));
      expect(again.status).toBe(409);
    });

    it("will not certify a child with nothing computed", async () => {
      const school = await makeSchool({ subdomain: "delta" });
      const stream = await makeStream(school, 9, "East");
      const admin = await signInAt(school.id, "admin");
      const student = await makeStudent(school, "2020/008", { streamId: stream.id });
      const [enrolment] = await db
        .select()
        .from(enrollments)
        .where(eq(enrollments.studentId, student.id));

      /*
       * Close the term first, or this tests the wrong refusal.
       *
       * The seeded term 3 ends in late October, so the open-term guard now
       * answers before the empty-results check is ever reached — and asserting
       * only "422" let that pass unnoticed. Both refusals are 422; the message
       * is what says which one fired.
       */
      await db
        .update(terms)
        .set({ endsOn: dayFromNow(-1) })
        .where(eq(terms.id, school.terms[2].id));

      const res = await post("/transition-certificates", {
        enrollmentId: enrolment.id,
        termId: school.terms[2].id,
      }, jsonHeaders("delta", admin));

      // An empty certificate is worse than none: it is a document a family
      // carries to another school saying nothing was ever recorded.
      expect(res.status).toBe(422);
      expect((await res.json()).error.issues[0].message).toContain("nothing to certify");
    });
  });

  describe("isolation", () => {
    it("shows one school none of another's assessments", async () => {
      const alpha = await seed("alpha");
      await makeAssessment(alpha);
      const beta = await seed("beta");

      const rows = await (await app.request(`/assessments?termId=${beta.term.id}`, {
        headers: tenantHeaders("beta", beta.admin),
      })).json();

      expect(rows).toEqual([]);
    });

    it("refuses a mark against another school's enrolment", async () => {
      const alpha = await seed("alpha");
      const beta = await seed("beta");
      const assessment = await makeAssessment(alpha);

      const res = await put(`/assessments/${assessment.id}/scores`, {
        scores: [{ enrollmentId: beta.pupils[0].enrolmentId, rawScore: 70 }],
      }, jsonHeaders("alpha", alpha.teacher));

      expect(res.status).toBe(422);
    });
  });
});
