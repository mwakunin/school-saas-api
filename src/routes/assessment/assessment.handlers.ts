import type { Context } from "hono";

import { and, asc, count, desc, eq, exists, getTableColumns, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppDb } from "@/db";
import type { CertificateSnapshot } from "@/lib/assessment";
import type { TenantBindings, TenantRouteHandler } from "@/lib/types";

import {
  assessments,
  assessmentScores,
  competencies,
  enrollments,
  gradeLevels,
  learningAreas,
  reportCards,
  schools,
  streams,
  students,
  termResults,
  terms,
  transitionCertificates,
} from "@/db/schema";
import { computePositions, computeTermResults } from "@/lib/assessment";
import { recordAudit } from "@/lib/audit";
import { todayInBusinessZone } from "@/lib/dates";
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db-errors";
import { sendPdf } from "@/lib/pdf";
import { certificateDocument, classReportCardsDocument, LEVELS, reportCardDocument, schoolHeading } from "@/lib/printed-documents";
import { outdatedCards, reportCardsNow, resultsAtRest } from "@/lib/report-cards";
import { mintVerificationCode, qrSvgFor, verificationUrlFor } from "@/lib/verification";

import type {
  ComputeResultsRoute,
  CreateAssessmentRoute,
  FinaliseReportCardRoute,
  GetAssessmentRoute,
  GetCertificatePdfRoute,
  GetCertificateRoute,
  GetClassReportCardsPdfRoute,
  GetReportCardPdfRoute,
  GetReportCardRoute,
  IssueCertificateRoute,
  ListAssessmentsRoute,
  ListCertificatesRoute,
  ListReportCardsRoute,
  ListTermResultsRoute,
  MeritListRoute,
  PublishAssessmentRoute,
  ReleaseReportCardRoute,
  RemakeReportCardRoute,
  RestoreAssessmentRoute,
  SaveScoresRoute,
  UnpublishAssessmentRoute,
  UpdateAssessmentRoute,
  UpdateReportCardRoute,
  VoidAssessmentRoute,
} from "./assessment.routes";

/** Field-level 422, shaped like the one `defaultHook` produces for Zod. */
function fieldError(path: string[], message: string) {
  return {
    success: false as const,
    error: {
      issues: [{ code: "custom" as const, path, message }],
      name: "ZodError",
    },
  };
}

/** A mark as a person would say it: "45", "Meeting expectation", "absent". */
function markInWords({ rawScore, level, isAbsent }: Pick<typeof assessmentScores.$inferSelect, "rawScore" | "level" | "isAbsent">) {
  if (isAbsent)
    return "absent";
  return [rawScore && String(Number(rawScore)), level && LEVELS[level]].filter(Boolean).join(", ") || "no mark";
}

interface Result {
  rawScore?: string | number | null;
  level?: string | null;
  isAbsent: boolean;
}

/** Whether two say the same of a child. No row at all says what an emptied box does. */
function sameMark(one: Result | undefined, other: Result) {
  const says = ({ rawScore, level, isAbsent }: Result) => JSON.stringify([rawScore === null || rawScore === undefined ? null : Number(rawScore), level ?? null, isAbsent]);
  return says(one ?? { isAbsent: false }) === says(other);
}

async function assessmentDetail(db: AppDb, id: string) {
  const [assessment] = await db
    .select()
    .from(assessments)
    .where(eq(assessments.id, id));

  if (!assessment)
    return null;

  const scores = await db
    .select()
    .from(assessmentScores)
    .where(eq(assessmentScores.assessmentId, id));

  return {
    ...assessment,
    scores,
    isPublished: assessment.publishedAt !== null,
  };
}

export const listAssessments: TenantRouteHandler<ListAssessmentsRoute> = async (c) => {
  const query = c.req.valid("query");

  const filters = [];
  if (query.termId)
    filters.push(eq(assessments.termId, query.termId));
  if (query.learningAreaId)
    filters.push(eq(assessments.learningAreaId, query.learningAreaId));
  if (query.streamId)
    filters.push(eq(assessments.streamId, query.streamId));
  if (query.publishedOnly)
    filters.push(isNotNull(assessments.publishedAt));
  filters.push(query.voided ? isNotNull(assessments.voidedAt) : isNull(assessments.voidedAt));

  const rows = await c.var.db
    .select()
    .from(assessments)
    .where(and(...filters))
    .orderBy(asc(assessments.administeredOn), asc(assessments.title));

  return c.json(rows, HttpStatusCodes.OK);
};

export const createAssessment: TenantRouteHandler<CreateAssessmentRoute> = async (c) => {
  const body = c.req.valid("json");

  try {
    const [created] = await c.var.db
      .insert(assessments)
      .values({
        schoolId: c.var.school.id,
        termId: body.termId,
        learningAreaId: body.learningAreaId,
        streamId: body.streamId,
        title: body.title,
        kind: body.kind,
        maxScore: body.maxScore,
        weight: body.weight === undefined ? null : String(body.weight),
        administeredOn: body.administeredOn,
        createdBy: c.var.user!.id,
      })
      .returning();

    return c.json((await assessmentDetail(c.var.db, created.id))!, HttpStatusCodes.CREATED);
  }
  catch (err) {
    if (isForeignKeyViolation(err)) {
      return c.json(
        fieldError(["termId"], "No such term, learning area or class at this school"),
        HttpStatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    throw err;
  }
};

export const getAssessment: TenantRouteHandler<GetAssessmentRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const detail = await assessmentDetail(c.var.db, id);

  if (!detail) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(detail, HttpStatusCodes.OK);
};

const REMOVED = "This assessment was removed. Put it back before changing it.";

export const updateAssessment: TenantRouteHandler<UpdateAssessmentRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { weight, ...changes } = c.req.valid("json");
  const db = c.var.db;

  // Locked for the reason `saveScores` locks it: neither a publish nor a mark
  // may land between these checks and the change.
  const [assessment] = await db
    .select({ maxScore: assessments.maxScore, publishedAt: assessments.publishedAt, voidedAt: assessments.voidedAt })
    .from(assessments)
    .where(eq(assessments.id, id))
    .for("update");

  if (!assessment) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  if (assessment.publishedAt) {
    return c.json(
      { message: "This assessment is published. Withdraw it before changing it." },
      HttpStatusCodes.CONFLICT,
    );
  }

  if (assessment.voidedAt)
    return c.json({ message: REMOVED }, HttpStatusCodes.CONFLICT);

  const { maxScore } = changes;

  if (maxScore !== undefined && maxScore !== assessment.maxScore) {
    const [entered] = await db
      .select({
        highest: sql<string | null>`max(${assessmentScores.rawScore})`,
        judged: sql<boolean>`coalesce(bool_or(${assessmentScores.level} is not null), false)`,
      })
      .from(assessmentScores)
      .where(eq(assessmentScores.assessmentId, id));

    const highest = entered.highest === null ? null : Number(entered.highest);

    // Marks need a total and levels have none, so what is entered decides which this stays.
    const problem = maxScore === null
      ? highest !== null && "It has marks already, so it needs a total"
      : highest !== null && highest > maxScore
        ? `Somebody already has ${highest}, so the total cannot be ${maxScore}`
        : assessment.maxScore === null && entered.judged && "It has levels already, so it cannot have a total";

    if (problem)
      return c.json(fieldError(["maxScore"], problem), HttpStatusCodes.UNPROCESSABLE_ENTITY);
  }

  await db
    .update(assessments)
    .set({ ...changes, weight: typeof weight === "number" ? String(weight) : weight })
    .where(eq(assessments.id, id));

  return c.json((await assessmentDetail(db, id))!, HttpStatusCodes.OK);
};

export const saveScores: TenantRouteHandler<SaveScoresRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { scores } = c.req.valid("json");
  const db = c.var.db;

  /*
   * Locked, because the published check below is only worth anything if the
   * answer cannot change under us.
   *
   * `c.var.db` is the request's transaction, but READ COMMITTED gives each
   * statement its own snapshot: a publish committing between this read and the
   * upsert would leave us writing marks into an assessment parents had already
   * been shown — the exact thing the check exists to prevent, and invisible
   * afterwards because both requests succeeded. `FOR UPDATE` makes the publish
   * wait for this request to finish instead, and the lock is held to the end of
   * the request rather than the end of the block below.
   */
  const [assessment] = await db
    .select({
      publishedAt: assessments.publishedAt,
      voidedAt: assessments.voidedAt,
      maxScore: assessments.maxScore,
      title: assessments.title,
      learningArea: learningAreas.name,
    })
    .from(assessments)
    .innerJoin(learningAreas, eq(assessments.learningAreaId, learningAreas.id))
    .where(eq(assessments.id, id))
    .for("update", { of: assessments });

  if (!assessment) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  /*
   * A published assessment is closed to edits.
   *
   * Parents are looking at it, and a mark that changed underneath them is the
   * complaint this whole flow exists to avoid. Withdrawing it first is one
   * extra click and makes the change deliberate — and visible, because the
   * assessment stops being published while it happens.
   */
  if (assessment.publishedAt) {
    return c.json(
      { message: "This assessment is published. Withdraw it before changing marks." },
      HttpStatusCodes.CONFLICT,
    );
  }

  if (assessment.voidedAt)
    return c.json({ message: REMOVED }, HttpStatusCodes.CONFLICT);

  // A mark above the paper's total is a typo every time — usually a digit
  // doubled. Caught here rather than quietly skewing a mean.
  if (assessment.maxScore !== null) {
    const over = scores.find(
      s => s.rawScore !== undefined && s.rawScore > assessment.maxScore!,
    );

    if (over) {
      return c.json(
        fieldError(
          ["scores"],
          `A mark of ${over.rawScore} is above this assessment's total of ${assessment.maxScore}`,
        ),
        HttpStatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
  }

  /*
   * One row per pupil-and-competency, last entry winning.
   *
   * A multi-row upsert cannot touch the same conflict target twice — Postgres
   * refuses with "cannot affect row a second time" — so a grid that repeated a
   * pupil would fail the whole submission. Collapsing first keeps the previous
   * behaviour (the last value entered is the one saved) and makes the
   * duplicate a non-event rather than a 500.
   */
  const boxOf = (of: { enrollmentId: string; competencyId?: string | null }) => `${of.enrollmentId}:${of.competencyId ?? ""}`.toLowerCase();
  const deduped = new Map(scores.map(entry => [boxOf(entry), entry]));

  const rows = [...deduped.values()].map(entry => ({
    schoolId: c.var.school.id,
    assessmentId: id,
    enrollmentId: entry.enrollmentId,
    competencyId: entry.competencyId,
    rawScore: entry.rawScore === undefined ? null : String(entry.rawScore),
    level: entry.level,
    isAbsent: entry.isAbsent,
    comment: entry.comment,
    enteredBy: c.var.user!.id,
  }));

  /*
   * What was there before, for the history to say what each mark was.
   *
   * Nothing else can change a mark in between: every write to them comes
   * through here, and the lock above is on the assessment they belong to.
   */
  const mark = {
    id: assessmentScores.id,
    enrollmentId: assessmentScores.enrollmentId,
    competencyId: assessmentScores.competencyId,
    rawScore: assessmentScores.rawScore,
    level: assessmentScores.level,
    isAbsent: assessmentScores.isAbsent,
    comment: assessmentScores.comment,
    enteredBy: assessmentScores.enteredBy,
  };
  const previous = await db
    .select(mark)
    .from(assessmentScores)
    .where(and(
      eq(assessmentScores.assessmentId, id),
      inArray(assessmentScores.enrollmentId, rows.map(row => row.enrollmentId)),
    ));
  const before = new Map(previous.map(row => [boxOf(row), row]));

  /*
   * A mark somebody else changed since the sender's sheet was opened is not
   * quietly replaced by one typed over the old one, and neither is a comment
   * they wrote on it. Nothing is saved then, so that the sender sees both and
   * decides.
   */
  const crossed = rows.filter((row) => {
    const { was } = deduped.get(boxOf(row))!;
    const now = before.get(boxOf(row));
    if (!was || now?.enteredBy === c.var.user!.id)
      return false;
    const comment = now?.comment ?? null;
    return (!sameMark(now, was) && !sameMark(now, row))
      || (was.comment !== undefined && comment !== was.comment && comment !== (row.comment ?? null));
  }).length;

  if (crossed > 0) {
    return c.json(
      { message: `Somebody else changed ${crossed === 1 ? "one of these marks" : `${crossed} of these marks`} since you opened the sheet, so nothing was saved. Look at theirs first.` },
      HttpStatusCodes.CONFLICT,
    );
  }

  let written: typeof previous;

  try {
    /*
     * The whole grid in one statement, inside one transaction.
     *
     * A partly saved grid is worse than a failed one: a teacher cannot tell
     * which rows landed, and re-entering the lot risks doubling the ones that
     * did. All or nothing, and re-submitting is safe.
     */
    written = await db.transaction(tx => tx
      .insert(assessmentScores)
      .values(rows)
      .onConflictDoUpdate({
        // Matches the NULLS NOT DISTINCT unique, so re-submitting the grid
        // corrects rather than duplicates — including on the percentage
        // path, where the competency is null.
        target: [
          assessmentScores.assessmentId,
          assessmentScores.enrollmentId,
          assessmentScores.competencyId,
        ],
        set: {
          rawScore: sql`excluded.raw_score`,
          level: sql`excluded.level`,
          isAbsent: sql`excluded.is_absent`,
          comment: sql`excluded.comment`,
          enteredBy: sql`excluded.entered_by`,
          enteredAt: new Date(),
        },
        // A mark sent again as it is stays the mark of whoever entered it, and
        // is no correction. Such a row does not come back from the statement.
        setWhere: sql`
          (${assessmentScores.rawScore}, ${assessmentScores.level}, ${assessmentScores.isAbsent}, ${assessmentScores.comment})
          IS DISTINCT FROM (excluded.raw_score, excluded.level, excluded.is_absent, excluded.comment)
        `,
      })
      .returning(mark));
  }
  catch (err) {
    if (isForeignKeyViolation(err)) {
      return c.json(
        fieldError(
          ["scores"],
          "An enrolment or competency in this grid is not this school's",
        ),
        HttpStatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    if (isUniqueViolation(err)) {
      return c.json(
        fieldError(["scores"], "The same pupil and competency appears twice in this grid"),
        HttpStatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
    throw err;
  }

  const corrected = written.filter(row => before.has(boxOf(row)));
  const entered = written.length - corrected.length;
  const where = `in "${assessment.title}", ${assessment.learningArea}`;

  if (entered > 0) {
    await recordAudit(db, {
      schoolId: c.var.school.id,
      actorId: c.var.user!.id,
      action: "marks.saved",
      entityType: "assessment",
      entityId: id,
      summary: `Entered ${entered} ${entered === 1 ? "mark" : "marks"} ${where}`,
      detail: { entered },
    });
  }

  /*
   * One entry for each mark that changed, with what it was.
   *
   * "3 of them corrections" tells a head that something moved and not what.
   * The question a parent brings is about one child, so each entry is that
   * child's, and asking for a mark's id gives everything it has ever been.
   */
  if (corrected.length > 0) {
    const titles = new Map((await db
      .select({ id: competencies.id, title: competencies.title })
      .from(competencies)
      .where(inArray(competencies.id, corrected.flatMap(row => row.competencyId ?? [])))
    ).map(row => [row.id, row.title]));

    await recordAudit(db, corrected.map((now) => {
      const old = before.get(boxOf(now))!;
      const [from, to] = [markInWords(old), markInWords(now)];
      const what = now.competencyId ? `"${titles.get(now.competencyId)}"` : "a mark";
      return {
        schoolId: c.var.school.id,
        actorId: c.var.user!.id,
        action: "mark.changed" as const,
        entityType: "assessment_score",
        entityId: now.id,
        summary: from === to
          ? `Changed the comment on ${what} ${where}`
          : `Changed ${what} from ${from} to ${to} ${where}`,
        detail: {
          assessmentId: id,
          enrollmentId: now.enrollmentId,
          competencyId: now.competencyId,
          from: { rawScore: old.rawScore, level: old.level, isAbsent: old.isAbsent, comment: old.comment },
          to: { rawScore: now.rawScore, level: now.level, isAbsent: now.isAbsent, comment: now.comment },
        },
      };
    }));
  }

  return c.json({ saved: scores.length, updated: corrected.length }, HttpStatusCodes.OK);
};

/**
 * Takes the lock on an assessment's term before anything else, the way
 * `computeTermResults` does, and in the same order, so the two can never
 * deadlock. Marks that start or stop counting then do so before it or after
 * it, and never while it is half way through them.
 */
async function lockTermOf(db: AppDb, assessmentId: string) {
  const [scope] = await db
    .select({ termId: assessments.termId })
    .from(assessments)
    .where(eq(assessments.id, assessmentId));

  if (scope) {
    await db
      .select({ id: terms.id })
      .from(terms)
      .where(eq(terms.id, scope.termId))
      .for("update");
  }
}

export const publishAssessment: TenantRouteHandler<PublishAssessmentRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const db = c.var.db;

  await lockTermOf(db, id);

  const [updated] = await db
    .update(assessments)
    .set({ publishedAt: new Date() })
    .where(and(eq(assessments.id, id), isNull(assessments.publishedAt), isNull(assessments.voidedAt)))
    .returning({ id: assessments.id, title: assessments.title, termId: assessments.termId });

  if (!updated) {
    const [there] = await db
      .select({ voidedAt: assessments.voidedAt })
      .from(assessments)
      .where(eq(assessments.id, id));

    return !there
      ? c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND)
      : c.json({ message: there.voidedAt ? REMOVED : "Already published" }, HttpStatusCodes.CONFLICT);
  }

  // Results that are worked out already do not have these marks in them. Until
  // somebody works them out again, no report card is made or released.
  await db
    .update(terms)
    .set({ resultsDueSince: new Date() })
    .where(and(
      eq(terms.id, updated.termId),
      isNull(terms.resultsDueSince),
      exists(db.select({ id: termResults.id }).from(termResults).where(eq(termResults.termId, updated.termId))),
    ));

  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "assessment.published",
    entityType: "assessment",
    entityId: id,
    summary: `Published "${updated.title}" — marks are now visible to guardians`,
  });

  return c.json((await assessmentDetail(db, id))!, HttpStatusCodes.OK);
};

export const unpublishAssessment: TenantRouteHandler<UnpublishAssessmentRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const db = c.var.db;

  /*
   * Without the lock a recompute already in flight rewrites the results this is
   * about to clear, using marks it read while the assessment was still
   * published. The withdrawal returns 200 and changes nothing a parent can
   * see, which is the only thing withdrawing is for.
   */
  await lockTermOf(db, id);

  const [withdrawn] = await db
    .update(assessments)
    .set({ publishedAt: null })
    .where(and(eq(assessments.id, id), isNotNull(assessments.publishedAt)))
    .returning({
      id: assessments.id,
      termId: assessments.termId,
      learningAreaId: assessments.learningAreaId,
    });

  if (!withdrawn) {
    const there = await db
      .select({ id: assessments.id })
      .from(assessments)
      .where(eq(assessments.id, id));

    return there.length === 0
      ? c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND)
      : c.json({ message: "Not published" }, HttpStatusCodes.CONFLICT);
  }

  /*
   * Clear this area's results for the term, or the withdrawal is cosmetic.
   *
   * `term_results` is an aggregate that was computed while this assessment was
   * published, and nothing recomputes it until somebody asks. Leaving the rows
   * standing meant `/term-results` — and now the PARENT PORTAL, which reads
   * them — kept serving a mean derived from marks that had just been pulled
   * back from view. Withdrawing exists precisely so parents stop seeing them.
   *
   * Deleted rather than narrowed to the remaining published assessments. That
   * under-reports until the next recompute, and under-reporting is the right
   * direction: absent reads as "not marked yet", stale reads as fact — the
   * same rule `computeTermResults` already follows when it clears results
   * nothing stands behind.
   */
  const { rowCount: cleared } = await db
    .delete(termResults)
    .where(and(
      eq(termResults.termId, withdrawn.termId),
      eq(termResults.learningAreaId, withdrawn.learningAreaId),
    ));

  // Until somebody recomputes, no report card is made or released without them.
  if (cleared)
    await db.update(terms).set({ resultsDueSince: new Date() }).where(eq(terms.id, withdrawn.termId));

  /*
   * Withdrawing is the one worth logging most.
   *
   * Marks that parents have already seen are about to become editable again,
   * and the reason `saveScores` refuses a published assessment is precisely
   * that a mark changing underneath a parent is the complaint to avoid. This
   * is the record that the change was deliberate and whose it was.
   */
  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "assessment.unpublished",
    entityType: "assessment",
    entityId: id,
    summary: "Withdrew a published assessment, reopening it for edits",
  });

  return c.json((await assessmentDetail(db, id))!, HttpStatusCodes.OK);
};

/**
 * Takes an assessment that was set up by mistake off the lists, or puts it back.
 *
 * It is never deleted (rule 5), and neither are the marks on it: whoever
 * removed the wrong one has lost nothing. One that counts is opened again
 * first, which takes its results down with it.
 */
async function setAside(c: Context<TenantBindings>, id: string, aside: boolean) {
  const db = c.var.db;

  // Locked, so neither a mark nor a publish lands between the checks and the change.
  const [assessment] = await db
    .select({ title: assessments.title, publishedAt: assessments.publishedAt, voidedAt: assessments.voidedAt, learningArea: learningAreas.name })
    .from(assessments)
    .innerJoin(learningAreas, eq(assessments.learningAreaId, learningAreas.id))
    .where(eq(assessments.id, id))
    .for("update", { of: assessments });

  if (!assessment)
    return { status: HttpStatusCodes.NOT_FOUND, message: HttpStatusPhrases.NOT_FOUND } as const;

  const refused = assessment.publishedAt
    ? "Its marks count. Open it again before you remove it."
    : Boolean(assessment.voidedAt) === aside && (aside ? "Already removed" : "It was not removed");
  if (refused)
    return { status: HttpStatusCodes.CONFLICT, message: refused } as const;

  await db.update(assessments).set({ voidedAt: aside ? new Date() : null }).where(eq(assessments.id, id));

  const [{ marks }] = await db
    .select({ marks: count() })
    .from(assessmentScores)
    .where(eq(assessmentScores.assessmentId, id));

  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: aside ? "assessment.voided" : "assessment.restored",
    entityType: "assessment",
    entityId: id,
    summary: `${aside ? "Removed" : "Put back"} "${assessment.title}", ${assessment.learningArea}, with ${marks} ${marks === 1 ? "mark" : "marks"} on it`,
    detail: { marks },
  });

  return null;
}

export const voidAssessment: TenantRouteHandler<VoidAssessmentRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const refused = await setAside(c, id, true);
  return refused
    ? c.json({ message: refused.message }, refused.status)
    : c.json((await assessmentDetail(c.var.db, id))!, HttpStatusCodes.OK);
};

export const restoreAssessment: TenantRouteHandler<RestoreAssessmentRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const refused = await setAside(c, id, false);
  return refused
    ? c.json({ message: refused.message }, refused.status)
    : c.json((await assessmentDetail(c.var.db, id))!, HttpStatusCodes.OK);
};

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export const computeResults: TenantRouteHandler<ComputeResultsRoute> = async (c) => {
  const { termId, levelReduction } = c.req.valid("json");
  const db = c.var.db;

  // Invisible under RLS if it is another school's, so this doubles as the
  // tenant check.
  const [term] = await db
    .select({ id: terms.id })
    .from(terms)
    .where(eq(terms.id, termId));

  if (!term) {
    return c.json(
      fieldError(["termId"], "No such term at this school"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const { enrolments, results, cleared } = await computeTermResults(
    db,
    c.var.school.id,
    termId,
    levelReduction,
  );

  const positionsRanked = await computePositions(db, termId);

  return c.json({ enrolments, results, positionsRanked, cleared }, HttpStatusCodes.OK);
};

export const listTermResults: TenantRouteHandler<ListTermResultsRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  const filters = [eq(termResults.termId, query.termId)];

  if (query.enrollmentId)
    filters.push(eq(termResults.enrollmentId, query.enrollmentId));

  if (query.streamId) {
    const inStream = db
      .select({ id: enrollments.id })
      .from(enrollments)
      .where(eq(enrollments.streamId, query.streamId));

    filters.push(inArray(termResults.enrollmentId, inStream));
  }

  const rows = await db
    .select()
    .from(termResults)
    .where(and(...filters));

  return c.json(rows, HttpStatusCodes.OK);
};

// ---------------------------------------------------------------------------
// Report cards
// ---------------------------------------------------------------------------

const WITH_THE_PARENTS = "The parents have this report card already, so it cannot be changed";
const NO_RESULTS = "Nothing has been computed for this child in this term yet";
const RESULTS_DUE = "Marking was finished or opened again after this term's results were worked out. Work out the results again first.";

export const finaliseReportCard: TenantRouteHandler<FinaliseReportCardRoute> = async (c) => {
  const body = c.req.valid("json");
  const db = c.var.db;

  const [term] = await db
    .select({ number: terms.number })
    .from(terms)
    .where(eq(terms.id, body.termId));

  if (!term) {
    return c.json(
      fieldError(["termId"], "No such term at this school"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  if (!await resultsAtRest(db, body.termId))
    return c.json(fieldError(["termId"], RESULTS_DUE), HttpStatusCodes.UNPROCESSABLE_ENTITY);

  const [snapshot] = (await reportCardsNow(db, c.var.school.id, body.termId, [body.enrollmentId])).values();

  if (!snapshot) {
    return c.json(
      fieldError(["enrollmentId"], snapshot === null ? NO_RESULTS : "No such enrolment at this school"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  try {
    const [created] = await db
      .insert(reportCards)
      .values({
        schoolId: c.var.school.id,
        enrollmentId: body.enrollmentId,
        termId: body.termId,
        snapshot,
        classTeacherComment: body.classTeacherComment,
        headComment: body.headComment,
        attendancePresent: body.attendancePresent,
        attendanceTotal: body.attendanceTotal,
        finalisedBy: c.var.user!.id,
        finalisedAt: new Date(),
        // Minted here, with the snapshot it stands behind.
        verificationCode: mintVerificationCode(),
      })
      .returning();

    await recordAudit(db, {
      schoolId: c.var.school.id,
      actorId: c.var.user!.id,
      action: "report_card.finalised",
      entityType: "report_card",
      entityId: created.id,
      summary: `Finalised a report card for term ${term.number}`,
      detail: { enrollmentId: created.enrollmentId, termId: created.termId },
    });

    return c.json(created, HttpStatusCodes.CREATED);
  }
  catch (err) {
    if (isUniqueViolation(err)) {
      return c.json(
        { message: "This child's report card for this term is already finalised" },
        HttpStatusCodes.CONFLICT,
      );
    }
    throw err;
  }
};

export const remakeReportCard: TenantRouteHandler<RemakeReportCardRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const db = c.var.db;

  // Locked, so a release cannot land between the check and the change.
  const [card] = await db
    .select()
    .from(reportCards)
    .where(eq(reportCards.id, id))
    .for("update");

  if (!card)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  if (card.releasedAt)
    return c.json({ message: WITH_THE_PARENTS }, HttpStatusCodes.CONFLICT);

  if (!await resultsAtRest(db, card.termId))
    return c.json(fieldError(["id"], RESULTS_DUE), HttpStatusCodes.UNPROCESSABLE_ENTITY);

  const [snapshot] = (await reportCardsNow(db, c.var.school.id, card.termId, [card.enrollmentId])).values();

  if (!snapshot)
    return c.json(fieldError(["id"], NO_RESULTS), HttpStatusCodes.UNPROCESSABLE_ENTITY);

  // What people wrote on it stays: only what comes from the results is made
  // again. The code is a new one, since it vouches for what a card says.
  const [remade] = await db
    .update(reportCards)
    .set({
      snapshot,
      finalisedBy: c.var.user!.id,
      finalisedAt: new Date(),
      verificationCode: mintVerificationCode(),
    })
    .where(eq(reportCards.id, card.id))
    .returning();

  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "report_card.remade",
    entityType: "report_card",
    entityId: card.id,
    summary: `Made a report card for term ${snapshot.term.number} again`,
    detail: { enrollmentId: card.enrollmentId, termId: card.termId },
  });

  return c.json(remade, HttpStatusCodes.OK);
};

/** What people write on a card, and what the history calls each. */
const WRITTEN = [
  { key: "classTeacherComment", name: "the class teacher's comment" },
  { key: "headComment", name: "the head's comment" },
  { key: "attendancePresent", name: "the attendance" },
  { key: "attendanceTotal", name: "the attendance" },
] as const;

export const updateReportCard: TenantRouteHandler<UpdateReportCardRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { was = {}, ...changes } = c.req.valid("json");
  const db = c.var.db;

  // Locked, so a release cannot land between the check and the change: a card
  // the parents have does not change under them.
  const [card] = await db
    .select({
      classTeacherComment: reportCards.classTeacherComment,
      headComment: reportCards.headComment,
      attendancePresent: reportCards.attendancePresent,
      attendanceTotal: reportCards.attendanceTotal,
      releasedAt: reportCards.releasedAt,
      enrollmentId: reportCards.enrollmentId,
      termId: reportCards.termId,
      termNumber: terms.number,
      classTeacherId: streams.classTeacherId,
    })
    .from(reportCards)
    .innerJoin(enrollments, eq(reportCards.enrollmentId, enrollments.id))
    .innerJoin(streams, eq(enrollments.streamId, streams.id))
    .innerJoin(terms, eq(reportCards.termId, terms.id))
    .where(eq(reportCards.id, id))
    .for("update", { of: reportCards });

  if (!card)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  if (!c.var.membership.roles.includes("admin")) {
    const refused = card.classTeacherId !== c.var.user!.id
      ? "Only the class teacher and the head write on this class's report cards"
      : changes.headComment !== undefined && "Only the head writes the head's comment";
    if (refused)
      return c.json({ message: refused }, HttpStatusCodes.FORBIDDEN);
  }

  if (card.releasedAt)
    return c.json({ message: WITH_THE_PARENTS }, HttpStatusCodes.CONFLICT);

  const { attendancePresent: present, attendanceTotal: total } = { ...card, ...changes };
  if ((present === null) !== (total === null)) {
    return c.json(
      fieldError(["attendanceTotal"], "Give both attendance figures or neither — a count with no total says nothing"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }
  if (present !== null && total !== null && present > total) {
    return c.json(
      fieldError(["attendancePresent"], "A child cannot attend more days than the term had"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const written = WRITTEN.filter(({ key }) => changes[key] !== undefined && changes[key] !== card[key]);

  // Two people write on a class's cards. What one of them has not seen yet is
  // not quietly replaced by what they typed over the old words.
  if (written.some(({ key }) => was[key] !== undefined && was[key] !== card[key])) {
    return c.json(
      { message: "Somebody else wrote on this report card since you opened it, so nothing was saved. Look at theirs first." },
      HttpStatusCodes.CONFLICT,
    );
  }

  const [updated] = await db.update(reportCards).set(changes).where(eq(reportCards.id, id)).returning();

  if (written.length > 0) {
    const pick = (from: Partial<Record<(typeof WRITTEN)[number]["key"], unknown>>) => Object.fromEntries(written.map(({ key }) => [key, from[key] ?? null]));
    const lost = written.flatMap(({ key }) => key.endsWith("Comment") && card[key] ? [`"${card[key]}"`] : []);
    await recordAudit(db, {
      schoolId: c.var.school.id,
      actorId: c.var.user!.id,
      action: "report_card.written",
      entityType: "report_card",
      entityId: id,
      summary: `Wrote ${[...new Set(written.map(({ name }) => name))].join(" and ")} on a report card for term ${card.termNumber}${lost.length > 0 ? `, in place of ${lost.join(" and ")}` : ""}`,
      detail: { enrollmentId: card.enrollmentId, termId: card.termId, from: pick(card), to: pick(changes) },
    });
  }

  return c.json(updated, HttpStatusCodes.OK);
};

export const releaseReportCard: TenantRouteHandler<ReleaseReportCardRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const db = c.var.db;

  // Locked, so two heads clicking at once produce one release and one conflict.
  const [card] = await db
    .select()
    .from(reportCards)
    .where(eq(reportCards.id, id))
    .for("update");

  if (!card)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  if (card.releasedAt || !card.finalisedAt) {
    return c.json(
      {
        message: card.releasedAt
          ? "Already released"
          : "Finalise it before releasing — a guardian must not see a document that could still change",
      },
      HttpStatusCodes.CONFLICT,
    );
  }

  // A release is for good, so this is the last chance to notice that a mark
  // was put right and the card still has the old one.
  if (!await resultsAtRest(db, card.termId))
    return c.json(fieldError(["id"], RESULTS_DUE), HttpStatusCodes.UNPROCESSABLE_ENTITY);

  if ((await outdatedCards(db, c.var.school.id, card.termId, [card])).size > 0) {
    return c.json(
      fieldError(["id"], "The results or details on this report card have changed since it was made. Make it again first."),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const [updated] = await db
    .update(reportCards)
    .set({ releasedAt: new Date() })
    .where(eq(reportCards.id, card.id))
    .returning();

  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "report_card.released",
    entityType: "report_card",
    entityId: updated.id,
    summary: "Released a report card to guardians",
    detail: { enrollmentId: updated.enrollmentId },
  });

  return c.json(updated, HttpStatusCodes.OK);
};

export const getReportCard: TenantRouteHandler<GetReportCardRoute> = async (c) => {
  const { id } = c.req.valid("param");

  const [row] = await c.var.db
    .select()
    .from(reportCards)
    .where(eq(reportCards.id, id));

  if (!row) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  /*
   * The QR goes out with the document, not as a separate call.
   *
   * Whatever renders the page — a PDF pipeline, the Next app — needs the SVG
   * in hand at render time; making it fetch a second endpoint is how a report
   * card ends up printed without one. Built from the stored code rather than
   * minted here, so reprinting the same card always carries the same QR.
   *
   * None before release: until then the comments can still change, and the
   * code would vouch for a page that no longer says the same.
   */
  const code = row.releasedAt && row.verificationCode;
  return c.json({
    ...row,
    verificationUrl: code ? verificationUrlFor(code) : null,
    verificationQrSvg: code ? await qrSvgFor(code) : null,
  }, HttpStatusCodes.OK);
};

export const getReportCardPdf: TenantRouteHandler<GetReportCardPdfRoute> = async (c) => {
  const [card] = await c.var.db
    .select()
    .from(reportCards)
    .where(eq(reportCards.id, c.req.valid("param").id));

  if (!card)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  return sendPdf(c, await reportCardDocument(c.var.db, card));
};

export const getClassReportCardsPdf: TenantRouteHandler<GetClassReportCardsPdfRoute> = async (c) => {
  const { termId, streamId } = c.req.valid("query");

  const cards = await c.var.db
    .select(getTableColumns(reportCards))
    .from(reportCards)
    .innerJoin(enrollments, eq(reportCards.enrollmentId, enrollments.id))
    .innerJoin(students, eq(enrollments.studentId, students.id))
    .where(and(eq(reportCards.termId, termId), eq(enrollments.streamId, streamId)))
    .orderBy(asc(students.familyName), asc(students.givenName));

  if (cards.length === 0)
    return c.json({ message: "No report cards are made for this class in this term yet" }, HttpStatusCodes.NOT_FOUND);

  return sendPdf(c, await classReportCardsDocument(c.var.db, cards));
};

export const listReportCards: TenantRouteHandler<ListReportCardsRoute> = async (c) => {
  const query = c.req.valid("query");

  const filters = [eq(reportCards.termId, query.termId)];
  if (query.releasedOnly)
    filters.push(isNotNull(reportCards.releasedAt));
  if (query.enrollmentId)
    filters.push(eq(reportCards.enrollmentId, query.enrollmentId));
  if (query.streamId) {
    filters.push(inArray(
      reportCards.enrollmentId,
      c.var.db.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.streamId, query.streamId)),
    ));
  }

  const rows = await c.var.db
    .select()
    .from(reportCards)
    .where(and(...filters));
  const outdated = await outdatedCards(c.var.db, c.var.school.id, query.termId, rows);

  return c.json(rows.map(row => ({ ...row, isOutdated: outdated.has(row.id) })), HttpStatusCodes.OK);
};

// ---------------------------------------------------------------------------
// Merit lists and transition certificates
// ---------------------------------------------------------------------------

export const meritList: TenantRouteHandler<MeritListRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  /*
   * Refused outright when the school does not rank children.
   *
   * CLAUDE.md §5.6 keeps positions out of a report card snapshot entirely at
   * such a school rather than nulling them at render time, and the same
   * reasoning applies harder here: a merit list IS the ranking. Returning it
   * unranked would be a different document nobody asked for; returning it
   * ranked would hand a head the thing they decided not to publish.
   */
  const [school] = await db
    .select({ showsPositions: schools.showsPositions })
    .from(schools)
    .limit(1);

  if (!(school?.showsPositions ?? true)) {
    return c.json(
      { message: "This school does not publish positions" },
      HttpStatusCodes.CONFLICT,
    );
  }

  const filters = [eq(termResults.termId, query.termId)];
  if (query.streamId)
    filters.push(eq(streams.id, query.streamId));
  if (query.gradeLevelId)
    filters.push(eq(gradeLevels.id, query.gradeLevelId));

  /*
   * The mean of the learning-area means, not a mean of raw marks.
   *
   * Each area is already weighted internally by its assessments; averaging the
   * area means again gives every subject equal say, which is what a Kenyan
   * merit list has always meant. Averaging raw marks instead would silently
   * weight whichever subject set the most papers.
   *
   * Areas with no mean are skipped rather than counted as zero — the same rule
   * as an absence, and `learningAreas` is returned so a reader can see when
   * two children were ranked over different numbers of subjects.
   */
  const rows = await db
    .select({
      enrollmentId: termResults.enrollmentId,
      studentId: students.id,
      admissionNumber: students.admissionNumber,
      givenName: students.givenName,
      familyName: students.familyName,
      streamName: streams.name,
      gradeLevelName: gradeLevels.name,
      overallMean: sql<string>`avg(${termResults.meanScore})`,
      learningAreas: sql<number>`count(${termResults.meanScore})::int`,
    })
    .from(termResults)
    .innerJoin(enrollments, eq(termResults.enrollmentId, enrollments.id))
    .innerJoin(students, eq(enrollments.studentId, students.id))
    .innerJoin(streams, eq(enrollments.streamId, streams.id))
    .innerJoin(gradeLevels, eq(streams.gradeLevelId, gradeLevels.id))
    .where(and(...filters))
    .groupBy(
      termResults.enrollmentId,
      students.id,
      students.admissionNumber,
      students.givenName,
      students.familyName,
      streams.name,
      gradeLevels.name,
    )
    .having(sql`count(${termResults.meanScore}) > 0`)
    .orderBy(sql`avg(${termResults.meanScore}) DESC`, asc(students.familyName));

  /*
   * Ties share a position, the way `rank()` does everywhere else.
   *
   * `index + 1` numbered two children on identical means 3rd and 4th, decided
   * by surname — and position is the most contested number on a Kenyan report
   * card, so a rank that depends on the alphabet is one a parent is right to
   * dispute. `computePositions` already uses SQL `rank()` for the per-subject
   * positions; this makes the merit list agree with the report cards built
   * from the same data.
   *
   * Ranked on the DISPLAYED figure. Two means that print as 71.43 must share a
   * place even if they differ in the seventh decimal, or the sheet shows
   * identical marks with different positions beside them.
   */
  let position = 0;
  let previousMean: number | null = null;

  return c.json(
    rows.map((row, index) => {
      const overallMean = Math.round(Number(row.overallMean) * 100) / 100;
      if (overallMean !== previousMean) {
        position = index + 1;
        previousMean = overallMean;
      }

      return {
        position,
        enrollmentId: row.enrollmentId,
        studentId: row.studentId,
        admissionNumber: row.admissionNumber,
        name: `${row.givenName} ${row.familyName}`,
        streamName: row.streamName,
        gradeLevelName: row.gradeLevelName,
        overallMean,
        learningAreas: row.learningAreas,
      };
    }),
    HttpStatusCodes.OK,
  );
};

/** The milestone a grade sequence marks, or null if it marks none. */
function milestoneFor(sequence: number): "grade_6" | "grade_9" | null {
  // Derived, never stored (CLAUDE.md §5.2). Grade 6 and Grade 9 are the
  // candidate years, and the two points a family needs paperwork for.
  if (sequence === 6)
    return "grade_6";
  if (sequence === 9)
    return "grade_9";
  return null;
}

export const issueCertificate: TenantRouteHandler<IssueCertificateRoute> = async (c) => {
  const body = c.req.valid("json");
  const db = c.var.db;

  const [context] = await db
    .select({
      studentId: students.id,
      admissionNumber: students.admissionNumber,
      givenName: students.givenName,
      middleNames: students.middleNames,
      familyName: students.familyName,
      dateOfBirth: students.dateOfBirth,
      upiNumber: students.upiNumber,
      streamName: streams.name,
      gradeLevelName: gradeLevels.name,
      sequence: gradeLevels.sequence,
    })
    .from(enrollments)
    .innerJoin(students, eq(enrollments.studentId, students.id))
    .innerJoin(streams, eq(enrollments.streamId, streams.id))
    .innerJoin(gradeLevels, eq(streams.gradeLevelId, gradeLevels.id))
    .where(eq(enrollments.id, body.enrollmentId));

  if (!context) {
    return c.json(
      fieldError(["enrollmentId"], "No such enrolment at this school"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const milestone = milestoneFor(context.sequence);
  if (!milestone) {
    return c.json(
      fieldError(
        ["enrollmentId"],
        `${context.gradeLevelName} is not a transition year — certificates are `
        + "issued at Grade 6 and Grade 9",
      ),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const [term] = await db
    .select({ id: terms.id, number: terms.number, endsOn: terms.endsOn })
    .from(terms)
    .where(eq(terms.id, body.termId));

  if (!term) {
    return c.json(
      fieldError(["termId"], "No such term at this school"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  /*
   * The final term, and only the final term.
   *
   * A transition certificate says a learner COMPLETED Grade 6 or Grade 9. Built
   * from term 1 it would carry the opening term's results and present a third
   * of a year as the whole of it — on a document a family hands to the next
   * school, which is exactly where nobody will question it.
   *
   * A hard refusal rather than a warning because the mistake cannot be undone:
   * the snapshot is frozen and there is one per child per milestone, so a
   * certificate issued from the wrong term is refused a replacement for ever.
   * A child leaving mid-year is a transfer, which is a different thing and has
   * its own flow.
   */
  if (term.number !== 3) {
    return c.json(
      fieldError(
        ["termId"],
        `A transition certificate covers a completed year, so it is issued from `
        + `term 3 — this is term ${term.number}`,
      ),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  /*
   * And term 3 has to have actually happened.
   *
   * Naming the term was half the guard. A certificate issued in week two of
   * term 3 is built from an opener CAT and calls it a completed year — the
   * same misrepresentation as issuing from term 1, just less obvious, and
   * equally permanent: the snapshot is frozen and there is one per child per
   * milestone, so it can never be replaced.
   *
   * The last day of term counts. That is when a leavers' assembly happens and
   * certificates are actually handed out, and the end-of-term papers are
   * marked by then. Kenya's today, not UTC's — for the first three hours of
   * each Kenyan day UTC still reports yesterday, and a head issuing at 8am on
   * the closing day should not be told the day has not come.
   */
  const today = todayInBusinessZone();
  if (term.endsOn > today) {
    return c.json(
      fieldError(
        ["termId"],
        `This term runs until ${term.endsOn}. A transition certificate says the `
        + "year was completed, so it cannot be issued before the term ends.",
      ),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  // One per child, for good, so it is not made from results with marks missing.
  if (!await resultsAtRest(db, body.termId))
    return c.json(fieldError(["termId"], RESULTS_DUE), HttpStatusCodes.UNPROCESSABLE_ENTITY);

  const results = await db
    .select({
      learningAreaName: learningAreas.name,
      sequence: learningAreas.sequence,
      meanScore: termResults.meanScore,
      overallLevel: termResults.overallLevel,
      levelReduction: termResults.levelReduction,
    })
    .from(termResults)
    .innerJoin(learningAreas, eq(termResults.learningAreaId, learningAreas.id))
    .where(and(
      eq(termResults.enrollmentId, body.enrollmentId),
      eq(termResults.termId, body.termId),
    ))
    .orderBy(asc(learningAreas.sequence));

  if (results.length === 0) {
    return c.json(
      fieldError(
        ["termId"],
        "Nothing has been computed for this child in this term, so there is "
        + "nothing to certify",
      ),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  /*
   * Frozen at issue, like a report card and for the same reason (rule 7).
   *
   * A transition certificate is the document a family carries to the next
   * school. Reprinting it in three years — for an admission, a bursary
   * application, a lost original — has to produce the same page, whatever has
   * happened to the marks behind it since.
   */
  const snapshot: CertificateSnapshot = {
    school: await schoolHeading(db, c.var.school.id),
    milestone,
    student: {
      name: [context.givenName, context.middleNames, context.familyName]
        .filter(Boolean)
        .join(" "),
      admissionNumber: context.admissionNumber,
      upiNumber: context.upiNumber,
      dateOfBirth: context.dateOfBirth,
    },
    completed: {
      gradeLevelName: context.gradeLevelName,
      streamName: context.streamName,
      termNumber: term.number,
    },
    levelReduction: results[0].levelReduction,
    learningAreas: results.map(r => ({
      name: r.learningAreaName,
      sequence: r.sequence,
      meanScore: r.meanScore === null ? null : Number(r.meanScore),
      overallLevel: r.overallLevel,
    })),
    headComment: body.headComment ?? null,
    issuedAt: new Date().toISOString(),
  };

  const code = mintVerificationCode();

  let created;
  try {
    [created] = await db
      .insert(transitionCertificates)
      .values({
        schoolId: c.var.school.id,
        enrollmentId: body.enrollmentId,
        termId: body.termId,
        milestone,
        snapshot,
        verificationCode: code,
        issuedBy: c.var.user!.id,
      })
      .returning();
  }
  catch (err) {
    if (isUniqueViolation(err)) {
      return c.json(
        {
          message:
            "This child already has a certificate for this milestone. Reprint "
            + "the one that was issued rather than making a second.",
        },
        HttpStatusCodes.CONFLICT,
      );
    }
    throw err;
  }

  await recordAudit(db, {
    schoolId: c.var.school.id,
    actorId: c.var.user!.id,
    action: "certificate.issued",
    entityType: "transition_certificate",
    entityId: created.id,
    summary: `Issued a ${milestone.replace("_", " ")} transition certificate`,
    detail: { enrollmentId: body.enrollmentId, admissionNumber: context.admissionNumber },
  });

  return c.json({
    id: created.id,
    enrollmentId: created.enrollmentId,
    termId: created.termId,
    milestone,
    snapshot,
    issuedAt: created.issuedAt.toISOString(),
    verificationCode: code,
    verificationUrl: verificationUrlFor(code),
    verificationQrSvg: await qrSvgFor(code),
  }, HttpStatusCodes.CREATED);
};

export const listCertificates: TenantRouteHandler<ListCertificatesRoute> = async (c) => {
  const query = c.req.valid("query");
  const db = c.var.db;

  const filters = [];
  if (query.termId)
    filters.push(eq(transitionCertificates.termId, query.termId));
  if (query.milestone)
    filters.push(eq(transitionCertificates.milestone, query.milestone));

  const rows = await db
    .select()
    .from(transitionCertificates)
    .where(filters.length > 0 ? and(...filters) : undefined)
    .orderBy(desc(transitionCertificates.issuedAt));

  return c.json(
    rows.map(row => ({
      id: row.id,
      enrollmentId: row.enrollmentId,
      termId: row.termId,
      milestone: row.milestone,
      snapshot: row.snapshot as Record<string, unknown>,
      issuedAt: row.issuedAt.toISOString(),
      verificationCode: row.verificationCode,
      verificationUrl: verificationUrlFor(row.verificationCode),
    })),
    HttpStatusCodes.OK,
  );
};

export const getCertificate: TenantRouteHandler<GetCertificateRoute> = async (c) => {
  const { id } = c.req.valid("param");

  const [row] = await c.var.db
    .select()
    .from(transitionCertificates)
    .where(eq(transitionCertificates.id, id));

  if (!row) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json({
    id: row.id,
    enrollmentId: row.enrollmentId,
    termId: row.termId,
    milestone: row.milestone,
    // Straight from the snapshot, never recomputed.
    snapshot: row.snapshot as Record<string, unknown>,
    issuedAt: row.issuedAt.toISOString(),
    verificationCode: row.verificationCode,
    verificationUrl: verificationUrlFor(row.verificationCode),
    verificationQrSvg: await qrSvgFor(row.verificationCode),
  }, HttpStatusCodes.OK);
};

export const getCertificatePdf: TenantRouteHandler<GetCertificatePdfRoute> = async (c) => {
  const [certificate] = await c.var.db
    .select()
    .from(transitionCertificates)
    .where(eq(transitionCertificates.id, c.req.valid("param").id));

  if (!certificate)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  return sendPdf(c, await certificateDocument(c.var.db, certificate));
};
