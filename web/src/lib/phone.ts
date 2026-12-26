/** +254712345678 as "0712 345 678", which is how it is read out, and kept on one line. Anything else is left as it is. */
export function phone(number: string): string {
  const local = /^\+?254(\d{3})(\d{3})(\d{3})$/.exec(number);
  return local ? `0${local[1]}\u00A0${local[2]}\u00A0${local[3]}` : number;
}
