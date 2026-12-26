export interface Bill {
  id: string;
  outstandingCents: number;
}

/**
 * Where a payment would go if nobody said otherwise: the oldest bill first,
 * then the next, until the money or the bills run out. Only a starting point.
 * The bursar can change it, and what is left stays as a credit.
 */
export function oldestFirst(availableCents: number, bills: Bill[]): Map<string, number> {
  const split = new Map<string, number>();
  let left = availableCents;
  for (const bill of bills) {
    const part = Math.min(left, bill.outstandingCents);
    if (part > 0) {
      split.set(bill.id, part);
      left -= part;
    }
  }
  return split;
}
