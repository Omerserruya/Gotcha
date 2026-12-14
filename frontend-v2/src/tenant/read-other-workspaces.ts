import 'server-only';

import { loadMe } from '@/api/client/load-me';

import { otherWorkspaces, type WorkspaceChoice } from './workspaces';

/**
 * The other workspaces of whoever is signed in, for a screen that may be
 * reached signed out (the emailed checkout link) or with `/me` unreadable:
 * then none - the screen is drawn as before, with no way it never had.
 */
export async function readOtherWorkspaces(): Promise<readonly WorkspaceChoice[]> {
  try {
    return otherWorkspaces(await loadMe());
  } catch {
    return [];
  }
}
