import {
  disclosesAi,
  type CustomerAddress,
  type Employee,
  type WhatsappContinueWhen,
} from '@/api/contracts/employees';

/**
 * The employee page's Profile tab - what it can change, and the body Save
 * sends. Each field is one of `PATCH /api/ai-agents/:id`'s, under its own
 * name (read in `services/ai/src/routes/ai-agents.ts`):
 *
 *   name             `name` - trimmed, never empty, at most MAX_NAME (the
 *                    hire's own rules: the route checks none of them; a
 *                    rename also relabels its routing rule)
 *   responsibility   `identity.responsibility` - the whole `identity` is
 *                    sent back, since PATCH replaces the object
 *   tone             `tone`
 *   disclosesAi      `disclosesAi` - a boolean the route keeps inside
 *                    `persona` (Backend 28a9c3b6); 400 INVALID_DISCLOSES_AI
 *                    for anything else
 *   handover         `escalationRules` - the WHOLE array, every rule as read
 *                    (`type` and `value` included), as edited: added,
 *                    reworded, switched, removed. At most 50, each label
 *                    1-300 characters (400 INVALID_ESCALATION_RULES)
 *   access           `integrationAccess` - the business systems it may use,
 *                    the WHOLE list (Backend 00c6c229)
 *   limits           `customGuardrails` - its own rules in the owner's words,
 *                    the WHOLE list (E4, Backend c0cd7fbc): at most 20, each
 *                    at most 280 characters; trimmed and repeats dropped by
 *                    the route, and over a limit 400 GUARDRAILS_INVALID
 *                    {reason, max, index}, never cut
 *
 * No languages: it always answers in the customer's language, by rule, so
 * nothing here writes `languages` (Omer, 2026-10-13, E6). No sign-off: no
 * field ever held one.
 */

/** The hire's bound on a name (HireSheet), kept on a rename: the route sets none. */
export const MAX_NAME = 120;

/** The route's bounds on `escalationRules`. */
export const MAX_RULES = 50;
export const MAX_RULE_LABEL = 300;

/** The route's bounds on `customGuardrails` (E4). */
export const MAX_LIMITS = 20;
export const MAX_LIMIT_LENGTH = 280;

/** One handover condition: its words and whether it is on; the rest as read. */
export type DraftRule = Readonly<Record<string, unknown>> & {
  readonly label: string;
  readonly enabled: boolean;
};

export type ProfileDraft = {
  readonly name: string;
  readonly responsibility: string;
  readonly tone: string;
  readonly disclosesAi: boolean;
  /** The handover conditions, in order. */
  readonly rules: readonly DraftRule[];
  /** The systems it may use; `null` when they could not be read (then never sent). */
  readonly access: readonly string[] | null;
  /**
   * E4: its own rules, in order; `null` when they could not be read - then
   * never sent, since the list replaces what is stored.
   */
  readonly limits: readonly string[] | null;
  /** Continue on WhatsApp; `null` when the service does not send it (then never sent). */
  readonly whatsapp: WhatsappDraft | null;
  /**
   * "פנייה ללקוח" (style.customerAddress): `null` when `style` could not be
   * read - then not drawn and never sent.
   */
  readonly address: CustomerAddress | null;
  /**
   * Order verification by code (Backend 929aa4ce3): `null` when the service
   * does not send it - then not drawn and never sent.
   */
  readonly orderVerification: boolean | null;
};

/** The service's top-level field when it sends one, else read from `style`; `null`: neither. */
function addressOf(employee: Employee): CustomerAddress | null {
  if (employee.customerAddress !== undefined) return employee.customerAddress;
  if (employee.style === null) return null;
  return employee.style.customerAddress === 'feminine' ? 'feminine' : 'neutral';
}

/**
 * `style` as the route takes it - whole, since it is stored whole: every key
 * as read, `customerAddress` set to "feminine" or removed for neutral.
 */
export function styleBody(
  style: Readonly<Record<string, unknown>>,
  address: CustomerAddress,
): Record<string, unknown> {
  const { customerAddress: _previous, ...rest } = style;
  return address === 'feminine' ? { ...rest, customerAddress: 'feminine' } : rest;
}

export type WhatsappDraft = {
  readonly enabled: boolean;
  readonly when: WhatsappContinueWhen;
  readonly rule: string;
};

export type ProfileField =
  | 'name'
  | 'responsibility'
  | 'tone'
  | 'disclosesAi'
  | 'handover'
  | 'access'
  | 'limits'
  | 'whatsapp'
  | 'address'
  | 'orderVerification';

/** `access`: the employee's allowlist as read (`GET /:id/integration-access`), or `null`. */
export function draftOf(employee: Employee, access: readonly string[] | null = null): ProfileDraft {
  return {
    access,
    name: employee.name,
    responsibility: employee.identity?.responsibility ?? '',
    tone: employee.tone,
    disclosesAi: disclosesAi(employee),
    rules: employee.escalationRules.map((rule) => ({ ...rule })),
    limits: employee.customGuardrails === null ? null : [...employee.customGuardrails],
    whatsapp:
      employee.whatsappContinue === null
        ? null
        : {
            enabled: employee.whatsappContinue.enabled,
            when: employee.whatsappContinue.when,
            rule: employee.whatsappContinue.rule ?? '',
          },
    address: addressOf(employee),
    orderVerification: employee.orderVerification?.enabled ?? null,
  };
}

/** `whatsappContinue` as the route takes it: the rule only with "custom", trimmed. */
export function whatsappBody(draft: WhatsappDraft): Record<string, unknown> {
  return {
    enabled: draft.enabled,
    when: draft.when,
    ...(draft.when === 'custom' ? { rule: draft.rule.trim() } : {}),
  };
}

/** Backend e3cdda6f: a custom rule is at most this long. */
export const MAX_WHATSAPP_RULE = 500;

/** A custom rule needs words, and no more than the route takes. */
export function whatsappProblem(draft: WhatsappDraft | null): 'emptyRule' | 'longRule' | null {
  // Only while on: a switched-off employee's rule is not on screen, so it cannot hold Save.
  if (!draft || !draft.enabled || draft.when !== 'custom') return null;
  if (draft.rule.trim() === '') return 'emptyRule';
  return draft.rule.trim().length > MAX_WHATSAPP_RULE ? 'longRule' : null;
}

/** A new condition: words to write, on. */
export function newRule(): DraftRule {
  return { label: '', enabled: true };
}

/**
 * `escalationRules` as the route takes it: every condition, in order, its
 * words trimmed, everything else as read. The page's Save and the hire send
 * this same body.
 */
export function rulesBody(rules: readonly DraftRule[]): Record<string, unknown>[] {
  return rules.map((rule) => ({ ...rule, label: rule.label.trim() }));
}

/**
 * Why the conditions cannot be saved as they are, or `null`: a condition
 * with no words (the route refuses an empty label), or more than it keeps.
 */
export function rulesProblem(rules: readonly DraftRule[]): 'empty' | 'tooMany' | null {
  if (rules.some((rule) => rule.label.trim() === '')) return 'empty';
  if (rules.length > MAX_RULES) return 'tooMany';
  return null;
}

/**
 * Why the name cannot be saved as it is, or `null`: none left once trimmed
 * (the route would store an empty name), or longer than the hire allows.
 */
export function nameProblem(name: string): 'empty' | 'tooLong' | null {
  if (name.trim() === '') return 'empty';
  if (name.trim().length > MAX_NAME) return 'tooLong';
  return null;
}

/**
 * Why its own rules cannot be saved as they are, or `null`: a rule with no
 * words, one over the route's length, or more than it keeps.
 */
export function limitsProblem(
  limits: readonly string[] | null,
): 'empty' | 'tooLong' | 'tooMany' | null {
  if (limits === null) return null;
  if (limits.some((rule) => rule.trim() === '')) return 'empty';
  if (limits.some((rule) => rule.trim().length > MAX_LIMIT_LENGTH)) return 'tooLong';
  if (limits.length > MAX_LIMITS) return 'tooMany';
  return null;
}

/** The fields the draft changes, in the page's order. */
export function changesIn(
  employee: Employee,
  draft: ProfileDraft,
  storedAccess: readonly string[] | null = null,
): readonly ProfileField[] {
  const stored = draftOf(employee, storedAccess);
  const changed: ProfileField[] = [];
  if (draft.name.trim() !== stored.name.trim()) changed.push('name');
  if (draft.responsibility.trim() !== stored.responsibility.trim()) changed.push('responsibility');
  if (draft.tone !== stored.tone) changed.push('tone');
  if (draft.disclosesAi !== stored.disclosesAi) changed.push('disclosesAi');
  if (!sameRules(draft.rules, stored.rules)) changed.push('handover');
  if (draft.access !== null && stored.access !== null && !sameSet(draft.access, stored.access)) {
    changed.push('access');
  }
  if (draft.limits !== null && stored.limits !== null && !sameList(draft.limits, stored.limits)) {
    changed.push('limits');
  }
  if (
    draft.whatsapp !== null &&
    stored.whatsapp !== null &&
    JSON.stringify(whatsappBody(draft.whatsapp)) !== JSON.stringify(whatsappBody(stored.whatsapp))
  ) {
    changed.push('whatsapp');
  }
  // Both null when style was not read: then equal, never sent.
  if (draft.address !== stored.address) {
    changed.push('address');
  }
  if (
    draft.orderVerification !== null &&
    stored.orderVerification !== null &&
    draft.orderVerification !== stored.orderVerification
  ) {
    changed.push('orderVerification');
  }
  return changed;
}

/** The PATCH body: only what changed, each under the route's own name. */
export function editPatch(
  employee: Employee,
  draft: ProfileDraft,
  storedAccess: readonly string[] | null = null,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const field of changesIn(employee, draft, storedAccess)) {
    if (field === 'name') {
      patch.name = draft.name.trim();
    } else if (field === 'responsibility') {
      patch.identity = { ...employee.identity, responsibility: draft.responsibility.trim() };
    } else if (field === 'tone') {
      patch.tone = draft.tone;
    } else if (field === 'disclosesAi') {
      patch.disclosesAi = draft.disclosesAi;
    } else if (field === 'access') {
      patch.integrationAccess = [...(draft.access ?? [])].sort();
    } else if (field === 'whatsapp') {
      if (draft.whatsapp) patch.whatsappContinue = whatsappBody(draft.whatsapp);
    } else if (field === 'address') {
      // The merged field when the service has it; else `style` whole, as read.
      if (draft.address && employee.customerAddress !== undefined) {
        patch.customerAddress = draft.address;
      } else if (draft.address && employee.style) {
        patch.style = styleBody(employee.style, draft.address);
      }
    } else if (field === 'orderVerification') {
      // Its own field: the route merges it into interactiveMessages.
      patch.orderVerification = { enabled: draft.orderVerification === true };
    } else if (field === 'limits') {
      // The whole list: a rule left out is removed; `[]` clears them.
      patch.customGuardrails = (draft.limits ?? []).map((rule) => rule.trim());
    } else {
      // The whole array: PATCH replaces it, so a rule left out is removed.
      patch.escalationRules = rulesBody(draft.rules);
    }
  }
  return patch;
}

function sameRules(a: readonly DraftRule[], b: readonly DraftRule[]): boolean {
  return (
    a.length === b.length &&
    a.every((rule, i) => rule.label.trim() === b[i]!.label.trim() && rule.enabled === b[i]!.enabled)
  );
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((rule, i) => rule.trim() === b[i]!.trim());
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key) => b.includes(key));
}
