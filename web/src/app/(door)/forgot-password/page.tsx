"use client";

import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";

import { DoorPage } from "@/components/door-page";
import { Button, Notice, Problem, TextField, TextLink } from "@/components/ui";
import { askForReset } from "@/lib/api/auth";

export default function ForgotPassword() {
  const [email, setEmail] = useState("");
  const ask = useMutation({ mutationFn: () => askForReset(email.trim()) });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ask.isPending)
      ask.mutate();
  };

  return (
    <DoorPage title="Choose a new password">
      {ask.isSuccess
        ? (
            // The API does not say whether the address has an account, so neither does this.
            <Notice tone="done" role="status">
              {`If ${email.trim()} has an account, a link is on its way to it. It works once, for one hour. If it does not come, look in the spam folder.`}
            </Notice>
          )
        : (
            <form onSubmit={submit} className="space-y-4">
              <TextField
                label="Email"
                hint="We will send a link to it."
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={e => setEmail(e.target.value)}
              />
              <Problem error={ask.error} />
              <Button type="submit" busy={ask.isPending && "Sending…"}>Send the link</Button>
            </form>
          )}
      <p><TextLink href="/sign-in">Back to signing in</TextLink></p>
    </DoorPage>
  );
}
