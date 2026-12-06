import { z } from 'zod';

/**
 * The person's own guide state (`GET/PATCH /api/onboarding/guides`, the auth service;
 * `User.onboardingGuides`). Per person, so it follows them to another computer; every role.
 *
 * One key per guide, each `unseen | snoozed | done`. The map also holds the legacy app's own keys,
 * which this app neither reads nor writes.
 */
export const GUIDE_STATES = ['unseen', 'snoozed', 'done'] as const;
export type GuideState = (typeof GUIDE_STATES)[number];

/**
 * The client unwraps `data`: this is `{ guides }`. A value we do not know reads as `done` - a
 * guide the server says something new about is never pushed at the person again.
 */
export const guidesSchema = z.object({
  guides: z
    .record(z.string(), z.unknown())
    .catch({})
    .default({})
    .transform((map) =>
      Object.fromEntries(
        Object.entries(map).map(([key, value]): [string, GuideState] => [
          key,
          value === 'unseen' || value === 'snoozed' ? value : 'done',
        ]),
      ),
    ),
});
export type Guides = z.infer<typeof guidesSchema>['guides'];
