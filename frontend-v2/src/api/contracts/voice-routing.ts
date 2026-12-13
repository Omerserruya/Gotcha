import { z } from 'zod';

import { memberSchema } from './people';

/**
 * A phone line's call routing - `GET/PUT /api/voice-channels/:id/routing`
 * (conversation voice-channels.ts). The route answers every field, with its
 * own defaults for a line that never saved any, so each is read as it is
 * and an unknown mode falls back to the route's own default.
 */
export const INBOUND_MODES = ['IN_PLATFORM', 'FORWARD_TO_AGENT'] as const;
export const OUTBOUND_MODES = ['IN_PLATFORM', 'AGENT_FIRST'] as const;
export type InboundMode = (typeof INBOUND_MODES)[number];
export type OutboundMode = (typeof OUTBOUND_MODES)[number];

export const voiceRoutingSchema = z.looseObject({
  defaultAgentId: z.string().nullable().catch(null).default(null),
  fallbackDepartmentId: z.string().nullable().catch(null).default(null),
  ringTimeoutSeconds: z.number().catch(20).default(20),
  autoHangupSeconds: z.number().nullable().catch(null).default(null),
  inboundMode: z.enum(INBOUND_MODES).catch('IN_PLATFORM').default('IN_PLATFORM'),
  outboundMode: z.enum(OUTBOUND_MODES).catch('IN_PLATFORM').default('IN_PLATFORM'),
  agentFirstAgentId: z.string().nullable().catch(null).default(null),
  openWorkspaceOnAgentFirst: z.boolean().catch(true).default(true),
});
export type VoiceRouting = z.infer<typeof voiceRoutingSchema>;

/** The fields the PUT takes - nothing the route did not send. */
export function routingBody(r: VoiceRouting): Record<string, unknown> {
  return {
    defaultAgentId: r.defaultAgentId,
    fallbackDepartmentId: r.fallbackDepartmentId,
    ringTimeoutSeconds: r.ringTimeoutSeconds,
    autoHangupSeconds: r.autoHangupSeconds,
    inboundMode: r.inboundMode,
    outboundMode: r.outboundMode,
    agentFirstAgentId: r.agentFirstAgentId,
    openWorkspaceOnAgentFirst: r.openWorkspaceOnAgentFirst,
  };
}

/**
 * A member as the routing screen needs them: the unified list
 * (`/api/permissions/users`) with the mobile a forwarded or agent-first call
 * rings. `phoneNumber` is null when none is set.
 */
export const lineMemberSchema = memberSchema.extend({
  phoneNumber: z.string().nullish().catch(null),
});
export const lineMembersSchema = z.array(lineMemberSchema);
export type LineMember = z.infer<typeof lineMemberSchema>;

/** The browser phone's token, bare (voice-copilot twilio-token.ts). */
export const phoneTokenSchema = z.looseObject({
  token: z.string().min(1),
  identity: z.string().min(1),
});
