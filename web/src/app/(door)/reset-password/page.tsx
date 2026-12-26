"use client";

import { useMutation } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { type FormEvent, Suspense, useState } from "react";

import { DoorPage } from "@/components/door-page";
import { NewPassword, passwordProblem } from "@/components/new-password";
import { Button, ButtonLink, Notice, Problem, TextLink } from "@/components/ui";
import { Refusal } from "@/lib/api/answer";
import { resetPassword } from "@/lib/api/auth";
import { toFirstProblem } from "@/lib/first-problem";

export default function ResetPassword() {
  return (
    <DoorPage title="Choose a new password">
      <Suspense>
        <ResetForm />
      </Suspense>
    </DoorPage>
  );
}

function ResetForm() {
  const token = useSearchParams().get("token");
  const [password, setPassword] = useState("");
  const [checked, setChecked] = useState(false);
  const reset = useMutation({ mutationFn: () => resetPassword(token!, password) });

  if (!token || (reset.error instanceof Refusal && reset.error.code === "INVALID_TOKEN")) {
    return (
      <>
        <p>This link has been used already, or has run out.</p>
        <p><TextLink href="/forgot-password">Ask for a new one</TextLink></p>
      </>
    );
  }

  if (reset.isSuccess) {
    return (
      <>
        <Notice tone="done" role="status">Your password is changed, and every device that was signed in has been signed out.</Notice>
        <ButtonLink href="/sign-in">Sign in</ButtonLink>
      </>
    );
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setChecked(true);
    if (passwordProblem(password))
      toFirstProblem(event.currentTarget);
    else if (!reset.isPending)
      reset.mutate();
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <NewPassword value={password} onChange={setPassword} checked={checked} />
      <Problem error={reset.error} />
      <Button type="submit" busy={reset.isPending && "Changing it…"}>Change my password</Button>
    </form>
  );
}
