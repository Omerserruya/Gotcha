import 'server-only';

import { isApiError } from '@/api/client/api-error';
import { loadMe } from '@/api/client/load-me';
import { serverApi } from '@/api/client/server-api';
import { voiceChannelsSchema } from '@/api/contracts/channels';
import { departmentsSchema } from '@/api/contracts/people';
import {
  lineMembersSchema,
  voiceRoutingSchema,
  type LineMember,
  type VoiceRouting,
} from '@/api/contracts/voice-routing';
import {
  departmentEndpoints,
  permissionEndpoints,
  voiceChannelEndpoints,
} from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export interface PhoneLine {
  readonly id: string;
  /** The line's number, else its name; null when neither was read. */
  readonly identity: string | null;
  readonly routing: VoiceRouting;
  readonly members: readonly LineMember[];
  readonly teams: readonly { readonly id: string; readonly name: string }[];
  /** The person signed in: their own phone is theirs to set. */
  readonly meId: string | null;
}

export type PhoneLineRead =
  | { readonly kind: 'ok'; readonly line: PhoneLine }
  /** No such line here, or voice is not offered (the gate's 404). */
  | { readonly kind: 'gone' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'failed' };

/**
 * A phone line's call routing, with who it can ring (the unified member
 * list, with their mobiles) and the teams a missed call can fall back to.
 *
 * The routing is the screen: without it there is nothing to edit, so its
 * failure is the screen's. The people and teams degrade to empty lists,
 * which the selects draw as "nobody to pick" rather than hiding the form.
 */
export async function loadPhoneLine(id: string): Promise<PhoneLineRead> {
  const api = serverApi();
  let routing: VoiceRouting;
  try {
    routing = await api.get({
      endpoint: voiceChannelEndpoints.routing(id),
      payload: voiceRoutingSchema,
    });
  } catch (cause) {
    if (isApiError(cause) && cause.status === 404) return { kind: 'gone' };
    if (isApiError(cause) && cause.status === 403) return { kind: 'forbidden' };
    logger.warn('channels.phone_line_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { kind: 'failed' };
  }

  const degrade =
    <T>(event: string, value: T) =>
    (cause: unknown): T => {
      logger.warn(event, { status: isApiError(cause) ? cause.status : undefined });
      return value;
    };

  const [members, teams, lines, me] = await Promise.all([
    api
      .get({ endpoint: permissionEndpoints.users(), payload: lineMembersSchema })
      .catch(degrade('channels.phone_line_members_failed', [] as LineMember[])),
    api
      .get({ endpoint: departmentEndpoints.list(), payload: departmentsSchema })
      .catch(degrade('channels.phone_line_teams_failed', [])),
    api
      .get({ endpoint: voiceChannelEndpoints.list(), payload: voiceChannelsSchema })
      .catch(degrade('channels.phone_line_list_failed', [])),
    loadMe().catch(degrade('channels.phone_line_me_failed', null)),
  ]);

  const line = lines.find((l) => l.id === id);
  const identity =
    line?.numbers.find((n) => n.phoneNumber)?.phoneNumber?.trim() ||
    line?.friendlyName?.trim() ||
    null;

  return {
    kind: 'ok',
    line: {
      id,
      identity,
      routing,
      members: members.filter((m) => m.isActive),
      teams: teams.filter((d) => d.isActive).map((d) => ({ id: d.id, name: d.name })),
      meId: me?.user.id ?? null,
    },
  };
}
