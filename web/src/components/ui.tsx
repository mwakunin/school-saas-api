import type { ButtonHTMLAttributes, ComponentProps, InputHTMLAttributes, ReactNode } from "react";
import { useId } from "react";
import Link from "next/link";

import { said } from "@/lib/api/answer";
import { kes } from "@/lib/money";

/** Everything pressable is at least 44 px tall: these screens are used on phones too. */
const BUTTON = "inline-flex min-h-11 items-center justify-center rounded px-4 py-2 font-semibold disabled:cursor-not-allowed disabled:opacity-60";
const LOOK = {
  main: `${BUTTON} bg-carbon text-white hover:bg-carbon-deep`,
  plain: `${BUTTON} border border-carbon bg-white text-carbon hover:bg-wash`,
  undo: `${BUTTON} border border-owed bg-white text-owed hover:bg-owed-wash`,
  /** On the blue of the header. */
  cover: `${BUTTON} border border-white bg-carbon text-white hover:bg-carbon-deep focus-visible:outline-white`,
};
type Look = keyof typeof LOOK;

export function Button({ look = "main", busy, children, className = "", ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
  look?: Look;
  /** What it is doing now, in place of its label. */
  busy?: string | false;
}) {
  return (
    <button type="button" {...rest} disabled={rest.disabled || Boolean(busy)} className={`${LOOK[look]} ${className}`}>
      {busy || children}
    </button>
  );
}

export function ButtonLink({ look = "main", className = "", ...rest }: ComponentProps<typeof Link> & { look?: Look }) {
  return <Link {...rest} className={`${LOOK[look]} ${className}`} />;
}

export function TextLink({ className = "", ...rest }: ComponentProps<typeof Link>) {
  return <Link {...rest} className={`font-semibold text-carbon underline underline-offset-2 hover:text-carbon-deep ${className}`} />;
}

export const FIELD = "block min-h-11 w-full rounded border border-soft bg-white px-3 py-2 placeholder:text-soft disabled:bg-wash disabled:text-soft aria-invalid:border-owed aria-invalid:border-2";

/** A label, its field, and beside it whatever the person needs to know about it. */
export function Field({ label, hint, problem, children }: {
  label: string;
  hint?: ReactNode;
  problem?: string | null;
  children: (props: { "id": string; "aria-describedby"?: string; "aria-invalid"?: true }) => ReactNode;
}) {
  const id = useId();
  const described = [hint && `${id}-hint`, problem && `${id}-problem`].filter(Boolean).join(" ");
  return (
    <div>
      <label htmlFor={id} className="mb-1 block font-semibold">{label}</label>
      {hint && <p id={`${id}-hint`} className="mb-1 text-base text-soft">{hint}</p>}
      {children({ id, "aria-describedby": described || undefined, "aria-invalid": problem ? true : undefined })}
      {problem && <p id={`${id}-problem`} className="mt-1 font-semibold text-owed">{problem}</p>}
    </div>
  );
}

export function TextField({ label, hint, problem, className = "", ...rest }: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  hint?: ReactNode;
  problem?: string | null;
}) {
  return (
    <Field label={label} hint={hint} problem={problem}>
      {props => <input {...rest} {...props} className={`${FIELD} ${className}`} />}
    </Field>
  );
}

const TONE = {
  problem: "border-owed bg-owed-wash",
  done: "border-settled bg-settled-wash",
  plain: "border-carbon bg-wash",
};

export function Notice({ tone = "plain", children, ...rest }: ComponentProps<"div"> & { tone?: keyof typeof TONE }) {
  return <div {...rest} className={`border-l-4 px-4 py-3 ${TONE[tone]} ${rest.className ?? ""}`}>{children}</div>;
}

/** What went wrong, read out when it appears. Renders nothing while nothing has. */
export function Problem({ error }: { error: unknown }) {
  return error ? <Notice tone="problem" role="alert">{said(error)}</Notice> : null;
}

/** Balances are said in words as well as in colour. */
export function Balance({ cents }: { cents: number }) {
  if (cents > 0)
    return <span className="font-semibold text-owed">{kes(cents)}</span>;
  if (cents < 0)
    return <span className="font-semibold text-settled">{`${kes(-cents)} in credit`}</span>;
  return <span className="text-soft">Nothing owed</span>;
}

/** The page's name, for the tab and at the top of the page. */
export function PageTitle({ tab, children }: { tab?: string; children: ReactNode }) {
  return (
    <>
      <title>{tab ?? (typeof children === "string" ? children : "School office")}</title>
      <h1>{children}</h1>
    </>
  );
}

/** While a page's first answer is on its way, and when it does not come. */
export function Waiting({ query }: { query: { isPending: boolean; error: unknown; refetch: () => unknown; isFetching: boolean } }) {
  if (query.error) {
    return (
      <div className="space-y-3">
        <Problem error={query.error} />
        <Button look="plain" onClick={() => query.refetch()} busy={query.isFetching && "Trying again…"}>Try again</Button>
      </div>
    );
  }
  return <p role="status" className="py-8 text-soft">Loading…</p>;
}

/** Over figures that are on the page but could not be brought up to date. */
export function Stale({ query }: { query: { data?: unknown; error: unknown; refetch: () => unknown; isFetching: boolean } }) {
  if (!query.data || !query.error)
    return null;
  return (
    <Notice tone="problem" role="alert" className="flex flex-wrap items-center justify-between gap-3">
      <span>What is shown here could not be refreshed, and may be out of date.</span>
      <Button look="plain" onClick={() => query.refetch()} busy={query.isFetching && "Trying again…"}>Try again</Button>
    </Notice>
  );
}

export const TH = "border-b-2 border-ink px-1.5 py-2 text-left sm:px-3 align-bottom font-semibold";
export const TD = "border-b border-rule px-1.5 py-2.5 align-baseline sm:px-3";
export const FIGURE = "text-right whitespace-nowrap";
