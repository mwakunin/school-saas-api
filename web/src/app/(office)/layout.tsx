import type { ReactNode } from "react";

import { Gate } from "@/components/gate";
import { Header } from "@/components/header";

export default function OfficeLayout({ children }: { children: ReactNode }) {
  return (
    <Gate>
      <Header />
      <main id="page" className="mx-auto max-w-6xl space-y-6 px-5 pb-16 pt-8">{children}</main>
    </Gate>
  );
}
