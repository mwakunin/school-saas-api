import type { paths } from "./api/schema";

export type Transaction = paths["/mpesa/transactions"]["get"]["responses"][200]["content"]["application/json"]["transactions"][number];
/** What became of a payment that has left the list it was in. */
export interface News {
  text: string;
  /** Whose account it is on now. */
  pupilId?: string;
  /** It was not this person's doing. */
  unexpected?: boolean;
}

export type Suggestion = Transaction["suggestions"][number];
