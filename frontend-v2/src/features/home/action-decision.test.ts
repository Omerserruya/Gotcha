import { describe, expect, it } from 'vitest';

import { ApiError } from '@/api/client/api-error';

import { refusalOf } from './action-decision';

const err = (status: number, code?: string) =>
  new ApiError({ kind: status === 403 ? 'authorization' : 'validation', status, code });

describe('★★ a decision’s refusal, in the card’s terms (Backend, 29.11)', () => {
  it('each status and code to its own words', () => {
    expect(refusalOf(err(409, 'action_decided'))).toBe('decided');
    expect(refusalOf(err(410, 'action_expired'))).toBe('expired');
    expect(refusalOf(err(403, 'PERMISSION_DENIED'))).toBe('forbidden');
    expect(refusalOf(err(422, 'confirm_mismatch'))).toBe('mismatch');
    expect(refusalOf(err(422, 'reply_unsendable'))).toBe('unsendable');
  });

  it('★ anything else is "failed": nothing is known to have run', () => {
    expect(refusalOf(err(422, 'something_else'))).toBe('failed');
    expect(refusalOf(err(500))).toBe('failed');
    expect(refusalOf(new Error('offline'))).toBe('failed');
  });
});
