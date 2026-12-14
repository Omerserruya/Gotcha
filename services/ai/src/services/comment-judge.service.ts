/**
 * The comment judge (Instagram plan P4 / B5, 2026-12-14): an automation step, "AI decides on the comment". The comment
 * walker in incoming-worker runs the step's rules first; when none decides, or a rule forces an outcome that needs
 * words, it asks here. The model picks one outcome and writes the texts; then the policy is enforced in code:
 *
 * - Outcomes: none | public | public_dm | dm | hide | person.
 * - No prices in public (the default, a step field): a public text with a price or an amount is never posted; the
 *   outcome becomes a DM, with the facts there.
 * - Spam is only proposed for hiding: "hide" is returned like any outcome, and the walker never hides on its own.
 * - The public text is at most PUBLIC_MAX characters, cut at a word.
 *
 * The model never sees a price it could invent: it gets the comment, the post caption, the products matched to the post
 * (titles only), whether the commenter is a known customer or already has an open DM, the step's instruction and the
 * business's learned voice.
 */
import { prisma as defaultPrisma } from "@chatcenter/shared";
import { generateResponse } from "./ai.service";
import { voiceWithoutExamples } from "./historical-intelligence/voice-examples";

export const JUDGE_AI_TYPE = "comment_judge";
export const OUTCOMES = ["none", "public", "public_dm", "dm", "hide", "person"] as const;
export type JudgeOutcome = (typeof OUTCOMES)[number];
export const PUBLIC_MAX = 300;
const DM_MAX = 900;

export interface JudgePolicy { noPricesInPublic?: boolean }

export interface JudgeInput {
  tenantId: string;
  comment: string;
  postCaption?: string | null;
  /** Titles of the store products matched to the post (no prices). */
  products?: string[];
  knownCustomer?: boolean;
  openDm?: boolean;
  policy?: JudgePolicy;
  /** The business's free text for this step. */
  instruction?: string | null;
  /** A rule chose the outcome; the model only writes its texts. */
  forcedOutcome?: JudgeOutcome | null;
}

export interface JudgeResult {
  outcome: JudgeOutcome;
  publicText: string | null;
  dmText: string | null;
  reason: string;
  /** What the policy changed, if anything. */
  policy?: string[];
  /** The judge could not decide (the model failed): the outcome is "none". */
  error?: true;
}

export interface JudgeDeps {
  db?: any;
  model?: (args: { tenantId: string; system: string; user: string }) => Promise<string>;
}

// A price shape, not any number ("size 38", "2 colours", "10:30" stay public): a currency sign or code beside a number,
// or a price word beside a number.
const NUM = String.raw`\d[\d.,]*`;
const CUR = String.raw`(?:[₪$€£]|ש["״']?ח|שקלים|שקל|\bils\b|\bnis\b|\busd\b|\beur\b)`;
const PRICE_WORD = String.raw`(?:מחיר|המחיר|עולה|עולות|עולים|בעלות|הנחה|price|priced|costs?|\$)`;
const PRICE = new RegExp(String.raw`(?:${CUR}\s*${NUM})|(?:${NUM}\s*${CUR})|(?:${PRICE_WORD}[^\d\n]{0,12}${NUM})|(?:${NUM}\s*%\s*(?:הנחה|off))`, "i");
const DASHES = /[–—−]/g;

export function hasPrice(text: string | null | undefined): boolean {
  return !!text && PRICE.test(text);
}

function clean(text: unknown, max: number): string | null {
  if (typeof text !== "string") return null;
  const s = text.replace(DASHES, ",").replace(/\s+\n/g, "\n").trim();
  if (!s) return null;
  if (Array.from(s).length <= max) return s;
  const cut = Array.from(s).slice(0, max).join("");
  const at = cut.lastIndexOf(" ");
  return (at > max * 0.6 ? cut.slice(0, at) : cut).trim();
}

/** The policy, in code, on whatever decided. */
export function enforcePolicy(r: JudgeResult, policy: JudgePolicy = {}): JudgeResult {
  const out: JudgeResult = { ...r, policy: [...(r.policy ?? [])] };
  const noPrices = policy.noPricesInPublic !== false;
  if (!OUTCOMES.includes(out.outcome)) { out.outcome = "person"; out.policy!.push("unknown_outcome_to_person"); }
  const wantsPublic = out.outcome === "public" || out.outcome === "public_dm";
  if (wantsPublic && noPrices && hasPrice(out.publicText)) {
    out.dmText = out.dmText || out.publicText;
    out.publicText = null;
    out.outcome = "dm";
    out.policy!.push("price_moved_to_dm");
  }
  if ((out.outcome === "public" || out.outcome === "public_dm") && !out.publicText) {
    out.outcome = out.dmText ? "dm" : "person";
    out.policy!.push("no_public_text");
  }
  if ((out.outcome === "dm" || out.outcome === "public_dm") && !out.dmText) {
    out.outcome = out.outcome === "public_dm" ? "public" : "person";
    out.policy!.push("no_dm_text");
  }
  if (out.outcome === "none" || out.outcome === "hide" || out.outcome === "person") { out.publicText = null; out.dmText = null; }
  if (out.outcome === "public") out.dmText = null;
  if (out.outcome === "dm") out.publicText = null;
  if (!out.policy!.length) delete out.policy;
  return out;
}

export function judgeSystemPrompt(i: { voice: string | null; instruction: string | null; noPrices: boolean; forced: JudgeOutcome | null }): string {
  return [
    "You decide what a business does with one comment under its Instagram or Facebook post, and write the texts.",
    "Outcomes:",
    "- none: nothing to answer (an emoji, a tag of a friend, praise that needs no answer, small talk).",
    "- public: a short public reply under the post is enough (a general question anyone may read the answer to, thanks).",
    "- public_dm: a short public reply (\"sent you a message\") plus a private message with the details (prices, sizes, stock, links, anything personal).",
    "- dm: a private message only.",
    "- hide: spam, scams, abuse or a competitor's ad. It is only proposed to the business, never hidden by you.",
    "- person: a complaint, a problem with an order, anything sensitive or that needs a decision by the business.",
    i.noPrices ? "Never write a price, an amount or a discount in the public text: those go in the private message." : "",
    "Never invent facts (prices, stock, sizes, delivery times): if the private message needs them, invite the customer to continue in the message and say the team will check.",
    `The public text is at most ${PUBLIC_MAX} characters, the private message at most 3 short sentences. No dashes. Write in the comment's language.`,
    i.forced ? `The outcome is decided: "${i.forced}". Only write its texts.` : "",
    ...(i.instruction ? [`The business's instruction for this step (follow it unless it breaks a rule above):\n${i.instruction.slice(0, 1200)}`] : []),
    ...(i.voice ? [`How this business writes (its tone; never copy its sentences):\n${i.voice.slice(0, 1500)}`] : []),
    'Answer JSON only: {"outcome": "...", "publicText": "..." or null, "dmText": "..." or null, "reason": "a few words"}.',
  ].filter(Boolean).join("\n");
}

const defaultModel: NonNullable<JudgeDeps["model"]> = async ({ tenantId, system, user }) => {
  const r = await generateResponse({
    tenantId,
    model: process.env.COMMENT_JUDGE_MODEL || undefined,
    temperature: 0.2,
    maxTokens: 500,
    responseFormat: { type: "json_object" },
    metadata: { type: JUDGE_AI_TYPE },
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
  } as any);
  return String((r as any)?.content ?? "");
};

/** The model's decision under the policy. A failure is "none" with error set: never a reply, never a hand-over. */
export async function judgeComment(input: JudgeInput, deps: JudgeDeps = {}): Promise<JudgeResult> {
  const db = deps.db ?? defaultPrisma;
  const forced = input.forcedOutcome && OUTCOMES.includes(input.forcedOutcome) ? input.forcedOutcome : null;
  const noPrices = input.policy?.noPricesInPublic !== false;
  try {
    const profile = await db.businessProfile.findUnique({ where: { tenantId: input.tenantId }, select: { observedVoice: true } }).catch(() => null);
    const system = judgeSystemPrompt({ voice: voiceWithoutExamples(profile?.observedVoice ?? null), instruction: input.instruction ?? null, noPrices, forced });
    const user = JSON.stringify({
      comment: String(input.comment ?? "").slice(0, 1500),
      post: input.postCaption ? String(input.postCaption).slice(0, 800) : null,
      productsInPost: (input.products ?? []).slice(0, 5),
      knownCustomer: !!input.knownCustomer,
      alreadyInDm: !!input.openDm,
    });
    const raw = JSON.parse(await (deps.model ?? defaultModel)({ tenantId: input.tenantId, system, user }));
    const outcome = (forced ?? (OUTCOMES.includes(raw?.outcome) ? raw.outcome : "person")) as JudgeOutcome;
    return enforcePolicy({
      outcome,
      publicText: clean(raw?.publicText, PUBLIC_MAX),
      dmText: clean(raw?.dmText, DM_MAX),
      reason: String(raw?.reason ?? "").slice(0, 200) || "model",
    }, input.policy);
  } catch (err: any) {
    // Never a reply and never a hand-over on a failure (Backend-Team 12-14): nothing, logged as an error by the walker.
    console.warn(`[comment-judge] tenant=${input.tenantId}: no decision (${String(err?.message ?? err).slice(0, 80)})`);
    return { outcome: "none", publicText: null, dmText: null, reason: "judge_unavailable", error: true };
  }
}
