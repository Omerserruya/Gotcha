import { createServiceApp, startService } from "@chatcenter/shared";
import internalVoiceSampleRoutes from "./routes/internal-voice-sample";
import internalVoiceLearnRoutes from "./routes/internal-voice-learn";
import internalRelevanceRoutes from "./routes/internal-relevance";
import aiAssistRoutes from "./routes/ai-assist";
import knowledgeRoutes from "./routes/knowledge";
import cannedRepliesRoutes from "./routes/canned-replies";
import productsIndexRoutes from "./routes/products-index";
import instagramContentRoutes, { internalRouter as instagramContentInternalRoutes } from "./routes/instagram-content";
import commentJudgeInternalRoutes from "./routes/comment-judge";
import knowledgeIngestRoutes from "./routes/knowledge-ingest";
import knowledgeOauthRoutes from "./routes/knowledge-oauth";
import productVideosInternalRoutes from "./routes/product-videos-internal";
import systemChatRoutes from "./routes/system-chat";
import toolRoutes from "./routes/tools";
import integrationRoutes from "./routes/integrations";
import crmOauthRoutes from "./routes/crm-oauth";
import calendarOauthRoutes from "./routes/calendar-oauth";
import woocommerceOauthRoutes from "./routes/woocommerce-oauth";
import schedulerAdminRoutes from "./routes/scheduler-admin";
import funnelAdminRoutes from "./routes/funnel-admin";
import stageAdminRoutes from "./routes/stage-admin";
import actionContractsAdminRoutes from "./routes/action-contracts-admin";
import customApiAdminRoutes from "./routes/custom-api-admin";
import mcpServerRoutes from "./routes/mcp-servers";
import customDbAdminRoutes from "./routes/custom-db-admin";
import connectorsAdminRoutes from "./routes/connectors-admin";
import mondayOrderStatusRoutes from "./routes/monday-order-status";
import agentScoreRoutes from "./routes/agent-scores";
import aiAgentRoutes from "./routes/ai-agents";
import agentSkillRoutes from "./routes/agent-skills";
import businessSkillRoutes from "./routes/business-skills";
import aiAgentBuilderRoutes from "./routes/ai-agent-builder";
import aiSkillsRoutes from "./routes/ai-skills";
import routerRuleRoutes from "./routes/router-rules";
import flowCanvasRoutes from "./routes/flow-canvas";
import usageRoutes from "./routes/usage";
import embeddedChatRouter from "./routes/embedded-chat";
import shopifyChatPublicRoutes from "./routes/shopify-chat-public";
import shopifyChatInstallRoutes from "./routes/shopify-chat-install";
import shopifyInstallRoutes from "./routes/shopify-install";
import shopifyCustomAppRoutes from "./routes/shopify-custom-app";
import shopifyWebhookRoutes from "./routes/shopify-webhooks";
import shopifyLiveChatRoutes from "./routes/shopify-live-chat";
import websiteWidgetRoutes from "./routes/website-widget";
import woocommercePluginRoutes from "./routes/woocommerce-plugin";
import assistantThreadRoutes from "./routes/assistant-threads";
import actionPlannerRoutes from "./routes/action-planner";
import toolPermissionRoutes from "./routes/tool-permissions";
import integrationWorkspaceRoutes from "./routes/integration-workspace";
import toolPolicyMigrationRoutes from "./routes/tool-policy-migration";
import aiDebugRoutes from "./routes/ai-debug";
import aiBotRoutes from "./routes/ai-bot";
import agentLoopResumeRoutes from "./routes/agent-loop-resume";
import agentRoutes from "./routes/agent";
import crmPanelRoutes from "./routes/crm-panel";
import postConversationConfigRoutes from "./routes/post-conversation-config";
import industryPacksRoutes from "./routes/industry-packs";
import fieldDefinitionsRoutes from "./routes/field-definitions";
import intelligenceReviewsRoutes from "./routes/intelligence-reviews";
import historicalImportRoutes from "./routes/historical-import";
import glassixImportRoutes from "./routes/glassix-import";
import learningRoutes from "./routes/learning";
import customerSnapshotRoutes from "./routes/customer-snapshot";
import crmAutoLinkRoutes from "./routes/crm-auto-link";
import customerSummaryRoutes from "./routes/customer-summary";
import commerceContextRoutes from "./routes/commerce-context";
import customerCommerceRoutes from "./routes/customer-commerce";
import commerceMeasurementRoutes from "./routes/commerce-measurement";
import copilotOutcomesRoutes from "./routes/copilot-outcomes";
import reasonerShadowRoutes from "./routes/reasoner-shadow";
import decisionTimelineRoutes from "./routes/decision-timeline";
import customerCardRoutes from "./routes/customer-card";
import unansweredQuestionRoutes from "./routes/unanswered-questions";
import gdprInternalRoutes from "./routes/gdpr-internal";
import automationActionsInternalRoutes from "./routes/automation-actions-internal";
import konimboInternalRoutes from "./routes/konimbo-internal";
import wooProductEventsInternalRoutes from "./routes/woo-product-events-internal";
import onboardingRulesInternalRoutes from "./routes/onboarding-rules-internal";
import { startKonimboSync } from "./services/konimbo-events.service";
import { startWooCartPoller } from "./services/woo-cart-poller.service";
import { detectCommerceTables } from "./services/commerce-measure/store";
import { startLiveVoiceAuto } from "./services/live-voice.service";
import { startWooCacheWarmer } from "./services/woo-cache-warmer.service";
import { setProvider } from "./services/ai-assist.service";
import { OpenAIProvider } from "./services/openai.provider";
import { initAIService, getDefaultModel } from "./services/ai.service";
import { startLiveRunnerSupervisor } from "./services/intelligence";
import {
  startPostCallQAWorker,
  startPostCallQATrigger,
  startPostCallAnalyzeWorker,
} from "./workers/post-call";
import postCallRoutes from "./routes/post-call";
// Register all provider adapters at startup. Imports trigger
// registerAdapter() side-effects in each connector file.
import "./services/connectors";

// Surface the Shopify Admin API version at boot. Validates the format (throws
// on a malformed override) and warns when the pin is outside this build's
// known-supported set. Without this the version was invisible until someone
// read the adapter source. See packages/shared/src/lib/shopify-api-version.ts.
import { reportShopifyApiVersion } from "@chatcenter/shared";
reportShopifyApiVersion();

// Initialize central AI service (MUST be done before provider)
if (process.env.OPENAI_API_KEY) {
  initAIService({
    apiKey: process.env.OPENAI_API_KEY,
    baseURL: process.env.OPENAI_BASE_URL || undefined,
    defaultModel: process.env.OPENAI_DEFAULT_MODEL || undefined,
    defaultEmbeddingModel: process.env.EMBEDDING_MODEL || undefined,
  });

  setProvider(new OpenAIProvider(
    process.env.OPENAI_API_KEY,
    process.env.OPENAI_BASE_URL || undefined,
    getDefaultModel(),
  ));
  console.log("AI provider: OpenAI initialized (model: %s)", getDefaultModel());
} else {
  console.warn("AI provider: No OPENAI_API_KEY set - using stub provider");
}

const config = {
  name: "ai-service",
  port: parseInt(process.env.PORT || "4006", 10),
  // The Shopify storefront surface answers many merchant origins and owns
  // its own CORS, including preflight. The service-wide policy would pin
  // every response to FRONTEND_URL with credentials on, and would end the
  // OPTIONS request before the router's origin check ever ran.
  publicCorsPaths: ["/api/shopify-chat"],
  // The onboarding scan sends every relevant page of a site in one extraction request (2026-12-15: up to about
  // 200 pages, not 10). The default 100kb would refuse that with a 413.
  jsonLimit: "4mb",
};
const app = createServiceApp(config);

app.use("/api", internalVoiceSampleRoutes);
app.use("/api", internalVoiceLearnRoutes);
app.use("/api", internalRelevanceRoutes);
app.use("/api/ai-assist", aiAssistRoutes);
app.use("/api/knowledge-bases", knowledgeRoutes);
// Before /api/products: the brand's Instagram content and its matched products (Instagram plan P2, F2.1).
app.use("/api/products/instagram-content", instagramContentRoutes);
app.use("/api/products", productsIndexRoutes);
app.use("/api", knowledgeIngestRoutes);
app.use("/api/knowledge", knowledgeOauthRoutes);
app.use("/api/internal/videos", productVideosInternalRoutes);
app.use("/api/internal/instagram-content", instagramContentInternalRoutes);
// The comment judge (P4): outside /api, so the gateway never routes to it (Backend-Team 12-14).
app.use("/internal/comment-judge", commentJudgeInternalRoutes);
app.use("/api/system-chat", systemChatRoutes);
app.use("/api/tools", toolRoutes);
// CRM OAuth (Zoho) must mount BEFORE integrationRoutes - the latter applies
// `authenticate` to its entire router, which would reject Zoho's unauthenticated
// /callback redirect. Public routes here validate a JWT state param instead.
app.use("/api/integrations", crmOauthRoutes);
// Calendar OAuth - same rationale as crmOauthRoutes: callback runs without
// the dashboard's bearer token, so it must mount before integrationRoutes.
app.use("/api/integrations", calendarOauthRoutes);
// WooCommerce key-generation flow - the store POSTs to an unauthenticated
// callback, so it too must mount before integrationRoutes.
app.use("/api/integrations", woocommerceOauthRoutes);
// Monday order-status setup: its own gates, before integrationRoutes' router-level one.
app.use("/api/integrations", mondayOrderStatusRoutes);
app.use("/api/integrations", integrationRoutes);
app.use("/api/scheduler", schedulerAdminRoutes);
app.use("/api", funnelAdminRoutes);
app.use("/api", stageAdminRoutes);
app.use("/api", actionContractsAdminRoutes);
app.use("/api", customApiAdminRoutes);
app.use("/api", mcpServerRoutes);
app.use("/api", customDbAdminRoutes);
// Shopify installation. Mounted BEFORE connectorsAdminRoutes: the public
// install handler must not be shadowed by that router's authenticated
// `/connectors/:slug/...` patterns, which would answer 401 to Shopify.
app.use("/api", shopifyInstallRoutes);
app.use("/api", shopifyCustomAppRoutes);
app.use("/api", connectorsAdminRoutes);
app.use("/api/agent-scores", agentScoreRoutes);
// Mount the builder BEFORE ai-agents so its routes (/builder/*) resolve
// before ai-agents' `GET /:id` could shadow them.
app.use("/api/ai-agents/builder", aiAgentBuilderRoutes);
// Business skills (AI Studio, design 6). agent-skills sits beside ai-agents
// under the same prefix: /:id/skills has more segments than its /:id.
app.use("/api/ai-agents", agentSkillRoutes);
app.use("/api/business-skills", businessSkillRoutes);
app.use("/api/ai-agents", aiAgentRoutes);
app.use("/api/ai-skills", aiSkillsRoutes);
app.use("/api/router-rules", routerRuleRoutes);
app.use("/api/flow-canvas", flowCanvasRoutes);
app.use("/api/usage", usageRoutes);
app.use("/api/embedded-chat", embeddedChatRouter);
// Public storefront surface - unauthenticated by design, guarded by
// (public channel key + Origin + signed visitor session). Mounted before
// the authenticated admin router so neither can shadow the other.
// Shopify CHAT app: install handshake, tenant binding and webhooks. Mounted
// at /api because the routes carry their own prefixes and must sit beside
// the Core connector routes without inheriting their auth.
app.use("/api", shopifyChatInstallRoutes);
app.use("/api", shopifyWebhookRoutes);
app.use("/api/shopify-chat", shopifyChatPublicRoutes);
app.use("/api/shopify-live-chat", shopifyLiveChatRoutes);
app.use("/api/website-widget", websiteWidgetRoutes);
app.use("/api/woocommerce-plugin", woocommercePluginRoutes);
app.use("/api/assistant", assistantThreadRoutes);
app.use("/api/action-planner", actionPlannerRoutes);
app.use("/api/tool-permissions", toolPermissionRoutes);
// Integrations & Tools workspace: composed sidebar + per-integration tool policy.
app.use("/api/integration-workspace", integrationWorkspaceRoutes);
app.use("/api/tool-policy-migration", toolPolicyMigrationRoutes);
app.use("/api/ai-debug", aiDebugRoutes);
app.use("/api/ai-bot", aiBotRoutes);
app.use("/api/agent-loop", agentLoopResumeRoutes);
app.use("/api/agent", agentRoutes);
app.use("/api/crm", crmPanelRoutes);
app.use("/api/post-conversation-config", postConversationConfigRoutes);
app.use("/api/industry-packs", industryPacksRoutes);
app.use("/api/field-definitions", fieldDefinitionsRoutes);
app.use("/api/intelligence-reviews", intelligenceReviewsRoutes);
// Before the generic router: its /:id would take "glassix".
app.use("/api/historical-imports/glassix", glassixImportRoutes);
app.use("/api/historical-imports", historicalImportRoutes);
// Daily learning from the team's own replies (item 2): reads, undo, the switch.
app.use("/api/learning", learningRoutes);
app.use("/api/canned-replies", cannedRepliesRoutes);
app.use("/api/customer-snapshot", customerSnapshotRoutes);
app.use("/api/crm", crmAutoLinkRoutes);
app.use("/api/customer-summary", customerSummaryRoutes);
// Before commerce-context: its "/:conversationId" must not shadow /customers/*.
app.use("/api/commerce-context/customers", customerCommerceRoutes);
// Before the commerce-context router: its GET /:conversationId would take "measurement".
app.use("/api/commerce-context/measurement", commerceMeasurementRoutes);
app.use("/api/commerce-context", commerceContextRoutes);
app.use("/api/reasoner-shadow", reasonerShadowRoutes);
app.use("/api/decision-timeline", decisionTimelineRoutes);
app.use("/api", customerCardRoutes);
app.use("/api", unansweredQuestionRoutes);
app.use("/api/gdpr-internal", gdprInternalRoutes);
app.use("/api/internal/automation-actions", automationActionsInternalRoutes);
app.use("/api/internal/konimbo", konimboInternalRoutes);
app.use("/api/internal/woocommerce", wooProductEventsInternalRoutes);
app.use("/api/internal/onboarding", onboardingRulesInternalRoutes);
// Cart left behind on WooCommerce stores (no cart webhook exists): polls only
// workspaces that have a live cart automation.
startWooCartPoller();
// Commerce measurement: find its tables now, so the first reply after a start already carries the gc token.
void detectCommerceTables().catch(() => undefined);
// A voice, once, for the tenants LIVE_VOICE_AUTO_TENANTS names (off when empty).
startLiveVoiceAuto();
// The store caches a search needs, warmed off the customer's turn (reply engine tenants).
startWooCacheWarmer();
startKonimboSync();
app.use("/api/copilot", copilotOutcomesRoutes);
app.use("/api", postCallRoutes);

// Two voice-copilot pipelines run in parallel:
//   - Phase 3 (legacy): voice-copilot-subscriber → scheduleAssistTrigger
//     → publishEvent("voice.copilot.suggestions"). The chat-shaped
//     suggestions the frontend's "copilot" panel has shown for months.
//   - Phase 4 (new): LiveAnalysisRunner supervisor → publishConvEvent
//     "voice.frame.updated" with structured ConversationStateFrames.
//     Frontend bridges frame.suggestedActions[] into the same panel.
// Both are loaded so the panel keeps working even if Phase 4 has a
// silent failure (LLM error, prompt issue, missing field). Once Phase 4
// is fully verified end-to-end the subscriber can be removed cleanly.
import { startVoiceCopilotSubscriber } from "./services/voice-copilot-subscriber";
import { startVoicePostCallWorker } from "./workers/voice-postcall";
import { startPostChatSubscriber } from "./workers/post-chat/subscriber";
import { startIntelligenceLiveSubscriber } from "./workers/intelligence-live/subscriber";
import { startCommerceCacheSubscriber } from "./services/commerce-cache-subscriber";
// Chat copilot suggestions are generated on a customer message, never on open.
import { startCopilotSuggestionsSubscriber } from "./workers/copilot-suggestions/subscriber";
startVoiceCopilotSubscriber();
startCopilotSuggestionsSubscriber();
startVoicePostCallWorker();
startPostChatSubscriber();
import { startConversationAnalysisSweeper } from "./services/conversation-analysis.service";
startConversationAnalysisSweeper().catch((err) => console.error("[conversation-analysis] sweeper failed to start:", err?.message));
// Daily learning: loading the module sets the learning runner (learning-port.ts) the Command Center calls.
import { startDailyLearning } from "./services/learning/daily-learning.service";
startDailyLearning().catch((err) => console.error("[daily-learning] job failed to start:", err?.message));
startIntelligenceLiveSubscriber();
startCommerceCacheSubscriber();
startLiveRunnerSupervisor();

// Voice-flow runner - bridges live-call events into ChatbotFlow rows with
// channel=VOICE so admins manage call automations alongside chat flows.
// See services/ai/src/services/voice-flow/voice-flow-runner.ts.
import { startVoiceFlowRunner } from "./services/voice-flow/voice-flow-runner";
startVoiceFlowRunner();

// Phase 5: Post-Call Mode A QA. Trigger enqueues a QA job on every
// voice.session.ended; worker scores against persisted CallAnalysis.frames,
// writes a QAScore row, emits qa.scored. Independent of the live path -
// can fail without affecting active calls.
startPostCallQAWorker();
startPostCallQATrigger();

// Phase 6: Post-Call Mode B (async analysis). Worker drives the analyze
// queue: drained from POST /api/post-call/analyze submissions. V1 supports
// pasted transcripts via UploadedTranscriptSource; recording-URL ingest
// requires a WhisperClient implementation (Phase 6.x).
startPostCallAnalyzeWorker();

// Knowledge-base auto-sync: hourly background re-sync of connected Google Drive
// / Confluence sources. Change-aware (skips unchanged pages/files) so it only
// re-embeds what actually changed. See services/knowledge-sync.service.ts.
import { startKnowledgeSyncScheduler } from "./services/knowledge-sync.service";
startKnowledgeSyncScheduler();
// Product index: every connected store's catalogue for search by meaning, synced every 4 hours. Runs only
// with PRODUCT_INDEX_SEARCH on. See services/product-index-sync.service.ts.
import { startProductIndexScheduler } from "./services/product-index-sync.service";
startProductIndexScheduler();
// Product photos described once for matching a customer's picture (Instagram plan P2). VISUAL_DESCRIBE=off turns it off.
import { startVisualDescribeScheduler } from "./services/visual-match.service";
startVisualDescribeScheduler().catch((err) => console.error("[visual-describe] failed to start:", err?.message));
import { startBoughtTogetherScheduler } from "./services/bought-together.service";
startBoughtTogetherScheduler().catch((err) => console.error("[bought-together] failed to start:", err?.message));
// A feature that went quiet (2026-12-14): daily at noon, a feature with calls yesterday and none today is reported.
import { startFeatureSilenceScheduler } from "./services/feature-silence.service";
startFeatureSilenceScheduler().catch((err) => console.error("[feature-silence] failed to start:", err?.message));
// Relevance labels for every conversation of every tenant unless RELEVANCE_CLASSIFY_EXCLUDE names it ("*" = none).
import { startRelevanceWorker } from "./workers/relevance/worker";
startRelevanceWorker();

// Historical Intelligence Import: the multi-stage analysis of a business's
// imported conversation history. Ingest happens in incoming-worker; everything
// that calls an LLM lives here, per the repository rule. The watchdog closes
// out imports whose 24-hour Meta window expired without finishing.
// See docs/architecture/historical-intelligence-import.md.
import {
  startHistoricalIntelligenceWorker,
  startHistoricalImportWatchdog,
} from "./workers/historical-intelligence/worker";
startHistoricalIntelligenceWorker();
startHistoricalImportWatchdog();

// Data-retention purge: repeatable BullMQ job (RETENTION_PURGE_CRON, default
// daily 03:30) executing tenant policies + platform env defaults. Without this
// the retention machinery existed but nothing ever invoked it.
import { startRetentionScheduler } from "./services/retention-purge.service";
startRetentionScheduler();

startService(app, config);
export { app };
