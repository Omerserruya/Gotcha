/**
 * Onboarding fact cards (2026-12-06): when the owner's free text on a card is really a RULE for the AI employee
 * ("never promise delivery dates", "always hand refunds to a person"), it also becomes one of the employee's own
 * rules (AIAgent.customGuardrails, the "Additional Business Rules" the prompt renders).
 *
 * Two parts, both called by auth's fact cards through the internal routes (routes/onboarding-rules-internal.ts):
 *
 * - classifyRule: is this text a rule, and which words of it? One small model call through generateResponse (logged
 *   and metered like every AI call; platform-paid as onboarding), JSON out, a short cap. A cheap pre-filter first:
 *   empty or very short text is never a rule and costs no call. Fail safe: any failure (timeout, bad JSON, a rule the
 *   owner did not write) is "not a rule". A fact is never lost (auth saved it already) and a rule is never invented.
 *   The rule text is the owner's own words: the model must copy them, and a rule whose words are not in the owner's
 *   text is replaced by the owner's whole text (when it fits a rule) or dropped.
 *
 * - applyEmployeeRule: the go-live employee's rules (EMPLOYEE_SETTING) get the rule appended, once (dedupe by the
 *   normalized text), and the rule this card wrote before is replaced or removed. No employee yet: "no_employee";
 *   the rule is kept on the card's saved answer (BusinessDiscovery.knowledge.factAnswers[cardId].rule) and go-live
 *   applies every such rule (factRulesOf in onboarding-employee.service).
 *   The go-live fingerprint is kept in step when it matched before, so a rule written here never turns an
 *   onboarding employee into a "customized" one; an employee the owner already edited stays customized.
 */
import {
  prisma, readDurableSetting, writeDurableSetting, readGuardrails, MAX_RULE_LEN, MAX_RULES,
} from "@chatcenter/shared";
import { Prisma } from "@prisma/client";
import { generateResponse, getDefaultModel } from "./ai.service";
import { EMPLOYEE_SETTING, EMPLOYEE_HASH_SETTING, employeeFingerprint } from "./onboarding-employee.service";
import { logAudit } from "./audit.service";
import { withoutWideDashes } from "../lib/wide-dash";
import { ruleKey } from "../lib/rule-key";

export { ruleKey };

export type RuleType = "never" | "handover";
export interface OwnerRule { type: RuleType; text: string }
export interface RuleVerdict { isRule: boolean; rule?: OwnerRule; source: "prefilter" | "model" | "error" }

export const RULE_AI_TYPE = "onboarding_classify_rule";
/** The answer request waits for this; past it the text is "not a rule". */
export const CLASSIFY_RULE_TIMEOUT_MS = 6000;
/** Under this many characters, or under two words, no rule (and no model call). */
export const RULE_MIN_CHARS = 8;

/** Trimmed, one space between words, no wide dash, within the rule length. Pure. */
export function tidyRule(text: string): string {
  return withoutWideDashes(text.replace(/\s+/g, " ").trim()).slice(0, MAX_RULE_LEN).trim();
}

/** Not worth asking: empty, very short, or one word. Pure. */
export function prefilterRule(text: string): boolean {
  const t = text.trim();
  return t.length >= RULE_MIN_CHARS && t.split(/\s+/).length >= 2;
}

export function classifyPrompt(text: string, language: string | null): Array<{ role: "system" | "user"; content: string }> {
  return [
    {
      role: "system",
      content: [
        "A business owner is setting up an AI customer service employee and answered a question about their business in free text.",
        "Decide whether the text contains a standing RULE for how the AI employee must behave with customers, of one of two kinds:",
        "- never: something the employee must never do or say (\"never promise delivery dates\", \"don't give discounts\").",
        "- handover: a situation the employee must pass to a person (\"always hand refunds to a person\", \"complaints go to Dana\").",
        "A fact about the business (prices, times, policies, opening hours, what is sold) is NOT a rule, even when it is phrased firmly (\"we never ship abroad\" is a fact about shipping).",
        "When in doubt, it is not a rule.",
        "When it is a rule, copy the owner's own words for the rule only, word for word, in the language they wrote. Never translate, rephrase, add or complete anything.",
        'Answer with JSON only: {"isRule": true|false, "type": "never"|"handover"|null, "text": string|null}',
      ].join("\n"),
    },
    { role: "user", content: `${language ? `Language: ${language}\n` : ""}OWNER'S TEXT:\n${text}` },
  ];
}

/**
 * The model's answer, checked against the owner's text. Pure.
 * A rule whose words the owner did not write is the owner's whole text when that fits a rule, else no rule.
 */
export function ruleFromModel(raw: unknown, ownerText: string): OwnerRule | null {
  let v: any;
  try { v = typeof raw === "string" ? JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, "")) : raw; } catch { return null; }
  if (!v || typeof v !== "object" || v.isRule !== true) return null;
  if (v.type !== "never" && v.type !== "handover") return null;
  const owner = tidyRule(ownerText);
  const said = typeof v.text === "string" ? tidyRule(v.text) : "";
  const ownWords = said && ruleKey(said) && ruleKey(ownerText).includes(ruleKey(said));
  if (ownWords) return { type: v.type, text: said };
  if (ownerText.trim().length <= MAX_RULE_LEN && owner) return { type: v.type, text: owner };
  return null;
}

export interface ClassifyDeps { generate?: typeof generateResponse; timeoutMs?: number; model?: string }

/** Is the owner's text a rule for the employee? Never throws; any failure is "not a rule". */
export async function classifyRule(input: { tenantId: string; text: string; language?: string | null }, deps: ClassifyDeps = {}): Promise<RuleVerdict> {
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!prefilterRule(text)) return { isRule: false, source: "prefilter" };
  const ms = deps.timeoutMs ?? CLASSIFY_RULE_TIMEOUT_MS;
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const call = (deps.generate ?? generateResponse)({
      tenantId: input.tenantId,
      model: deps.model ?? getDefaultModel(),
      messages: classifyPrompt(text, input.language ?? null) as any,
      responseFormat: { type: "json_object" },
      temperature: 0,
      maxTokens: 300,
      reasoningEffort: "minimal",
      signal: AbortSignal.timeout(ms),
      metadata: { type: RULE_AI_TYPE },
    });
    // The signal stops the request; the race also covers a call that ignores it.
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("classify_rule_timeout")), ms); });
    call.catch(() => undefined);
    const r = await Promise.race([call, late]);
    const rule = ruleFromModel(r?.content ?? "", text);
    console.log(`[onboarding-rule] classify tenant=${input.tenantId} rule=${rule ? rule.type : "no"} ms=${Date.now() - started}`);
    return rule ? { isRule: true, rule, source: "model" } : { isRule: false, source: "model" };
  } catch (err) {
    console.warn(`[onboarding-rule] classify failed tenant=${input.tenantId} ms=${Date.now() - started}: ${String((err as Error)?.message ?? err).slice(0, 120)}`);
    return { isRule: false, source: "error" };
  } finally {
    clearTimeout(timer);
  }
}

export type ApplyResult = "created" | "exists" | "removed" | "unchanged" | "no_employee" | "full";

/**
 * The go-live employee's rules: `rule` appended once, `replaces` (the text this card wrote before) taken out.
 * Either may be absent. Never touches any other rule.
 */
export async function applyEmployeeRule(input: { tenantId: string; rule?: OwnerRule | null; replaces?: string | null; actor?: string | null }): Promise<ApplyResult> {
  const { tenantId } = input;
  const agentId = await readDurableSetting(tenantId, EMPLOYEE_SETTING);
  if (!agentId) return "no_employee";
  const SELECT = {
    id: true, name: true, role: true, departmentId: true, identity: true, goals: true, goal: true, successCriteria: true,
    toneConfig: true, behavioral: true, persona: true, customGuardrails: true, status: true,
  } as const;
  const agent = await prisma.aIAgent.findFirst({ where: { id: agentId, tenantId }, select: SELECT });
  if (!agent) return "no_employee";

  const current = readGuardrails(agent.customGuardrails);
  const add = input.rule?.text ? tidyRule(input.rule.text) : "";
  const addKey = add ? ruleKey(add) : "";
  const dropKey = input.replaces ? ruleKey(input.replaces) : "";
  const kept = dropKey && dropKey !== addKey ? current.filter((r) => ruleKey(r) !== dropKey) : current;
  const removed = kept.length !== current.length;
  const has = !!addKey && kept.some((r) => ruleKey(r) === addKey);
  if (addKey && !has && kept.length >= MAX_RULES) {
    if (!removed) return "full";
  }
  const next = addKey && !has && kept.length < MAX_RULES ? [...kept, add] : kept;
  if (next.length === current.length && next.every((r, i) => r === current[i])) return addKey ? (has ? "exists" : "full") : "unchanged";

  const lastWritten = await readDurableSetting(tenantId, EMPLOYEE_HASH_SETTING);
  const ours = !!lastWritten && employeeFingerprint(agent) === lastWritten;
  const updated = await prisma.aIAgent.update({
    where: { id: agent.id },
    data: { customGuardrails: next.length ? next : Prisma.DbNull },
    select: SELECT,
  });
  if (ours) await writeDurableSetting(tenantId, EMPLOYEE_HASH_SETTING, employeeFingerprint(updated), input.actor ?? undefined);
  const created = next.length > kept.length;
  await logAudit({
    tenantId,
    actor: { type: input.actor ? "user" : "system", id: input.actor ?? undefined },
    action: created ? "onboarding.employee_rule_added" : "onboarding.employee_rule_removed",
    target: { type: "ai_agent", id: agent.id },
    // Never the owner's words in the audit: the kind and the counts.
    metadata: { type: input.rule?.type ?? null, replaced: removed, rules: next.length },
  });
  return created ? "created" : has ? "exists" : "removed";
}
