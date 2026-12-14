import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isStaleActionError, reloadForStaleAction, STALE_RELOAD_MARK } from './stale-action';

const reload = vi.fn();
const clearMark = () => {
  document.cookie = `${STALE_RELOAD_MARK}=; Max-Age=0; Path=/`;
};

beforeEach(() => {
  reload.mockReset();
  clearMark();
  vi.stubGlobal('location', { ...window.location, protocol: 'http:', reload });
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearMark();
});

describe('★★ an action from the build before a deploy (dev 14.12)', () => {
  it('★ recognised: Next’s own error, or its message after crossing a boundary', () => {
    expect(
      isStaleActionError(
        new UnrecognizedActionError('Server Action "x" was not found on the server.'),
      ),
    ).toBe(true);
    expect(
      isStaleActionError(
        new Error(
          'Failed to find Server Action. This request might be from an older or newer deployment.',
        ),
      ),
    ).toBe(true);
    expect(isStaleActionError(new Error('Network error'))).toBe(false);
    expect(isStaleActionError('Failed to find Server Action')).toBe(false);
  });

  it('★★ reloads the page once, and marks it for half a minute', () => {
    expect(reloadForStaleAction(new UnrecognizedActionError('stale'))).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.cookie).toContain(`${STALE_RELOAD_MARK}=1`);
  });

  it('★★ never loops: failing the same way right after its reload is the error screen', () => {
    reloadForStaleAction(new UnrecognizedActionError('stale'));
    expect(reloadForStaleAction(new UnrecognizedActionError('stale'))).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('any other error: no reload, no mark', () => {
    expect(reloadForStaleAction(new Error('boom'))).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(document.cookie).not.toContain(STALE_RELOAD_MARK);
  });
});
