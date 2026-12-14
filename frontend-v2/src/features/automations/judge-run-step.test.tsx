import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunStep } from '@/api/contracts/automations';
import automations from '@/i18n/messages/en/automations.json';

const { decideJudge, readRun } = vi.hoisted(() => ({ decideJudge: vi.fn(), readRun: vi.fn() }));
vi.mock('./automation-actions', () => ({ decideJudge, readRun }));

import { APPROVE_POLL_MS, JudgeRunStep } from './JudgeRunStep';

const step = (output: Record<string, unknown>): RunStep => ({
  nodeId: 'j',
  nodeType: 'ai_comment_judge',
  status: 'ok',
  branch: 'public_dm',
  output,
  at: null,
});
const PROPOSED = {
  action: 'proposed',
  outcome: 'public_dm',
  publicText: 'Sent you a DM!',
  dmText: 'The dress is 120 NIS.',
  reason: 'Asked for a price in public.',
  decidedBy: 'model',
};
const runWith = (output: Record<string, unknown>) => ({ id: 'r1', steps: [step(output)] });

const show = (output: Record<string, unknown>, canJudge = true) => {
  const onRun = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={{ automations }}>
      <JudgeRunStep runId="r1" step={step(output)} canJudge={canJudge} onRun={onRun} />
    </NextIntlClientProvider>,
  );
  return onRun;
};

beforeEach(() => {
  decideJudge.mockReset();
  readRun.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('★★ a judge’s decision in the run log (P4)', () => {
  it('★ who decided, both texts and the reason, in the customer’s words', () => {
    show(PROPOSED);
    expect(screen.getByTestId('judge-decided-by')).toHaveTextContent('Decided by the AI');
    expect(screen.getByTestId('judge-run-j')).toHaveTextContent('Sent you a DM!');
    expect(screen.getByTestId('judge-run-j')).toHaveTextContent('The dress is 120 NIS.');
    expect(screen.getByTestId('judge-run-j')).toHaveTextContent('Asked for a price in public.');
  });

  it('★★ a proposal: Approve and Reject for an owner or admin; for anyone else, the word alone', () => {
    show(PROPOSED, false);
    expect(screen.getByText('Proposal')).toBeInTheDocument();
    expect(screen.queryByTestId('judge-approve-j')).toBeNull();
  });

  it('★★ Approve is queued: "Approving", then the run is read again until the step says', async () => {
    vi.useFakeTimers();
    decideJudge.mockResolvedValue({ ok: true, action: 'approving' });
    readRun
      .mockResolvedValueOnce(runWith({ ...PROPOSED, action: 'approving' }))
      .mockResolvedValueOnce(runWith({ ...PROPOSED, action: 'approved' }));
    const onRun = show(PROPOSED);
    await act(async () => {
      fireEvent.click(screen.getByTestId('judge-approve-j'));
    });
    expect(decideJudge).toHaveBeenCalledExactlyOnceWith('r1', 'j', 'approve');
    expect(screen.getByTestId('judge-approving')).toHaveTextContent('Approving');
    expect(screen.getByTestId('judge-approve-j')).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(APPROVE_POLL_MS);
    });
    expect(onRun).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(APPROVE_POLL_MS);
    });
    expect(readRun).toHaveBeenCalledTimes(2);
    expect(onRun).toHaveBeenCalledExactlyOnceWith(runWith({ ...PROPOSED, action: 'approved' }));
  });

  it('★ Reject is a record: answered at once, and the run read again', async () => {
    decideJudge.mockResolvedValue({ ok: true, action: 'rejected' });
    readRun.mockResolvedValue(runWith({ ...PROPOSED, action: 'rejected' }));
    const onRun = show(PROPOSED);
    await act(async () => {
      fireEvent.click(screen.getByTestId('judge-reject-j'));
    });
    expect(decideJudge).toHaveBeenCalledWith('r1', 'j', 'reject');
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it('★ someone already answered: said, and their answer shown', async () => {
    decideJudge.mockResolvedValue({ ok: false, reason: 'decided' });
    readRun.mockResolvedValue(runWith({ ...PROPOSED, action: 'approved' }));
    const onRun = show(PROPOSED);
    await act(async () => {
      fireEvent.click(screen.getByTestId('judge-approve-j'));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Someone already answered this proposal.');
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['approve_too_old', "Not sent: Instagram's 7 days for a private reply have passed."],
    ['approve_already_dm', 'Not sent: a private reply was already sent.'],
    ['approve_something_new', 'Not sent: Instagram refused it.'],
  ])('★ a failed approval (%s) says why', (action, words) => {
    show({ ...PROPOSED, action });
    expect(screen.getByTestId('judge-failed')).toHaveTextContent(words);
    expect(screen.queryByTestId('judge-approve-j')).toBeNull();
  });

  it('★★ the AI was not there: "Error, nothing sent", and nothing to approve', () => {
    show({ action: 'decided', decidedBy: 'error', outcome: 'none' });
    expect(screen.getByTestId('judge-decided-by')).toHaveTextContent('Error, nothing sent');
    expect(screen.queryByTestId('judge-approve-j')).toBeNull();
  });
});
