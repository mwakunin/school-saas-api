"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, Suspense, useState } from "react";

import { Button, Field, FIELD, Notice, PageTitle, Problem, TextField, Waiting } from "@/components/ui";
import { answer, NoAnswer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { counted } from "@/lib/counted";
import { toFirstProblem } from "@/lib/first-problem";
import { centsTyped, kes, shillings } from "@/lib/money";
import { useOneAct } from "@/lib/one-act";
import { phone } from "@/lib/phone";
import { classBalances } from "@/lib/queries";
import { dearCharacters, type ReminderRequest, type ReminderResult, SKIPPED, USUAL_WORDS } from "@/lib/reminders";

/** What was asked for, and who would get it. */
interface Looked {
  request: ReminderRequest;
  result: ReminderResult;
}

export default function Reminders() {
  return (
    <Suspense>
      <Compose />
    </Suspense>
  );
}

function Compose() {
  const router = useRouter();
  const classes = useQuery(classBalances);

  const send = useOneAct({
    name: "reminders",
    send: (key, { request }: Looked) => answer(api.POST("/sms/fee-reminders", {
      params: { header: { "idempotency-key": key } },
      body: { ...request, dryRun: false },
    })),
    onDone: sent => router.push(`/reminders/${sent.batchId}`),
  });

  // As this page starts out, unless it was left before anybody knew whether the texts had gone.
  const asked = send.sent?.request;
  const chosen = useSearchParams().get("class") ?? "";
  const [who, setWho] = useState(asked ? asked.gradeLevelId ? `grade:${asked.gradeLevelId}` : asked.streamId ?? "" : chosen);
  const [least, setLeast] = useState(asked?.minBalanceCents === undefined ? "100" : shillings(asked.minBalanceCents));
  const [words, setWords] = useState(asked?.message ?? USUAL_WORDS);
  const [checked, setChecked] = useState(false);

  const leastCents = centsTyped(least);
  const leastProblem = leastCents === null ? "Type whole shillings, such as 500." : null;
  const wordsProblem = words.trim().length < 10
    ? "Write at least ten letters."
    : words.length > 400 ? "Keep it under 400 letters." : null;

  const dear = dearCharacters(words);

  const preview = useMutation({
    mutationFn: async (request: ReminderRequest): Promise<Looked> => ({
      request,
      result: await answer(api.POST("/sms/fee-reminders", { body: { ...request, dryRun: true } })),
    }),
  });

  const looked = send.sent ?? preview.data;

  /** A preview says what would be sent, so changing anything means looking again. */
  const changing = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    preview.reset();
  };

  const look = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setChecked(true);
    if (leastProblem || wordsProblem) {
      toFirstProblem(event.currentTarget);
      return;
    }
    if (preview.isPending)
      return;
    const [kind, id] = who.split(":");
    preview.mutate({
      ...(kind === "grade" ? { gradeLevelId: id } : who ? { streamId: who } : {}),
      minBalanceCents: leastCents!,
      message: words.trim(),
    });
  };

  if (!classes.data) {
    return (
      <>
        <PageTitle>Fee reminders</PageTitle>
        <Waiting query={classes} />
      </>
    );
  }

  const grades = new Map(classes.data.classes.map(c => [c.gradeLevelId, c.gradeLevelName]));

  return (
    <>
      <div className="space-y-1">
        <PageTitle>Fee reminders</PageTitle>
        <p className="text-soft">One text for each pupil who owes, to the parent who is their main contact. You see it before anything is sent.</p>
      </div>

      <form onSubmit={look} noValidate className="max-w-xl">
        {/* While a send is in doubt, what it was must not change. */}
        <fieldset disabled={send.isPending || send.inDoubt} className="space-y-4">
          <legend className="sr-only">Reminder</legend>
          <Field label="Who to remind">
            {props => (
              <select {...props} className={FIELD} value={who} onChange={e => changing(setWho)(e.target.value)}>
                <option value="">The whole school</option>
                <optgroup label="A grade">
                  {[...grades].map(([id, name]) => <option key={id} value={`grade:${id}`}>{`All of ${name}`}</option>)}
                </optgroup>
                <optgroup label="A class">
                  {classes.data.classes.map(c => (
                    <option key={c.streamId} value={c.streamId}>{`${c.gradeLevelName} ${c.streamName}`}</option>
                  ))}
                </optgroup>
              </select>
            )}
          </Field>
          <TextField
            label="Only those who owe at least, in shillings"
            inputMode="numeric"
            autoComplete="off"
            value={least}
            onChange={e => changing(setLeast)(e.target.value)}
            problem={checked ? leastProblem : null}
          />
          <Field
            label="The text"
            hint="{name}, {amount}, {ref} and {school} are filled in for each family. {ref} is the admission number, which is what they type into M-Pesa."
            problem={checked ? wordsProblem : null}
          >
            {props => <textarea {...props} rows={4} className={FIELD} value={words} onChange={e => changing(setWords)(e.target.value)} />}
          </Field>
          {dear.length > 0 && (
            <Notice>
              {`Each text costs up to three times as much with ${dear.join(" ")} in it. Type plain quotes, dashes and letters instead.`}
            </Notice>
          )}
          <Problem error={preview.error} />
          {!looked && <Button type="submit" busy={preview.isPending && "Checking…"}>See who would get it</Button>}
        </fieldset>
      </form>

      {looked && <Preview looked={looked} send={send} />}
    </>
  );
}

function Preview({ looked, send }: {
  looked: Looked;
  send: { press: (looked: Looked) => void; isPending: boolean; error: unknown; inDoubt: boolean };
}) {
  const { result } = looked;
  const texts = counted(result.recipients, "text", "texts");

  return (
    <section aria-label="What would be sent" className="max-w-xl space-y-4 border-2 border-carbon p-5">
      <div role="status">
        <h2>{result.recipients === 0 ? "Nobody would get this" : `${texts}, about ${kes(result.estimatedCostCents)}`}</h2>
      </div>

      {result.sample.map(text => (
        <figure key={text.to + text.body} className="border-l-4 border-rule pl-4">
          <figcaption className="text-base text-soft">{`To ${phone(text.to)}`}</figcaption>
          <p>{text.body}</p>
        </figure>
      ))}

      <SkippedList skipped={result.skipped} />

      {send.inDoubt && (
        <Notice tone="problem" role="alert">
          There was no answer, so these may or may not be on their way. Send it again: nobody will get it twice.
        </Notice>
      )}
      {!(send.error instanceof NoAnswer) && <Problem error={send.error} />}

      {result.recipients > 0 && (
        <Button onClick={() => send.press(looked)} busy={send.isPending && "Sending…"}>
          {send.inDoubt ? "Send it again" : `Send ${texts}`}
        </Button>
      )}
    </section>
  );
}

function SkippedList({ skipped }: { skipped: ReminderResult["skipped"] }) {
  return SKIPPED.map(({ reason, said, fixable }) => {
    const numbers = skipped.filter(s => s.reason === reason).map(s => s.admissionNumber);
    if (numbers.length === 0)
      return null;
    const line = `${counted(numbers.length, "pupil", "pupils")} ${said}`;
    return fixable
      ? (
          <details key={reason}>
            <summary className="min-h-6 font-semibold text-owed">{line}</summary>
            <p>{numbers.join(", ")}</p>
          </details>
        )
      : <p key={reason} className="text-soft">{line}</p>;
  });
}
