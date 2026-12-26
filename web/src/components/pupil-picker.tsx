"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { classOf } from "@/lib/pupil";
import { pupilsMatching } from "@/lib/queries";

import { Problem, TextField } from "./ui";

export interface Picked {
  id: string;
  name: string;
  admissionNumber: string;
}

/** Finds a pupil by typing, and hands back the one pressed. */
export function PupilPicker({ label, action, busy, onPick }: {
  label: string;
  /** What pressing one does, such as "Match to". The name follows it. */
  action: string;
  busy: boolean;
  onPick: (pupil: Picked) => void;
}) {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState("");

  useEffect(() => {
    const pause = setTimeout(() => setAsked(text.trim()), 250);
    return () => clearTimeout(pause);
  }, [text]);

  const found = useQuery({ ...pupilsMatching(asked), placeholderData: keepPreviousData });
  const students = asked.length >= 2 ? found.data?.students : undefined;

  return (
    <div className="space-y-2">
      <TextField
        label={label}
        hint="A name, or part of an admission number"
        type="search"
        autoComplete="off"
        value={text}
        onChange={e => setText(e.target.value)}
      />
      <Problem error={asked.length >= 2 ? found.error : null} />
      <p role="status" className="sr-only">
        {students && (students.length === 0 ? "No pupil found" : `${students.length} found`)}
      </p>
      {students?.length === 0 && <p>{`No pupil matches “${asked}”.`}</p>}
      {students && students.length > 0 && (
        <ul className="divide-y divide-rule border border-rule bg-white">
          {students.slice(0, 8).map((student) => {
            const name = `${student.givenName} ${student.familyName}`;
            return (
              <li key={student.id}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onPick({ id: student.id, name, admissionNumber: student.admissionNumber })}
                  className="flex min-h-11 w-full flex-wrap items-baseline justify-between gap-x-4 px-3 py-2 text-left hover:bg-wash disabled:opacity-60"
                >
                  <span>
                    <span className="sr-only">{`${action} `}</span>
                    <span className="font-semibold text-carbon underline underline-offset-2">{name}</span>
                    {` ${student.admissionNumber}`}
                  </span>
                  <span className="text-soft">{classOf(student)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
