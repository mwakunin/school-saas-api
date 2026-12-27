"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { type Bill, METHOD, type Payment, termName } from "@/lib/account";
import { answer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { onDay } from "@/lib/dates";
import { kes } from "@/lib/money";
import { MONEY } from "@/lib/queries";

import { ReasonForm } from "../reason-form";
import { Button } from "../ui";
import { PlacePayment } from "./place-payment";

type Open = { what: "place" | "reverse"; id: string } | { what: "remove"; id: string; allocationId: string };

/** Each payment, where its money went, and the ways to put a mistake right. */
export function Payments({ payments, invoices, placing, onPlaced }: {
  payments: Payment[];
  invoices: Bill[];
  /** A payment to open for placing without being asked: the one just recorded. */
  placing: string | null;
  onPlaced: () => void;
}) {
  const client = useQueryClient();
  const [chosen, setChosen] = useState<Open | null>(null);
  const open: Open | null = chosen ?? (placing ? { what: "place", id: placing } : null);
  const owed = invoices.filter(bill => bill.outstandingCents > 0);
  /** It may be done after all, by this press or by somebody else. If so its form goes, and the payment says so. */
  const recheck = () => client.invalidateQueries({ queryKey: MONEY });

  const close = () => {
    setChosen(null);
    onPlaced();
  };
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: MONEY });
    close();
  };

  const reverse = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      answer(api.POST("/payments/{id}/reverse", { params: { path: { id } }, body: { reason } })),
    onSuccess: refresh,
    onError: recheck,
  });
  const remove = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      answer(api.POST("/allocations/{id}/reverse", { params: { path: { id } }, body: { reason } })),
    onSuccess: refresh,
    onError: recheck,
  });

  return (
    <section className="space-y-2">
      <h2>Payments</h2>
      {payments.length === 0 && <p>Nothing has been paid yet.</p>}
      <ul>
        {payments.map((payment) => {
          const here = open?.id === payment.id ? open : null;
          const free = payment.unallocatedCents;
          // A payment goes to a bill once, so to put more there its part comes off first.
          const hasPart = (bill: Bill) => payment.allocations.some(part => part.invoiceId === bill.id);
          const partly = owed.filter(hasPart);
          const untouched = owed.filter(bill => !hasPart(bill));
          return (
            <li key={payment.id} className="space-y-3 border-b border-rule py-4 first:border-t">
              <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
                <div>
                  <p>
                    <strong className={payment.reversedAt ? "font-semibold text-soft line-through" : "text-lg"}>{kes(payment.amountCents)}</strong>
                    {` by ${METHOD[payment.method].replace(/^[BC]/, letter => letter.toLowerCase())} on ${onDay(payment.receivedAt)}`}
                    {payment.reference && <span className="text-soft">{`, ref ${payment.reference}`}</span>}
                  </p>
                  {payment.reversedAt && (
                    <p className="font-semibold text-owed">{`Reversed on ${onDay(payment.reversedAt)}: ${payment.reversalReason}`}</p>
                  )}
                  {payment.allocations.map(part => (
                    <p key={part.id}>
                      {`${kes(part.amountCents)} went to ${termName(part)} `}
                      <button
                        type="button"
                        className="min-h-6 font-semibold text-carbon underline underline-offset-2"
                        onClick={() => {
                          remove.reset();
                          setChosen({ what: "remove", id: payment.id, allocationId: part.id });
                        }}
                      >
                        Take it off
                        <span className="sr-only">{` ${termName(part)}`}</span>
                      </button>
                    </p>
                  ))}
                  {free > 0 && <p className="text-settled">{`${kes(free)} is a credit, not put to a term`}</p>}
                  {free > 0 && partly.length > 0 && (
                    <p className="text-soft">{`To put more to ${partly.map(termName).join(" or ")}, take it off there first.`}</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  {free > 0 && untouched.length > 0 && (
                    <Button look="plain" onClick={() => setChosen({ what: "place", id: payment.id })}>Put it to a term</Button>
                  )}
                  <a
                    href={`/api/payments/${payment.id}/receipt`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-11 items-center rounded border border-carbon px-4 font-semibold text-carbon hover:bg-wash"
                  >
                    Receipt
                    <span className="sr-only">{` for ${kes(payment.amountCents)}, opens in a new tab`}</span>
                  </a>
                  {!payment.reversedAt && (
                    <Button
                      look="undo"
                      onClick={() => {
                        reverse.reset();
                        setChosen({ what: "reverse", id: payment.id });
                      }}
                    >
                      Reverse
                    </Button>
                  )}
                </div>
              </div>

              {here?.what === "place" && free > 0 && untouched.length > 0 && (
                <PlacePayment payment={payment} bills={untouched} onDone={close} />
              )}
              {here?.what === "reverse" && !payment.reversedAt && (
                <ReasonForm
                  title={`Reverse this ${kes(payment.amountCents)}`}
                  explain={payment.method === "mpesa"
                    ? "It comes off this pupil's account and goes back to the M-Pesa page, to be matched again. The record of it stays."
                    : "It comes off this pupil's account. The record of it stays, with your reason."}
                  label="Why, for the record"
                  action="Reverse the payment"
                  doing="Reversing…"
                  undo
                  pending={reverse.isPending}
                  error={reverse.error}
                  onSubmit={reason => reverse.mutate({ id: payment.id, reason })}
                  onCancel={close}
                />
              )}
              {here?.what === "remove" && payment.allocations.some(part => part.id === here.allocationId) && (
                <ReasonForm
                  title="Take this off the term"
                  explain="The payment stands, and this part of it becomes a credit you can put to another term."
                  label="Why, for the record"
                  action="Take it off"
                  doing="Taking it off…"
                  undo
                  pending={remove.isPending}
                  error={remove.error}
                  onSubmit={reason => remove.mutate({ id: here.allocationId, reason })}
                  onCancel={close}
                />
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
