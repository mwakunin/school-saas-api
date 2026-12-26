export interface Part {
  text: string;
  shared: boolean;
}

/**
 * Marks what two references have in common, so a person can see why "ADM 118"
 * might be 2026/118.
 *
 * It looks for the longest run of digits both end in, since that is what
 * survives a parent's typing: the year goes, "ADM" arrives, the number stays.
 * Under two digits is chance, and is not marked.
 */
export function sharedEnding(typed: string, admissionNumber: string): [Part[], Part[]] {
  const a = digitPlaces(typed);
  const b = digitPlaces(admissionNumber);
  let run = 0;
  while (run < a.length && run < b.length && typed[a[a.length - 1 - run]!] === admissionNumber[b[b.length - 1 - run]!])
    run += 1;
  if (run < 2)
    run = 0;
  return [marked(typed, a.slice(a.length - run)), marked(admissionNumber, b.slice(b.length - run))];
}

function digitPlaces(text: string): number[] {
  return [...text].flatMap((character, index) => (/\d/.test(character) ? [index] : []));
}

function marked(text: string, places: number[]): Part[] {
  const wanted = new Set(places);
  const parts: Part[] = [];
  for (const [index, character] of [...text].entries()) {
    const shared = wanted.has(index);
    const last = parts.at(-1);
    if (last?.shared === shared)
      last.text += character;
    else
      parts.push({ text: character, shared });
  }
  return parts;
}
