"use client";

import { useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import Form from "next/form";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { useMe } from "@/lib/me";
import { queueSize } from "@/lib/queries";

import { SignOut } from "./sign-out";

const PLACES = [
  { href: "/", label: "Balances", under: ["/classes"] },
  { href: "/mpesa", label: "M-Pesa", under: [] },
  { href: "/reminders", label: "Reminders", under: [] },
  { href: "/import", label: "Add pupils", under: [] },
];

/** The cover of the receipt book: the school's name, and the four places to be. */
export function Header() {
  const path = usePathname();
  const me = useMe();
  const queue = useQuery(queueSize);

  return (
    <header className="bg-carbon text-white">
      <a href="#page" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:bg-white focus:px-4 focus:py-2 focus:text-ink">
        Skip to the page
      </a>
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-3 px-5 pt-4">
        <p className="min-w-0 flex-1 basis-32 text-lg font-bold">{me.data?.school.name}</p>
        <Form action="/pupils" role="search" className="order-last flex w-full sm:order-none sm:w-auto">
          <label htmlFor="find" className="sr-only">Find a pupil by name or admission number</label>
          <input
            id="find"
            name="q"
            type="search"
            required
            minLength={2}
            autoComplete="off"
            placeholder="Find a pupil"
            className="min-h-11 w-full rounded-l bg-white px-3 text-ink placeholder:text-soft focus-visible:outline-white sm:w-56"
          />
          <button type="submit" className="flex min-h-11 min-w-11 items-center justify-center rounded-r bg-carbon-deep focus-visible:outline-white">
            <Search aria-hidden className="size-5" />
            <span className="sr-only">Search</span>
          </button>
        </Form>
        <p className="flex items-center gap-3">
          <span className="hidden md:inline">{me.data?.name}</span>
          <SignOut onCover />
        </p>
      </div>
      <nav aria-label="Main" className="mx-auto mt-3 max-w-6xl overflow-x-auto px-0.5 sm:px-3">
        <ul className="flex sm:gap-1">
          {PLACES.map(({ href, label, under }) => {
            const here = path === href || (href !== "/" && path.startsWith(`${href}/`)) || under.some(p => path.startsWith(p));
            return (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={here ? "page" : undefined}
                  className={`flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-t px-2 text-[0.9375rem] font-semibold sm:gap-2 sm:px-4 sm:text-[length:inherit] focus-visible:-outline-offset-4 ${
                    here ? "bg-white text-ink" : "hover:bg-carbon-deep focus-visible:outline-white"}`}
                >
                  {label}
                  {href === "/mpesa" && Boolean(queue.data?.unmatchedCount) && (
                    <span className="rounded bg-slip px-1.5 text-base text-ink">
                      {queue.data!.unmatchedCount}
                      <span className="sr-only"> waiting</span>
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </header>
  );
}
