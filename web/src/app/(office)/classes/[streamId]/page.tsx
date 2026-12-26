"use client";

import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useState } from "react";

import { Balance, ButtonLink, Field, FIELD, FIGURE, PageTitle, Stale, TD, TextLink, TH, Waiting } from "@/components/ui";
import { answer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { counted } from "@/lib/counted";
import { kes, shillings } from "@/lib/money";
import { classBalances, MONEY } from "@/lib/queries";

export default function ClassBalances() {
  const { streamId } = useParams<{ streamId: string }>();
  const [byName, setByName] = useState(false);
  const classes = useQuery(classBalances);
  const pupils = useQuery({
    queryKey: [...MONEY, "class", streamId],
    queryFn: () => answer(api.GET("/balances", { params: { query: { streamId, limit: 500 } } })),
  });

  const summary = classes.data?.classes.find(c => c.streamId === streamId);
  const name = summary ? `${summary.gradeLevelName} ${summary.streamName}` : "Class";

  if (!pupils.data) {
    return (
      <>
        <PageTitle>{name}</PageTitle>
        <Waiting query={pupils} />
      </>
    );
  }

  // The API lists by family name, and a sort keeps that order between equals.
  const rows = byName ? pupils.data.balances : pupils.data.balances.toSorted((a, b) => b.balanceCents - a.balanceCents);
  const owing = rows.filter(r => r.balanceCents > 0).length;

  return (
    <>
      <Stale query={pupils} />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <p><TextLink href="/">All classes</TextLink></p>
          <PageTitle>{name}</PageTitle>
          <p>
            {owing === 0
              ? `Nobody here owes anything, out of ${counted(rows.length, "pupil", "pupils")}.`
              : `${owing} of ${counted(rows.length, "pupil", "pupils")} ${owing === 1 ? "owes" : "owe"} ${kes(pupils.data.totalOutstandingCents)}.`}
          </p>
        </div>
        {owing > 0 && <ButtonLink look="plain" href={`/reminders?class=${streamId}`}>Text a reminder to this class</ButtonLink>}
      </div>

      {rows.length > 0 && (
        <>
          <div className="max-w-60">
            <Field label="Order">
              {props => (
                <select {...props} className={FIELD} value={byName ? "name" : "owed"} onChange={e => setByName(e.target.value === "name")}>
                  <option value="owed">Most owed first</option>
                  <option value="name">By family name</option>
                </select>
              )}
            </Field>
          </div>
          <table className="w-full border-collapse">
            <caption className="sr-only">{`What each pupil in ${name} owes`}</caption>
            <thead>
              <tr>
                <th scope="col" className={TH}>Pupil</th>
                <th scope="col" className={`${TH} hidden sm:table-cell`}>Admission number</th>
                <th scope="col" className={`${TH} ${FIGURE} hidden md:table-cell`}>Billed</th>
                <th scope="col" className={`${TH} ${FIGURE} hidden md:table-cell`}>Paid</th>
                <th scope="col" className={`${TH} ${FIGURE}`}>Balance</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.studentId} className="hover:bg-wash">
                  <th scope="row" className={`${TD} text-left font-normal`}>
                    <TextLink href={`/pupils/${row.studentId}`}>{row.name}</TextLink>
                    <span className="block text-base text-soft sm:hidden">{row.admissionNumber}</span>
                  </th>
                  <td className={`${TD} hidden sm:table-cell`}>{row.admissionNumber}</td>
                  <td className={`${TD} ${FIGURE} hidden md:table-cell`}>{shillings(row.billedCents)}</td>
                  <td className={`${TD} ${FIGURE} hidden md:table-cell`}>{shillings(row.paidCents)}</td>
                  <td className={`${TD} text-right`}><Balance cents={row.balanceCents} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
