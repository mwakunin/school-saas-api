/**
 * Where to go after signing in, from the address. Only a page of this app: an
 * address that leads elsewhere would let a link we did not write send somebody
 * from our sign-in page to a copy of it.
 */
export function nextPage(wanted: string | null): string {
  if (!wanted?.startsWith("/"))
    return "/";
  const here = "http://here";
  try {
    const url = new URL(wanted, here);
    // "/a/..//evil.example" is ours until its dots are worked out, and then names another site.
    return url.origin === here && !url.pathname.startsWith("//") ? `${url.pathname}${url.search}` : "/";
  }
  catch {
    return "/";
  }
}
