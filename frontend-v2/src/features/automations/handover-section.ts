/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ "WHEN THE EMPLOYEE HANDS OVER TO A PERSON", ON THE hand_to_ai STEP
 *    (Omer, 29.11; the shape is Backend's, chatbot 39ebfd7f)
 * ════════════════════════════════════════════════════════════════════════════
 *   node.data.handover = {
 *     assign?:       { kind: 'none' }                       the whole team (the queue)
 *                  | { kind: 'user', userId }               a specific person
 *                  | { kind: 'department', departmentId },  a department
 *     firstMessage?: { enabled, text },
 *   }
 *
 * ★ A part left out inherits (the number, then the employee, then the
 *   workspace). "As in the general settings" writes NO `assign`, and a step
 *   nobody touched writes no `handover` at all, so every saved automation
 *   reads exactly as before.
 * ★ Unticking the first message after it was on is an explicit "send nothing
 *   here" (`enabled: false`), and the text is kept for ticking it again
 *   (Omer, 29.11).
 */

export const MAX_HANDOVER_TEXT = 1000;

export type HandoverAssign =
  | { readonly kind: 'none' }
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'department'; readonly departmentId: string };

export interface Handover {
  readonly assign?: HandoverAssign;
  readonly firstMessage?: { readonly enabled: boolean; readonly text: string };
}

/** The four answers to "who gets the conversation". */
export const ASSIGN_CHOICES = ['inherit', 'none', 'user', 'department'] as const;
export type AssignChoice = (typeof ASSIGN_CHOICES)[number];

const record = (raw: unknown): Record<string, unknown> | null =>
  raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
const text = (raw: unknown): string => (typeof raw === 'string' ? raw : '');

/** The step's section as stored; anything unreadable reads as "inherit". */
export function readHandover(raw: unknown): Handover {
  const h = record(raw);
  if (!h) return {};
  const out: { assign?: HandoverAssign; firstMessage?: Handover['firstMessage'] } = {};
  const a = record(h.assign);
  if (a?.kind === 'none') out.assign = { kind: 'none' };
  else if (a?.kind === 'user') out.assign = { kind: 'user', userId: text(a.userId) };
  else if (a?.kind === 'department')
    out.assign = { kind: 'department', departmentId: text(a.departmentId) };
  const m = record(h.firstMessage);
  if (m) out.firstMessage = { enabled: m.enabled === true, text: text(m.text) };
  return out;
}

export function assignChoiceOf(h: Handover): AssignChoice {
  return h.assign?.kind ?? 'inherit';
}

/** `undefined` when nothing is set: the step writes no `handover`. */
function tidy(h: Handover): Handover | undefined {
  return h.assign === undefined && h.firstMessage === undefined ? undefined : h;
}

/** A new answer to "who gets it". Switching kind starts its picker empty. */
export function withAssignChoice(h: Handover, choice: AssignChoice): Handover | undefined {
  const rest: Handover = h.firstMessage ? { firstMessage: h.firstMessage } : {};
  if (choice === 'inherit') return tidy(rest);
  if (choice === 'none') return { ...rest, assign: { kind: 'none' } };
  if (choice === 'user')
    return {
      ...rest,
      assign: { kind: 'user', userId: h.assign?.kind === 'user' ? h.assign.userId : '' },
    };
  return {
    ...rest,
    assign: {
      kind: 'department',
      departmentId: h.assign?.kind === 'department' ? h.assign.departmentId : '',
    },
  };
}

export function withPerson(h: Handover, userId: string): Handover {
  return { ...h, assign: { kind: 'user', userId } };
}

export function withDepartment(h: Handover, departmentId: string): Handover {
  return { ...h, assign: { kind: 'department', departmentId } };
}

export function withFirstMessage(h: Handover, enabled: boolean, body: string): Handover {
  return { ...h, firstMessage: { enabled, text: body } };
}

/** What stops the first message being saved, while it is on. */
export function firstMessageProblem(h: Handover): 'empty' | 'tooLong' | null {
  const m = h.firstMessage;
  if (!m?.enabled) return null;
  if (m.text.trim() === '') return 'empty';
  if (m.text.length > MAX_HANDOVER_TEXT) return 'tooLong';
  return null;
}
