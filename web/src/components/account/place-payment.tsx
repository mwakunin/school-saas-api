"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { type Bill, type Payment, termName } from "@/lib/account";
import { answer, NoAnswer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { centsTyped, kes, shillings } from "@/lib/money";
import { MONEY } from "@/lib/queries";
import { oldestFirst } from "@/lib/split";

import { Button, Notice, Problem, TextField } from "../ui";

/**
 * Which terms a payment settles. It opens with the oldest bills filled in, and
 * the bursar decides: a parent paying next term early is ordinary.
 */
export function PlacePayment({ payment, bills, onDone }: { payment: Payment; bills: Bill[]; onDone: () => void }) {
  const client = useQueryClient();
  const heading = useRef<HTMLHeadingElement>(null);
  const [typed, setTyped] = useState<Record<string, string>>(() => Object.fromEntries(
    [...oldestFirst(payment.unallocatedCents, bills)].map(([id, cents]) => [id, shillings(cents)]),
  ));

  useEffect(() => heading.current?.focus(), []);

  const parts = bills.map((bill) => {
    const text = typed[bill.id]?.trim() ?? "";
    const cents = text === "" ? 0 : centsTyped(text);
    return {
      bill,
      cents,
      problem: cents === null
        ? "Type whole shillings, such as 12,000."
        : cents > bill.outstandingCents ? `Only ${kes(bill.outstandingCents)} is left on this bill.` : null,
    };
  });
  const sum = parts.reduce((total, part) => total + (part.cents ?? 0), 0);
  const over = sum > payment.unallocatedCents;
  const ready = sum > 0 && !over && parts.every(part => !part.problem);

  const place = useMutation({
    mutationFn: () => answer(api.POST("/payments/{id}/allocations", {
      params: { path: { id: payment.id } },
      body: {
        allocations: parts.filter(part => part.cents).map(part => ({ invoiceId: part.bill.id, amountCents: part.cents! })),
      },
    })),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: MONEY });
      onDone();
    },
    // It may have been saved, and saving it again would put twice as much there.
    onError: error => error instanceof NoAnswer && client.invalidateQueries({ queryKey: MONEY }),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready && !place.isPending)
      place.mutate();
  };

  return (
    <form onSubmit={submit} noValidate className="max-w-xl space-y-4 border-2 border-carbon bg-white p-4">
      <h3 ref={heading} tabIndex={-1} className="font-bold">{`Which term is this ${kes(payment.unallocatedCents)} for?`}</h3>
      {parts.map(({ bill, problem }) => (
        <TextField
          key={bill.id}
          label={termName(bill)}
          hint={`${kes(bill.outstandingCents)} left to pay`}
          inputMode="numeric"
          autoComplete="off"
          value={typed[bill.id] ?? ""}
          onChange={e => setTyped({ ...typed, [bill.id]: e.target.value })}
          problem={problem}
        />
      ))}
      <p role="status" className={over ? "font-semibold text-owed" : ""}>
        {over
          ? `That is ${kes(sum - payment.unallocatedCents)} more than there is.`
          : sum < payment.unallocatedCents
            ? `${kes(payment.unallocatedCents - sum)} would stay as a credit.`
            : "All of it is placed."}
      </p>
      {place.error instanceof NoAnswer
        ? (
            <Notice tone="problem" role="alert">
              There was no answer, so this may or may not be saved. Look at the payment above: once it shows the term, it is.
            </Notice>
          )
        : <Problem error={place.error} />}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={!ready} busy={place.isPending && "Saving…"}>Put it to these terms</Button>
        <Button look="plain" onClick={onDone} disabled={place.isPending}>Leave it as a credit</Button>
      </div>
    </form>
  );
}
