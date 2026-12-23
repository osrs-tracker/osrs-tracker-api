import { Logger } from '@nestjs/common';
import { Item } from '@osrs-tracker/models';
import { Agent, fetch } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ITEMS_COLLECTION } from '../common/mongo/collections';
import { useTestDatabase } from '../testing/test-database';
import { MAX_REMOVED_ITEMS } from './ingester.config';
import { ItemsRefreshService } from './items-refresh.service';
import { JobRunsService } from './job-runs.service';

vi.mock('undici', async (importOriginal) => ({ ...(await importOriginal<typeof import('undici')>()), fetch: vi.fn() }));

const database = useTestDatabase();
const items = () => database.db.collection<Partial<Item>>(ITEMS_COLLECTION);
const stored = () =>
  items()
    .find({}, { projection: { _id: 0 }, sort: { id: 1 } })
    .toArray();

/** Runs a refresh at `now` with the Wiki listing `list`. */
async function refresh(list: Partial<Item>[], now: Date): Promise<void> {
  vi.setSystemTime(now);
  vi.mocked(fetch).mockImplementation(async () => Response.json(list) as never);
  await new ItemsRefreshService(database.db, {} as Agent, {} as JobRunsService).refresh(new AbortController().signal);
}

describe('ItemsRefreshService on MongoDB', () => {
  const [first, second] = [new Date('2026-12-01T12:00:00Z'), new Date('2026-12-01T13:00:00Z')];
  const whip = { id: 4151, name: 'Abyssal whip', limit: 70 };
  const egg = { id: 1944, name: 'Egg', limit: 100 };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('adds new items, updates only the changed ones and keeps their visitor and added dates', async () => {
    await refresh([egg, whip], first);
    await items().updateOne({ id: 4151 }, { $set: { lastFetch: first } });

    await refresh([egg, { ...whip, limit: 80 }], second);

    expect(await stored()).toEqual([
      { ...egg, addedAt: first, updatedAt: first },
      { ...whip, limit: 80, addedAt: first, updatedAt: second, lastFetch: first },
    ]);
  });

  it(`deletes the items off the list, but none when more than ${MAX_REMOVED_ITEMS} would go`, async () => {
    const others = Array.from({ length: MAX_REMOVED_ITEMS + 1 }, (_, id) => ({ id, name: `Item ${id}` }));
    await refresh([...others, whip], first);

    await refresh([whip], second);
    expect(await items().countDocuments()).toBe(MAX_REMOVED_ITEMS + 2);

    await refresh([others[0], whip], second);
    expect((await stored()).map(({ id }) => id)).toEqual([0, 4151]);
  });
});
