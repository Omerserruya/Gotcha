/**
 * The guided tours (D, approved 06.12): one general tour after onboarding, then a short tour of each
 * main page on its first visit.
 *
 * ★ A step points at a `data-tour="<target>"` anchor in the page, never at a class or a test id, so
 *   moving a control moves its step with it. A step whose anchor is not on the page (no permission,
 *   a feature off, nothing open yet) is skipped. `target: null` is a card in the middle, with no
 *   spotlight.
 *
 * ★ The key is versioned: bumping `v1` shows a tour again to everyone after a big change.
 *
 * ★ Copy: `tours.<tour>.<step>.title` and `.body` in the `tours` namespace.
 *
 * This list is the data a future side helper can show too ("show me" replays a page's tour), so it
 * lives apart from the overlay.
 */
export interface TourStep {
  readonly id: string;
  readonly target: string | null;
}

export interface Tour {
  readonly id: 'general' | 'home' | 'inbox' | 'employees' | 'knowledge' | 'channels' | 'billing';
  /** The guides store key; at most 64 characters. */
  readonly key: `tour:${string}:v${number}`;
  /** The page it belongs to (a path without the locale), or null for the general tour. */
  readonly page: string | null;
  readonly steps: readonly TourStep[];
}

export const GENERAL_TOUR: Tour = {
  id: 'general',
  key: 'tour:general:v1',
  page: null,
  steps: [
    { id: 'welcome', target: null },
    { id: 'home', target: 'nav-home' },
    { id: 'inbox', target: 'nav-inbox' },
    { id: 'approvals', target: 'nav-approvals' },
    { id: 'studio', target: 'nav-studio' },
    { id: 'settings', target: 'nav-settings' },
    { id: 'search', target: 'command-hint' },
  ],
};

export const PAGE_TOURS: readonly Tour[] = [
  {
    id: 'home',
    key: 'tour:home:v1',
    page: '/home',
    steps: [
      { id: 'ask', target: 'home-ask' },
      { id: 'figures', target: 'home-figures' },
      { id: 'needsYou', target: 'home-needs-you' },
      { id: 'activity', target: 'home-activity' },
    ],
  },
  {
    id: 'inbox',
    key: 'tour:inbox:v1',
    page: '/inbox',
    steps: [
      { id: 'views', target: 'nav-inbox-children' },
      { id: 'filters', target: 'inbox-filters' },
      { id: 'tags', target: 'inbox-tags' },
      { id: 'list', target: 'inbox-list' },
      { id: 'write', target: 'inbox-new' },
      { id: 'composer', target: 'inbox-composer' },
    ],
  },
  {
    id: 'employees',
    key: 'tour:employees:v1',
    page: '/studio/employees',
    steps: [
      { id: 'who', target: 'employee-who' },
      { id: 'mayDo', target: 'employee-may-do' },
      { id: 'knows', target: 'employee-knows' },
      { id: 'handover', target: 'employee-handover' },
    ],
  },
  {
    id: 'knowledge',
    key: 'tour:knowledge:v1',
    page: '/studio/knowledge',
    steps: [
      { id: 'sources', target: 'knowledge-sources' },
      { id: 'add', target: 'knowledge-add' },
      { id: 'gaps', target: 'knowledge-gaps' },
      // Daily learning's row on Knowledge (08.12): the menu has no entry for it now.
      { id: 'learning', target: 'knowledge-learning' },
    ],
  },
  {
    id: 'channels',
    key: 'tour:channels:v1',
    page: '/settings/channels',
    steps: [
      { id: 'list', target: 'channels-list' },
      { id: 'connect', target: 'channels-connect' },
      { id: 'website', target: 'channels-website' },
    ],
  },
  {
    id: 'billing',
    key: 'tour:billing:v1',
    page: '/settings/billing',
    steps: [
      { id: 'plan', target: 'billing-plan' },
      { id: 'credits', target: 'billing-credits' },
      { id: 'low', target: 'billing-low' },
      { id: 'card', target: 'billing-card' },
    ],
  },
];

export const ALL_TOURS: readonly Tour[] = [GENERAL_TOUR, ...PAGE_TOURS];

export const TOUR_KEYS: readonly string[] = ALL_TOURS.map((tour) => tour.key);
