"use client";

import { useQuery } from "@tanstack/react-query";

import { ButtonLink, FIGURE, PageTitle, Stale, TD, TextLink, TH, Waiting } from "@/components/ui";
import { counted } from "@/lib/counted";
import { kes, shillings } from "@/lib/money";
import { classBalances, queueSize } from "@/lib/queries";

export default function Balances() {
  const balances = useQuery(classBalances);
  const queue = useQuery(queueSize);

  if (!balances.data) {
    return (
      <>
        <PageTitle>Balances</PageTitle>
        <Waiting query={balances} />
      </>
    );
  }

  const { classes, totalOutstandingCents, totalOwingCount, year } = balances.data;

  return (
    <>
      <Stale query={balances} />
      <div className="space-y-1">
        <PageTitle tab="Balances">
          {totalOwingCount === 0
            ? "Nobody owes the school anything"
            : `${counted(totalOwingCount, "pupil owes", "pupils owe")} ${kes(totalOutstandingCents)}`}
        </PageTitle>
        {year && (
          <p className="max-w-prose text-soft">
            {`Everything billed so far less everything paid, for the ${year} classes. A family that has paid ahead does not make another family's debt smaller.`}
          </p>
        )}
      </div>

      {Boolean(queue.data?.unmatchedCount) && (
        <div className="slip flex flex-wrap items-center justify-between gap-3 py-3 pl-6 pr-4">
          <p>
            <strong>{counted(queue.data!.unmatchedCount, "M-Pesa payment", "M-Pesa payments")}</strong>
            {`, ${kes(queue.data!.unmatchedCents)} in all, ${queue.data!.unmatchedCount === 1 ? "is" : "are"} not on any pupil's account yet.`}
          </p>
          <ButtonLink href="/mpesa">Match them</ButtonLink>
        </div>
      )}

      {classes.length === 0
        ? (
            <p>
              {"There are no classes this year yet. Once there are, "}
              <TextLink href="/import">add your pupils</TextLink>
              .
            </p>
          )
        : (
            <table className="w-full border-collapse">
              <caption className="sr-only">What each class owes, in shillings</caption>
              <thead>
                <tr>
                  <th scope="col" className={TH}>Class</th>
                  <th scope="col" className={`${TH} ${FIGURE} hidden sm:table-cell`}>Pupils</th>
                  <th scope="col" className={`${TH} ${FIGURE} hidden md:table-cell`}>Billed</th>
                  <th scope="col" className={`${TH} ${FIGURE} hidden md:table-cell`}>Paid</th>
                  <th scope="col" className={`${TH} ${FIGURE} hidden md:table-cell`}>Paid ahead</th>
                  <th scope="col" className={`${TH} ${FIGURE}`}>Owed (KES)</th>
                  <th scope="col" className={`${TH} text-right`}>Pupils who owe</th>
                </tr>
              </thead>
              <tbody>
                {classes.map(row => (
                  <tr key={row.streamId} className="hover:bg-wash">
                    <th scope="row" className={`${TD} text-left font-normal`}>
                      <TextLink href={`/classes/${row.streamId}`} className="inline-flex min-h-6 items-center">
                        {`${row.gradeLevelName} ${row.streamName}`}
                      </TextLink>
                    </th>
                    <td className={`${TD} ${FIGURE} hidden sm:table-cell`}>{row.studentCount}</td>
                    <td className={`${TD} ${FIGURE} hidden md:table-cell`}>{shillings(row.billedCents)}</td>
                    <td className={`${TD} ${FIGURE} hidden md:table-cell`}>{shillings(row.paidCents)}</td>
                    <td className={`${TD} ${FIGURE} hidden md:table-cell`}>{shillings(row.outstandingCents - row.netCents)}</td>
                    <td className={`${TD} ${FIGURE} ${row.outstandingCents > 0 ? "font-semibold text-owed" : "text-soft"}`}>
                      {shillings(row.outstandingCents)}
                    </td>
                    <td className={`${TD} ${FIGURE}`}>{row.owingCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
    </>
  );
}
