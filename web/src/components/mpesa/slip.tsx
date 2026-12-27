"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { answer, NoAnswer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { atTime } from "@/lib/dates";
import { kes } from "@/lib/money";
import type { News, Suggestion, Transaction } from "@/lib/mpesa";
import { phone } from "@/lib/phone";
import { MONEY } from "@/lib/queries";
import { type Part, sharedEnding } from "@/lib/shared-digits";

import { type Picked, PupilPicker } from "../pupil-picker";
import { ReasonForm } from "../reason-form";
import { Balance, Button, Notice, Problem } from "../ui";

/**
 * One payment nobody has claimed: on the left what the parent sent, torn off
 * the pad; on the right who it might be for. The digits the two share are
 * marked, since that is what a bursar looks for with a finger on the paper.
 */
export function Slip({ transaction, onDone }: {
  transaction: Transaction;
  /** What happened to it, once it has left the queue. */
  onDone: (news: News) => void;
}) {
  const client = useQueryClient();
  const [other, setOther] = useState(false);
  const [settingAside, setSettingAside] = useState(false);
  const typed = transaction.accountReference ?? "";
  const refresh = () => client.invalidateQueries({ queryKey: MONEY });

  /**
   * It may have been done after all, or somebody else got there first. If so
   * this slip leaves the list, and takes what it was saying with it.
   */
  const recheck = async () => {
    await refresh();
    const lists = client.getQueriesData<{ transactions: Transaction[] }>({ queryKey: [...MONEY, "payments", "unmatched"], type: "active" });
    if (lists.length > 0 && !lists.some(([, list]) => list?.transactions.some(t => t.id === transaction.id))) {
      onDone({
        text: `This ${kes(transaction.amountCents)} is not waiting any more: it has been matched or set aside already. Look under Matched or Set aside.`,
        unexpected: true,
      });
    }
  };

  const match = useMutation({
    mutationFn: (pupil: Picked) => answer(api.POST("/mpesa/transactions/{id}/allocate", {
      params: { path: { id: transaction.id } },
      body: { studentId: pupil.id },
    })),
    onSuccess: async (_, pupil) => {
      onDone({ text: `${kes(transaction.amountCents)} is on ${pupil.name}'s account.`, pupilId: pupil.id });
      await refresh();
    },
    onError: recheck,
  });

  const setAside = useMutation({
    mutationFn: (reason: string) => answer(api.POST("/mpesa/transactions/{id}/reject", {
      params: { path: { id: transaction.id } },
      body: { reason },
    })),
    onSuccess: async () => {
      onDone({ text: `${kes(transaction.amountCents)} is set aside.` });
      await refresh();
    },
    onError: recheck,
  });

  const from = [transaction.payerName, phone(transaction.msisdn)].filter(Boolean).join(", ");

  return (
    <li className="grid border-b border-rule pb-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <div className="slip self-start space-y-1 py-4 pl-7 pr-5 md:border-r-2 md:border-dashed md:border-slip-edge">
        <p className="text-2xl font-bold">{kes(transaction.amountCents)}</p>
        <p className="text-base">For account</p>
        <p className="break-words text-2xl">
          {typed ? <Reference parts={sharedEnding(typed, best(typed, transaction.suggestions))[0]} /> : "(left blank)"}
        </p>
        <p>{`From ${from}`}</p>
        <p className="text-base">{`${transaction.transactionId}, ${atTime(transaction.transactedAt)}`}</p>
      </div>

      <div className="space-y-3 pt-4 md:pl-6 md:pt-2">
        {transaction.suggestions.length > 0
          ? (
              <ul className="divide-y divide-rule">
                {transaction.suggestions.map(pupil => (
                  <li key={pupil.studentId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
                    <div>
                      <p className="text-xl"><Reference parts={sharedEnding(typed, pupil.admissionNumber)[1]} /></p>
                      <p>
                        {`${pupil.name}, `}
                        {pupil.balanceCents > 0 && "owes "}
                        <Balance cents={pupil.balanceCents} />
                      </p>
                    </div>
                    <Button
                      onClick={() => match.mutate({ id: pupil.studentId, name: pupil.name, admissionNumber: pupil.admissionNumber })}
                      disabled={match.isPending}
                      busy={match.isPending && match.variables.id === pupil.studentId && "Matching…"}
                    >
                      {`Match to ${pupil.name.split(" ")[0]}`}
                    </Button>
                  </li>
                ))}
              </ul>
            )
          : (
              <p>
                {typed ? "No admission number here looks like that one. " : "They typed no account number. "}
                Ask the payer whose fees these are, then find the pupil.
              </p>
            )}

        {match.error instanceof NoAnswer
          ? (
              <Notice tone="problem" role="alert">
                There was no answer, so this payment may already be matched. You can press again: it cannot be matched twice.
              </Notice>
            )
          : <Problem error={match.error ?? null} />}

        {other
          ? <PupilPicker label="Find the pupil" action="Match to" busy={match.isPending} onPick={pupil => match.mutate(pupil)} />
          : settingAside
            ? (
                <ReasonForm
                  title="Set this payment aside"
                  explain="For money that is not school fees, or not yours. It leaves this list, and you can put it back."
                  label="Why, for the record"
                  action="Set it aside"
                  doing="Setting it aside…"
                  undo
                  pending={setAside.isPending}
                  error={setAside.error}
                  onSubmit={reason => setAside.mutate(reason)}
                  onCancel={() => setSettingAside(false)}
                />
              )
            : (
                <div className="flex flex-wrap gap-2">
                  <Button look="plain" onClick={() => setOther(true)}>
                    {transaction.suggestions.length > 0 ? "Someone else" : "Find the pupil"}
                  </Button>
                  <Button look="plain" onClick={() => setSettingAside(true)}>Set aside</Button>
                </div>
              )}
        {other && <Button look="plain" onClick={() => setOther(false)}>Close the search</Button>}
      </div>
    </li>
  );
}

/** The suggestion that shares most with what was typed, to mark the slip by. */
function best(typed: string, suggestions: Suggestion[]): string {
  const shared = (admissionNumber: string) =>
    sharedEnding(typed, admissionNumber)[0].filter(part => part.shared).reduce((n, part) => n + part.text.length, 0);
  return suggestions.map(s => s.admissionNumber).toSorted((a, b) => shared(b) - shared(a))[0] ?? "";
}

function Reference({ parts }: { parts: Part[] }) {
  return parts.map((part, index) => part.shared
    ? <mark key={index} className="border-b-4 border-carbon bg-transparent font-bold text-ink">{part.text}</mark>
    : <span key={index}>{part.text}</span>);
}
