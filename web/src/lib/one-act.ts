import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { NoAnswer } from "./api/answer";

/**
 * A write that must not happen twice, for a form that closes once it has.
 *
 * The API cannot tell a second payment from the same one sent again, so each
 * open form has one key (`Idempotency-Key`) and every press of its button uses
 * it. A refusal gives the key back, so the form can be corrected and pressed
 * again under it.
 *
 * No answer is different: it may have been done. From then on the form is in
 * doubt, and all it can do is send exactly what it sent before, which gets the
 * first answer if there was one. A refusal does not end the doubt, because
 * being signed out or slowed down says nothing about the first press.
 */
export function useOneAct<Body extends object, Result>({ send, onDone }: {
  send: (key: string, body: Body) => Promise<Result>;
  onDone: (result: Result) => unknown;
}) {
  const [key] = useState(() => crypto.randomUUID());
  const [sent, setSent] = useState<Body | null>(null);

  const act = useMutation({
    mutationFn: (body: Body) => send(key, body),
    onSuccess: onDone,
    onError: (error, body) => {
      if (error instanceof NoAnswer)
        setSent(body);
    },
  });

  return {
    press: (body: Body) => {
      if (!act.isPending && !act.isSuccess)
        act.mutate(sent ?? body);
    },
    isPending: act.isPending,
    error: act.error,
    inDoubt: sent !== null,
  };
}
