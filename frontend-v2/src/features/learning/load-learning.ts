import 'server-only';

import { serverApi } from '@/api/client/server-api';
import {
  learningDaySchema,
  learningDaysSchema,
  learningSettingsSchema,
  type LearningDay,
  type LearningDayEntry,
} from '@/api/contracts/learning';
import { learningEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export const LEARNING_DAYS = 30;

export interface LearningData {
  /** Whether it runs; `null`: unread (never said to be off when we could not ask). */
  readonly enabled: boolean | null;
  /** The days with something to show; `null`: unread. */
  readonly days: readonly LearningDayEntry[] | null;
  /** The day asked for (or the latest); `null`: none, or unread (see `dayFailed`). */
  readonly day: LearningDay | null;
  readonly dayFailed: boolean;
}

/**
 * The daily learning screen's three reads. Each degrades on its own: a failed
 * days list still shows the day, and a failed day says so instead of "nothing
 * was learned".
 */
export async function loadLearning(date: string | null): Promise<LearningData> {
  const api = serverApi();
  const [settings, days] = await Promise.all([
    api
      .get({ endpoint: learningEndpoints.settings(), payload: learningSettingsSchema, raw: true })
      .catch((cause: unknown) => {
        logger.warn('learning.settings_failed', { cause });
        return null;
      }),
    api
      .get({
        endpoint: learningEndpoints.days(LEARNING_DAYS),
        payload: learningDaysSchema,
        raw: true,
      })
      .catch((cause: unknown) => {
        logger.warn('learning.days_failed', { cause });
        return null;
      }),
  ]);
  const asked = date ?? days?.[0]?.date ?? null;
  let day: LearningDay | null = null;
  let dayFailed = false;
  if (asked) {
    try {
      day = await api.get({
        endpoint: learningEndpoints.daily(asked),
        payload: learningDaySchema,
        raw: true,
      });
    } catch (cause) {
      logger.warn('learning.day_failed', { cause });
      dayFailed = true;
    }
  }
  return { enabled: settings?.enabled ?? day?.enabled ?? null, days, day, dayFailed };
}

/**
 * Only whether daily learning runs, for its switch on Knowledge (Omer 08.12).
 * `null`: unread, never said to be off when we could not ask.
 */
export async function loadLearningEnabled(): Promise<boolean | null> {
  try {
    const settings = await serverApi().get({
      endpoint: learningEndpoints.settings(),
      payload: learningSettingsSchema,
      raw: true,
    });
    return settings.enabled;
  } catch (cause) {
    logger.warn('learning.settings_failed', { cause });
    return null;
  }
}
