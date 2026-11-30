/**
 * The ONE definition of what an AI employee looks like when it is created.
 *
 * There are two creation paths in the product - the AI Studio builder
 * (`POST /api/ai-agents`, via the wizard) and onboarding
 * (`POST /api/onboarding/complete` → agent-config-generator) - and they used
 * to hard-code their own default blocks. The generator set only
 * model/provider/temperature/maxTokens, so an employee hired during
 * onboarding silently differed from an identical one created in AI Studio on
 * `avatarColor`, `tone`, `languages`, `escalationMessage`,
 * `confidenceThreshold`, and both autonomy caps - fields that change how the
 * employee actually behaves at runtime (when it escalates, how long it may
 * run unattended).
 *
 * Both paths now spread `AI_AGENT_DEFAULTS`, so "created in onboarding" and
 * "created in AI Studio" mean the same thing to the backend. Any new default
 * belongs here and nowhere else.
 */

import { getDefaultModel } from "./ai.service";

/**
 * Field defaults applied at creation time when the caller did not specify a
 * value. Deliberately excludes identity-bearing fields (name, role, goal,
 * persona) - those are decisions the creation flow must make explicitly.
 */
/**
 * The hand-over message an employee starts with, in the business's language (2026-11-30, prod, Amazonas: a Hebrew
 * business's employee had the English default, and a translation of it went out instead of the approved line). The
 * Hebrew is the engine's approved hand-over line (reply-engine HANDOFF_LINE.he), word for word.
 */
export const ESCALATION_MESSAGE: Record<"he" | "en", string> = {
  he: "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.",
  en: "Let me connect you with a team member who can help further.",
};
/**
 * The message to store: the one given when it is in the business's language (a Hebrew business's message has Hebrew
 * letters, an English one has none), else the default in the business's language.
 */
export function escalationMessageFor(lang: "he" | "en", given?: string | null): string {
  const t = String(given ?? "").trim();
  const hebrew = /[\u0590-\u05FF]/.test(t);
  if (t && (lang === "he" ? hebrew : !hebrew)) return t;
  return ESCALATION_MESSAGE[lang];
}

export function aiAgentCreationDefaults(lang: "he" | "en" = "en") {
  return {
    avatarColor: "#7c5cfc",
    tone: "professional",
    languages: { english: true } as Record<string, boolean>,
    // Not a snapshot of today's default: "default" follows OPENAI_DEFAULT_MODEL.
    model: "default",
    provider: "openai",
    temperature: 0.7,
    maxTokens: 1024,
    // Autonomy envelope: how far the employee may go before a human is pulled
    // in. Left unset, an onboarding-created employee inherited raw schema
    // defaults and could behave differently from its Studio twin.
    maxAutonomousMessages: 30,
    maxAutonomousMinutes: 15,
    confidenceThreshold: 0.6,
    escalationMessage: ESCALATION_MESSAGE[lang],
  };
}

/** Convenience for call sites that just want to spread the object. */
export const AI_AGENT_DEFAULTS = aiAgentCreationDefaults;
