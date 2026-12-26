/** The API said no. `message` is ready to show. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "Refusal";
  }
}

/**
 * Nothing usable came back, which is not the same as no: what was asked for
 * may have been done all the same.
 */
export class NoAnswer extends Error {
  constructor() {
    super("The school system did not answer. Check the connection and try again.");
    this.name = "NoAnswer";
  }
}

interface Answered<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/** The body of a call that worked. Otherwise throws a `Refusal` or a `NoAnswer`. */
export async function answer<T>(call: Promise<Answered<T>>): Promise<T> {
  let settled: Answered<T>;
  try {
    settled = await call;
  }
  catch {
    throw new NoAnswer();
  }
  const { data, error, response } = settled;
  if (response.ok)
    return data as T;
  throw refusalFrom(response.status, error);
}

const FIXED: Record<number, string> = {
  401: "You are signed out. Sign in again, then try once more.",
  403: "Your role at this school does not include this.",
  404: "This could not be found.",
};

/** Phrases that only repeat the status, and tell nobody anything. */
const BARE = new Set(["Unauthorized", "Forbidden", "Not Found", "Not signed in"]);

export function refusalFrom(status: number, body: unknown): Refusal | NoAnswer {
  const { message, code, requestId, error } = (typeof body === "object" && body !== null ? body : {}) as {
    message?: string;
    code?: string;
    requestId?: string;
    error?: { issues?: { message: string }[] };
  };

  if (status >= 500) {
    // The API undoes what it was doing before it answers 500, and names the
    // request. A proxy's 502 or 504 names nothing and says nothing about it.
    return requestId
      ? new Refusal(`Something went wrong in the school system and nothing was saved. If it keeps happening, quote ${requestId}.`, status)
      : new NoAnswer();
  }

  const issues = [...new Set(error?.issues?.map(issue => issue.message))];
  if (issues.length > 0)
    return new Refusal(issues.join(" "), status, code);
  return new Refusal(
    message && !BARE.has(message) ? message : FIXED[status] ?? "The school system refused this.",
    status,
    code,
  );
}

/** What to tell a person about anything that was thrown. */
export function said(error: unknown): string {
  return error instanceof Refusal || error instanceof NoAnswer
    ? error.message
    : "This page has a fault. Load it again.";
}
