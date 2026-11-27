/**
 * What a credential connect does around the save, the same on both connect routes (2026-11-27, Omer's batch B/C):
 * POST /api/integrations/:slug/connect (the systems page and onboarding) and POST /api/connectors/:slug/connect.
 *   - connectPreflight: refuse before anything is checked or written when the platform cannot finish the connect
 *     (Konimbo: no public base URL for the store's webhooks);
 *   - afterConnect: what follows a successful save (Konimbo: register the store's webhooks, the first catalogue sync).
 * Credential checks are each adapter's own validate() (code CREDENTIALS_INVALID or CONNECTION_FAILED), never here.
 */
export interface PreflightRefusal { status: number; body: { error: string; code: string; message: string } }

export async function connectPreflight(slug: string): Promise<PreflightRefusal | null> {
  if (slug === "konimbo") {
    const { konimboWebhookBase } = await import("./konimbo-events.service");
    if (!konimboWebhookBase()) {
      console.error("[konimbo] connect refused: no APP_PUBLIC_URL, WEBHOOK_PUBLIC_URL or FRONTEND_URL in the ai service");
      return { status: 503, body: { error: "webhook_base_missing", code: "KONIMBO_WEBHOOK_BASE_MISSING", message: "The store cannot be connected right now." } };
    }
  }
  return null;
}

export function afterConnect(slug: string, tenantId: string): void {
  if (slug === "konimbo") {
    void import("./konimbo-events.service").then((m) => m.onKonimboConnected(tenantId)).catch(() => undefined);
  }
}
