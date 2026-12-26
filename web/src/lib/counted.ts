const number = new Intl.NumberFormat("en-KE");

/** "1 pupil", "1,204 pupils" */
export function counted(n: number, one: string, many: string): string {
  return `${number.format(n)} ${n === 1 ? one : many}`;
}
