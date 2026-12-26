"use client";

import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, useEffect } from "react";

import { Refusal } from "@/lib/api/answer";
import { useMe } from "@/lib/me";

import { DoorPage } from "./door-page";
import { SignOut } from "./sign-out";
import { Waiting } from "./ui";

const OFFICE = new Set(["admin", "bursar"]);

/**
 * Who may see the office's screens. It decides only what to draw: the API
 * refuses whatever a role does not include, whether or not this ran.
 */
export function Gate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const me = useMe();

  const status = me.error instanceof Refusal ? me.error.status : null;
  const signedOut = status === 401;

  useEffect(() => {
    if (signedOut)
      router.replace(`/sign-in?next=${encodeURIComponent(path + window.location.search)}`);
  }, [signedOut, path, router]);

  useEffect(() => {
    // The Back button can bring a page back from the browser's memory as it
    // was, after its owner signed out of a shared computer.
    const comeBack = (event: PageTransitionEvent) => {
      if (event.persisted)
        window.location.reload();
    };
    window.addEventListener("pageshow", comeBack);
    return () => window.removeEventListener("pageshow", comeBack);
  }, []);

  if (signedOut)
    return null;

  if (status === 404) {
    return (
      <DoorPage title="No school here">
        <p>
          There is no school at this address, or your account has no access to it. Check the address against the one
          your school gave you. If it is right, ask the office to add you.
        </p>
        <SignOut />
      </DoorPage>
    );
  }

  if (status !== null || !me.data) {
    return (
      <DoorPage title="School office">
        <Waiting query={me} />
      </DoorPage>
    );
  }

  if (!me.data.roles.some(role => OFFICE.has(role))) {
    return (
      <DoorPage title={me.data.school.name}>
        <p>
          {`You are signed in as ${me.data.name}. These screens are for the school's office. The ones for teachers and parents are not ready yet.`}
        </p>
        <SignOut />
      </DoorPage>
    );
  }

  return children;
}
