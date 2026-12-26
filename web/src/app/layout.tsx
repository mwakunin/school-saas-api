import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import type { ReactNode } from "react";

import "./globals.css";
import { Providers } from "./providers";

/*
 * Atkinson Hyperlegible keeps 0 from O and 1 from l and I, which matters where
 * people copy M-Pesa receipt numbers and admission numbers all day. Served
 * from here, so it needs no other site and loads once.
 */
const atkinson = localFont({
  src: "../../node_modules/@fontsource-variable/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-wght-normal.woff2",
  weight: "200 800",
  display: "swap",
  variable: "--font-atkinson",
});

export const metadata: Metadata = {
  title: "School office",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: "#1f4aa8" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-KE" className={atkinson.variable}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
