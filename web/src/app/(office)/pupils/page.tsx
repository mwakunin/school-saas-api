"use client";

import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { PageTitle, TD, TextLink, TH, Waiting } from "@/components/ui";
import { counted } from "@/lib/counted";
import { classOf } from "@/lib/pupil";
import { pupilsMatching } from "@/lib/queries";

export default function FindPupil() {
  return (
    <Suspense>
      <Found />
    </Suspense>
  );
}

function Found() {
  const q = (useSearchParams().get("q") ?? "").trim();
  const found = useQuery(pupilsMatching(q));

  if (q.length < 2) {
    return (
      <>
        <PageTitle>Find a pupil</PageTitle>
        <p>Type at least two letters of a name, or part of an admission number, in the box at the top.</p>
      </>
    );
  }

  if (!found.data) {
    return (
      <>
        <PageTitle>{`Pupils matching “${q}”`}</PageTitle>
        <Waiting query={found} />
      </>
    );
  }

  const { students, total } = found.data;

  return (
    <>
      <PageTitle>{total === 0 ? `No pupil matches “${q}”` : `${counted(total, "pupil matches", "pupils match")} “${q}”`}</PageTitle>
      {total === 0 && <p>Try one name on its own, or only the last digits of the admission number.</p>}
      {total > students.length && <p>{`These are the first ${students.length}. Type more of the name to narrow it down.`}</p>}
      {students.length > 0 && (
        <table className="w-full border-collapse">
          <caption className="sr-only">Pupils found</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>Pupil</th>
              <th scope="col" className={TH}>Admission number</th>
              <th scope="col" className={`${TH} hidden sm:table-cell`}>Class</th>
            </tr>
          </thead>
          <tbody>
            {students.map(student => (
              <tr key={student.id} className="hover:bg-wash">
                <th scope="row" className={`${TD} text-left font-normal`}>
                  <TextLink href={`/pupils/${student.id}`}>
                    {[student.givenName, student.middleNames, student.familyName].filter(Boolean).join(" ")}
                  </TextLink>
                  <span className="block text-base text-soft sm:hidden">{classOf(student)}</span>
                </th>
                <td className={TD}>{student.admissionNumber}</td>
                <td className={`${TD} hidden sm:table-cell`}>{classOf(student)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
