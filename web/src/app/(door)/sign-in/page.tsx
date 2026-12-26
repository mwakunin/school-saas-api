"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, Suspense, useState } from "react";

import { DoorPage } from "@/components/door-page";
import { Button, Problem, TextField, TextLink } from "@/components/ui";
import { Refusal } from "@/lib/api/answer";
import { signIn } from "@/lib/api/auth";
import { nextPage } from "@/lib/next-page";

export default function SignInPage() {
  return (
    <DoorPage title="Sign in">
      <Suspense>
        <SignInForm />
      </Suspense>
    </DoorPage>
  );
}

const SAID: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "That email and password do not go together. Check both and try again.",
  EMAIL_NOT_VERIFIED: "Confirm your email address first, with the link we sent when the account was made.",
};

function SignInForm() {
  const router = useRouter();
  const client = useQueryClient();
  const next = nextPage(useSearchParams().get("next"));
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const enter = useMutation({
    mutationFn: async () => {
      try {
        return await signIn(email.trim(), password);
      }
      catch (error) {
        throw error instanceof Refusal && error.code && SAID[error.code]
          ? new Refusal(SAID[error.code]!, error.status, error.code)
          : error;
      }
    },
    onSuccess: () => {
      client.clear();
      router.replace(next);
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!enter.isPending)
      enter.mutate();
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <TextField label="Email" type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} />
      <TextField label="Password" type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} />
      <Problem error={enter.error} />
      <Button type="submit" className="w-full" busy={(enter.isPending || enter.isSuccess) && "Signing in…"}>Sign in</Button>
      <p><TextLink href="/forgot-password">I have forgotten my password</TextLink></p>
    </form>
  );
}
