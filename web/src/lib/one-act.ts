import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { NoAnswer } from "./api/answer";

/** Where acts that are not settled yet are kept, for as long as this person is signed in here. */
export const UNSETTLED = ["unsettled"] as const;

interface Act<Body> {
  key: string;
  body: Body;
}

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
 *
 * Closing the form does not end it either. What was sent is kept under `name`
 * until it is settled, and the next form of that name opens with it.
 */
export function useOneAct<Body extends object, Result>({ name, send, onDone }: {
  /** What this act is, and whom it is for: another form of this name is the same act. */
  name: string;
  send: (key: string, body: Body) => Promise<Result>;
  onDone: (result: Result) => unknown;
}) {
  const client = useQueryClient();
  const place = [...UNSETTLED, name];
  const [kept] = useState(() => client.getQueryData<Act<Body>>(place));
  const [key] = useState(() => kept?.key ?? crypto.randomUUID());
  const [sent, setSent] = useState<Body | null>(kept?.body ?? null);
  const settle = () => client.removeQueries({ queryKey: place, exact: true });

  const act = useMutation({
    mutationFn: (body: Body) => send(key, body),
    // Kept from the start, since the page can be left before the answer comes.
    onMutate: (body) => {
      client.setQueryData<Act<Body>>(place, { key, body });
    },
    onSuccess: (result) => {
      settle();
      return onDone(result);
    },
    onError: (error, body) => {
      if (error instanceof NoAnswer)
        setSent(body);
      else if (!sent)
        settle();
    },
  });

  const unsettled = sent !== null || act.isPending;
  useEffect(() => {
    if (!unsettled)
      return;
    // Loading the page afresh forgets what was sent.
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [unsettled]);

  return {
    press: (body: Body) => {
      if (!act.isPending && !act.isSuccess)
        act.mutate(sent ?? body);
    },
    isPending: act.isPending,
    error: act.error,
    /** What was sent and may have been done, for the form to show. */
    sent,
    inDoubt: sent !== null,
  };
}
