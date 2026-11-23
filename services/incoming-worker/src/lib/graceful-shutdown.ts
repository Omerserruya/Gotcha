/**
 * Graceful shutdown for incoming-worker (2026-11-23). It used to be process.exit(0) on SIGTERM, which
 * killed every job in flight: a reply half way through was lost on every deploy.
 *
 * On SIGTERM or SIGINT: every worker stops taking jobs and finishes the ones it has (worker.close()), for
 * up to `graceMs` (25 s; docker kills at its stop timeout, 10 s by default, so the service needs
 * `stop_grace_period: 30s` in compose). Past that,
 * `onGraceOver` runs (the v3 turns stop and put their inbounds back for the next process), and the process
 * exits. A second signal changes nothing: the first shutdown is already running.
 */
export interface Closable {
  name: string;
  close: () => Promise<unknown>;
}

export interface ShutdownOptions {
  graceMs?: number;
  onGraceOver?: () => void;
  exit?: (code: number) => void;
  log?: (line: string) => void;
}

export const SHUTDOWN_GRACE_MS = 25_000;

export function makeShutdown(closables: () => Closable[], opts: ShutdownOptions = {}) {
  const graceMs = opts.graceMs ?? SHUTDOWN_GRACE_MS;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const log = opts.log ?? ((line: string) => console.log(line));
  let running: Promise<void> | null = null;
  return function shutdown(signal: string): Promise<void> {
    if (running) return running;
    running = (async () => {
      const list = closables();
      log(`[incoming-worker] ${signal} received: no new jobs, finishing ${list.length} worker(s) for up to ${graceMs} ms`);
      let timer: NodeJS.Timeout | undefined;
      const graceOver = new Promise<"grace">((resolve) => {
        timer = setTimeout(() => resolve("grace"), graceMs);
      });
      const closed = Promise.allSettled(list.map((c) => c.close())).then(() => "closed" as const);
      const first = await Promise.race([closed, graceOver]);
      if (timer) clearTimeout(timer);
      if (first === "grace") {
        log(`[incoming-worker] grace period over, stopping what is still running`);
        try {
          opts.onGraceOver?.();
        } catch {
          // exiting regardless
        }
        // The aborted turns put their inbounds back; give them a moment to reach Redis.
        await Promise.race([closed, new Promise((r) => setTimeout(r, 1500))]);
      } else {
        log(`[incoming-worker] every in-flight job finished, exiting`);
      }
      exit(0);
    })();
    return running;
  };
}
