/**
 * The mobile app's side of incoming calls.
 *
 *   POST   /api/voice-copilot/mobile/devices            { platform, deviceId }
 *   DELETE /api/voice-copilot/mobile/devices/:deviceId
 *   GET    /api/voice-copilot/mobile/calls/:callSid
 *
 * Signed-in user only (Bearer, same as /token); tenant and user come from
 * the token. The app calls POST after TwilioVoice.register succeeds (each
 * launch, token refresh and sign-in) and DELETE on sign-out. The push
 * token itself never comes here: Twilio holds that binding.
 */
import { Router, Request, Response } from "express";
import { prisma, resolvePrincipal } from "@chatcenter/shared";
import type { Logger } from "../lib/logger";
import type { VoiceProvider, VoiceProviderResolver } from "../providers/voice-provider";
import { NoActiveVoiceChannelError } from "../providers/resolve-provider";
import { appIdentity, isValidDeviceId, lookupAppLeg, parseMobilePlatform, type LegStore } from "../lib/app-ring";

type Principal = { userId: string; tenantId: string };

async function principalOf(req: Request, res: Response): Promise<Principal | null> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "missing_authorization" });
    return null;
  }
  try {
    const p = await resolvePrincipal(header.slice(7));
    if (!p?.userId || !p?.tenantId) throw new Error("no principal");
    return { userId: p.userId, tenantId: p.tenantId };
  } catch {
    res.status(401).json({ error: "invalid_token" });
    return null;
  }
}

export function createMobileDevicesRouter(opts: {
  resolveProvider: VoiceProviderResolver;
  redis: LegStore;
  logger: Logger;
}): Router {
  const router = Router();
  const { resolveProvider, redis, logger } = opts;

  router.post("/devices", async (req: Request, res: Response) => {
    const who = await principalOf(req, res);
    if (!who) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const platform = parseMobilePlatform(body.platform);
    if (!platform) {
      res.status(400).json({ error: "invalid_platform" });
      return;
    }
    if (!isValidDeviceId(body.deviceId)) {
      res.status(400).json({ error: "invalid_device_id" });
      return;
    }
    const deviceId = body.deviceId;

    let provider: VoiceProvider;
    try {
      provider = await resolveProvider(who.tenantId);
    } catch (err) {
      if (err instanceof NoActiveVoiceChannelError) {
        res.status(503).json({ error: "no_active_voice_channel" });
        return;
      }
      logger.error({ err, tenantId: who.tenantId }, "mobile-devices: provider resolve failed");
      res.status(500).json({ error: "provider_resolve_failed" });
      return;
    }

    try {
      const now = new Date();
      await prisma.voiceAppDevice.upsert({
        where: { tenantId_userId_deviceId: { tenantId: who.tenantId, userId: who.userId, deviceId } },
        update: { platform, lastRegisteredAt: now },
        create: { tenantId: who.tenantId, userId: who.userId, deviceId, platform, lastRegisteredAt: now },
      });
    } catch (err) {
      logger.error({ err, tenantId: who.tenantId }, "mobile-devices: register failed");
      res.status(500).json({ error: "register_failed" });
      return;
    }
    res.json({
      data: {
        deviceId,
        platform,
        identity: appIdentity(who.userId),
        incoming: Boolean(provider.pushCredentialSidFor(platform)),
      },
    });
  });

  router.delete("/devices/:deviceId", async (req: Request, res: Response) => {
    const who = await principalOf(req, res);
    if (!who) return;
    const deviceId = String(req.params.deviceId || "");
    if (!isValidDeviceId(deviceId)) {
      res.json({ data: { removed: false } });
      return;
    }
    try {
      const out = await prisma.voiceAppDevice.deleteMany({
        where: { tenantId: who.tenantId, userId: who.userId, deviceId },
      });
      res.json({ data: { removed: out.count > 0 } });
    } catch (err) {
      logger.error({ err, tenantId: who.tenantId }, "mobile-devices: unregister failed");
      res.status(500).json({ error: "unregister_failed" });
    }
  });

  router.get("/calls/:callSid", async (req: Request, res: Response) => {
    const who = await principalOf(req, res);
    if (!who) return;
    const leg = await lookupAppLeg(redis, String(req.params.callSid || ""));
    if (!leg || leg.userId !== who.userId || leg.tenantId !== who.tenantId) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const session = await prisma.voiceCallSession.findUnique({
      where: { id: leg.sessionId },
      select: { id: true, tenantId: true, conversationId: true, customerNumber: true, state: true },
    }).catch(() => null);
    if (!session || session.tenantId !== who.tenantId) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json({
      data: {
        sessionId: session.id,
        conversationId: session.conversationId,
        customerNumber: session.customerNumber,
        state: session.state,
      },
    });
  });

  return router;
}
