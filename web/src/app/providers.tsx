"use client";

import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { NoAnswer, Refusal } from "@/lib/api/answer";
import { ME } from "@/lib/me";

export function createQueryClient(): QueryClient {
  /** A session that ended anywhere has ended here: ask again who this is, and the gate does the rest. */
  const checkSession = (error: Error) => {
    if (error instanceof Refusal && error.status === 401)
      void client.invalidateQueries({ queryKey: ME });
  };

  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: (error, query) => query.queryKey[0] !== ME[0] && checkSession(error) }),
    mutationCache: new MutationCache({ onError: checkSession }),
    defaultOptions: {
      queries: {
        retry: (failures, error) => error instanceof NoAnswer && failures < 2,
        // Without a connection, say so. The default waits in silence.
        networkMode: "always",
        refetchOnReconnect: true,
        staleTime: 10_000,
      },
      // The default keeps a write until the connection returns and sends it
      // then, with nobody watching. Money is sent when a person presses.
      mutations: { networkMode: "always" },
    },
  });
  return client;
}

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
