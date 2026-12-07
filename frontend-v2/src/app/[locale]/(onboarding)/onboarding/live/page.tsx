import { getLocale, getTranslations } from 'next-intl/server';

import { channelName } from '@/api/contracts/inbox';
import { channelsPhrase, reachableChannels } from '@/features/onboarding/channel-reach';
import { readFactCards } from '@/features/onboarding/fact-actions';
import { FactCards, FactsUnread } from '@/features/onboarding/FactCards';
import { GoLiveStep } from '@/features/onboarding/GoLiveStep';
import { readLearned } from '@/features/onboarding/learned-actions';
import { loadChannelsStep, loadSavedStep } from '@/features/onboarding/load-onboarding';
import { OnboardingShell } from '@/features/onboarding/OnboardingShell';
import { isPreview } from '@/features/onboarding/preview';
import { ReviewStep, ReviewUnavailable } from '@/features/onboarding/ReviewStep';
import { pageMetadata } from '@/shell/page-metadata';

/**
 * Onboarding v2 · step 4, check and go live.
 *
 * ★ Onboarding A (Omer, 06.12): up to 8 questions, one fact at a time, then
 *   the one press. A server without the questions (404) keeps the old review
 *   - what was learned, corrected in place - before the same press.
 * ★ The sandboxed question to the employee is gone (Omer, 06.12).
 */
export default async function Page({
  searchParams,
}: {
  readonly searchParams?: Promise<{ readonly preview?: string }>;
} = {}) {
  const preview = isPreview(await searchParams);
  const [facts, read, channels, saved, locale, tc] = await Promise.all([
    readFactCards(),
    readLearned(),
    loadChannelsStep(),
    loadSavedStep(),
    getLocale(),
    getTranslations('channels'),
  ]);
  const reachable = reachableChannels(channels.channels, channels.install);
  // The phrase is built here, once: the same text on the server and in the browser.
  const reach =
    reachable === null
      ? null
      : channelsPhrase(
          reachable.map((each) => channelName(each, tc) ?? each),
          locale,
        );
  // Keyed: the client steps draw it beside their own children, and React's dev check asks a key of a server element there.
  const goLive = (
    <GoLiveStep key="go-live" reach={reach} current={saved?.employee ?? null} preview={preview} />
  );
  return (
    <OnboardingShell step="live" screen="live" preview={preview}>
      {facts.ok ? (
        <FactCards initial={facts.facts} preview={preview} after={goLive} />
      ) : facts.reason === 'unread' ? (
        <FactsUnread after={goLive} />
      ) : read.ok ? (
        <ReviewStep initial={read.learned} preview={preview} after={goLive} />
      ) : (
        <ReviewUnavailable reason={read.reason} preview={preview} />
      )}
    </OnboardingShell>
  );
}

export const generateMetadata = pageMetadata('steps.live', 'onboarding');
