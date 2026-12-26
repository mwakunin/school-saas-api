import type { paths } from "./api/schema";

type Reminders = paths["/sms/fee-reminders"]["post"];
export type ReminderRequest = Reminders["requestBody"]["content"]["application/json"];
export type ReminderResult = Reminders["responses"][200]["content"]["application/json"];
export type Skipped = ReminderResult["skipped"][number];

/** Why some families get no text, with those the office can do something about first. */
export const SKIPPED: { reason: Skipped["reason"]; said: string; fixable: boolean }[] = [
  { reason: "no_guardian", said: "have no parent on file to text", fixable: true },
  { reason: "no_balance", said: "owe nothing, or less than that", fixable: false },
  { reason: "no_report_card", said: "have no released report card", fixable: false },
];

/** What each state of a text means to somebody asking "did they get it?" */
export const TEXT_STATUS: Record<string, string> = {
  queued: "Waiting to go",
  sending: "Going now",
  sent: "Sent, not yet confirmed",
  delivered: "Delivered",
  failed: "Not delivered",
  rejected: "Refused by the network",
  unknown: "No answer from the network, so it may or may not have gone",
};

/** What the box starts with. {name} and the rest are filled in for each family. */
export const USUAL_WORDS = "Dear parent, the fee balance for {name} is KES {amount}. Pay via M-Pesa using account number {ref}. Thank you, {school}.";

/**
 * The characters that make a text dear. One outside the plain alphabet cuts
 * what fits in a unit from 160 letters to 70, and Word puts them in unasked:
 * curly quotes, long dashes.
 */
export function dearCharacters(words: string): string[] {
  return [...new Set(words.match(/[^\n\r\x20-\x7E]/gu))];
}
