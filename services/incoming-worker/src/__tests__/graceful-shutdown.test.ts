/**
 * incoming-worker shutdown (2026-11-23): stop taking jobs, finish what is in flight for up to the grace
 * period, then exit; past it, the v3 turns are stopped first. It was an immediate process.exit(0).
 */
import { describe, it, expect, vi } from "vitest";
import { makeShutdown } from "../lib/graceful-shutdown";

const quiet = () => undefined;

describe("makeShutdown", () => {
  it("★ closes every worker and exits only after they finished", async () => {
    const order: string[] = [];
    let finish!: () => void;
    const slow = new Promise<void>((r) => (finish = r));
    const exit = vi.fn((code: number) => order.push(`exit ${code}`));
    const shutdown = makeShutdown(
      () => [
        { name: "a", close: async () => { await slow; order.push("a closed"); } },
        { name: "b", close: async () => { order.push("b closed"); } },
      ],
      { graceMs: 1000, exit, log: quiet },
    );
    const done = shutdown("SIGTERM");
    await new Promise((r) => setTimeout(r, 20));
    expect(exit).not.toHaveBeenCalled();
    finish();
    await done;
    expect(order).toEqual(["b closed", "a closed", "exit 0"]);
  });

  it("past the grace period: the turns are stopped, then the process exits anyway", async () => {
    const onGraceOver = vi.fn();
    const exit = vi.fn();
    const shutdown = makeShutdown(() => [{ name: "stuck", close: () => new Promise(() => undefined) }], { graceMs: 20, onGraceOver, exit, log: quiet });
    await shutdown("SIGTERM");
    expect(onGraceOver).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("a second signal does not start a second shutdown", async () => {
    const close = vi.fn(async () => undefined);
    const exit = vi.fn();
    const shutdown = makeShutdown(() => [{ name: "a", close }], { graceMs: 1000, exit, log: quiet });
    const one = shutdown("SIGTERM");
    const two = shutdown("SIGINT");
    expect(two).toBe(one);
    await one;
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("a worker whose close fails does not stop the exit", async () => {
    const exit = vi.fn();
    const shutdown = makeShutdown(() => [{ name: "bad", close: async () => { throw new Error("x"); } }], { graceMs: 1000, exit, log: quiet });
    await shutdown("SIGTERM");
    expect(exit).toHaveBeenCalledWith(0);
  });
});
