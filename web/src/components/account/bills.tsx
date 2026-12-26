import { type Bill, termName } from "@/lib/account";
import { onDay, today } from "@/lib/dates";
import { shillings } from "@/lib/money";

import { FIGURE, TD, TH } from "../ui";

/** One row per term, with the lines the total is made of under it. */
export function Bills({ invoices }: { invoices: Bill[] }) {
  return (
    <section className="space-y-2">
      <h2>Bills</h2>
      {invoices.length === 0
        ? <p>No bill has been raised for this pupil yet.</p>
        : (
            <table className="w-full border-collapse">
              <caption className="sr-only">Bills by term, in shillings</caption>
              <thead>
                <tr>
                  <th scope="col" className={TH}>Term</th>
                  <th scope="col" className={`${TH} ${FIGURE} hidden sm:table-cell`}>Total</th>
                  <th scope="col" className={`${TH} ${FIGURE} hidden sm:table-cell`}>Paid</th>
                  <th scope="col" className={`${TH} text-right`}>Left to pay (KES)</th>
                </tr>
              </thead>
              <tbody>
                {invoices.map(bill => (
                  <tr key={bill.id} className={bill.voidedAt ? "text-soft" : ""}>
                    <th scope="row" className={`${TD} text-left font-normal`}>
                      <details>
                        <summary className="min-h-6 font-semibold">{termName(bill)}</summary>
                        <ul className="mt-1 max-w-sm">
                          {bill.lines.map(line => (
                            <li key={line.id} className="flex justify-between gap-4">
                              <span>{line.description}</span>
                              <span>{shillings(line.amountCents)}</span>
                            </li>
                          ))}
                        </ul>
                      </details>
                      <Due bill={bill} />
                    </th>
                    <td className={`${TD} ${FIGURE} hidden sm:table-cell`}>{shillings(bill.totalCents)}</td>
                    <td className={`${TD} ${FIGURE} hidden sm:table-cell`}>{shillings(bill.paidCents)}</td>
                    <td className={`${TD} ${FIGURE} ${bill.outstandingCents > 0 ? "font-semibold text-owed" : "text-soft"}`}>
                      {shillings(bill.outstandingCents)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
    </section>
  );
}

function Due({ bill }: { bill: Bill }) {
  if (bill.voidedAt)
    return <span className="text-base">{`Cancelled on ${onDay(bill.voidedAt)}`}</span>;
  if (!bill.dueOn || bill.outstandingCents <= 0)
    return null;
  const late = bill.dueOn < today();
  return (
    <span className={`text-base ${late ? "font-semibold text-owed" : "text-soft"}`}>
      {`${late ? "Was due" : "Due"} on ${onDay(bill.dueOn)}`}
    </span>
  );
}
