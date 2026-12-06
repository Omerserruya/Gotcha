import { Router, Request, Response } from "express";
import { prisma, authenticate, resolveTenant, requireActiveTenant, requireOnboardingOrActiveTenant, requirePermissionOrRole, requireEntitlement, requireCapacity, mintOAuthState, consumeOAuthState,
  resolveAppPublicUrl, encryptCredentials, decryptCredentials, isEncrypted,
} from "@chatcenter/shared";
import * as confluenceService from "../services/confluence.service";
import * as googleDriveService from "../services/google-drive.service";
import { syncVideoManifest, videoCards, saveVideoEntry, deleteVideoEntry, VideoEntryError, normalizeVideoName, type VideoCard } from "../services/product-video.service";

const router = Router();

// 2026-10-09: starting a knowledge connect is a knowledge write, gated like
// every other write in routes/knowledge.ts. Role ADMIN alone refused a member
// who holds ai:knowledge:write; ADMIN still passes via the role fallback.
const canWriteKnowledge = requirePermissionOrRole("ai:knowledge:write", "ADMIN");

/**
 * Where a connect lands: an existing base (kbId) or a NEW base named
 * newBaseName that the callback creates only once the provider's token
 * exchange worked (2026-10-09: Confluence, unconfigured or abandoned at the
 * provider, left an empty base behind because v2 created it first).
 */
function connectTarget(req: Request): { kbId?: string; newBaseName?: string } | null {
  const kbId = typeof req.query.kbId === "string" && req.query.kbId ? req.query.kbId : undefined;
  if (kbId) return { kbId };
  const name = typeof req.query.newBaseName === "string" ? req.query.newBaseName.trim().slice(0, 120) : "";
  return name ? { newBaseName: name } : null;
}

/**
 * A new base is held to the same entitlement and capacity as POST
 * /knowledge-bases, checked at init (the callback has no session to answer).
 */
const knowledgeBaseEntitled = requireEntitlement("ai.knowledge_base");
const knowledgeBaseCapacity = requireCapacity("limit:knowledge_sources", (tenantId) => prisma.knowledgeBase.count({ where: { tenantId } }));
function whenNewBase(mw: (req: Request, res: Response, next: () => void) => unknown) {
  return (req: Request, res: Response, next: () => void) => (connectTarget(req)?.newBaseName ? mw(req, res, next) : next());
}

/** The base this callback writes to: the existing one, or the new one, created now. */
async function resolveCallbackBase(tenantId: string, claims: { kbId?: string; newBaseName?: string }): Promise<string> {
  if (claims.kbId) return claims.kbId;
  const kb = await prisma.knowledgeBase.create({ data: { tenantId, name: claims.newBaseName!, description: null } });
  return kb.id;
}

/**
 * Read a stored refresh token without caring how it was stored.
 *
 * Drive credentials are encrypted now; rows written before that are plain JSON.
 * Both have to be readable or a quiet re-auth would look like a first connect
 * and lose the grant. Returns undefined rather than throwing: an unreadable
 * blob just means we must ask for consent again.
 */
function readRefreshToken(credentials: unknown): string | undefined {
  try {
    if (typeof credentials === "string") {
      if (!isEncrypted(credentials)) return undefined;
      return decryptCredentials(credentials).refreshToken || undefined;
    }
    return (credentials as any)?.refreshToken || undefined;
  } catch {
    return undefined;
  }
}

function hasRefreshToken(credentials: unknown): boolean {
  return Boolean(readRefreshToken(credentials));
}

/**
 * Normalise what the client picked into the stored source shape.
 *
 * Accepts the structured `sources` array and the original `fileIds` array. Only
 * the fields the server actually trusts are carried over: sync state belongs to
 * the server, so a client cannot post itself a "synced" badge.
 */
function parseRequestedSources(body: any): googleDriveService.DriveSource[] {
  if (Array.isArray(body?.sources)) {
    return body.sources
      .filter((s: any) => s && typeof s.id === "string" && s.id)
      .map((s: any) => {
        const kind: googleDriveService.DriveSourceKind = s.kind === "folder" ? "folder" : "file";
        return {
          key: googleDriveService.sourceKey(kind, s.id),
          kind,
          id: s.id,
          name: typeof s.name === "string" && s.name ? s.name : s.id,
          driveId: typeof s.driveId === "string" && s.driveId ? s.driveId : undefined,
          mimeType: typeof s.mimeType === "string" ? s.mimeType : undefined,
        };
      });
  }

  if (Array.isArray(body?.fileIds)) {
    return body.fileIds
      .filter((id: any) => typeof id === "string" && id)
      .map((id: string) => ({
        key: googleDriveService.sourceKey("file", id),
        kind: "file" as const,
        id,
        name: id,
      }));
  }

  return [];
}


// ─── Where a knowledge OAuth round-trip lands ───────────────

// Allow-listed `flow` values, signed into the state - never a return URL from
// the browser. `redesign_studio` lands in the redesigned app's knowledge page.
const KNOWLEDGE_FLOWS = new Set(["onboarding", "redesign_studio"]);
function parseKnowledgeFlow(raw: unknown, allowed: ReadonlySet<string> = KNOWLEDGE_FLOWS): string | undefined {
  return typeof raw === "string" && allowed.has(raw) ? raw : undefined;
}

// Fixed, not read from anywhere a request reaches: must equal frontend-v2's
// NEXT_PUBLIC_BASE_PATH.
// The app has been at the root since 2026-10-21 (it was under /v2; the
// gateway 301s any old /v2 link).
const REDESIGN_BASE_PATH = "";
const KNOWLEDGE_WAY: Record<string, string> = { google_drive: "drive", confluence: "confluence" };

/** Failure codes a redesign-flow callback may put in its redirect. Closed. */
const KNOWLEDGE_FAILURE_CODES = new Set(["denied", "token_exchange_failed", "no_accessible_site", "callback_error"]);

function redesignKnowledgeUrl(provider: string, query: Record<string, string> = {}): string {
  const base = resolveAppPublicUrl(process.env);
  const params = new URLSearchParams({ add: "1", way: KNOWLEDGE_WAY[provider] ?? provider });
  if (query.error) params.set("error", KNOWLEDGE_FAILURE_CODES.has(query.error) ? query.error : "callback_error");
  else params.set("connected", "1");
  return `${base}${REDESIGN_BASE_PATH}/studio/knowledge?${params.toString()}`;
}

/**
 * A failure AFTER the state verified: the redesign flow gets a redirect it can
 * render with a closed error code; every other flow keeps exactly the JSON
 * error it always had.
 */
function knowledgeFail(
  res: Response,
  provider: string,
  flow: string | undefined,
  status: number,
  code: string,
  legacyBody: Record<string, unknown>,
): void {
  if (flow === "redesign_studio") {
    res.redirect(redesignKnowledgeUrl(provider, { error: code }));
    return;
  }
  res.status(status).json(legacyBody);
}

/**
 * The user pressed Cancel at the provider (`?error=`, no code). Verify and
 * spend the state to learn the flow: the redesign flow lands on error=denied,
 * anything else - including a state that does not verify - gets the response
 * this callback always gave. Returns true when it answered.
 */
async function knowledgeDenied(req: Request, res: Response, provider: string): Promise<boolean> {
  const state = req.query.state;
  if (!req.query.error || req.query.code || typeof state !== "string" || !state) return false;
  const consumed = await consumeOAuthState<{ flow?: string }>(state, provider);
  if (!consumed.ok || consumed.claims?.flow !== "redesign_studio") {
    res.status(400).json({ error: "Missing code or state" });
    return true;
  }
  res.redirect(redesignKnowledgeUrl(provider, { error: "denied" }));
  return true;
}

// ─── Confluence OAuth ───────────────────────────────────────

router.get("/oauth/confluence/init", authenticate, resolveTenant, requireActiveTenant(), canWriteKnowledge, whenNewBase(knowledgeBaseEntitled), whenNewBase(knowledgeBaseCapacity), (req: Request, res: Response) => {
  const clientId = process.env.CONFLUENCE_CLIENT_ID;
  const redirectUri = process.env.CONFLUENCE_REDIRECT_URI;
  if (!clientId || !redirectUri) {
    res.status(409).json({ error: "Confluence OAuth not configured", code: "NOT_CONFIGURED" });
    return;
  }

  const target = connectTarget(req);
  if (!target) { res.status(400).json({ error: "kbId or newBaseName is required" }); return; }

  // Single-use state (shared store): the jti is burned on callback so a
  // captured state cannot be replayed within its TTL.
  const { state } = mintOAuthState({
    tenantId: req.tenantId!, provider: "confluence", ...target, userId: (req as any).userId,
    flow: parseKnowledgeFlow(req.query.flow, new Set(["redesign_studio"])),
  });

  const scopes = "read:confluence-content.all read:confluence-space.summary offline_access";
  const authUrl = `https://auth.atlassian.com/authorize?audience=api.atlassian.com&client_id=${clientId}&scope=${encodeURIComponent(scopes)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&response_type=code&prompt=consent`;

  res.json({ url: authUrl });
});

router.get("/oauth/confluence/callback", async (req: Request, res: Response) => {
  let flow: string | undefined;
  try {
    if (await knowledgeDenied(req, res, "confluence")) return;
    const { code, state } = req.query;
    if (!code || !state) { res.status(400).json({ error: "Missing code or state" }); return; }

    const consumed = await consumeOAuthState<{ tenantId: string; kbId?: string; newBaseName?: string; flow?: string }>(state as string, "confluence");
    if (!consumed.ok) {
      console.warn(`[confluence oauth] state rejected: ${consumed.reason}`);
      res.status(400).json({ error: consumed.reason === "replayed" ? "state already used" : "invalid state" });
      return;
    }
    const { tenantId } = consumed.claims;
    flow = consumed.claims.flow;

    const clientId = process.env.CONFLUENCE_CLIENT_ID!;
    const clientSecret = process.env.CONFLUENCE_CLIENT_SECRET!;
    const redirectUri = process.env.CONFLUENCE_REDIRECT_URI!;

    // Exchange code for tokens
    const tokenRes = await fetch("https://auth.atlassian.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });

    if (!tokenRes.ok) {
      const err = await tokenRes.text();
      console.error("[Confluence OAuth] Token exchange failed:", err);
      knowledgeFail(res, "confluence", flow, 400, "token_exchange_failed", { error: "Token exchange failed" });
      return;
    }

    const tokens: any = await tokenRes.json();

    // Get accessible resources (cloudId)
    const resourcesRes = await fetch("https://api.atlassian.com/oauth/token/accessible-resources", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const resources: any[] = await resourcesRes.json() as any[];
    if (!resources.length) {
      knowledgeFail(res, "confluence", flow, 400, "no_accessible_site", { error: "No accessible Confluence sites found" });
      return;
    }

    const site = resources[0];
    // Only now, with a working grant, does a new base come into being.
    const kbId = await resolveCallbackBase(tenantId, consumed.claims);

    await (prisma as any).knowledgeIntegration.create({
      data: {
        tenantId,
        knowledgeBaseId: kbId,
        provider: "confluence",
        // Encrypted, like Drive's. These were stored as a plain object.
        credentials: confluenceService.writeConfluenceCredentials({
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          cloudId: site.id,
          expiresAt: Date.now() + tokens.expires_in * 1000,
        }) as any,
        displayName: site.name || "Confluence",
        config: {},
      },
    });

    const frontendUrl = resolveAppPublicUrl(process.env);
    void frontendUrl;
    res.redirect(redesignKnowledgeUrl("confluence"));
  } catch (err: any) {
    console.error("[Confluence OAuth] Callback error:", err.message);
    knowledgeFail(res, "confluence", flow, 500, "callback_error", { error: "OAuth callback failed" });
  }
});

// ─── Google Drive OAuth ─────────────────────────────────────

// PENDING_ONBOARDING allowed: onboarding Movement 6 connects Drive before the
// tenant flips ACTIVE. `flow=onboarding` rides the state so the callback can
// land back on /setup instead of the app's knowledge page.
router.get("/oauth/google-drive/init", authenticate, resolveTenant, requireOnboardingOrActiveTenant(), canWriteKnowledge, whenNewBase(knowledgeBaseEntitled), whenNewBase(knowledgeBaseCapacity), async (req: Request, res: Response) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI;
  if (!clientId || !redirectUri) {
    res.status(409).json({ error: "Google Drive OAuth not configured", code: "NOT_CONFIGURED" });
    return;
  }

  const target = connectTarget(req);
  if (!target) { res.status(400).json({ error: "kbId or newBaseName is required" }); return; }
  const kbId = target.kbId;

  const { state } = mintOAuthState({
    tenantId: req.tenantId!, provider: "google_drive", ...target, userId: (req as any).userId,
    flow: parseKnowledgeFlow(req.query.flow),
  });

  // ONE scope. Folder sources are a standing subscription to a subtree,
  // including files that do not exist yet, and `drive.file` only ever grants
  // per-file access to what the user picked in that one session. It cannot
  // reach tomorrow's file, so it cannot back this feature.
  const scopes = "https://www.googleapis.com/auth/drive.readonly";

  // Google only returns a refresh token when it shows the consent screen. Force
  // it for a first connect or an explicit reconnect, and stay quiet otherwise -
  // re-consenting an admin who is already connected is noise, not security.
  const existing = kbId
    ? await prisma.knowledgeIntegration.findFirst({
        where: { tenantId: req.tenantId!, knowledgeBaseId: kbId, provider: "google_drive" },
        select: { credentials: true },
      })
    : null;
  const needsConsent = req.query.reconnect === "1" || !hasRefreshToken(existing?.credentials);

  const authUrl =
    `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code` +
    `&scope=${encodeURIComponent(scopes)}&state=${state}&access_type=offline` +
    (needsConsent ? "&prompt=consent" : "");

  res.json({ url: authUrl });
});

router.get("/oauth/google-drive/callback", async (req: Request, res: Response) => {
  let flow: string | undefined;
  try {
    if (await knowledgeDenied(req, res, "google_drive")) return;
    const { code, state } = req.query;
    if (!code || !state) { res.status(400).json({ error: "Missing code or state" }); return; }

    const consumed = await consumeOAuthState<{ tenantId: string; kbId?: string; newBaseName?: string; flow?: string }>(state as string, "google_drive");
    if (!consumed.ok) {
      console.warn(`[google_drive oauth] state rejected: ${consumed.reason}`);
      res.status(400).json({ error: consumed.reason === "replayed" ? "state already used" : "invalid state" });
      return;
    }
    const payload = consumed.claims;
    flow = payload.flow;
    const { tenantId } = payload;

    const clientId = process.env.GOOGLE_CLIENT_ID!;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET!;
    const redirectUri = process.env.GOOGLE_REDIRECT_URI!;

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code: code as string,
        redirect_uri: redirectUri,
      }),
    });

    if (!tokenRes.ok) {
      const err = await tokenRes.text();
      console.error("[Google Drive OAuth] Token exchange failed:", err);
      knowledgeFail(res, "google_drive", flow, 400, "token_exchange_failed", { error: "Token exchange failed" });
      return;
    }

    const tokens: any = await tokenRes.json();

    // Get user info for display name
    const userRes = await fetch("https://www.googleapis.com/drive/v3/about?fields=user", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const userInfo: any = userRes.ok ? await userRes.json() : null;
    // Only now, with a working grant, does a new base come into being.
    const kbId = await resolveCallbackBase(tenantId, payload);

    // Re-authorizing an already-connected knowledge base must land on the SAME
    // integration row. Creating a second one would fork the picked sources: the
    // scheduler would keep syncing the old row's selection while the UI showed
    // the new, empty one.
    const existing = await prisma.knowledgeIntegration.findFirst({
      where: { tenantId, knowledgeBaseId: kbId, provider: "google_drive" },
    });

    // Google omits refresh_token when it did not show the consent screen, which
    // is exactly the quiet re-auth path above. Dropping the stored one there
    // would silently turn a working connection into a one-hour connection.
    const previousRefreshToken = readRefreshToken(existing?.credentials);
    const credentials = encryptCredentials({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || previousRefreshToken,
      expiresAt: Date.now() + (tokens.expires_in || 3600) * 1000,
    });
    const displayName = userInfo?.user?.displayName || "Google Drive";

    if (existing) {
      await prisma.knowledgeIntegration.update({
        where: { id: existing.id },
        data: { credentials: credentials as any, displayName, isActive: true },
      });
    } else {
      await prisma.knowledgeIntegration.create({
        data: {
          tenantId,
          knowledgeBaseId: kbId,
          provider: "google_drive",
          credentials: credentials as any,
          displayName,
          config: {},
        },
      });
    }

    const frontendUrl = resolveAppPublicUrl(process.env);
    // Onboarding-initiated connects return to the wizard (Movement 6 resumes
    // via the persisted progress checkpoint); everything else to the app.
    res.redirect(
      payload.flow === "redesign_studio"
        ? redesignKnowledgeUrl("google_drive")
        : payload.flow === "onboarding"
          ? `${frontendUrl}/onboarding`
          : redesignKnowledgeUrl("google_drive"),
    );
  } catch (err: any) {
    console.error("[Google Drive OAuth] Callback error:", err.message);
    knowledgeFail(res, "google_drive", flow, 500, "callback_error", { error: "OAuth callback failed" });
  }
});

// ─── Integration API Routes (authenticated) ──────────────────

// PENDING_ONBOARDING allowed so the onboarding wizard can list the Drive
// integration, browse files, and trigger the first sync (admin-only, tenant-scoped).
// 2026-10-09: the knowledge write permission, like starting the connect (a
// writer who could connect Drive could not then browse or sync it).
router.use(authenticate, resolveTenant, requireOnboardingOrActiveTenant(), canWriteKnowledge);

// List integrations for a knowledge base
router.get("/kb/:kbId/integrations", async (req: Request, res: Response) => {
  try {
    const kb = await prisma.knowledgeBase.findFirst({
      where: { id: String(req.params.kbId), tenantId: req.tenantId! },
    });
    if (!kb) { res.status(404).json({ error: "Knowledge base not found" }); return; }

    const integrations = await prisma.knowledgeIntegration.findMany({
      where: { knowledgeBaseId: kb.id, tenantId: req.tenantId! },
      select: {
        id: true,
        provider: true,
        displayName: true,
        config: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: "desc" },
    });
    res.json({ data: integrations });
  } catch (err) {
    console.error("List integrations error:", err);
    res.status(500).json({ error: "Failed to list integrations" });
  }
});

// Delete (disconnect) integration.
//
// Two different requests hide behind one button, so they are two different
// calls: disconnecting stops the sync and keeps what was already learned, while
// `removeData=1` also deletes the documents and embeddings this integration
// produced. Defaulting to deletion would throw away a customer's knowledge base
// because they wanted to stop a sync.
router.delete("/integrations/:intId", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId! },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    let removed = 0;
    if (req.query.removeData === "1" && integration.provider === "google_drive") {
      removed = await googleDriveService.removeSourceData(integration as any, () => true);
    }

    await prisma.knowledgeIntegration.delete({ where: { id: integration.id } });
    res.json({ data: { deleted: true, removed } });
  } catch (err) {
    console.error("Delete integration error:", err);
    res.status(500).json({ error: "Failed to delete integration" });
  }
});

// ─── Confluence: list spaces ─────────────────────────────────

router.get("/integrations/:intId/confluence/spaces", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "confluence" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const spaces = await confluenceService.listSpaces(integration as any);
    res.json({ data: spaces });
  } catch (err: any) {
    console.error("List Confluence spaces error:", err.message);
    res.status(500).json({ error: "Failed to list spaces" });
  }
});

// ─── Confluence: list pages in space ─────────────────────────

router.get("/integrations/:intId/confluence/spaces/:key/pages", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "confluence" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const parentId = req.query.parentId as string | undefined;
    const pages = await confluenceService.listPages(integration as any, String(req.params.key), parentId);
    res.json({ data: pages });
  } catch (err: any) {
    console.error("List Confluence pages error:", err.message);
    res.status(500).json({ error: "Failed to list pages" });
  }
});

// ─── Confluence: sync spaces ─────────────────────────────────

router.post("/integrations/:intId/confluence/sync", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "confluence" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const { spaceKeys } = req.body;
    if (!spaceKeys?.length) { res.status(400).json({ error: "spaceKeys required" }); return; }

    // Remember the selected spaces + turn on auto-sync so the hourly scheduler
    // knows what to refresh. Mutate the in-memory config too, so syncSpace's own
    // config write (lastSyncAt) preserves these keys instead of dropping them.
    const cfg = (integration.config && typeof integration.config === "object" ? integration.config : {}) as Record<string, unknown>;
    const newConfig = { ...cfg, spaceKeys, autoSync: cfg.autoSync ?? true };
    await prisma.knowledgeIntegration.update({ where: { id: integration.id }, data: { config: newConfig } });
    (integration as any).config = newConfig;

    let totalImported = 0, totalUpdated = 0, totalSkipped = 0;
    for (const key of spaceKeys) {
      const result = await confluenceService.syncSpace(integration as any, key);
      totalImported += result.imported; totalUpdated += result.updated; totalSkipped += result.skipped;
    }

    res.json({ data: { imported: totalImported, updated: totalUpdated, skipped: totalSkipped } });
  } catch (err: any) {
    console.error("Confluence sync error:", err.message);
    res.status(500).json({ error: "Failed to sync" });
  }
});

// ─── Google Drive: list shared drives ────────────────────────

router.get("/integrations/:intId/drive/shared-drives", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const drives = await googleDriveService.listSharedDrives(integration as any);
    res.json({ data: drives });
  } catch (err: any) {
    console.error("List shared drives error:", err.message);
    res.status(500).json({ error: "Failed to list shared drives" });
  }
});

// ─── Google Drive: list files ─────────────────────────────────

router.get("/integrations/:intId/drive/files", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const folderId = req.query.folderId as string | undefined;
    const driveId = req.query.driveId as string | undefined;
    const files = await googleDriveService.listFiles(integration as any, folderId, driveId);
    res.json({ data: files });
  } catch (err: any) {
    console.error("List Drive files error:", err.message);
    res.status(500).json({ error: "Failed to list files" });
  }
});

// ─── Google Drive: import a selection ────────────────────────
//
// Accepts the structured `sources` list (files and/or folders) and still
// accepts the original bare `fileIds`, so an older client keeps working.

router.post("/integrations/:intId/drive/sync", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const picked = parseRequestedSources(req.body);
    if (!picked.length) { res.status(400).json({ error: "sources or fileIds required" }); return; }

    // A batch mixing a folder with loose files is ambiguous about what the
    // folder's cleanup owns, so it is refused at the door rather than resolved
    // by a guess. Separate imports of each are fine.
    const kinds = new Set(picked.map((p) => p.kind));
    if (kinds.size > 1) {
      res.status(400).json({ error: "Import folders and files separately, not in the same selection" });
      return;
    }

    const cfg = (integration.config && typeof integration.config === "object" ? integration.config : {}) as Record<string, unknown>;
    const merged = googleDriveService.mergeSources(
      googleDriveService.normalizeSources(cfg),
      picked,
    );
    // `fileIds` is intentionally left as it was: it is the pre-folder format and
    // nothing writes it any more, but leaving it lets a rollback still find the
    // original selection.
    const newConfig = { ...cfg, sources: merged, autoSync: cfg.autoSync ?? true };
    await prisma.knowledgeIntegration.update({ where: { id: integration.id }, data: { config: newConfig } });
    (integration as any).config = newConfig;

    const run = await googleDriveService.syncIntegration(integration as any, {
      actorId: (req as any).userId,
      onlyKeys: picked.map((p) => p.key),
    });
    if (!run) { res.status(409).json({ error: "A sync is already running for this source" }); return; }

    res.json({ data: { ...run.counts, sources: run.sources } });
  } catch (err: any) {
    console.error("Drive sync error:", err.message);
    res.status(500).json({ error: "Failed to sync" });
  }
});

// ─── Google Drive: sync now ──────────────────────────────────

router.post("/integrations/:intId/drive/sync-now", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const onlyKeys = typeof req.body?.sourceKey === "string" ? [req.body.sourceKey] : undefined;
    const run = await googleDriveService.syncIntegration(integration as any, {
      actorId: (req as any).userId,
      onlyKeys,
    });
    if (!run) { res.status(409).json({ error: "A sync is already running for this source" }); return; }

    res.json({ data: { ...run.counts, sources: run.sources } });
  } catch (err: any) {
    console.error("Drive sync-now error:", err.message);
    res.status(500).json({ error: "Failed to sync" });
  }
});

// ─── Google Drive: list connected sources ────────────────────

router.get("/integrations/:intId/drive/sources", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" },
      select: { id: true, config: true },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    res.json({ data: googleDriveService.normalizeSources(integration.config) });
  } catch (err: any) {
    console.error("Drive list sources error:", err.message);
    res.status(500).json({ error: "Failed to list sources" });
  }
});

// ─── Google Drive: pause / resume one source ─────────────────

router.patch("/integrations/:intId/drive/sources/:sourceKey", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const key = decodeURIComponent(String(req.params.sourceKey));
    const sources = googleDriveService.normalizeSources(integration.config);
    const target = sources.find((s) => s.key === key);
    if (!target) { res.status(404).json({ error: "Source not found" }); return; }

    target.paused = req.body?.paused === true;
    target.syncState = target.paused ? "paused" : "pending";

    const cfg = (integration.config && typeof integration.config === "object" ? integration.config : {}) as Record<string, unknown>;
    await prisma.knowledgeIntegration.update({
      where: { id: integration.id },
      data: { config: { ...cfg, sources } },
    });

    res.json({ data: target });
  } catch (err: any) {
    console.error("Drive pause source error:", err.message);
    res.status(500).json({ error: "Failed to update source" });
  }
});

// ─── Google Drive: remove one source ─────────────────────────
//
// `removeData=1` also deletes the knowledge that source produced. Without it
// the documents stay: unsubscribing from a folder is not the same request as
// throwing away everything the AI learned from it.

router.delete("/integrations/:intId/drive/sources/:sourceKey", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const key = decodeURIComponent(String(req.params.sourceKey));
    const sources = googleDriveService.normalizeSources(integration.config);
    const target = sources.find((s) => s.key === key);
    if (!target) { res.status(404).json({ error: "Source not found" }); return; }

    let removed = 0;
    if (req.query.removeData === "1") {
      removed = await googleDriveService.removeSourceData(integration as any, (meta) =>
        target.kind === "folder"
          ? meta.driveFolderSourceId === target.id
          : meta.driveFileId === target.id && !meta.driveFolderSourceId,
      );
    }

    const cfg = (integration.config && typeof integration.config === "object" ? integration.config : {}) as Record<string, unknown>;
    await prisma.knowledgeIntegration.update({
      where: { id: integration.id },
      data: { config: { ...cfg, sources: sources.filter((s) => s.key !== key) } },
    });

    res.json({ data: { removed } });
  } catch (err: any) {
    console.error("Drive remove source error:", err.message);
    res.status(500).json({ error: "Failed to remove source" });
  }
});

// ─── Auto-sync toggle ─────────────────────────────────────────
// Enable/disable the hourly background re-sync for one integration. Stored on
// config.autoSync; the scheduler only refreshes integrations where it's not
// explicitly false and that have a persisted selection (spaceKeys / fileIds).
router.patch("/integrations/:intId/auto-sync", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({
      where: { id: String(req.params.intId), tenantId: req.tenantId! },
    });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }

    const enabled = req.body?.enabled !== false; // default ON
    const cfg = (integration.config && typeof integration.config === "object" ? integration.config : {}) as Record<string, unknown>;
    await prisma.knowledgeIntegration.update({
      where: { id: integration.id },
      data: { config: { ...cfg, autoSync: enabled } },
    });
    res.json({ data: { autoSync: enabled } });
  } catch (err: any) {
    console.error("Auto-sync toggle error:", err.message);
    res.status(500).json({ error: "Failed to update auto-sync" });
  }
});


// ─── Google Drive: the videos folder (2026-12-02, videos per product) ─────
//
// One folder per tenant whose video files, named as the products are named on the site, the bot sends when a
// customer asks about that product. Read-only. Picking it here lists and matches it at once; the hourly knowledge
// tick refreshes it.

/**
 * What the settings show: the folder and every video as a card (v2, 2026-12-06). `files` is the v1 shape, kept for a
 * screen that has not moved to the cards yet: productId is the confirmed product, suggestion the best suggested title.
 */
async function videoSettingsView(tenantId: string, cfg: any) {
  const cards = cfg?.videoFolderId ? await videoCards(tenantId).catch(() => null) : null;
  const list: VideoCard[] = cards?.cards ?? [];
  return {
    folderId: cfg?.videoFolderId ?? null,
    folderName: cfg?.videoFolderName ?? null,
    syncedAt: cards?.syncedAt ?? cfg?.videos?.syncedAt ?? null,
    error: cards?.error ?? cfg?.videos?.error ?? null,
    cacheBytes: cards?.cacheBytes ?? cfg?.videos?.cacheBytes ?? 0,
    cards: list,
    files: list.filter((c) => c.status !== "missing").map((c) => ({
      fileId: c.fileId, name: c.name, size: c.size, mimeType: c.mimeType, productId: c.product?.productId ?? null, productTitle: c.product?.title ?? null,
      suggestion: c.suggestedProducts[0]?.title ?? null, why: c.product ? null : "none",
    })),
  };
}

router.get("/integrations/:intId/drive/videos", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({ where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" } });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }
    res.json({ data: await videoSettingsView(req.tenantId!, integration.config) });
  } catch (err: any) {
    console.error("Drive videos read error:", err.message);
    res.status(500).json({ error: "Failed to read the videos folder" });
  }
});

router.put("/integrations/:intId/drive/videos", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({ where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" } });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }
    const folderId = req.body?.folderId == null || req.body.folderId === "" ? null : String(req.body.folderId);
    if (folderId !== null && !/^[A-Za-z0-9_-]{5,200}$/.test(folderId)) { res.status(400).json({ error: "Invalid folder id" }); return; }
    const folderName = folderId && typeof req.body?.folderName === "string" ? req.body.folderName.slice(0, 200) : null;
    const tenantId = req.tenantId!;
    // One videos folder per tenant: another Drive connection's folder is cleared.
    const others = await prisma.knowledgeIntegration.findMany({ where: { tenantId, provider: "google_drive", id: { not: integration.id } } });
    for (const o of others) {
      const oc = (o.config && typeof o.config === "object" ? o.config : {}) as Record<string, any>;
      if (oc.videoFolderId) { const { videoFolderId, videoFolderName, videos, ...rest } = oc; void videoFolderId; void videoFolderName; void videos; await prisma.knowledgeIntegration.update({ where: { id: o.id }, data: { config: rest } }); }
    }
    const cfg = (integration.config && typeof integration.config === "object" ? integration.config : {}) as Record<string, any>;
    const { videos: _old, ...base } = cfg;
    const next = folderId ? { ...base, videoFolderId: folderId, videoFolderName: folderName, ...(cfg.videoFolderId === folderId && _old ? { videos: _old } : {}) } : (() => { const { videoFolderId, videoFolderName, ...rest } = base; void videoFolderId; void videoFolderName; return rest; })();
    await prisma.knowledgeIntegration.update({ where: { id: integration.id }, data: { config: next } });
    const m = folderId ? await syncVideoManifest(tenantId).catch((e: any) => { console.error("Drive videos sync error:", e?.message); return null; }) : null;
    const fresh = await prisma.knowledgeIntegration.findUnique({ where: { id: integration.id } });
    res.json({ data: await videoSettingsView(tenantId, fresh?.config), synced: !!m });
  } catch (err: any) {
    console.error("Drive videos save error:", err.message);
    res.status(500).json({ error: "Failed to save the videos folder" });
  }
});

router.post("/integrations/:intId/drive/videos/sync", async (req: Request, res: Response) => {
  try {
    const integration = await prisma.knowledgeIntegration.findFirst({ where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" } });
    if (!integration) { res.status(404).json({ error: "Integration not found" }); return; }
    if (!(integration.config as any)?.videoFolderId) { res.status(400).json({ error: "No videos folder" }); return; }
    await syncVideoManifest(req.tenantId!);
    const fresh = await prisma.knowledgeIntegration.findUnique({ where: { id: integration.id } });
    res.json({ data: await videoSettingsView(req.tenantId!, fresh?.config) });
  } catch (err: any) {
    console.error("Drive videos sync error:", err.message);
    res.status(500).json({ error: "Failed to refresh the videos folder" });
  }
});

/** The video folder's own integration of this tenant, or null (404). */
async function videoIntegration(req: Request) {
  const integration = await prisma.knowledgeIntegration.findFirst({ where: { id: String(req.params.intId), tenantId: req.tenantId!, provider: "google_drive" } });
  return integration && (integration.config as any)?.videoFolderId ? integration : null;
}

/**
 * One video's card, as the business fills it (v2, 2026-12-06): { description, whenToSend, link, productRef }. All empty
 * and no product clears it. Answers the card again.
 */
router.put("/integrations/:intId/drive/videos/:fileId", async (req: Request, res: Response) => {
  try {
    if (!(await videoIntegration(req))) { res.status(404).json({ error: "Integration not found", code: "integration_not_found" }); return; }
    const b = req.body ?? {};
    const card = await saveVideoEntry(req.tenantId!, String(req.params.fileId), { description: b.description, whenToSend: b.whenToSend, link: b.link, productRef: b.productRef });
    res.json({ data: card });
  } catch (err: any) {
    if (err instanceof VideoEntryError) { res.status(err.status).json({ error: err.code, code: err.code }); return; }
    console.error("Drive video entry save error:", err?.message);
    res.status(500).json({ error: "Failed to save the video", code: "save_failed" });
  }
});

/** Remove a video's card, above all one whose file left the folder (status "missing"). */
router.delete("/integrations/:intId/drive/videos/:fileId", async (req: Request, res: Response) => {
  try {
    if (!(await videoIntegration(req))) { res.status(404).json({ error: "Integration not found", code: "integration_not_found" }); return; }
    await deleteVideoEntry(req.tenantId!, String(req.params.fileId));
    res.json({ data: { fileId: String(req.params.fileId), deleted: true } });
  } catch (err: any) {
    if (err instanceof VideoEntryError) { res.status(err.status).json({ error: err.code, code: err.code }); return; }
    console.error("Drive video entry delete error:", err?.message);
    res.status(500).json({ error: "Failed to remove the video", code: "delete_failed" });
  }
});

/** The thumbnail of a video in the folder, read with the tenant's grant (Drive's own link needs the Google session). */
router.get("/integrations/:intId/drive/videos/:fileId/thumbnail", async (req: Request, res: Response) => {
  try {
    const integration = await videoIntegration(req);
    const fileId = String(req.params.fileId);
    const files: any[] = (integration?.config as any)?.videos?.files ?? [];
    if (!integration || !files.some((f) => f?.fileId === fileId)) { res.status(404).end(); return; }
    const img = await googleDriveService.driveThumbnail(integration as any, fileId);
    if (!img) { res.status(404).end(); return; }
    res.setHeader("Content-Type", img.contentType);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.send(Buffer.from(img.body));
  } catch (err: any) {
    console.error("Drive video thumbnail error:", err?.message);
    res.status(502).end();
  }
});

/** The store's products for a card's product picker: title contains the words, at most 20. */
router.get("/integrations/:intId/drive/videos-products", async (req: Request, res: Response) => {
  try {
    if (!(await videoIntegration(req))) { res.status(404).json({ error: "Integration not found", code: "integration_not_found" }); return; }
    const q = normalizeVideoName(String(req.query.q ?? "").slice(0, 100));
    if (q.length < 2) { res.json({ data: [] }); return; }
    const rows: Array<{ productId: string; title: string }> = await (prisma as any).productIndex.findMany({ where: { tenantId: req.tenantId! }, select: { productId: true, title: true }, take: 5000 });
    const terms = q.split(" ");
    const seen = new Set<string>();
    const out = rows.filter((r) => { const t = normalizeVideoName(r.title); return terms.every((w) => t.includes(w)) && !seen.has(r.productId) && seen.add(r.productId); }).slice(0, 20);
    res.json({ data: out });
  } catch (err: any) {
    console.error("Drive video products error:", err?.message);
    res.status(500).json({ error: "Failed to read the products", code: "products_failed" });
  }
});

export default router;
