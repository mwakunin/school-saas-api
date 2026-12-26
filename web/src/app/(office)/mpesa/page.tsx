"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";

import { Slip } from "@/components/mpesa/slip";
import { Button, FIGURE, Notice, PageTitle, Problem, Stale, TD, TextField, TextLink, TH, Waiting } from "@/components/ui";
import { answer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { counted } from "@/lib/counted";
import { atTime } from "@/lib/dates";
import { kes, shillings } from "@/lib/money";
import type { News, Transaction } from "@/lib/mpesa";
import { phone } from "@/lib/phone";
import { MONEY, paymentsIn } from "@/lib/queries";

const VIEWS = [
  { show: "waiting", status: "unmatched", label: "Waiting" },
  { show: "aside", status: "rejected", label: "Set aside" },
  { show: "matched", status: "allocated", label: "Matched" },
] as const;
type View = (typeof VIEWS)[number];

const PAGE = 50;
/** The most the API gives at once. */
const MOST = 200;

export default function Mpesa() {
  return (
    <Suspense>
      <Queue />
    </Suspense>
  );
}

function Queue() {
  const wanted = useSearchParams().get("show");
  const view = VIEWS.find(v => v.show === wanted) ?? VIEWS[0];
  // A new view starts from its own first page, with nothing typed.
  return <Transactions key={view.show} view={view} />;
}

function Transactions({ view }: { view: View }) {
  const client = useQueryClient();
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [news, setNews] = useState<News | null>(null);
  const newsLine = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const pause = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(pause);
  }, [text]);

  // The button that was pressed has gone with its slip, so the keyboard goes to what became of it.
  useEffect(() => newsLine.current?.focus(), [news]);

  const list = useQuery({ ...paymentsIn(view.status, q, limit), placeholderData: keepPreviousData });

  const tryAll = useMutation({
    mutationFn: async () => {
      let matched = 0;
      let after: string | undefined;
      do {
        const pass = await answer(api.POST("/mpesa/transactions/match", { body: { after } }));
        matched += pass.allocated;
        after = pass.remaining > 0 ? pass.nextCursor ?? undefined : undefined;
      } while (after);
      return matched;
    },
    onSuccess: matched => setNews({
      text: matched === 0
        ? "None of them has a pupil's admission number, so they need you."
        : `${counted(matched, "payment was", "payments were")} matched by admission number.`,
    }),
    onSettled: () => client.invalidateQueries({ queryKey: MONEY }),
  });

  const data = list.data;
  const waiting = data?.unmatchedCount ?? 0;

  return (
    <>
      <div className="space-y-1">
        <PageTitle tab="M-Pesa payments">
          {!data
            ? "M-Pesa payments"
            : waiting === 0
              ? "Every M-Pesa payment has a pupil"
              : `${counted(waiting, "M-Pesa payment", "M-Pesa payments")} waiting for a pupil, ${kes(data.unmatchedCents)}`}
        </PageTitle>
        <p className="text-soft">
          A payment with a right admission number goes to its pupil by itself. The rest wait here for you to say whose they are.
        </p>
      </div>

      <div className="flex flex-wrap items-end justify-between gap-4">
        <nav aria-label="Which payments">
          <ul className="flex">
            {VIEWS.map(v => (
              <li key={v.show} className="-ml-px first:ml-0">
                <Link
                  href={v.show === "waiting" ? "/mpesa" : `/mpesa?show=${v.show}`}
                  aria-current={v === view ? "page" : undefined}
                  className={`flex min-h-11 items-center border border-carbon px-4 font-semibold ${v === view ? "bg-carbon text-white" : "text-carbon hover:bg-wash"}`}
                >
                  {v.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-80 max-w-full">
            <TextField
              label="Search these payments"
              type="search"
              autoComplete="off"
              placeholder="Payer, phone, receipt or account"
              value={text}
              onChange={e => setText(e.target.value)}
            />
          </div>
          {view.show === "waiting" && waiting > 0 && (
            <Button look="plain" onClick={() => tryAll.mutate()} busy={tryAll.isPending && "Trying…"}>Try matching again</Button>
          )}
        </div>
      </div>

      <div ref={newsLine} tabIndex={-1} role="status">
        {news && (
          <Notice tone={news.unexpected ? "problem" : "done"}>
            {news.text}
            {news.pupilId && (
              <>
                {" "}
                <TextLink href={`/pupils/${news.pupilId}`}>Open the account</TextLink>
              </>
            )}
          </Notice>
        )}
      </div>
      <Problem error={tryAll.error} />
      <Stale query={list} />

      {!data
        ? <Waiting query={list} />
        : data.transactions.length === 0
          ? <p>{q ? `None of these matches “${q}”.` : EMPTY[view.show]}</p>
          : view.show === "waiting"
            ? (
                <ul className="space-y-6">
                  {data.transactions.map(t => <Slip key={t.id} transaction={t} onDone={setNews} />)}
                </ul>
              )
            : <Settled view={view} rows={data.transactions} onDone={setNews} />}

      {data && data.total > data.transactions.length && (
        <p className="flex flex-wrap items-center gap-3">
          {`Showing ${data.transactions.length} of ${data.total}.`}
          {limit < MOST
            ? <Button look="plain" onClick={() => setLimit(Math.min(limit * 2, MOST))} busy={list.isFetching && "Loading…"}>Show more</Button>
            : "Search to find the others."}
        </p>
      )}
    </>
  );
}

const EMPTY: Record<View["show"], string> = {
  waiting: "Nothing is waiting. New payments show up here by themselves.",
  aside: "Nothing has been set aside.",
  matched: "No payment has been matched yet.",
};

/** Payments already dealt with, and the way back for one set aside by mistake. */
function Settled({ view, rows, onDone }: {
  view: View;
  rows: Transaction[];
  onDone: (news: News) => void;
}) {
  const client = useQueryClient();
  const putBack = useMutation({
    mutationFn: (row: Transaction) => answer(api.POST("/mpesa/transactions/{id}/requeue", { params: { path: { id: row.id } } })),
    onSuccess: (_, row) => onDone({ text: `${kes(row.amountCents)} is back with the payments that are waiting.` }),
    onSettled: () => client.invalidateQueries({ queryKey: MONEY }),
  });

  return (
    <>
      <Problem error={putBack.error} />
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <caption className="sr-only">{view.show === "aside" ? "Payments set aside" : "Payments matched"}</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>Payment</th>
              <th scope="col" className={`${TH} hidden md:table-cell`}>From</th>
              <th scope="col" className={`${TH} hidden md:table-cell`}>Account typed</th>
              <th scope="col" className={`${TH} ${FIGURE}`}>KES</th>
              <th scope="col" className={TH}>{view.show === "aside" ? "Why" : "Pupil"}</th>
              {view.show === "aside" && <th scope="col" className={TH}><span className="sr-only">Put back</span></th>}
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.id}>
                <th scope="row" className={`${TD} text-left font-normal`}>
                  {row.transactionId}
                  <span className="block text-base text-soft">{atTime(row.transactedAt)}</span>
                  {/* On a phone the next two columns are said here instead. */}
                  <span className="block text-base md:hidden">{row.payerName}</span>
                  {row.accountReference && <span className="block text-base md:hidden">{`For ${row.accountReference}`}</span>}
                </th>
                <td className={`${TD} hidden md:table-cell`}>
                  {row.payerName}
                  <span className="block text-base text-soft">{phone(row.msisdn)}</span>
                </td>
                <td className={`${TD} hidden md:table-cell`}>{row.accountReference}</td>
                <td className={`${TD} ${FIGURE}`}>{shillings(row.amountCents)}</td>
                {view.show === "aside"
                  ? (
                      <>
                        <td className={TD}>{row.statusReason}</td>
                        <td className={`${TD} text-right`}>
                          <Button
                            look="plain"
                            onClick={() => putBack.mutate(row)}
                            disabled={putBack.isPending}
                            busy={putBack.isPending && putBack.variables.id === row.id && "Putting back…"}
                          >
                            Put back
                          </Button>
                        </td>
                      </>
                    )
                  : (
                      <td className={TD}>
                        {row.matchedTo && (
                          <>
                            <TextLink href={`/pupils/${row.matchedTo.studentId}`}>{row.matchedTo.name}</TextLink>
                            <span className="block text-base text-soft">{row.matchedTo.admissionNumber}</span>
                          </>
                        )}
                      </td>
                    )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
