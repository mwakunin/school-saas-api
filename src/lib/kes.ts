/** 1500000 as "KES 15,000", for anything a person reads. */
export const kes = (cents: number) => `KES ${(cents / 100).toLocaleString("en-US")}`;
