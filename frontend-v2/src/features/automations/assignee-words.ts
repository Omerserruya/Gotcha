/**
 * The assigned person's message placeholders (Backend, 2026-11-26): the server
 * stores {agentName} {businessName} and also reads the snake-case and Hebrew
 * forms. The preview fills every form with a sample, never the raw token.
 */
export const ASSIGNEE_TOKENS = {
  agent: /\{(?:agentName|agent_name|שם הנציג)\}/g,
  business: /\{(?:businessName|business_name|שם העסק)\}/g,
} as const;

export function assigneePreview(text: string, agent: string, business: string): string {
  return text.replace(ASSIGNEE_TOKENS.agent, agent).replace(ASSIGNEE_TOKENS.business, business);
}
