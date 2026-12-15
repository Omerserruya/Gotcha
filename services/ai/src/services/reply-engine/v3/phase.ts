/**
 * The turn's phases for the web chat widget (2026-12-15; shared lib/visitor-phase.ts has the keys and the why).
 *
 * At most one frame per PHASE_GAP_MS per turn, the latest phase winning; "done" is never dropped or delayed and
 * nothing follows it. seq rises within the turn. Only on a web chat channel, only on the live lane; everything here
 * is fire-and-forget and never fails or slows the turn.
 */
import { publishEvent, storeLatestPhase, PHASE_CHANNELS, AI_PHASE_EVENT, type VisitorPhase, type PhaseFrame } from "@chatcenter/shared";

export const PHASE_GAP_MS = 700;

export interface PhaseReporter {
  /** The conversation's channel, once the turn knows it: phases go only to a web chat. */
  setChannel(channel: string | null | undefined): void;
  report(phase: VisitorPhase | null | undefined): void;
  /** The last frame: always sent at once (for a web chat), and the reporter goes quiet. */
  done(): void;
}

export interface PhaseSink {
  publish: (frame: PhaseFrame, tenantId: string) => Promise<void>;
  store: (frame: PhaseFrame) => Promise<void>;
  now: () => number;
  later: (fn: () => void, ms: number) => { cancel: () => void };
}

const liveSink: PhaseSink = {
  // To the conversation room too (data.channel is the routing hint socket-bridge reads), never tenant-wide.
  publish: (frame, tenantId) => publishEvent({ event: AI_PHASE_EVENT, tenantId, data: { ...frame, channel: `conv:${frame.conversationId}` } }),
  store: (frame) => storeLatestPhase(frame),
  now: () => Date.now(),
  later: (fn, ms) => { const t = setTimeout(fn, ms); if (typeof (t as any).unref === "function") (t as any).unref(); return { cancel: () => clearTimeout(t) }; },
};

/** A reporter that does nothing (replays, tests, a turn with no id). */
export const quietPhases: PhaseReporter = { setChannel() {}, report() {}, done() {} };

export function phaseReporter(a: { tenantId: string; conversationId: string; turnId: string | null | undefined; live: boolean }, sink: PhaseSink = liveSink): PhaseReporter {
  if (!a.live || !a.turnId) return quietPhases;
  const turnId = a.turnId;
  let on = false;
  let ended = false;
  let seq = 0;
  let lastAt = -Infinity;
  let lastPhase: VisitorPhase | null = null;
  let pending: { phase: VisitorPhase; timer: { cancel: () => void } } | null = null;

  const send = (phase: VisitorPhase) => {
    seq += 1;
    lastAt = sink.now();
    lastPhase = phase;
    const frame: PhaseFrame = { conversationId: a.conversationId, turnId, phase, seq, at: new Date(lastAt).toISOString() };
    // Never into the turn: a publish that throws before its promise (no bus) is swallowed like one that rejects.
    try { void sink.publish(frame, a.tenantId).catch(() => undefined); } catch { /* none */ }
    try { void sink.store(frame).catch(() => undefined); } catch { /* none */ }
  };

  return {
    setChannel(channel) {
      on = PHASE_CHANNELS.has(String(channel ?? "").toUpperCase());
    },
    report(phase) {
      if (!on || ended || !phase || phase === "done") return;
      // The hand-over goes at once: "done" follows it closely and would otherwise cancel it.
      if (phase === "handing_over") {
        pending?.timer.cancel();
        pending = null;
        if (lastPhase !== phase) send(phase);
        return;
      }
      if (pending) {
        pending.phase = phase;
        return;
      }
      if (phase === lastPhase) return;
      const wait = lastAt + PHASE_GAP_MS - sink.now();
      if (wait <= 0) return send(phase);
      const p: { phase: VisitorPhase; timer: { cancel: () => void } } = { phase, timer: { cancel: () => {} } };
      p.timer = sink.later(() => {
        pending = null;
        if (!ended && p.phase !== lastPhase) send(p.phase);
      }, wait);
      pending = p;
    },
    done() {
      if (ended) return;
      ended = true;
      pending?.timer.cancel();
      pending = null;
      if (on && seq > 0) send("done");
    },
  };
}
