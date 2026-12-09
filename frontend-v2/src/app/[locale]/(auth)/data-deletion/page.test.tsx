import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { createTranslator } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';
import { metaDeletionEndpoints } from '@/api/endpoints/registry';
import en from '@/i18n/messages/en/auth.json';
import he from '@/i18n/messages/he/auth.json';

/**
 * `/data-deletion?code=`: the page Meta sends a person to. The status route is mocked; every
 * reading is checked on the drawn page.
 */
const { get, connection } = vi.hoisted(() => ({ get: vi.fn(), connection: vi.fn(async () => {}) }));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('next/server', () => ({ connection }));
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'auth') =>
    createTranslator({ locale: 'en', messages: { auth: en }, namespace }),
}));

import DataDeletionPage from './page';

const CODE = '0123456789ABCDEF';
async function show(code?: string | string[]) {
  render(
    await DataDeletionPage({ searchParams: Promise.resolve(code === undefined ? {} : { code }) }),
  );
  return screen.getByTestId('data-deletion-status');
}

beforeEach(() => {
  get.mockReset();
  connection.mockClear();
});

describe('★★ each status the route writes reads as its own sentence', () => {
  it.each([
    ['received', 'We received your request, and the deletion is in progress.'],
    ['completed', 'Your data was deleted.'],
    ['no_data', 'We found no data of yours, so there was nothing to delete.'],
    ['failed', "The deletion isn't complete yet."],
  ])('%s', async (status, words) => {
    get.mockResolvedValue({ status, receivedAt: null, completedAt: null });
    const line = await show(CODE);
    expect(line).toHaveAttribute('data-status', status);
    expect(line).toHaveTextContent(words);
    expect(screen.getByTestId('data-deletion-code')).toHaveTextContent(
      `Confirmation code: ${CODE}`,
    );
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: metaDeletionEndpoints.status(CODE) }),
    );
  });

  it('a status this page has not met reads as received, never as done', async () => {
    get.mockResolvedValue({ status: 'processing' });
    expect(await show(CODE)).toHaveAttribute('data-status', 'received');
  });

  it('a lower-case code is the same code', async () => {
    get.mockResolvedValue({ status: 'completed' });
    await show(CODE.toLowerCase());
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: metaDeletionEndpoints.status(CODE) }),
    );
  });
});

describe('★★ no code, a malformed one or an unknown one: not found, and a malformed one is never sent', () => {
  it.each([[undefined], [''], ['XYZ'], ['0123456789ABCDEF0'], ['../../auth/me'], [[CODE, CODE]]])(
    '%s',
    async (code) => {
      const line = await show(code as string | undefined);
      expect(line).toHaveAttribute('data-status', 'not_found');
      expect(line).toHaveTextContent("We couldn't find a request with this code.");
      expect(get).not.toHaveBeenCalled();
      expect(screen.queryByTestId('data-deletion-code')).toBeNull();
    },
  );

  it('a 404 from the route', async () => {
    get.mockRejectedValue(new ApiError({ kind: 'not_found', status: 404 }));
    expect(await show(CODE)).toHaveAttribute('data-status', 'not_found');
  });
});

it('a route that cannot answer is not "not found": it says try again, with the code', async () => {
  get.mockRejectedValue(new ApiError({ kind: 'server', status: 503 }));
  const line = await show(CODE);
  expect(line).toHaveAttribute('data-status', 'unavailable');
  expect(line).toHaveTextContent("We couldn't check the request right now.");
  expect(screen.getByTestId('data-deletion-code')).toHaveTextContent(CODE);
});

it('★ rendered per request: connection() is awaited', async () => {
  get.mockResolvedValue({ status: 'received' });
  await show(CODE);
  expect(connection).toHaveBeenCalled();
  expect(readFileSync('src/app/[locale]/(auth)/data-deletion/page.tsx', 'utf8')).toMatch(
    /\n  await connection\(\);\n/,
  );
});

it('both languages carry the same keys', () => {
  const keys = (o: object, p = ''): string[] =>
    Object.entries(o).flatMap(([k, v]) =>
      typeof v === 'object' ? keys(v, `${p}${k}.`) : [`${p}${k}`],
    );
  expect(keys(he.dataDeletion).sort()).toEqual(keys(en.dataDeletion).sort());
});
