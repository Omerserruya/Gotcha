import type { SkillIssue, ToolChoice } from '@/api/contracts/skills';

/**
 * Our words for the validator's codes (Backend aaa22ce93). Its messages are
 * English sentences; the screen draws from the code. A code the editor never
 * builds (a broken shape) reads as the generic line.
 */
const OWN = new Set([
  'exit_unconnected',
  'instruction_missing',
  'field_without_source',
  'integration_not_allowed',
  'too_many_steps',
  'unreachable_node',
  'condition_missing',
  'no_steps',
  'edge_duplicate',
  'edge_invalid',
]);

export type ProblemKey =
  | 'exit_unconnected'
  | 'exit_handsOver'
  | 'instruction_missing'
  | 'message_missing'
  | 'question_missing'
  | 'approval_missing'
  | 'field_without_source'
  | 'integration_not_allowed'
  | 'too_many_steps'
  | 'unreachable_node'
  | 'condition_missing'
  | 'no_steps'
  | 'edge_duplicate'
  | 'edge_invalid'
  | 'generic';

/**
 * ★ `instruction_missing` is every empty text (Backend aaa22ce93): what to do,
 * a question, what needs approval, a message. Its words follow the step's
 * type (Omer, 10.12): never "Write what to do." on a message.
 */
const EMPTY_TEXT: Record<string, ProblemKey> = {
  intent: 'instruction_missing',
  message: 'message_missing',
  ask_customer: 'question_missing',
  approval: 'approval_missing',
};

export function problemKey(
  issue: Pick<SkillIssue, 'code' | 'severity'>,
  nodeType: string | null = null,
): ProblemKey {
  // One code, two meanings: no exit wired is an error; one free exit hands over.
  if (issue.code === 'exit_unconnected' && issue.severity === 'warning') return 'exit_handsOver';
  if (issue.code === 'instruction_missing') return EMPTY_TEXT[nodeType ?? ''] ?? 'generic';
  return OWN.has(issue.code) ? (issue.code as ProblemKey) : 'generic';
}

export interface IntegrationChoice {
  readonly slug: string;
  readonly name: string;
}

/**
 * The integrations an intent can use: the connected ones among the tools the
 * page reads (an intent's tools are "<slug>.*" on the route). `null`: unread.
 */
export function integrationsOf(
  tools: readonly ToolChoice[] | null,
): readonly IntegrationChoice[] | null {
  if (tools === null) return null;
  const seen = new Map<string, string>();
  for (const tool of tools) {
    const slug = tool.integrationSlug;
    if (tool.source !== 'integration' || !tool.connected || !slug || seen.has(slug)) continue;
    seen.set(slug, tool.providerLabel?.trim() || slug);
  }
  return [...seen].map(([slug, name]) => ({ slug, name }));
}
