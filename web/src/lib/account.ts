import { queryOptions } from "@tanstack/react-query";

import { answer } from "./api/answer";
import { api } from "./api/client";
import type { paths } from "./api/schema";
import { MONEY } from "./queries";

export type Account = paths["/students/{id}/account"]["get"]["responses"][200]["content"]["application/json"];
export type Bill = Account["invoices"][number];
export type Payment = Account["payments"][number];

export const accountOf = (studentId: string) => queryOptions({
  queryKey: [...MONEY, "account", studentId],
  queryFn: () => answer(api.GET("/students/{id}/account", { params: { path: { id: studentId } } })),
});

export const termName = ({ year, termNumber }: { year: number; termNumber: number }) => `Term ${termNumber}, ${year}`;

export const METHOD = { mpesa: "M-Pesa", bank: "Bank", cash: "Cash", cheque: "Cheque" } as const;
