/**
 * Learn this business's voice from the writing it has already done HERE, with
 * no historical import involved.
 *
 * The import pipeline's brand-voice stage does this over an uploaded history.
 * Most tenants never import one, so for them the voice box on the workspace
 * screen could only ever be typed by hand. This runs the same count-first
 * analysis over live conversations, on demand.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * THE ONE THING THAT MAKES THIS DIFFERENT FROM THE IMPORT PATH
 *
 * An imported history is, by construction, writing by people at the business.
 * A LIVE conversation is not. On this deployment's own database, live outbound
 * messages break down like this:
 *
 *     AI Bot                      178
 *     Maya (an AI agent's name)     1
 *     a human agent's email         1
 *
 * So 179 of 180 outbound messages were written by the product, not by the
 * business. Feeding those back in as "how this business writes" would learn
 * the model's own register, store it in `BusinessProfile.observedVoice`, and
 * render it into the system prompt of every agent - which would then produce
 * more of the same. The customer would be shown that as their own voice,
 * learned from their own messages.
 *
 * That is the whole risk in this feature, and it is why the population is
 * chosen by an ALLOW-list rather than by excluding the senders we happen to
 * know about today.
 *
 * ── The discriminator, and why it is trustworthy in the direction that matters
 *
 * `Message.senderName` is the only field that records who wrote an outbound
 * message: there is no author id and no "sent by AI" flag. It is free text, so
 * a deny-list would be wrong the moment somebody adds a sender. But every path
 * that writes it is auditable, and they divide cleanly:
 *
 *   A PERSON typing        `req.user!.email`  - the inbox send, the contact
 *                          send, the Shopify live-chat agent send. Always an
 *                          email address, because it is taken from the signed-in
 *                          user.
 *   THE PRODUCT writing    "AI Bot" (the bot), "System" (auto-greeting,
 *                          scheduled), "Broadcast" (campaigns), or the AI
 *                          agent's own display name - "Maya", which is exactly
 *                          as human-looking as a person's name and is the
 *                          reason a name-based rule cannot work.
 *
 * So: an `@` means a signed-in human was the author. No machine path puts an
 * email in this field. The failure mode of this rule is EXCLUDING human
 * writing (an integration that one day posts under a plain name), which costs
 * a smaller corpus. The failure mode it prevents is INCLUDING machine writing,
 * which corrupts the voice silently and permanently. Those are not symmetric,
 * and the rule is pointed at the asymmetry.
 *
 * ── What is deliberately not done
 *
 * No fallback when there is too little human writing. The honest answer to
 * "learn my tone" from a business whose people have written four messages is
 * that there is nothing to learn from yet, with the two counts shown so they
 * can see why. Characterising someone from four messages, or quietly topping
 * the corpus up with the bot's own output, would both produce a confident
 * answer about a voice nobody has.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { prisma as defaultPrisma, getRedis } from "@chatcenter/shared";
import { collectHumanVoice, learnVoice } from "./voice-learn";

/**
 * 2026-11-24 (NE'A, Tehila: no voice ever): this ran only when someone pressed
 * "learn my tone", counted only inbox sends (an "@" sender) so a reply typed on
 * the phone never counted, and needed 50. Now it is the same pipeline as the
 * import (voice-learn.ts): the business's PEOPLE's replies by the allow-list of
 * brand-voice-input.ts (inbox sends, phone echoes, imported history; the AI,
 * automations, broadcasts and the app's automatic messages excluded and
 * counted), the real examples (voice-examples.ts), and a threshold of 30. The
 * allow-list keeps the one rule above: the product's own writing is never
 * learned as the business's voice.
 */
export const LIVE_MIN_VOICE_MESSAGES = 30;

export type LearnVoiceStatus =
  | "learned"
  | "too_little_writing"
  | "edited_by_hand"
  | "no_profile"
  | "model_unavailable";

export interface LearnVoiceResult {
  status: LearnVoiceStatus;
  /** Replies the business's people wrote. The corpus. */
  humanWritten: number;
  /** Outbound messages left out (the product's, automatic ones, templates). Reported, never analysed. */
  machineWritten: number;
  required: number;
  guidance?: string;
  summary?: string;
  conversationsAnalysed?: number;
  examples?: number;
}

/**
 * Learn and apply, or explain why not.
 *
 * REFUSES TO OVERWRITE A HAND-EDITED VOICE, and says so rather than returning
 * a success that changed nothing. Saving an empty guidance through
 * `PUT /api/workspace/voice` clears the edit stamp and hands the box back.
 */
export async function learnVoiceFromLiveWriting(tenantId: string, db: any = defaultPrisma): Promise<LearnVoiceResult> {
  const profile = await db.businessProfile.findUnique({
    where: { tenantId },
    select: { id: true, observedVoiceEditedAt: true },
  });
  const human = await collectHumanVoice(tenantId, db);
  const counts = {
    humanWritten: human.stats.messagesAnalyzed,
    machineWritten: Object.values(human.excluded).reduce((a, b) => a + b, 0),
    required: LIVE_MIN_VOICE_MESSAGES,
  };

  if (!profile) return { status: "no_profile", ...counts };
  if (profile.observedVoiceEditedAt) return { status: "edited_by_hand", ...counts };
  if (human.stats.messagesAnalyzed < LIVE_MIN_VOICE_MESSAGES) return { status: "too_little_writing", ...counts };

  const learned = await learnVoice(tenantId, human, "live_brand_voice", LIVE_MIN_VOICE_MESSAGES);
  if (learned.status !== "learned") return { status: learned.status === "too_little_writing" ? "too_little_writing" : "model_unavailable", ...counts };

  // `observedVoiceEditedAt` stays null: this is a learned voice, not an edit.
  await db.businessProfile.update({ where: { tenantId }, data: { observedVoice: learned.text } });

  return {
    status: "learned",
    ...counts,
    guidance: learned.text,
    summary: learned.summary,
    conversationsAnalysed: human.stats.conversationsAnalyzed,
    examples: learned.examples.length,
  };
}

// ── Once, on its own (2026-11-24) ──
//
// A tenant with no voice yet learns one as soon as its people have written
// LIVE_MIN_VOICE_MESSAGES replies: once, never over an existing or edited
// voice. Only the tenants LIVE_VOICE_AUTO_TENANTS names (explicit ids; empty
// or absent = off), so a deploy changes nobody's prompt until one is listed.

export function autoVoiceTenants(env: NodeJS.ProcessEnv = process.env): string[] {
  return String(env.LIVE_VOICE_AUTO_TENANTS ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== "*");
}

export const LIVE_VOICE_TICK_MS = 6 * 60 * 60 * 1000;
export const LIVE_VOICE_LOCK_KEY = "live-voice:tick-lock";

/** One pass: each listed tenant with no voice at all is learned (or reported as too little). */
export async function autoLearnVoices(deps: { db?: any; learn?: typeof learnVoiceFromLiveWriting; tenants?: string[] } = {}): Promise<Array<{ tenantId: string; status: string; humanWritten?: number }>> {
  const db = deps.db ?? defaultPrisma;
  const out: Array<{ tenantId: string; status: string; humanWritten?: number }> = [];
  for (const tenantId of deps.tenants ?? autoVoiceTenants()) {
    const bp = await db.businessProfile.findUnique({ where: { tenantId }, select: { observedVoice: true, observedVoiceEditedAt: true } }).catch(() => null);
    if (!bp) { out.push({ tenantId, status: "no_profile" }); continue; }
    if (bp.observedVoiceEditedAt || String(bp.observedVoice ?? "").trim()) { out.push({ tenantId, status: "has_voice" }); continue; }
    const r = await (deps.learn ?? learnVoiceFromLiveWriting)(tenantId, db).catch((err: any) => ({ status: `error:${err?.message ?? err}`, humanWritten: undefined } as any));
    out.push({ tenantId, status: r.status, humanWritten: r.humanWritten });
  }
  return out;
}

export async function autoLearnVoicesIfLeader(owner = `${process.pid}:${Math.random().toString(36).slice(2)}`): Promise<unknown> {
  if (!autoVoiceTenants().length) return null;
  const won = await getRedis().set(LIVE_VOICE_LOCK_KEY, owner, "PX", LIVE_VOICE_TICK_MS - 60_000, "NX");
  if (won !== "OK") return null;
  const r = await autoLearnVoices();
  // Ids and counts only.
  console.log(`[live-voice] auto ${JSON.stringify(r)}`);
  return r;
}

let timer: NodeJS.Timeout | null = null;
export function startLiveVoiceAuto(): void {
  if (timer || !autoVoiceTenants().length) return;
  const tick = () => { autoLearnVoicesIfLeader().catch((err) => console.warn("[live-voice] tick failed:", err?.message)); };
  setTimeout(tick, 60_000).unref?.();
  timer = setInterval(tick, LIVE_VOICE_TICK_MS);
  timer.unref?.();
}
