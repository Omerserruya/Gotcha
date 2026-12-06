/**
 * Company Context - the employer identity every agent inherits from its tenant.
 *
 * An AI employee must know WHO it works for and WHAT that company does/sells,
 * in EVERY conversation, without per-agent authoring. Previously the prompt only
 * rendered the agent's own name + role ("You are דניאל, a sales representative"),
 * so the agent did generic discovery ("tell me about your business") instead of
 * representing the company. This reads the tenant's onboarding `BusinessProfile`
 * (organizationName, businessDescription, industry, website) - already captured -
 * and exposes it for a stable, cache-safe `# Company` prompt block.
 *
 * Per-agent `salesContext` (what we sell / ICP / qualification) layers ON TOP of
 * this for sales-oriented skills; company context is the universal base.
 */

import { prisma } from "@chatcenter/shared";

export interface CompanyContext {
  organizationName: string;
  businessDescription?: string | null;
  industry?: string | null;
  websiteDomain?: string | null;
  /**
   * How this business actually writes, learned by counting its own sent
   * messages during a history import. Null for a tenant that never imported
   * one, which is the common case and must stay silent rather than falling
   * back to a generic description of a friendly brand.
   */
  observedVoice?: string | null;
  /** The business's own address (BusinessProfile.address), when the owner gave one. */
  address?: string | null;
  /** v2 only: an address the business's documents give, when the profile has none (knowledge.service documentAddress). */
  documentAddress?: string | null;
}

/**
 * Load the tenant's company context from its BusinessProfile. Returns null when
 * no profile exists or it has no organization name. Never throws - on error the
 * agent simply runs without the company block (degrades, doesn't break).
 */
/**
 * The replay's voice, in memory (scripts/replay-v2 --voice memory): a voice
 * built from the tenant's history for this process only, used instead of the
 * stored observedVoice so a new voice can be compared on real turns without
 * writing it anywhere. Set by the replay script, never by the server. An empty
 * string means "no voice".
 */
export const replayVoiceOverride = new Map<string, string>();

export async function getCompanyContext(tenantId: string): Promise<CompanyContext | null> {
  const ctx = await loadCompanyContext(tenantId);
  if (!ctx || !replayVoiceOverride.has(tenantId)) return ctx;
  return { ...ctx, observedVoice: replayVoiceOverride.get(tenantId) || null };
}

async function loadCompanyContext(tenantId: string): Promise<CompanyContext | null> {
  try {
    const bp: any = await (prisma as any).businessProfile.findUnique({
      where: { tenantId },
      select: {
        organizationName: true,
        businessDescription: true,
        industry: true,
        websiteDomain: true,
        observedVoice: true,
        address: true,
      },
    });
    if (bp && bp.organizationName && String(bp.organizationName).trim()) {
      return {
        organizationName: String(bp.organizationName).trim(),
        businessDescription: bp.businessDescription ? String(bp.businessDescription).trim() : null,
        industry: bp.industry ? String(bp.industry).trim() : null,
        websiteDomain: bp.websiteDomain ? String(bp.websiteDomain).trim() : null,
        observedVoice: bp.observedVoice ? String(bp.observedVoice).trim() : null,
        address: bp.address ? String(bp.address).trim() : null,
      };
    }

    // Fallback: no BusinessProfile yet → still anchor the agent to its employer
    // using the tenant name, so EVERY agent (any role) knows it represents the
    // business even before onboarding's business profile is filled in.
    const tenant: any = await (prisma as any).tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    if (tenant?.name && String(tenant.name).trim()) {
      // A profile with an address but no organization name still gives its address (prod replay 7, Tehila).
      return { organizationName: String(tenant.name).trim(), businessDescription: null, industry: null, websiteDomain: null, observedVoice: null, address: bp?.address ? String(bp.address).trim() : null };
    }
    return null;
  } catch (err: any) {
    console.warn("[company-context] load failed:", err?.message);
    return null;
  }
}
