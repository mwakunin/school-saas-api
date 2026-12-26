const whole = new Intl.NumberFormat("en-KE", { maximumFractionDigits: 0 });
const withCents = new Intl.NumberFormat("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 7500000 as "KES 75,000", kept on one line. Cents show only when there are some, as in the cost of a text. */
export function kes(cents: number): string {
  const amount = cents % 100 === 0 ? whole.format(cents / 100) : withCents.format(cents / 100);
  return `KES\u00A0${amount}`;
}

/** The figure alone, for a column whose heading already says shillings. */
export function shillings(cents: number): string {
  return whole.format(cents / 100);
}

/**
 * What a person typed, in cents, or null when it is not a whole number of
 * shillings. "12,000", "12 000" and "KES 12000" are all twelve thousand;
 * "12.50" is refused rather than rounded, because it was a slip or a cheque
 * nobody should guess at.
 */
export function centsTyped(text: string): number | null {
  const digits = text.trim().replace(/^(?:kes|ksh)\.?\s*/i, "").replace(/\.00$/, "");
  if (!/^\d+$/.test(digits) && !/^\d{1,3}(?:[ ,]\d{3})+$/.test(digits))
    return null;
  const cents = Number(digits.replace(/[ ,]/g, "")) * 100;
  return Number.isSafeInteger(cents) ? cents : null;
}
