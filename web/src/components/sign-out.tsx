"use client";

import { useMutation } from "@tanstack/react-query";

import { said } from "@/lib/api/answer";
import { signOut } from "@/lib/api/auth";

import { Button } from "./ui";

/** A whole new page rather than a change of route, so nothing this person saw stays in memory. */
export function SignOut({ onCover = false }: { onCover?: boolean }) {
  const leave = useMutation({
    mutationFn: signOut,
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- the point is to load it afresh
    onSuccess: () => window.location.assign("/sign-in"),
  });

  return (
    <>
      <Button
        look={onCover ? "cover" : "plain"}
        onClick={() => leave.mutate()}
        busy={(leave.isPending || leave.isSuccess) && "Signing out…"}
      >
        Sign out
      </Button>
      {leave.error && <p role="alert" className="font-semibold">{`You are still signed in. ${said(leave.error)}`}</p>}
    </>
  );
}
