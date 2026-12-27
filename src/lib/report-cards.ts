import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { isDeepStrictEqual } from "node:util";

import type { AppDb } from "@/db";
import type {
  reportCards,
} from "@/db/schema";

import {
  assessments,
  assessmentScores,
  competencies,
  enrollments,
  gradeLevels,
  learningAreas,
  schools,
  streams,
  students,
  termResults,
  terms,
} from "@/db/schema";

import type { ReportCardSnapshot } from "./assessment";

import { schoolHeading } from "./printed-documents";

/**
 * Holds a term's results still until the request is done, and says whether
 * they are all there. They are not from when an assessment is taken back until
 * they are worked out again: its subject is gone from them, and a card made or
 * released in between would leave it out for good.
 *
 * `computeTermResults` has the term's row while it rewrites them. A card made
 * across the end of that would have the old means over the new levels, and one
 * released across it would be a second out of date for good. The school's row
 * is held for the same reason: it says whether positions are printed at all.
 */
export async function resultsAtRest(db: AppDb, termId: string): Promise<boolean> {
  const [term] = await db
    .select({ clearedAt: terms.resultsClearedAt })
    .from(terms)
    .innerJoin(schools, eq(terms.schoolId, schools.id))
    .where(eq(terms.id, termId))
    .for("share");
  return term.clearedAt === null;
}

/**
 * What the report cards of these children would say if they were made now.
 *
 * Asked for many at once, because a class is made, listed and released as one.
 * Null for a child with no results in the term, and nothing at all for an
 * enrolment that is not this school's.
 *
 * Whoever writes what comes back takes `resultsAtRest` first.
 */
export async function reportCardsNow(
  db: AppDb,
  schoolId: string,
  termId: string,
  enrollmentIds: string[],
): Promise<Map<string, ReportCardSnapshot | null>> {
  if (enrollmentIds.length === 0)
    return new Map();

  const [term] = await db.select().from(terms).where(eq(terms.id, termId));
  const [school] = await db
    .select({ showsPositions: schools.showsPositions })
    .from(schools)
    .where(eq(schools.id, schoolId));
  const heading = await schoolHeading(db, schoolId);

  const pupils = await db
    .select({
      enrollmentId: enrollments.id,
      studentId: students.id,
      admissionNumber: students.admissionNumber,
      givenName: students.givenName,
      familyName: students.familyName,
      streamId: streams.id,
      streamName: streams.name,
      gradeLevelName: gradeLevels.name,
    })
    .from(enrollments)
    .innerJoin(students, eq(enrollments.studentId, students.id))
    .innerJoin(streams, eq(enrollments.streamId, streams.id))
    .innerJoin(gradeLevels, eq(streams.gradeLevelId, gradeLevels.id))
    .where(inArray(enrollments.id, enrollmentIds));

  const results = Map.groupBy(
    await db
      .select({
        enrollmentId: termResults.enrollmentId,
        learningAreaId: termResults.learningAreaId,
        learningAreaName: learningAreas.name,
        sequence: learningAreas.sequence,
        meanScore: termResults.meanScore,
        overallLevel: termResults.overallLevel,
        levelReduction: termResults.levelReduction,
        streamPosition: termResults.streamPosition,
        gradePosition: termResults.gradePosition,
        outOf: termResults.outOf,
      })
      .from(termResults)
      .innerJoin(learningAreas, eq(termResults.learningAreaId, learningAreas.id))
      .where(and(eq(termResults.termId, termId), inArray(termResults.enrollmentId, enrollmentIds)))
      // Two areas with the same number go by name, so that the same results
      // always give the same card.
      .orderBy(asc(learningAreas.sequence), asc(learningAreas.name), asc(learningAreas.id)),
    row => row.enrollmentId,
  );

  // The per-sub-strand breakdown, which is the BODY of a CBE report card —
  // the mean and the position are the summary strip above it.
  const strand = alias(competencies, "strand");
  const breakdown = Map.groupBy(
    await db
      .select({
        enrollmentId: assessmentScores.enrollmentId,
        learningAreaId: assessments.learningAreaId,
        title: competencies.title,
        code: competencies.code,
        level: assessmentScores.level,
      })
      .from(assessmentScores)
      .innerJoin(assessments, eq(assessmentScores.assessmentId, assessments.id))
      .innerJoin(competencies, eq(assessmentScores.competencyId, competencies.id))
      .leftJoin(strand, eq(competencies.parentId, strand.id))
      .where(and(
        inArray(assessmentScores.enrollmentId, enrollmentIds),
        eq(assessments.termId, termId),
        isNotNull(assessments.publishedAt),
        isNotNull(assessmentScores.level),
      ))
      // Strand by strand, since a sub-strand's own sequence starts again in
      // each. Two with the same sequence go by title, as they do in the
      // curriculum, and two judgements of one sub-strand by their day. The ids
      // settle whatever is left, so that the same marks always read the same.
      .orderBy(
        asc(sql`coalesce(${strand.sequence}, ${competencies.sequence})`),
        asc(sql`coalesce(${strand.title}, ${competencies.title})`),
        asc(strand.id),
        asc(competencies.sequence),
        asc(competencies.title),
        asc(competencies.id),
        asc(assessments.administeredOn),
        asc(assessments.id),
      ),
    row => `${row.enrollmentId}:${row.learningAreaId}`,
  );

  return new Map(pupils.map((pupil): [string, ReportCardSnapshot | null] => {
    const own = results.get(pupil.enrollmentId);
    if (!own)
      return [pupil.enrollmentId, null];

    return [pupil.enrollmentId, {
      school: heading,
      student: {
        id: pupil.studentId,
        admissionNumber: pupil.admissionNumber,
        name: `${pupil.givenName} ${pupil.familyName}`,
      },
      class: {
        streamId: pupil.streamId,
        streamName: pupil.streamName,
        gradeLevelName: pupil.gradeLevelName,
      },
      term: {
        id: term.id,
        number: term.number,
        startsOn: term.startsOn,
        endsOn: term.endsOn,
      },
      showsPositions: school.showsPositions,
      /*
       * The rule that actually produced these levels, read from the results
       * rather than assumed.
       *
       * Hardcoding the default meant a school computing with `lowest` got a
       * frozen document claiming `mode_ties_low` — the snapshot would have
       * misdescribed its own contents, which is worse than not recording the
       * rule at all.
       */
      levelReduction: own[0].levelReduction,
      learningAreas: own.map(area => ({
        name: area.learningAreaName,
        sequence: area.sequence,
        meanScore: area.meanScore === null ? null : Number(area.meanScore),
        overallLevel: area.overallLevel,
        /*
         * Positions are omitted entirely when the school does not publish them.
         *
         * Nulling them at render time would leave the number in the frozen
         * document, one query away from a screen that decided to show it. Some
         * schools have moved away from ranking children under CBE, and honouring
         * that means the snapshot does not carry the rank at all.
         */
        streamPosition: school.showsPositions ? area.streamPosition : null,
        gradePosition: school.showsPositions ? area.gradePosition : null,
        outOf: school.showsPositions ? area.outOf : null,
        competencies: (breakdown.get(`${pupil.enrollmentId}:${area.learningAreaId}`) ?? [])
          .map(({ title, code, level }) => ({ title, code, level: level! })),
      })),
      finalisedAt: new Date().toISOString(),
    }];
  }));
}

/** All that a card says: not when it was made, nor the numbers its subjects are put in order by. */
function wordsOf({ finalisedAt: _made, learningAreas, ...rest }: ReportCardSnapshot) {
  return { ...rest, learningAreas: learningAreas.map(({ sequence: _place, ...area }) => area) };
}

/**
 * Which of a term's cards would say something else if they were made now: a
 * mark was put right, a name was corrected, the class next door was marked
 * and moved everybody's place in the grade.
 *
 * Only those the parents do not have. Theirs is the printed document, and
 * says what it said on the day it was released.
 */
export async function outdatedCards(
  db: AppDb,
  schoolId: string,
  termId: string,
  cards: Pick<typeof reportCards.$inferSelect, "id" | "enrollmentId" | "releasedAt" | "snapshot">[],
): Promise<Set<string>> {
  const waiting = cards.filter(card => !card.releasedAt);
  const now = await reportCardsNow(db, schoolId, termId, waiting.map(card => card.enrollmentId));

  return new Set(waiting.flatMap((card) => {
    const made = now.get(card.enrollmentId);
    return made && isDeepStrictEqual(wordsOf(card.snapshot as ReportCardSnapshot), wordsOf(made)) ? [] : [card.id];
  }));
}
