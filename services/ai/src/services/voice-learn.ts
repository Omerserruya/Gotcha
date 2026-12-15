/**
 * The voice, learned from a tenant's own writing: one pipeline for every
 * caller (the replay's in-memory voice now; live-voice next).
 *
 * collectHumanVoice READS the tenant's messages (imported history and live),
 * keeps the business's people's replies only (brand-voice-input.ts) and counts
 * them. learnVoice turns the counts into the stored prompt text with one model
 * call. Neither writes anything: the caller decides where the result goes.
 */
import { prisma as defaultPrisma, withHistoricalRecords } from "@chatcenter/shared";
import { analyzeBrandVoice, pairAgentReplies, renderSituationEvidence, renderVoiceStats, type BrandVoiceStats, type VoicePair } from "./historical-intelligence/brand-voice";
import { humanBusinessReplies, toRawVoiceMessage, VOICE_MESSAGE_SELECT, type VoiceExcludeReason } from "./historical-intelligence/brand-voice-input";
import { VoiceSchema, VOICE_SYSTEM_PROMPT, MIN_VOICE_MESSAGES, renderObservedVoice, criticisedVoice } from "./historical-intelligence/brand-voice.stage";
import { structuredCall } from "./historical-intelligence/llm";
import { pickVoiceExamples, voiceAddressLine, voiceEmojiLine, voiceGreetingWordsLine, voiceOpeningLine, type VoiceExample } from "./historical-intelligence/voice-examples";
import { tenantPromptLanguage, languageDirective } from "./historical-intelligence/stage-utils";

/** The most recent messages weighed (both directions). */
export const VOICE_READ_CAP = 40_000;

export interface HumanVoice {
  stats: BrandVoiceStats;
  excluded: Record<VoiceExcludeReason, number>;
  pairs: VoicePair[];
  /** The people's replies themselves (for examples), oldest first. */
  replies: Array<{ body: string; conversationId: string; at: Date }>;
}

export async function collectHumanVoice(tenantId: string, db: any = defaultPrisma): Promise<HumanVoice> {
  const rows: any[] = await withHistoricalRecords(() =>
    db.message.findMany({
      where: {
        tenantId,
        conversationId: { not: null },
        NOT: [{ body: "" }, { conversation: { is: { relevanceCategory: "personal" } } }],
        // A rehearsal is not the business talking to a customer (live-voice.service).
        conversation: { is: { isTest: false, NOT: { customerExternalId: { startsWith: "sandbox:" } } } },
      },
      orderBy: { createdAt: "desc" },
      take: VOICE_READ_CAP,
      select: VOICE_MESSAGE_SELECT,
    }),
  );
  const input = humanBusinessReplies(rows.map(toRawVoiceMessage));
  const pairs = pairAgentReplies([
    ...input.outbound.map((m) => ({ ...m, direction: "OUTBOUND" as const })),
    ...input.inbound.map((m) => ({ ...m, direction: "INBOUND" as const })),
  ]);
  const replies = [...input.outbound].sort((a, b) => a.at.getTime() - b.at.getTime());
  return { stats: { ...analyzeBrandVoice(input.outbound, 15), excluded: input.excluded } as BrandVoiceStats, excluded: input.excluded, pairs, replies };
}

export type LearnedVoice =
  | { status: "learned"; text: string; summary: string; voice: any; examples: VoiceExample[] }
  | { status: "too_little_writing"; analysed: number; required: number }
  | { status: "model_unavailable" };

export async function learnVoice(tenantId: string, human: HumanVoice, feature: string, minMessages = MIN_VOICE_MESSAGES): Promise<LearnedVoice> {
  if (human.stats.messagesAnalyzed < minMessages) return { status: "too_little_writing", analysed: human.stats.messagesAnalyzed, required: minMessages };
  const language = await tenantPromptLanguage(tenantId);
  const raw = await structuredCall({
    tenantId,
    schema: VoiceSchema,
    system: VOICE_SYSTEM_PROMPT + languageDirective(language),
    user: `${renderVoiceStats(human.stats)}\n\n${renderSituationEvidence(human.pairs)}`,
    feature,
    maxTokens: 2000,
  });
  // Critique, don't copy (2026-12-15): word limits and commitments never become the voice.
  const criticised = raw ? criticisedVoice(raw) : null;
  const voice = criticised && criticised.guidance.trim().length >= 40 ? criticised : null;
  if (!voice) return { status: "model_unavailable" };
  const examples = pickVoiceExamples(human.pairs, human.stats.emojiMessageShare);
  return { status: "learned", text: renderObservedVoice(voice, examples, { medianWords: human.stats.medianWords, openingLine: voiceOpeningLine(human.pairs), addressLine: voiceAddressLine(human.pairs.map((p: any) => p.agent)), emojiLine: voiceEmojiLine(human.replies.map((r) => r.body)), greetingWordsLine: voiceGreetingWordsLine(human.pairs) }), summary: voice.summary, voice, examples };
}
