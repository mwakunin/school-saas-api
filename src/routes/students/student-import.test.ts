import { and, eq, sql, TransactionRollbackError } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db from "@/db";
import { academicYears, auditLog, enrollments, guardians, studentGuardians, students } from "@/db/schema";
import { makeSchool, makeStream, makeStudent, resetDb, signInAt, tenantHeaders } from "@/test/helpers";

const HEADER = "admission_number,given_name,family_name,admitted_on,grade,stream";
const AMINA = "2023/041,Amina,Hassan,2023-01-09,4,Blue";
const BRIAN = "2024/007,Brian,Otieno,2024-01-08,Grade 4,blue";

const sheet = (...rows: string[]) => [HEADER, ...rows].join("\n");
const GUARDIAN_HEADER = `${HEADER},guardian_name,guardian_phone`;
const withGuardians = (...rows: string[]) => [GUARDIAN_HEADER, ...rows].join("\n");

async function setup(subdomain = "alpha") {
  const school = await makeSchool({ subdomain });
  const blue = await makeStream(school, 4, "Blue");
  const clerk = await signInAt(school.id, "bursar");
  const send = (body: object, person: TestUser = clerk) => app.request("/students/import", {
    method: "POST",
    headers: { "content-type": "application/json", ...tenantHeaders(subdomain, person) },
    body: JSON.stringify(body),
  });
  const load = (csv: string) => send({ csv, dryRun: false });
  const preview = async (csv: string) => {
    const res = await send({ csv });
    expect(res.status).toBe(200);
    return res.json();
  };
  return { school, blue, clerk, send, load, preview };
}

const onRegister = (schoolId: string) => db.select().from(students).where(eq(students.schoolId, schoolId)).orderBy(students.admissionNumber);

describe("importing students from a sheet", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("shows what it would do, and writes nothing, unless told to load", async () => {
    const { school, preview } = await setup();

    const answer = await preview(sheet(AMINA, BRIAN));

    expect(answer).toMatchObject({
      dryRun: true,
      students: 2,
      classes: [{ name: "Grade 4 Blue", students: 2 }],
      problems: [],
    });
    expect(await onRegister(school.id)).toEqual([]);
  });

  it("admits every child, in their class, with their guardians", async () => {
    const { school, blue, clerk, load } = await setup();
    const csv = [
      "Admission Number,Given Name,Middle Names,Family Name,Admitted On,Date of Birth,Sex,Grade,Stream,Boarding,UPI Number,"
      + "Guardian Name,Guardian Phone,Guardian Relationship,Guardian Email,Second Guardian Name,Second Guardian Phone",
      "2023/041,Amina,Fatuma Ali,Hassan,09/01/2023,31/03/2015,F,4,Blue,boarder,UPI1,Halima Hassan,712345678,mother,,Ali Hassan,0798 765 432",
      "2026/118,Omar,,Hassan,2026-02-10,2016-07-02,male,4,Blue,,,halima  hassan,+254712345678,,Halima@Example.test,,",
    ].join("\r\n");

    const res = await load(csv);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ dryRun: false, students: 2, boarders: 1, guardians: { added: 2, alreadyHere: 0 } });

    const [amina, omar] = await onRegister(school.id);
    expect(amina).toMatchObject({
      admissionNumber: "2023/041",
      givenName: "Amina",
      middleNames: "Fatuma Ali",
      familyName: "Hassan",
      admittedOn: "2023-01-09",
      dateOfBirth: "2015-03-31",
      sex: "female",
      upiNumber: "UPI1",
      status: "active",
    });
    expect(omar).toMatchObject({ middleNames: null, upiNumber: null, sex: "male" });

    const placements = await db.select().from(enrollments).where(eq(enrollments.streamId, blue.id)).orderBy(enrollments.startedOn);
    // This year's class cannot have held a child before the year began, and
    // cannot have held one before they joined.
    expect(placements.map(p => [p.studentId, p.startedOn, p.boardingStatus, p.endedOn])).toEqual([
      [amina.id, "2026-01-06", "boarder", null],
      [omar.id, "2026-02-10", "day", null],
    ]);

    // One mother, however her name and number are typed: one fee reminder.
    const family = await db.select().from(guardians).orderBy(guardians.name);
    expect(family.map(g => [g.name, g.phone, g.email])).toEqual([
      ["Ali Hassan", "+254798765432", null],
      ["Halima Hassan", "+254712345678", "Halima@Example.test"],
    ]);
    const links = await db.select().from(studentGuardians).where(eq(studentGuardians.guardianId, family[1].id));
    expect(links.map(l => [l.studentId, l.isPrimary, l.relationship]).sort()).toEqual([
      [amina.id, true, "mother"],
      [omar.id, true, null],
    ].sort());
    const [second] = await db.select().from(studentGuardians).where(eq(studentGuardians.guardianId, family[0].id));
    expect(second.isPrimary).toBe(false);

    const [entry] = await db.select().from(auditLog).where(eq(auditLog.schoolId, school.id));
    expect(entry).toMatchObject({ action: "students.imported", actorId: clerk.id, detail: { students: 2, guardiansAdded: 2 } });
  });

  it("loads all of it or none, and names each cell to correct", async () => {
    const { school, load, preview } = await setup();
    const csv = sheet(AMINA, "2024/007,Brian,,2024-01-08,4,Green");

    const res = await load(csv);

    expect(res.status).toBe(422);
    const { error } = await res.json();
    expect(error.issues.map((i: { path: string[] }) => i.path)).toEqual([
      ["csv", "3", "family_name"],
      ["csv", "3", "stream"],
    ]);
    expect(await onRegister(school.id)).toEqual([]);
    expect(await db.select().from(guardians)).toEqual([]);
    // The preview says the same.
    expect((await preview(csv)).problems.map((p: { row: number; column: string }) => [p.row, p.column]))
      .toEqual([[3, "family_name"], [3, "stream"]]);
  });

  it.each([
    ["a missing number", ",Brian,Otieno,2024-01-08,4,Blue", "admission_number", /missing/i],
    ["a name that is too long", `9,${"B".repeat(101)},Otieno,2024-01-08,4,Blue`, "given_name", /at most 100/],
    ["a day that does not exist", "9,Brian,Otieno,31/02/2024,4,Blue", "admitted_on", /31\/03\/2015/],
    ["a date with the month first", "9,Brian,Otieno,01/31/2024,4,Blue", "admitted_on", /day first/i],
    ["a day in the future", "9,Brian,Otieno,2999-01-01,4,Blue", "admitted_on", /future/],
    ["a grade that is not taught", "9,Brian,Otieno,2024-01-08,10,Blue", "grade", /Grade 1 to Grade 9/],
    ["a class nobody made", "9,Brian,Otieno,2024-01-08,5,Blue", "stream", /no class in Grade 5/i],
    ["a stream that is not there", "9,Brian,Otieno,2024-01-08,4,Bleu", "stream", /Blue/],
    ["a letter lost when the file was saved", "9,Brian,Oti\uFFFDno,2024-01-08,4,Blue", "family_name", /UTF-8/],
    ["a line break in a cell", "9,Brian,\"Oti\neno\",2024-01-08,4,Blue", "family_name", /one line/],
    ["a character the database cannot hold", "9\0,Brian,Otieno,2024-01-08,4,Blue", "admission_number", /one line/],
    ["too many cells", "9\0,Brian,Otieno,2024-01-08,4,Blue,extra", null, /7 cells/],
  ])("refuses %s", async (_what, row, column, message) => {
    const { preview } = await setup();
    const { problems } = await preview(sheet(AMINA, row));
    expect(problems).toEqual([{ row: 3, column, message: expect.stringMatching(message) }]);
  });

  it.each([
    ["sex", "X", /M or F/],
    ["boarding", "weekly", /day or boarder/],
    ["date_of_birth", "2023-02-01", /after the day they joined/],
    ["guardian_phone", "0712345678", /name is missing/, "guardian_name"],
    ["guardian_name", "Halima", /phone is missing/, "guardian_phone"],
  ])("refuses a wrong %s: %s", async (column, value, message, reported = column) => {
    const { preview } = await setup();
    const { problems } = await preview(`${HEADER},${column}\n${AMINA},${value}`);
    expect(problems).toEqual([{ row: 2, column: reported, message: expect.stringMatching(message) }]);
  });

  it("refuses a number that is not a Kenyan mobile, and the same guardian twice", async () => {
    const { preview } = await setup();
    const { problems } = await preview([
      `${GUARDIAN_HEADER},second_guardian_name,second_guardian_phone`,
      `${AMINA},Halima,2.547E+11,,`,
      `${BRIAN},Mary,0712345678,mary,712345678`,
    ].join("\n"));
    expect(problems.map((p: { row: number; column: string }) => [p.row, p.column])).toEqual([[2, "guardian_phone"], [3, "second_guardian_name"]]);
  });

  it.each([
    ["a column we do not know", `${HEADER},phone_no\n${AMINA},1`, "phone_no", /guardian_phone/],
    ["a needed column missing", "admission_number,given_name\n1,Amina", null, /family_name, admitted_on, grade/],
    ["a column twice", `${HEADER},grade\n${AMINA},4`, "grade", /twice/],
    ["no students", HEADER, null, /no students/i],
    ["a quote never closed", `${HEADER}\n"2023/041,Amina`, null, /quote/],
  ])("refuses a file with %s", async (_what, csv, column, message) => {
    const { preview } = await setup();
    const answer = await preview(csv);
    expect(answer.students).toBe(0);
    expect(answer.problems).toEqual([{ row: expect.any(Number), column, message: expect.stringMatching(message) }]);
  });

  it("takes the only class of a grade when no stream is given, and asks when there are two", async () => {
    const { school, preview } = await setup();
    await makeStream(school, 1, "East");
    await makeStream(school, 1, "West");

    const { classes, problems } = await preview(sheet("1,Amina,Hassan,2023-01-09,4,", "2,Brian,Otieno,2023-01-09,1,"));

    expect(classes).toEqual([{ name: "Grade 4 Blue", students: 1 }]);
    expect(problems).toEqual([{ row: 3, column: "stream", message: expect.stringMatching(/East, West/) }]);
  });

  describe("children who may already be here", () => {
    it("refuses an admission number or a UPI used twice, in the file or on the register", async () => {
      const { school, preview } = await setup();
      const here = await makeStudent(school, "2023/041");
      await db.update(students).set({ upiNumber: "UPI1" }).where(eq(students.id, here.id));

      const { problems } = await preview([
        `${HEADER},upi_number`,
        `${AMINA},`,
        "5,Brian,Otieno,2024-01-08,4,Blue,UPI1",
        "6,Chebet,Ruto,2024-01-08,4,Blue,UPI2",
        "6,Daudi,Mwangi,2024-01-08,4,Blue,UPI2",
      ].join("\n"));

      expect(problems).toEqual([
        { row: 2, column: "admission_number", message: expect.stringMatching(/already on the register/) },
        { row: 3, column: "upi_number", message: expect.stringMatching(/already on the register/) },
        { row: 5, column: "admission_number", message: expect.stringMatching(/also on row 4/) },
        { row: 5, column: "upi_number", message: expect.stringMatching(/also on row 4/) },
      ]);
    });

    it("warns about the same name and birthday, and loads both", async () => {
      const { school, load, preview } = await setup();
      const born = (rows: string[]) => [`${HEADER},date_of_birth`, ...rows].join("\n");
      expect((await load(born([`${AMINA},2015-03-31`]))).status).toBe(200);

      const csv = born(["2024/099,AMINA,Hassan,2024-01-08,4,Blue,2015-03-31", "2024/100,Amina,hassan,2024-01-08,4,Blue,31/3/2015", "2024/101,Amina,Hassan,2024-01-08,4,Blue,"]);
      const { warnings, problems } = await preview(csv);

      expect(problems).toEqual([]);
      const twins = warnings.filter((w: { column: string }) => w.column === "date_of_birth");
      expect(twins).toEqual([
        { row: 2, column: "date_of_birth", message: expect.stringMatching(/2023\/041/) },
        { row: 3, column: "date_of_birth", message: expect.stringMatching(/2023\/041/) },
      ]);
      expect((await load(csv)).status).toBe(200);
      expect(await onRegister(school.id)).toHaveLength(4);
    });

    it("admits nobody twice when the button is pressed twice", async () => {
      const { school, load } = await setup();
      const csv = withGuardians(`${AMINA},Halima Hassan,0712345678`, `${BRIAN},Mary Otieno,0798765432`);

      const answers = await Promise.all([load(csv), load(csv)]);

      expect(answers.map(a => a.status).sort()).toEqual([200, 422]);
      expect(await onRegister(school.id)).toHaveLength(2);
      expect(await db.select().from(guardians)).toHaveLength(2);
    });
  });

  it("says to look again when a child in the file is being admitted at the counter", async () => {
    const { school, load } = await setup();
    let answer!: Promise<Response>;

    await db.transaction(async (tx) => {
      await tx.insert(students).values({
        schoolId: school.id,
        admissionNumber: "2023/041",
        givenName: "Amina",
        familyName: "Hassan",
        admittedOn: "2023-01-09",
        status: "active",
      });
      answer = Promise.resolve(load(sheet(BRIAN, AMINA)));
      // Until the import is waiting on the row above.
      await vi.waitFor(async () => {
        const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`);
        expect(rows).toHaveLength(1);
      }, { timeout: 5_000 });
    });

    expect((await answer).status).toBe(409);
    expect(await onRegister(school.id)).toHaveLength(1);
  });

  it("places nobody in last year's classes", async () => {
    const { school, preview } = await setup();
    const [lastYear] = await db.insert(academicYears).values({ schoolId: school.id, year: 2025 }).returning();
    await makeStream({ ...school, academicYear: lastYear }, 4, "Green");
    const { problems } = await preview(sheet("1,Amina,Hassan,2023-01-09,4,Green"));
    expect(problems).toEqual([{ row: 2, column: "stream", message: expect.stringMatching(/It has: Blue$/) }]);
  });

  it("needs a current year to place children in", async () => {
    const { school, preview } = await setup();
    await db.update(academicYears).set({ isCurrent: false }).where(eq(academicYears.schoolId, school.id));
    expect((await preview(sheet(AMINA))).problems).toEqual([{ row: 1, column: null, message: expect.stringMatching(/current year/) }]);
  });

  describe("guardians who may already be here", () => {
    async function withHalima() {
      const ctx = await setup();
      const [halima] = await db.insert(guardians)
        .values({ schoolId: ctx.school.id, name: "Halima Hassan", phone: "+254712345678", occupation: "Nurse" })
        .returning();
      return { ...ctx, halima };
    }

    it("links a new child to the guardian on file, and leaves that record alone", async () => {
      const { load, halima } = await withHalima();

      const res = await load(withGuardians(`${AMINA},HALIMA HASSAN,0712 345 678`));

      expect(await res.json()).toMatchObject({ guardians: { added: 0, alreadyHere: 1 }, warnings: [] });
      expect(await db.select().from(guardians)).toEqual([halima]);
      expect(await db.select().from(studentGuardians)).toMatchObject([{ guardianId: halima.id }]);
    });

    it("never merges two names on one number, and says so", async () => {
      const { load } = await withHalima();

      const res = await load(withGuardians(`${AMINA},Ali Hassan,0712345678`, `${BRIAN},Mary Otieno,0712345678`));

      const { warnings } = await res.json();
      expect(warnings).toEqual([
        { row: 2, column: "guardian_phone", message: expect.stringContaining("Halima Hassan") },
        { row: 3, column: "guardian_phone", message: expect.stringContaining("Halima Hassan, Ali Hassan") },
      ]);
      expect(await db.select().from(guardians)).toHaveLength(3);
    });

    it("knows a guardian by their second number too", async () => {
      const { load, halima } = await withHalima();
      await db.update(guardians).set({ altPhone: "+254798765432" }).where(eq(guardians.id, halima.id));

      const res = await load(withGuardians(`${AMINA},Halima Hassan,0798765432`));

      expect(await res.json()).toMatchObject({ guardians: { added: 0, alreadyHere: 1 } });
    });

    it("refuses one person as both guardians, though the two numbers differ", async () => {
      const { preview, halima } = await withHalima();
      await db.update(guardians).set({ altPhone: "+254798765432" }).where(eq(guardians.id, halima.id));

      const { problems } = await preview([
        `${GUARDIAN_HEADER},second_guardian_name,second_guardian_phone`,
        `${AMINA},Halima Hassan,0712345678,Halima Hassan,0798765432`,
      ].join("\n"));

      expect(problems).toEqual([{ row: 2, column: "second_guardian_name", message: expect.stringMatching(/same person/) }]);
    });

    it("adds a parent once when two sheets with their children are loaded together", async () => {
      const { school, load } = await setup();
      const waiting = async (loads: number) => vi.waitFor(async () => {
        const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`);
        expect(rows).toHaveLength(loads);
      }, { timeout: 5_000 });

      let first!: Promise<Response>;
      let second!: Promise<Response>;
      await db.transaction(async (tx) => {
        // Holds the first load up after it has looked for the parent.
        await tx.insert(students).values({
          schoolId: school.id,
          admissionNumber: "2023/041",
          givenName: "Amina",
          familyName: "Hassan",
          admittedOn: "2023-01-09",
          status: "active",
        });
        first = Promise.resolve(load(withGuardians(`${AMINA},Halima Hassan,0712345678`)));
        await waiting(1);
        second = Promise.resolve(load(withGuardians(`${BRIAN},Halima Hassan,0712345678`)));
        await Promise.race([second, waiting(2)]);
        tx.rollback();
      }).catch((err) => {
        if (!(err instanceof TransactionRollbackError))
          throw err;
      });

      expect([(await first).status, (await second).status]).toEqual([200, 200]);
      expect(await db.select().from(guardians)).toHaveLength(1);
      expect(await db.select().from(studentGuardians)).toHaveLength(2);
    });

    it("warns about a child with nobody to text", async () => {
      const { preview } = await setup();
      const { warnings } = await preview(withGuardians(`${AMINA},,`));
      expect(warnings).toEqual([{ row: 2, column: "guardian_name", message: expect.stringMatching(/no guardian/i) }]);
      // Once, not once a child, when the sheet has nowhere to say.
      expect((await preview(sheet(AMINA, BRIAN))).warnings)
        .toEqual([{ row: 1, column: null, message: expect.stringMatching(/no guardian columns/i) }]);
    });
  });

  it("is one school's: another's classes, children and guardians do not count", async () => {
    const alpha = await setup("alpha");
    const beta = await setup("beta");
    await makeStream(beta.school, 5, "Green");
    const csv = withGuardians(`${AMINA},Halima Hassan,0712345678`);
    expect((await beta.load(csv)).status).toBe(200);

    expect((await alpha.preview(sheet("1,Amina,Hassan,2023-01-09,5,Green"))).problems).toHaveLength(1);
    const res = await alpha.load(csv);

    expect(await res.json()).toMatchObject({ guardians: { added: 1, alreadyHere: 0 }, warnings: [] });
    expect(await onRegister(alpha.school.id)).toHaveLength(1);
    expect(await onRegister(beta.school.id)).toHaveLength(1);
  });

  it("is the office's to do", async () => {
    const { school, send } = await setup();
    const teacher = await signInAt(school.id, "teacher");
    expect((await send({ csv: sheet(AMINA) }, teacher)).status).toBe(403);
  });

  it("loads a whole school at once", async () => {
    const { school, load } = await setup();
    const rows = Array.from({ length: 1_200 }, (_, i) =>
      `N${i},Child,Number${i},2023-01-09,4,Blue,Parent ${i % 900},07${String(10_000_000 + (i % 900))}`);

    expect((await load(withGuardians(...rows))).status).toBe(200);

    expect(await onRegister(school.id)).toHaveLength(1_200);
    expect(await db.select().from(guardians)).toHaveLength(900);
    expect(await db.select().from(studentGuardians).where(and(eq(studentGuardians.schoolId, school.id), eq(studentGuardians.isPrimary, true)))).toHaveLength(1_200);
  });

  it("refuses more rows than one load allows", async () => {
    const { preview } = await setup();
    const rows = Array.from({ length: 3_001 }, (_, i) => `N${i},Child,Number,2023-01-09,4,Blue`);
    expect((await preview(sheet(...rows))).problems).toEqual([{ row: 1, column: null, message: expect.stringMatching(/3,000/) }]);
  });
});
