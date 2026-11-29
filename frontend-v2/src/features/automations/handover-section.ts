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
 *     outsideHours?: 'handover' | 'defer',
 *     handoverMessage?: string,                              the line at the hand-over
 *   }
 *
 * ★ ONE PLACE ONLY (Omer, 29.11): who gets a hand-over is said here, on the
 *   step, and nowhere else. There is no "as in the general settings": a
 *   merchant could not find them. A new step starts on the whole team
 *   (graph.ts defaultData), and a step saved before this, with no `assign`,
 *   reads as the whole team too (Backend migrates the old hidden settings
 *   into the steps, so that is what it is).
 * ★ Unticking the first message after it was on is an explicit "send nothing
 *   here" (`enabled: false`), and the text is kept for ticking it again
 *   (Omer, 29.11).
 */

export const MAX_HANDOVER_TEXT = 1000;

/**
 * The hand-over message (Omer, 29.11; Backend): the line the customer sees at
 * the moment of the hand-over, in place of the bot's "...מעבירים אותך עכשיו
 * לטיפול של נציג אנושי שימשיך מכאן". Sent exactly as written. Absent or blank:
 * today's line. Outside hours, the fixed line saying when they will hear back
 * follows it. At most 500 characters, measured after trimming (Omer's number).
 */
export const MAX_HANDOVER_MESSAGE = 500;

export type HandoverAssign =
  | { readonly kind: 'none' }
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'department'; readonly departmentId: string };

export interface Handover {
  readonly assign?: HandoverAssign;
  readonly firstMessage?: { readonly enabled: boolean; readonly text: string };
  /**
   * Outside business hours (Omer, 29.11; Backend): hand over and tell the
   * customer when they will hear back (the default, today), or keep the bot on
   * it and hold the team's alert until the business opens. Absent: "handover".
   */
  readonly outsideHours?: OutsideHours;
  /** The line at the hand-over; absent: today's. */
  readonly handoverMessage?: string;
}

export const OUTSIDE_HOURS = ['handover', 'defer'] as const;
export type OutsideHours = (typeof OUTSIDE_HOURS)[number];

/** The three answers to "who gets the conversation". */
export const ASSIGN_CHOICES = ['none', 'user', 'department'] as const;
export type AssignChoice = (typeof ASSIGN_CHOICES)[number];

const record = (raw: unknown): Record<string, unknown> | null =>
  raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
const text = (raw: unknown): string => (typeof raw === 'string' ? raw : '');

/** The step's section as stored; anything unreadable has no `assign` (the whole team). */
export function readHandover(raw: unknown): Handover {
  const h = record(raw);
  if (!h) return {};
  const out: {
    assign?: HandoverAssign;
    firstMessage?: Handover['firstMessage'];
    outsideHours?: OutsideHours;
    handoverMessage?: string;
  } = {};
  const a = record(h.assign);
  if (a?.kind === 'none') out.assign = { kind: 'none' };
  else if (a?.kind === 'user') out.assign = { kind: 'user', userId: text(a.userId) };
  else if (a?.kind === 'department')
    out.assign = { kind: 'department', departmentId: text(a.departmentId) };
  const m = record(h.firstMessage);
  if (m) out.firstMessage = { enabled: m.enabled === true, text: text(m.text) };
  if (h.outsideHours === 'handover' || h.outsideHours === 'defer')
    out.outsideHours = h.outsideHours;
  if (typeof h.handoverMessage === 'string' && h.handoverMessage !== '')
    out.handoverMessage = h.handoverMessage;
  return out;
}

export function assignChoiceOf(h: Handover): AssignChoice {
  return h.assign?.kind ?? 'none';
}

/** A new answer to "who gets it". Switching kind starts its picker empty. */
export function withAssignChoice(h: Handover, choice: AssignChoice): Handover {
  // Everything but who gets it (the first message, outside hours) is kept.
  const rest = Object.fromEntries(
    Object.entries(h).filter(([key]) => key !== 'assign'),
  ) as Handover;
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

/** Written only once someone picks one; absent reads as "handover". */
export function withOutsideHours(h: Handover, outsideHours: OutsideHours): Handover {
  return { ...h, outsideHours };
}

export function outsideHoursOf(h: Handover): OutsideHours {
  return h.outsideHours ?? 'handover';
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

/** The box's text as the step keeps it: emptied, the key goes (today's line), never "". */
export function withHandoverMessage(h: Handover, text: string): Handover {
  const rest = Object.fromEntries(
    Object.entries(h).filter(([key]) => key !== 'handoverMessage'),
  ) as Handover;
  return text === '' ? rest : { ...rest, handoverMessage: text };
}

/** What stops the hand-over message being saved (Backend measures it trimmed). */
export function handoverMessageProblem(h: Handover): 'tooLong' | null {
  return (h.handoverMessage ?? '').trim().length > MAX_HANDOVER_MESSAGE ? 'tooLong' : null;
}
