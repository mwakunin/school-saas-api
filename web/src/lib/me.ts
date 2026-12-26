import { useQuery } from "@tanstack/react-query";

import { answer } from "./api/answer";
import { api } from "./api/client";

export const ME = ["me"] as const;

/** Who is signed in, the school's name, and what they are there. */
export function useMe() {
  return useQuery({ queryKey: ME, queryFn: () => answer(api.GET("/me")), staleTime: 5 * 60_000 });
}
