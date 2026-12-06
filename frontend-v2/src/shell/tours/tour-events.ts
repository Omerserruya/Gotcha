/**
 * "Guided tour" in the account menu sends this; `TourHost` listens. Its own module, with no
 * imports, so the menu does not load the tour host.
 */
export const TOUR_RESTART_EVENT = 'gotcha:tours-restart';
