import path from "path";
import express from "express";
import { createServiceApp, startService, subscribeToEvents, probeUploadsDir, describeUploadsProbe, reportOperationalFailure, ERROR_CODES } from "@chatcenter/shared";
import { createServer } from "http";
import { initSocket, getIO } from "./lib/socket";
import conversationRoutes from "./routes/conversations";
import messageRoutes from "./routes/messages";
import templateRoutes from "./routes/templates";
import tagRoutes from "./routes/tags";
import broadcastRoutes from "./routes/broadcasts";
import scheduledMessageRoutes from "./routes/scheduled-messages";
import contactRoutes from "./routes/contacts";
import unsubscribeRoutes from "./routes/unsubscribe";
import contactInsightsRoutes from "./routes/contact-insights";
import gdprContactsRoutes from "./routes/gdpr-contacts";
import identityRoutes from "./routes/identity";
import customerNotesRoutes from "./routes/customer-notes";
import approvalRoutes from "./routes/approvals";
import audienceRoutes from "./routes/audiences";
import tenantSettingsRoutes from "./routes/tenant-settings";
import businessPolicyRoutes from "./routes/business-policies";
import policyDecisionRoutes from "./routes/policy-decisions";
import voiceSessionsRoutes from "./routes/voice-sessions";
import voiceChannelsRoutes from "./routes/voice-channels";
import autoBuyRoutes from "./routes/auto-buy";
import { handleVoiceSessionEnded } from "./subscribers/voice-auto-close";
import { uploadsStatic } from "./lib/uploads-static";
import { widgetImagesRouter } from "./routes/widget-images";
import { internalUploadsRouter } from "./routes/internal-uploads";
import { channelPurgeRouter, internalChannelPurgeRouter } from "./routes/channel-purge";
import { startChannelPurgeWorker } from "./lib/channel-purge.queue";
import { internalVisitorImagesRouter } from "./routes/internal-visitor-images";
import { internalImportAttachmentsRouter } from "./routes/internal-import-attachments";
import { internalRelevanceRouter } from "./routes/internal-relevance";
import { internalAiTagsRouter } from "./routes/internal-ai-tags";
import { internalVoiceCallerRouter } from "./routes/internal-voice-caller";
import { signedMediaHandler } from "./lib/media-serving";
import { relayBusEvent } from "./lib/socket-bridge";
import { relayPhaseToVisitor } from "./subscribers/visitor-phase-relay";
import { relayToVisitor, relayConversationState } from "./subscribers/shopify-visitor-relay";

const config = { name: "conversation-service", port: parseInt(process.env.PORT || "4002", 10) };
const app = createServiceApp(config);
const httpServer = createServer(app);

// Initialize Socket.IO
initSocket(httpServer);

// Subscribe to cross-service events and relay to Socket.IO.
// This is pure projection - no side effects, no DB writes. Voice-copilot
// writes final VOICE-channel messages directly to Postgres via its
// StreamRouter.PersistenceSink; we only forward the events to browsers.
//
// ROUTING. `data.channel` names the room this event is FOR when it is shaped
// like a room (lib/socket-bridge.ts); everything else broadcasts to the tenant.
//
// This bridge used to emit everything to `tenant:{id}` unconditionally, which
// meant the routing targets that publishers had been setting since Phase 3 were
// read by nobody. Nine events declared a conversation or agent target and every
// one of them went to every open tab in the tenant - including `coaching.hint`,
// which is private feedback about one person's performance. The publishers were
// right; nothing was listening.
//
// Note what this means for the obvious version of this fix: moving a publisher
// onto `channels.conversation(id)` accomplishes nothing on its own, because the
// bus envelope has no target field - `publishConvEvent` writes the channel into
// `data` as a hint and THIS is the only code that can honour it.
subscribeToEvents((event) => {
  try {
    // The web chat's "what the bot is doing now" (2026-12-15): to the visitor's own room, as well.
    relayPhaseToVisitor(getIO(), event);
    relayBusEvent(getIO(), event);
  } catch {
    // Socket not ready yet - event is dropped (acceptable per MVP spec)
  }
});

// Shopify Live Chat: project the same events into the storefront
// visitor's own room. Reuses this transport instead of adding a second
// one; the projection strips everything a shopper must not see.
subscribeToEvents((event) => {
  relayToVisitor(event).catch((err) => {
    console.warn("[shopify-visitor-relay] threw:", (err as { message?: string })?.message ?? err);
  });
  relayConversationState(event);
});

// Backend safety net: when a voice session ends (browser close, drop, reaper),
// close the linked conversation so it doesn't stay OPEN in the inbox. The
// frontend also closes optimistically on the hangup button - both paths are
// idempotent because close() is a no-op when status === "CLOSED".
subscribeToEvents((event) => {
  handleVoiceSessionEnded(event).catch((err) => {
    console.warn("[voice-auto-close] handler threw:", (err as { message?: string })?.message ?? err);
  });
});

// Serve uploaded media files
const uploadsDir = process.env.UPLOADS_DIR || path.resolve(process.cwd(), "uploads");

// Same boot probe the incoming worker runs, for the same reason. This service
// is the one that SERVES attachments and also the one that stores an agent's
// own uploads, so a root-owned volume breaks it in both directions - and did,
// silently, until it was found by hand. See packages/shared/src/lib/media-storage.ts.
const uploadsProbe = probeUploadsDir(uploadsDir);
if (!uploadsProbe.ok) {
  console.error(describeUploadsProbe(uploadsProbe, "conversation"));
  reportOperationalFailure({
    errorCode: ERROR_CODES.media_storage_unwritable,
    domain: "media",
    service: "conversation",
    context: { dir: uploadsProbe.dir, reason: uploadsProbe.reason ?? "unknown" },
  });
} else {
  console.log(describeUploadsProbe(uploadsProbe, "conversation"));
}

// The widget's logo and cover (W3/W4): a signed-in POST, before the static files.
// Tenant delete: remove its stored files by name (internal key, not under /api).
app.use(internalUploadsRouter(uploadsDir));
// A chat visitor's image, handed over by ai after its session check (internal key, not under /api).
app.use(internalVisitorImagesRouter(uploadsDir));
app.use(internalImportAttachmentsRouter(uploadsDir));
app.use(internalRelevanceRouter());
app.use(internalAiTagsRouter());
app.use(internalVoiceCallerRouter());
// A deleted channel's conversations: auth's delete queues the purge (internal key, not under /api).
app.use(internalChannelPurgeRouter);
app.use("/api/uploads", widgetImagesRouter(uploadsDir));
app.use("/api/uploads", uploadsStatic(uploadsDir));
// Short-lived signed media links for providers that fetch with no login (Meta,
// Slack); before any auth on purpose (2026-10-10). Rate limited by the app-wide
// /api/ limiter in createServiceApp.
app.get("/api/media/s/:messageId", signedMediaHandler(uploadsDir));

// Routes
// Before the conversation routes: "/channel-purge" is not a conversation id.
app.use("/api/conversations/channel-purge", channelPurgeRouter);
app.use("/api/conversations", conversationRoutes);
app.use("/api/conversations", messageRoutes);
app.use("/api/templates", templateRoutes);
app.use("/api/tags", tagRoutes);
app.use("/api/broadcasts", broadcastRoutes);
app.use("/api/scheduled-messages", scheduledMessageRoutes);
// Before the contacts router: its "/:id" must not shadow /insights and /tags.
// Public, the signed token is its identity: before the authenticated routers.
app.use("/api/contacts", unsubscribeRoutes);
app.use("/api/contacts", contactInsightsRoutes);
app.use("/api/contacts", contactRoutes);
app.use("/api/gdpr/contacts", gdprContactsRoutes);
app.use("/api/identity", customerNotesRoutes);
app.use("/api/identity", identityRoutes);
app.use("/api/approvals", approvalRoutes);
app.use("/api/audiences", audienceRoutes);
app.use("/api/tenant-settings", tenantSettingsRoutes);
app.use("/api/business-policies", businessPolicyRoutes);
app.use("/api/policy-decisions", policyDecisionRoutes);
app.use("/api/voice-sessions", voiceSessionsRoutes);
app.use("/api/voice-channels", voiceChannelsRoutes);
app.use("/api/auto-buy", autoBuyRoutes);

// NOTE: Outgoing message worker has been extracted to @chatcenter/outgoing-worker service
// for independent scaling. This service is now API + WebSocket only.

httpServer.listen(config.port, () => {
  console.log(`[${config.name}] running on port ${config.port} (build ${process.env.BUILD_SHA || "dev"})`);
});

export { app, httpServer };

startChannelPurgeWorker();
