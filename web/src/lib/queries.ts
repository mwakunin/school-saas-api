import { queryOptions } from "@tanstack/react-query";

import { answer } from "./api/answer";
import { api } from "./api/client";

/** What each screen reads. A write names `MONEY` to refresh everything a payment can change. */
export const MONEY = ["money"] as const;

/** This year's classes with what each owes. A school's first year may not be set up yet. */
export const classBalances = queryOptions({
  queryKey: [...MONEY, "by-class"],
  queryFn: async () => {
    const years = await answer(api.GET("/academic-years"));
    const year = years.find(y => y.isCurrent);
    const balances = await answer(api.GET("/balances/by-class", { params: { query: { academicYearId: year?.id } } }));
    return { ...balances, year: year?.year ?? null };
  },
});

/** One view of the M-Pesa payments: waiting, set aside or matched. */
export const paymentsIn = (status: "unmatched" | "rejected" | "allocated", q: string, limit: number) => queryOptions({
  queryKey: [...MONEY, "payments", status, q, limit],
  queryFn: () => answer(api.GET("/mpesa/transactions", { params: { query: { status, q: q || undefined, limit } } })),
  // Payments arrive while nobody is looking.
  refetchInterval: status === "unmatched" && 60_000,
});

export const queueSize = queryOptions({
  queryKey: [...MONEY, "queue-size"],
  queryFn: async () => {
    const { unmatchedCount, unmatchedCents } = await answer(
      api.GET("/mpesa/transactions", { params: { query: { status: "unmatched", limit: 1 } } }),
    );
    return { unmatchedCount, unmatchedCents };
  },
  refetchInterval: 60_000,
});

export const pupilsMatching = (q: string) => queryOptions({
  queryKey: ["pupils", q],
  queryFn: () => answer(api.GET("/students", { params: { query: { q, includeExited: "true", limit: 25 } } })),
  enabled: q.trim().length >= 2,
});
