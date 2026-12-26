/** How long a job waits at most, once due, when nothing else started on it. */
const SWEEP_MS = 60_000;

/**
 * Works through the outbox every `everyMs`, in this process.
 *
 * Work is normally started the moment it is queued (lib/outbox-nudge.ts). This
 * is what retries a call that failed, and what picks up jobs left by a process
 * that stopped. A pass never starts while the last still runs, and the
 * worker's leases keep two processes from doing one job twice.
 *
 * Answers the function that stops it.
 */
export function startOutboxSweep(options: {
  everyMs?: number;
  drain: () => Promise<unknown>;
  onError: (error: unknown) => void;
}): () => void {
  let running = false;

  const sweep = () => {
    if (running)
      return;
    running = true;
    options.drain()
      .catch(options.onError)
      .finally(() => {
        running = false;
      });
  };

  const timer = setInterval(sweep, options.everyMs ?? SWEEP_MS);
  return () => clearInterval(timer);
}
