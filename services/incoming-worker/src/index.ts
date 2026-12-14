import { initSentry } from "@chatcenter/shared";

// First statement in the process. These workers have no HTTP layer and so no
// shared factory to hang this off - the trade-off of not booting through
// createServiceApp is that this one line has to be remembered here.
// Production-only; a no-op everywhere else.
initSentry("incoming-worker");

import { startIncomingWorker } from "./workers/incoming.worker";
import { startV3TurnWorker, abortV3Turns } from "./workers/v3-turn.worker";
import { makeShutdown } from "./lib/graceful-shutdown";
import { startChannelHealthWorker } from "./workers/channel-health.worker";
import { startIdleConversationWorker } from "./workers/idle-conversation.worker";
import { startHistoricalSourceSweep } from "./services/historical-import.service";
import { startFlowResumeWorker } from "./workers/flow-resume.worker";
import { startAutomationScheduler } from "./services/automation-runner.service";

import { assertEnforcementConfigured } from "@chatcenter/shared";

// Refuse to start on a configuration that fails open. Workers process billable
// work without a request in sight, so a worker running unenforced is not a
// smaller version of the problem - it is the least visible version of it.
assertEnforcementConfigured();

console.log("[incoming-worker] Starting standalone incoming message worker...");

const incomingWorker = startIncomingWorker();
// Reply engine v3's turn queue (workers/v3-turn.worker.ts). Started always: with no tenant on the queue
// path (every v3 tenant unless ENGINE_V3_QUEUE_EXCLUDE names it) nothing is ever enqueued, and it idles.
const v3Worker = startV3TurnWorker();
startChannelHealthWorker().catch((err) => {
  console.error("[incoming-worker] Failed to start channel health worker:", err);
});
startIdleConversationWorker().catch((err) => {
  console.error("[incoming-worker] Failed to start idle conversation worker:", err);
});
// Flow resume - drains delayed-resume jobs enqueued by Wait nodes in the
// graph walker, re-entering the flow at the scheduled node.
startFlowResumeWorker();
console.log("[flow-resume] Worker started");
// Schedule-triggered automations (Studio > Automations).
startAutomationScheduler();
console.log("[automations] Scheduler started");
// History imports whose transfer ends before Meta's final phase: hand them over
// once the quiet window passes (historical-import.service sourceTransferReady).
startHistoricalSourceSweep();
// The brand's Instagram stories, posts and reels (B1.5): INSTAGRAM_CONTENT_INDEX=off turns it off.
import("./services/instagram-content.service")
  .then((m) => m.startInstagramContentScheduler())
  .catch((err) => console.error("[instagram-content] Failed to start:", err?.message));

// Graceful shutdown: stop taking jobs, finish the in-flight ones for up to 25 s, then exit
// (lib/graceful-shutdown.ts). It was process.exit(0), which lost every reply in flight on a deploy.
const shutdown = makeShutdown(
  () => [
    { name: "incoming-messages", close: () => incomingWorker.close() },
    { name: "v3-turns", close: () => v3Worker.close() },
  ],
  { onGraceOver: abortV3Turns },
);
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
