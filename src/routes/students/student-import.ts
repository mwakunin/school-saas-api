import type { z } from "@hono/zod-openapi";

import { asc, eq, inArray, min, or } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z as z4 } from "zod/v4";

import type { AppDb } from "@/db";

import {
  academicYears,
  enrollments,
  gradeLevels,
  guardians,
  streams,
  studentGuardians,
  students,
  terms,
} from "@/db/schema";
import { CsvError, parseCsv } from "@/lib/csv";

import { createStudentSchema, linkGuardianSchema } from "./students.schemas";

/** More than any one school has. Bounds the work one request can ask for. */
const MAX_STUDENTS = 3_000;

const REQUIRED = ["admission_number", "given_name", "family_name", "admitted_on", "grade"];
const GUARDIAN_PREFIXES = ["guardian_", "second_guardian_"];
export const IMPORT_COLUMNS = [
  ...REQUIRED,
  "stream",
  "boarding",
  "middle_names",
  "date_of_birth",
  "sex",
  "upi_number",
  "birth_cert_number",
  "previous_school",
  ...GUARDIAN_PREFIXES.flatMap(prefix => ["name", "phone", "relationship", "email"].map(part => prefix + part)),
];

const SEXES: Record<string, "male" | "female"> = {
  m: "male",
  male: "male",
  boy: "male",
  f: "female",
  female: "female",
  girl: "female",
};
const BOARDING: Record<string, "day" | "boarder"> = {
  day: "day",
  boarder: "boarder",
  boarding: "boarder",
};

/** Something to say about a cell, a row (`column` null) or the file (row 1). */
export interface ImportNote {
  row: number;
  column: string | null;
  message: string;
}

export interface ImportReport {
  students: number;
  boarders: number;
  guardians: { added: number; alreadyHere: number };
  classes: { name: string; students: number }[];
  /** Any of these stops the load. */
  problems: ImportNote[];
  /** Worth a look, and loaded all the same. */
  warnings: ImportNote[];
}

interface ImportPlan {
  report: ImportReport;
  students: (typeof students.$inferInsert)[];
  enrollments: (typeof enrollments.$inferInsert)[];
  guardians: (typeof guardians.$inferInsert)[];
  links: (typeof studentGuardians.$inferInsert)[];
}

const sameText = (text: string) => text.toLowerCase().replace(/\s+/g, " ");
const nameAndBirthday = (given: string, family: string, birthday: string) => `${birthday} ${sameText(`${given} ${family}`)}`;
const columnFor = (field: string) => field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

/**
 * What loading this sheet would do, and everything that stops it.
 *
 * The preview and the load both come through here, so what the office was shown
 * is what happens. Nothing is guessed: a class that does not exist is not made,
 * and a cell that cannot be read is named rather than left blank, because a
 * wrong birthday or class on three hundred records is found one family at a
 * time.
 */
export async function planImport(db: AppDb, schoolId: string, csv: string): Promise<ImportPlan> {
  const plan: ImportPlan = {
    report: {
      students: 0,
      boarders: 0,
      guardians: { added: 0, alreadyHere: 0 },
      classes: [],
      problems: [],
      warnings: [],
    },
    students: [],
    enrollments: [],
    guardians: [],
    links: [],
  };
  const { report } = plan;

  const sheet = readSheet(csv);
  report.problems.push(...sheet.problems);
  if (sheet.problems.length > 0)
    return plan;

  const school = await currentClasses(db);
  if (!school) {
    report.problems.push({ row: 1, column: null, message: "This school has no current year to place children in. Set one first" });
    return plan;
  }

  const rows = sheet.rows.map(row => readRow(row, school));
  const known = await alreadyHere(db, rows);
  const perClass = new Map<string, number>();
  const guardiansHere = new Set<string>();

  if (!sheet.hasGuardians)
    report.warnings.push({ row: 1, column: null, message: "There are no guardian columns, so nobody will get texts about these children" });

  for (const { row, cells, found, student, stream, boardingStatus, family } of rows) {
    const warn = (column: string, message: string) => report.warnings.push({ row, column, message });

    for (const [column, taken] of [["admission_number", known.numbers], ["upi_number", known.upis]] as const) {
      const value = cells.get(column);
      if (!value)
        continue;
      if (taken.has(value))
        found.set(column, `${value} is ${taken.get(value)}`);
      else
        taken.set(value, `also on row ${row}`);
    }

    if (student?.dateOfBirth) {
      const key = nameAndBirthday(student.givenName, student.familyName, student.dateOfBirth);
      const twins = known.children.get(key) ?? [];
      if (twins.length > 0)
        warn("date_of_birth", `Same name and birthday as ${twins.join(" and ")}. Check it is not the same child`);
      known.children.set(key, [...twins, `${student.admissionNumber} on row ${row}`]);
    }

    if (sheet.hasGuardians && family.length === 0 && ![...found.keys()].some(column => column?.includes("guardian")))
      warn("guardian_name", "No guardian is given, so nobody will get texts about this child");

    const guardianIds: string[] = [];
    for (const { prefix, link } of family) {
      const { name, phone, email } = link.guardian!;
      const sharing = known.guardians.get(phone) ?? [];
      let person = sharing.find(g => sameText(g.name) === sameText(name));

      if (!person) {
        if (sharing.length > 0) {
          warn(`${prefix}phone`, `${phone} is also the number of ${sharing.map(g => g.name).join(", ")}. They are kept as separate people. `
          + "If they are one person, write the name the same way");
        }
        person = { id: randomUUID(), schoolId, name, phone };
        known.guardians.set(phone, [...sharing, person]);
        plan.guardians.push(person);
      }

      // The record the school already has is left as it is.
      if (plan.guardians.includes(person))
        person.email ??= email;
      else
        guardiansHere.add(person.id);

      // Asked of the record, not the cells: it may hold both of the numbers.
      if (guardianIds.includes(person.id))
        found.set(`${prefix}name`, "Is the same person as the first guardian");
      guardianIds.push(person.id);
    }

    report.problems.push(...[...found].map(([column, message]) => ({ row, column, message })));

    if (found.size > 0 || !student || !stream)
      continue;

    const studentId = randomUUID();
    plan.students.push({ ...student, id: studentId, schoolId, status: "active" });
    plan.enrollments.push({
      schoolId,
      studentId,
      streamId: stream.id,
      boardingStatus,
      // This year's class held nobody before the year began, however long ago
      // the child joined.
      startedOn: student.admittedOn > school.startsOn ? student.admittedOn : school.startsOn,
    });
    plan.links.push(...family.map(({ link }, i) => ({
      schoolId,
      studentId,
      guardianId: guardianIds[i],
      relationship: link.relationship,
      isPrimary: i === 0,
      receivesInvoices: link.receivesInvoices,
      canCollect: link.canCollect,
    })));
    perClass.set(stream.id, (perClass.get(stream.id) ?? 0) + 1);
  }

  report.students = plan.students.length;
  report.boarders = plan.enrollments.filter(e => e.boardingStatus === "boarder").length;
  report.guardians = { added: plan.guardians.length, alreadyHere: guardiansHere.size };
  report.classes = school.streams
    .filter(s => perClass.has(s.id))
    .map(s => ({ name: `${s.gradeName} ${s.name}`, students: perClass.get(s.id)! }));
  return plan;
}

/** Everything in the plan, or nothing: the caller holds the transaction. */
export async function writeImport(db: AppDb, plan: ImportPlan): Promise<void> {
  for (const rows of inChunks(plan.students))
    await db.insert(students).values(rows);
  for (const rows of inChunks(plan.enrollments))
    await db.insert(enrollments).values(rows);
  for (const rows of inChunks(plan.guardians))
    await db.insert(guardians).values(rows);
  for (const rows of inChunks(plan.links))
    await db.insert(studentGuardians).values(rows);
}

/** Postgres takes at most 65,535 values in one statement. */
function inChunks<T>(rows: T[], size = 500): T[][] {
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));
}

interface SheetRow {
  row: number;
  cells: Map<string, string>;
  /** What is wrong with this row, by column. One message a cell is enough. */
  found: Map<string | null, string>;
}

/** The sheet's rows by column name, or what is wrong with the file itself. */
function readSheet(csv: string): { rows: SheetRow[]; hasGuardians: boolean; problems: ImportNote[] } {
  const refuse = (...problems: ImportNote[]) => ({ rows: [], hasGuardians: false, problems });
  const wrong = (message: string, column: string | null = null, row = 1) => ({ row, column, message });

  let records;
  try {
    records = parseCsv(csv);
  }
  catch (err) {
    if (err instanceof CsvError)
      return refuse(wrong(`This row ${err.message}`, null, err.row));
    throw err;
  }

  const [header, ...body] = records;
  if (!header)
    return refuse(wrong("The file is empty"));

  const headings = header.fields.map(h => h.toLowerCase().replace(/[\s_-]+/g, "_"));
  while (headings.at(-1) === "")
    headings.pop();

  const problems = headings.flatMap((heading, i) => {
    if (heading === "")
      return [wrong(`Column ${i + 1} has no heading`)];
    if (!IMPORT_COLUMNS.includes(heading))
      return [wrong(`"${header.fields[i]}" is not a column this can load. Remove it, or use one of: ${IMPORT_COLUMNS.join(", ")}`, heading)];
    if (headings.indexOf(heading) < i)
      return [wrong(`"${heading}" is there twice`, heading)];
    return [];
  });
  const missing = REQUIRED.filter(column => !headings.includes(column));
  if (missing.length > 0)
    problems.push(wrong(`These columns are missing: ${missing.join(", ")}`));
  if (problems.length > 0)
    return refuse(...problems);

  if (body.length === 0)
    return refuse(wrong("There are no students under the headings"));
  if (body.length > MAX_STUDENTS) {
    const count = (n: number) => n.toLocaleString("en-US");
    return refuse(wrong(`There are ${count(body.length)} students here. Load at most ${count(MAX_STUDENTS)} at a time`));
  }

  const rows = body.map(({ row, fields }) => {
    const filled = fields.findLastIndex(f => f !== "") + 1;
    const found: SheetRow["found"] = new Map();
    if (filled > headings.length)
      found.set(null, `This row has ${filled} cells and there are ${headings.length} headings. A value with a comma in it needs quotes around it`);
    return { row, found, cells: new Map(headings.map((heading, i) => [heading, fields[i] ?? ""])) };
  });
  return { rows, hasGuardians: headings.some(h => h.includes("guardian")), problems };
}

type School = NonNullable<Awaited<ReturnType<typeof currentClasses>>>;

/** This year's classes, and the day the year began. */
async function currentClasses(db: AppDb) {
  const [year] = await db
    .select({ id: academicYears.id, year: academicYears.year, startsOn: min(terms.startsOn) })
    .from(academicYears)
    .leftJoin(terms, eq(terms.academicYearId, academicYears.id))
    .where(eq(academicYears.isCurrent, true))
    .groupBy(academicYears.id);
  if (!year)
    return null;

  const grades = await db.select().from(gradeLevels).orderBy(asc(gradeLevels.sequence));
  const classes = await db
    .select({ id: streams.id, name: streams.name, gradeLevelId: streams.gradeLevelId, gradeName: gradeLevels.name })
    .from(streams)
    .innerJoin(gradeLevels, eq(streams.gradeLevelId, gradeLevels.id))
    .where(eq(streams.academicYearId, year.id))
    .orderBy(asc(gradeLevels.sequence), asc(streams.name));

  return { startsOn: year.startsOn ?? `${year.year}-01-01`, grades, streams: classes };
}

type GuardianLink = z.infer<typeof linkGuardianSchema>;

interface ReadRow extends SheetRow {
  student?: z.infer<typeof createStudentSchema>;
  stream?: School["streams"][number];
  boardingStatus: "day" | "boarder";
  family: { prefix: string; link: GuardianLink }[];
}

/** One child, held to the rules an admission typed at the counter is held to. */
function readRow({ row, cells, found }: SheetRow, school: School): ReadRow {
  const result: ReadRow = { row, cells, found, boardingStatus: "day", family: [] };
  // Its values are in the wrong columns, so there is nothing more to say.
  if (found.size > 0)
    return result;

  const cell = (column: string) => cells.get(column) || undefined;
  const problem = (column: string, message: string) => {
    if (!found.has(column))
      found.set(column, message);
  };
  const pick = <T>(column: string, choices: Record<string, T>, message: string): T | undefined => {
    const value = cell(column)?.toLowerCase();
    if (value !== undefined && !Object.hasOwn(choices, value))
      problem(column, message);
    return value === undefined ? undefined : choices[value];
  };
  const day = (column: string) => {
    const value = cell(column);
    if (value === undefined)
      return undefined;
    const { date, message } = readDay(value);
    if (message)
      problem(column, message);
    return date;
  };
  const check = <T>(schema: z.ZodType<T>, value: unknown, prefix = ""): T | undefined => {
    const parsed = schema.safeParse(value);
    for (const issue of parsed.error?.issues ?? []) {
      problem(
        prefix + columnFor(String(issue.path.at(-1))),
        issue.code === "too_big" ? `Must be at most ${issue.maximum} characters` : issue.message,
      );
    }
    return parsed.data;
  };

  for (const [column, value] of cells) {
    if (value.includes("\uFFFD"))
      problem(column, "Some letters were lost when the file was saved. Save it as CSV UTF-8");
    else if (/\p{Cc}/u.test(value))
      problem(column, "Must be on one line");
  }
  for (const column of REQUIRED) {
    if (!cell(column))
      problem(column, "Is missing");
  }

  result.student = check(createStudentSchema, {
    admissionNumber: cell("admission_number"),
    givenName: cell("given_name"),
    middleNames: cell("middle_names"),
    familyName: cell("family_name"),
    upiNumber: cell("upi_number"),
    birthCertNumber: cell("birth_cert_number"),
    dateOfBirth: day("date_of_birth"),
    sex: pick("sex", SEXES, "Write M or F"),
    previousSchool: cell("previous_school"),
    admittedOn: day("admitted_on"),
  });
  if (result.student?.dateOfBirth && result.student.dateOfBirth > result.student.admittedOn)
    problem("date_of_birth", "Is after the day they joined");

  result.boardingStatus = pick("boarding", BOARDING, "Write day or boarder") ?? "day";
  result.stream = findStream(cell("grade"), cell("stream"), school, problem);

  for (const prefix of GUARDIAN_PREFIXES) {
    if (![...cells].some(([column, value]) => column.startsWith(prefix) && value !== ""))
      continue;
    for (const part of ["name", "phone"]) {
      if (!cell(prefix + part))
        problem(prefix + part, `The guardian's ${part} is missing`);
    }
    const link = check(linkGuardianSchema, {
      guardian: { name: cell(`${prefix}name`), phone: cell(`${prefix}phone`), email: cell(`${prefix}email`) },
      relationship: cell(`${prefix}relationship`),
    }, prefix);
    if (link)
      result.family.push({ prefix, link });
  }

  return result;
}

function findStream(
  gradeText: string | undefined,
  name: string | undefined,
  { grades, streams }: School,
  problem: (column: string, message: string) => void,
) {
  if (!gradeText)
    return undefined;

  const number = Number(/^(?:grade|g)?\s*(\d+)$/i.exec(gradeText)?.[1]);
  const grade = grades.find(g => g.sequence === number);
  if (!grade) {
    problem("grade", `"${gradeText}" is not a grade here. Write ${grades[0]?.name} to ${grades.at(-1)?.name}`);
    return undefined;
  }

  const classes = streams.filter(s => s.gradeLevelId === grade.id);
  const names = classes.map(s => s.name).join(", ");
  if (classes.length === 0) {
    problem("stream", `There is no class in ${grade.name} this year. Add it first`);
    return undefined;
  }
  if (!name) {
    if (classes.length > 1)
      problem("stream", `${grade.name} has more than one class. Write one of: ${names}`);
    return classes[0];
  }

  const match = classes.find(s => s.name === name) ?? classes.find(s => sameText(s.name) === sameText(name));
  if (!match)
    problem("stream", `${grade.name} has no class called "${name}" this year. It has: ${names}`);
  return match;
}

const isDay = (text: string) => z4.iso.date().safeParse(text).success;

/** `31/03/2015` as Kenya writes it, or `2015-03-31`. Never month first. */
function readDay(text: string): { date?: string; message?: string } {
  if (isDay(text))
    return { date: text };

  const [, first, second, year] = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text) ?? [];
  if (year) {
    const [a, b] = [first.padStart(2, "0"), second.padStart(2, "0")];
    if (isDay(`${year}-${b}-${a}`))
      return { date: `${year}-${b}-${a}` };
    if (isDay(`${year}-${a}-${b}`))
      return { message: `"${text}" has the month first. Write the day first, like 31/03/2015, on every row` };
  }
  return { message: `"${text}" is not a date. Write it like 31/03/2015 or 2015-03-31` };
}

/** The children and guardians on file who might be ones in this sheet. */
async function alreadyHere(db: AppDb, rows: ReadRow[]) {
  // Postgres refuses a NUL even in a question. The row is refused already.
  const values = (pick: (row: ReadRow) => (string | undefined)[]) =>
    [...new Set(rows.flatMap(pick).filter(value => value && !value.includes("\0")))] as string[];

  const register = await db
    .select({
      admissionNumber: students.admissionNumber,
      upiNumber: students.upiNumber,
      givenName: students.givenName,
      familyName: students.familyName,
      dateOfBirth: students.dateOfBirth,
    })
    .from(students)
    .where(or(
      inArray(students.admissionNumber, values(r => [r.cells.get("admission_number")])),
      inArray(students.upiNumber, values(r => [r.cells.get("upi_number")])),
      inArray(students.dateOfBirth, values(r => [r.student?.dateOfBirth])),
    ))
    .orderBy(asc(students.admissionNumber));

  const children = new Map<string, string[]>();
  for (const s of register.filter(r => r.dateOfBirth !== null)) {
    const key = nameAndBirthday(s.givenName, s.familyName, s.dateOfBirth!);
    children.set(key, [...children.get(key) ?? [], `${s.admissionNumber} on the register`]);
  }

  const phones = values(r => r.family.map(({ link }) => link.guardian!.phone));
  const onFile = await db
    .select()
    .from(guardians)
    .where(or(inArray(guardians.phone, phones), inArray(guardians.altPhone, phones)))
    .orderBy(asc(guardians.name), asc(guardians.id));
  const byPhone = new Map<string, (typeof guardians.$inferInsert & { id: string })[]>();
  for (const guardian of onFile) {
    for (const phone of new Set([guardian.phone, guardian.altPhone])) {
      if (phone)
        byPhone.set(phone, [...byPhone.get(phone) ?? [], guardian]);
    }
  }

  const taken = (numbers: (string | null)[]) =>
    new Map(numbers.filter(n => n !== null).map(n => [n, "already on the register"]));
  return {
    numbers: taken(register.map(s => s.admissionNumber)),
    upis: taken(register.map(s => s.upiNumber)),
    children,
    guardians: byPhone,
  };
}
