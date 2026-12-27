/**
 * Every tab of a browser shares one session, so signing in or out in one of
 * them changes who the others are asking as. They are told, and start afresh:
 * what one person was shown or had begun must not pass to the next.
 */
export const SESSION_CHANNEL = "session";

// A channel does not hear itself, so one for the whole tab means other tabs only.
const channel = typeof window === "undefined" ? null : new BroadcastChannel(SESSION_CHANNEL);

export function tellOtherTabs(): void {
  channel?.postMessage(null);
}

/** Returns how to stop listening. */
export function whenAnotherTabChangesIt(start: () => void): () => void {
  channel?.addEventListener("message", start);
  return () => channel?.removeEventListener("message", start);
}
