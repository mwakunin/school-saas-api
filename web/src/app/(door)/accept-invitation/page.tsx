"use client";

import { useMutation } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { type FormEvent, Suspense, useState } from "react";

import { DoorPage } from "@/components/door-page";
import { NewPassword, passwordProblem } from "@/components/new-password";
import { Button, ButtonLink, Notice, Problem } from "@/components/ui";
import { answer, Refusal } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { toFirstProblem } from "@/lib/first-problem";

export default function AcceptInvitation() {
  return (
    <DoorPage title="You are invited to join a school">
      <Suspense>
        <AcceptForm />
      </Suspense>
    </DoorPage>
  );
}

/**
 * Somebody with an account joins by pressing the button. Somebody new is told
 * so by the API, and chooses a password first.
 */
function AcceptForm() {
  const token = useSearchParams().get("token");
  const [password, setPassword] = useState("");
  const [checked, setChecked] = useState(false);
  const [isNew, setIsNew] = useState(false);

  const accept = useMutation({
    mutationFn: () => answer(api.POST("/invitations/accept", {
      body: { token: token!, ...(isNew ? { password } : {}) },
    })),
    onError: error => error instanceof Refusal && error.code === "password_required" && setIsNew(true),
  });

  if (!token)
    return <p>This link is not whole. Open it again from the email, or copy all of it.</p>;

  if (accept.data) {
    return (
      <>
        <Notice tone="done" role="status">
          {`You have joined ${accept.data.schoolName}. Sign in with ${accept.data.email}${accept.data.passwordSet ? " and the password you just chose" : " and the password you already use"}.`}
        </Notice>
        <ButtonLink href="/sign-in">Sign in</ButtonLink>
      </>
    );
  }

  const needsPassword = accept.error instanceof Refusal && accept.error.code === "password_required";

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setChecked(isNew);
    if (isNew && passwordProblem(password))
      toFirstProblem(event.currentTarget);
    else if (!accept.isPending)
      accept.mutate();
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {isNew
        ? (
            <>
              <p role="status">Your email has no account here yet. Choose a password to make one.</p>
              <NewPassword value={password} onChange={setPassword} checked={checked} />
            </>
          )
        : <p>Accept, and you can sign in to the school&rsquo;s system.</p>}
      {!needsPassword && <Problem error={accept.error} />}
      <Button type="submit" busy={accept.isPending && "Joining…"}>{isNew ? "Make my account and join" : "Accept"}</Button>
    </form>
  );
}
