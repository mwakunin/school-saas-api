import type { ReactNode } from "react";

import { PageTitle } from "./ui";

/** The narrow page for whoever is not inside yet: signing in, a new password, an invitation. */
export function DoorPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="min-h-dvh border-t-8 border-carbon px-5 py-12 sm:py-20">
      <div className="mx-auto max-w-md space-y-5">
        <PageTitle>{title}</PageTitle>
        {children}
      </div>
    </main>
  );
}
