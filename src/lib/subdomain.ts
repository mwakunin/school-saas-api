/**
 * Tenant routing is by subdomain: `stmarys.example.co.ke` is St Mary's.
 *
 * This is the first thing that runs on every tenant request, and the value it
 * produces decides which school's data the rest of the request may touch — so
 * it parses strictly and returns null rather than guessing.
 */

/**
 * Subdomains that can never be a school.
 *
 * `demo` is deliberately absent: CLAUDE.md §8 makes the demo a real tenant at
 * `demo.<domain>`, seeded through the actual API, precisely so it cannot drift
 * from the product. Reserving it here would break that.
 */
export const RESERVED_SUBDOMAINS = new Set([
  "www",
  "api",
  "admin",
  "app",
  "static",
  "assets",
]);

/**
 * The addresses schools sign in from, as a Better Auth origin pattern.
 *
 * Every school has its own subdomain, and so its own origin, which Better Auth
 * refuses unless told about it: trusting only BETTER_AUTH_URL locks out every
 * school. The protocol and port are the ones that URL uses, so `http://` is
 * not trusted where the API is served over TLS.
 *
 * A pattern rather than a list of the schools on file: every name under the
 * root domain is ours, by the same wildcard DNS and certificate that make the
 * subdomains work at all.
 *
 * @param baseUrl where the API is served, e.g. `https://api.example.co.ke`
 * @param rootDomain the domain schools are hosted under, e.g. `example.co.ke`
 */
export function schoolOriginPattern(baseUrl: string, rootDomain: string): string {
  const { protocol, port } = new URL(baseUrl);
  return `${protocol}//*.${rootDomain.trim().toLowerCase()}${port ? `:${port}` : ""}`;
}

/**
 * One school's address, for a link in an email: `https://stmarys.example.co.ke`.
 *
 * Built from the school on file and our own settings, never copied out of a
 * request, so nobody can make a link we send open somewhere else.
 */
export function schoolOrigin(baseUrl: string, rootDomain: string, subdomain: string): string {
  return schoolOriginPattern(baseUrl, rootDomain).replace("*", subdomain);
}

/** A school subdomain: lowercase alphanumeric with internal hyphens. */
const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The school subdomain in a Host header, or null if there isn't a usable one.
 *
 * Null covers every case the caller must treat identically — the apex domain,
 * an unknown domain, a reserved name, a nested subdomain, a malformed label —
 * because the response to all of them is the same 404. Distinguishing them in
 * the response would confirm which schools exist to anyone who asks.
 *
 * @param host the raw Host header, which may carry a port
 * @param rootDomain the domain schools are hosted under, e.g. `example.co.ke`
 */
export function subdomainFrom(
  host: string | undefined,
  rootDomain: string,
): string | null {
  if (!host)
    return null;

  // Strip the port. IPv6 literals arrive bracketed (`[::1]:9999`) and never
  // carry a subdomain, so they fall out as null below either way.
  const hostname = host.trim().toLowerCase().replace(/:\d+$/, "");
  const root = rootDomain.trim().toLowerCase();

  if (!hostname || !root || !hostname.endsWith(`.${root}`))
    return null;

  const label = hostname.slice(0, -(root.length + 1));

  // A nested subdomain is not a tenant. Treating `evil.stmarys.example.co.ke`
  // as St Mary's would let anyone who can create a DNS record inherit a
  // school's cookies.
  if (label.includes("."))
    return null;

  if (!SUBDOMAIN_PATTERN.test(label) || RESERVED_SUBDOMAINS.has(label))
    return null;

  return label;
}
