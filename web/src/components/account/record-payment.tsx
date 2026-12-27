"use client";

import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";

import type { Account } from "@/lib/account";
import { answer, NoAnswer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import type { paths } from "@/lib/api/schema";
import { receivedOn, today } from "@/lib/dates";
import { toFirstProblem } from "@/lib/first-problem";
import { centsTyped, kes, shillings } from "@/lib/money";
import { useOneAct } from "@/lib/one-act";
import { MONEY } from "@/lib/queries";

import { Button, Field, FIELD, Notice, Problem, TextField } from "../ui";

type Recorded = paths["/payments"]["post"]["requestBody"]["content"]["application/json"];
type Method = Recorded["method"];

const REFERENCE: Record<Method, { label: string; hint: string }> = {
  cash: { label: "Reference", hint: "Your receipt book's number, if you wrote one." },
  bank: { label: "Bank reference", hint: "From the deposit slip or the statement." },
  cheque: { label: "Cheque number", hint: "And the bank, if you have room." },
};

/**
 * Money over the counter. M-Pesa is not a choice here, because those payments
 * arrive by themselves and are matched on their own page.
 */
export function RecordPayment({ student, onDone, onCancel }: {
  student: Account["student"];
  onDone: (paymentId: string) => void;
  onCancel: () => void;
}) {
  const client = useQueryClient();
  const heading = useRef<HTMLHeadingElement>(null);

  const record = useOneAct({
    name: `payment for ${student.id}`,
    send: (key, body: Recorded) => answer(api.POST("/payments", { params: { header: { "idempotency-key": key } }, body })),
    onDone: async (payment) => {
      await client.invalidateQueries({ queryKey: MONEY });
      onDone(payment.id);
    },
  });

  // Empty, unless this form was closed before anybody knew what became of it.
  const { sent } = record;
  const [method, setMethod] = useState<Method>(sent?.method ?? "cash");
  const [amount, setAmount] = useState(sent ? shillings(sent.amountCents) : "");
  const [reference, setReference] = useState(sent?.reference ?? "");
  const [date, setDate] = useState(() => today(sent?.receivedAt ? new Date(sent.receivedAt) : undefined));
  const [checked, setChecked] = useState(false);

  useEffect(() => heading.current?.focus(), []);

  const cents = centsTyped(amount);
  const amountProblem = cents === null || cents === 0 ? "Type the amount in whole shillings, such as 12,000." : null;
  const dateProblem = !date || date > today() ? "Choose the day it was received, today or earlier." : null;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setChecked(true);
    if (amountProblem || dateProblem) {
      toFirstProblem(event.currentTarget);
      return;
    }
    record.press({
      studentId: student.id,
      method,
      amountCents: cents!,
      reference: reference.trim() || undefined,
      receivedAt: receivedOn(date),
    });
  };

  const cancel = () => {
    if (record.inDoubt)
      void client.invalidateQueries({ queryKey: MONEY });
    onCancel();
  };

  return (
    <form onSubmit={submit} noValidate className="max-w-xl space-y-4 border-2 border-carbon p-5">
      <h2 ref={heading} tabIndex={-1}>{`Record a payment for ${student.name}`}</h2>
      <fieldset disabled={record.inDoubt || record.isPending} className="space-y-4">
        <legend className="sr-only">Payment</legend>
        <TextField
          label="Amount in shillings"
          inputMode="numeric"
          autoComplete="off"
          value={amount}
          onChange={e => setAmount(e.target.value)}
          problem={checked ? amountProblem : null}
          className="text-xl font-semibold"
        />
        <Field label="How it was paid">
          {props => (
            <select {...props} className={FIELD} value={method} onChange={e => setMethod(e.target.value as Method)}>
              <option value="cash">Cash</option>
              <option value="bank">Bank deposit or transfer</option>
              <option value="cheque">Cheque</option>
            </select>
          )}
        </Field>
        <TextField
          label={REFERENCE[method].label}
          hint={REFERENCE[method].hint}
          autoComplete="off"
          maxLength={100}
          value={reference}
          onChange={e => setReference(e.target.value)}
        />
        <TextField
          label="Day it was received"
          type="date"
          max={today()}
          value={date}
          onChange={e => setDate(e.target.value)}
          problem={checked ? dateProblem : null}
        />
      </fieldset>

      {record.inDoubt && (
        <Notice tone="problem" role="alert">
          {`There was no answer, so this ${kes(cents ?? 0)} may or may not be recorded. Send it again: it will not be recorded twice.`}
        </Notice>
      )}
      {!(record.error instanceof NoAnswer) && <Problem error={record.error} />}

      <div className="flex flex-wrap gap-3">
        <Button type="submit" busy={record.isPending && "Recording…"}>
          {record.inDoubt ? "Send it again" : `Record ${cents ? kes(cents) : "payment"}`}
        </Button>
        <Button look="plain" onClick={cancel} disabled={record.isPending}>
          {record.inDoubt ? "Close and look at the account" : "Cancel"}
        </Button>
      </div>
    </form>
  );
}
