"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";

import { NoAnswer } from "@/lib/api/answer";
import { toFirstProblem } from "@/lib/first-problem";

import { Button, Notice, Problem, TextField } from "./ui";

/** An action that needs its reason written down, opened in place under what it is about. */
export function ReasonForm({ title, explain, label, action, doing, undo, pending, error, onSubmit, onCancel }: {
  title: string;
  explain: string;
  label: string;
  action: string;
  doing: string;
  /** Takes something back, so the button looks like it. */
  undo?: boolean;
  pending: boolean;
  error: unknown;
  onSubmit: (reason: string) => void;
  onCancel: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [reason, setReason] = useState("");
  const [checked, setChecked] = useState(false);

  useEffect(() => heading.current?.focus(), []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setChecked(true);
    if (!reason.trim())
      toFirstProblem(event.currentTarget);
    else if (!pending)
      onSubmit(reason.trim());
  };

  return (
    <form onSubmit={submit} noValidate className="max-w-xl space-y-3 border-2 border-soft bg-white p-4">
      <h3 ref={heading} tabIndex={-1} className="font-bold">{title}</h3>
      <p>{explain}</p>
      <TextField
        label={label}
        autoComplete="off"
        maxLength={500}
        value={reason}
        onChange={e => setReason(e.target.value)}
        problem={checked && !reason.trim() ? "Write a few words, so the next person knows." : null}
      />
      {error instanceof NoAnswer
        ? (
            <Notice tone="problem" role="alert">
              There was no answer, so this may or may not be done. You can press again: it will not be done twice.
            </Notice>
          )
        : <Problem error={error} />}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" look={undo ? "undo" : "main"} busy={pending && doing}>{action}</Button>
        <Button look="plain" onClick={onCancel} disabled={pending}>Cancel</Button>
      </div>
    </form>
  );
}
