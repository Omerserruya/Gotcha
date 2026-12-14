/**
 * ★★ THE AI COMMENT JUDGE'S RULES (Instagram plan P4; chatbot 9876728d9,
 * automation-catalog.ts `ai_comment_judge`). Checked in order before the
 * AI; the first that matches decides. The route refuses more than
 * `JUDGE_RULES_MAX`, a rule with neither an outcome nor an action, and a
 * `dm_to_ai` rule with no AI employee picked.
 *
 * Pure: the inspector edits through these, so a rule it does not know how to
 * draw (a field added later) keeps every field it had.
 */

export const JUDGE_RULES_MAX = 20;
export const JUDGE_INSTRUCTION_MAX = 1000;

export const JUDGE_OUTCOMES = ['none', 'public', 'public_dm', 'dm', 'hide', 'person'] as const;
export type JudgeOutcome = (typeof JUDGE_OUTCOMES)[number];
export const JUDGE_ACTIONS = ['dm_to_ai', 'never_public', 'person'] as const;
export type JudgeAction = (typeof JUDGE_ACTIONS)[number];
export const JUDGE_INTENTS = ['price', 'size', 'stock', 'link', 'complaint', 'spam'] as const;
export type JudgeIntent = (typeof JUDGE_INTENTS)[number];

export interface JudgeRule {
  readonly id: string;
  readonly when: {
    readonly intents?: readonly string[];
    readonly keywords?: readonly string[];
    readonly postIds?: readonly string[];
    readonly knownCustomer?: boolean;
    readonly openDm?: boolean;
    readonly hours?: { readonly from: string; readonly to: string };
    readonly [more: string]: unknown;
  };
  readonly then: {
    readonly outcome?: string;
    readonly action?: string;
    readonly [more: string]: unknown;
  };
  readonly [more: string]: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The saved rules, as the inspector draws them. Anything that is not a rule object is dropped. */
export function rulesOf(raw: unknown): readonly JudgeRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObject).map((r, i) => ({
    ...r,
    id: typeof r.id === 'string' && r.id ? r.id : `rule_${i + 1}`,
    when: isObject(r.when) ? (r.when as JudgeRule['when']) : {},
    then: isObject(r.then) ? (r.then as JudgeRule['then']) : {},
  }));
}

/** A new rule's id: unique among `taken`. */
export function newRuleId(taken: readonly JudgeRule[], random: () => number = Math.random): string {
  const ids = new Set(taken.map((r) => r.id));
  for (;;) {
    const id = `rule_${Math.floor(random() * 36 ** 6).toString(36)}`;
    if (!ids.has(id)) return id;
  }
}

/** A rule as the route accepts it: one choice made (a new rule asks a person - the safe one). */
export function addRule(rules: readonly JudgeRule[], id: string): readonly JudgeRule[] {
  if (rules.length >= JUDGE_RULES_MAX) return rules;
  return [...rules, { id, when: {}, then: { outcome: 'person' } }];
}

export function removeRule(rules: readonly JudgeRule[], id: string): readonly JudgeRule[] {
  return rules.filter((r) => r.id !== id);
}

/** Up (-1) or down (+1); at an end, unchanged. Order is meaning: the first match decides. */
export function moveRule(
  rules: readonly JudgeRule[],
  id: string,
  by: -1 | 1,
): readonly JudgeRule[] {
  const at = rules.findIndex((r) => r.id === id);
  const to = at + by;
  if (at === -1 || to < 0 || to >= rules.length) return rules;
  const next = [...rules];
  [next[at], next[to]] = [next[to]!, next[at]!];
  return next;
}

/** A change to one rule's `when`: an empty value is no condition at all (the key goes). */
export function setWhen(
  rules: readonly JudgeRule[],
  id: string,
  patch: Partial<JudgeRule['when']>,
): readonly JudgeRule[] {
  return rules.map((r) => {
    if (r.id !== id) return r;
    const when: Record<string, unknown> = { ...r.when, ...patch };
    for (const [key, value] of Object.entries(when)) {
      if (value === undefined || (Array.isArray(value) && value.length === 0)) delete when[key];
    }
    return { ...r, when };
  });
}

/**
 * What the rule does, as ONE choice: an outcome (`outcome:<x>`) or an action
 * (`action:<x>`). The two are exclusive in the editor, so a rule never sends
 * both; one saved with both is shown by its action, which the route applies
 * on top of the decision.
 */
export function choiceOf(rule: JudgeRule): string {
  if (typeof rule.then.action === 'string') return `action:${rule.then.action}`;
  if (typeof rule.then.outcome === 'string') return `outcome:${rule.then.outcome}`;
  return '';
}

export function setChoice(
  rules: readonly JudgeRule[],
  id: string,
  choice: string,
): readonly JudgeRule[] {
  const [kind, value] = choice.split(':') as [string, string | undefined];
  if (!value || (kind !== 'outcome' && kind !== 'action')) return rules;
  return rules.map((r) => {
    if (r.id !== id) return r;
    const { outcome: _o, action: _a, ...rest } = r.then;
    return { ...r, then: { ...rest, [kind]: value } };
  });
}

/** Keywords as typed: comma or new line between them; blanks and repeats go. */
export function keywordsOf(text: string): readonly string[] {
  const seen = new Set<string>();
  return text
    .split(/[,\n]/)
    .map((k) => k.trim())
    .filter((k) => k !== '' && !seen.has(k.toLowerCase()) && (seen.add(k.toLowerCase()), true));
}

/** A dm_to_ai rule with no employee picked: the route refuses it (missing_config). */
export function needsEmployee(rules: readonly JudgeRule[], aiAgentId: unknown): boolean {
  return (
    rules.some((r) => r.then.action === 'dm_to_ai') &&
    !(typeof aiAgentId === 'string' && aiAgentId.trim() !== '')
  );
}
