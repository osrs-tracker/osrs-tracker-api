import { PlayerCount } from '@osrs-tracker/models';
import { Agent } from 'undici';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAYER_COUNTS_COLLECTION, PLAYER_COUNTS_DAILY_COLLECTION } from '../../common/mongo/collections';
import { DiscordAlerts } from '../../ingester/discord-alerts';
import { ScrapeResultsService } from '../../ingester/scrape-results.service';
import { useTestDatabase } from '../../testing/test-database';
import { HiscoreLayoutsService } from '../players/hiscore-layouts.service';
import { PlayerCountsService } from './player-counts.service';

const database = useTestDatabase();

const sample = (date: string, total: number, fields: Partial<PlayerCount> = {}): PlayerCount => ({
  date: new Date(date),
  total,
  members: total - 10,
  f2p: 10,
  worlds: 2,
  byLocation: { US: total },
  ...fields,
});

describe('PlayerCountsService on MongoDB', () => {
  let service: PlayerCountsService;

  // The ingester creates the `{ date: 1 }` indexes the reads hint
  beforeAll(() =>
    new ScrapeResultsService(database.db, {} as HiscoreLayoutsService, {} as DiscordAlerts).ensureIndexes(),
  );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
    service = new PlayerCountsService(database.db, {} as Agent);
  });

  afterEach(() => void vi.useRealTimers());

  const store = (samples: PlayerCount[]) => database.db.collection(PLAYER_COUNTS_COLLECTION).insertMany(samples);

  it('averages 30d per hour, each sample once, with a gap for a missed hour and hardcore only where recorded', async () => {
    await store([
      sample('2026-12-30T10:00:00Z', 100),
      sample('2026-12-30T10:10:00Z', 200, { hardcore: 40, byLocation: { US: 100, GB: 60, DE: 40 } }),
      sample('2026-12-30T12:50:00Z', 300),
      sample('2026-12-01T11:59:00Z', 999), // over 30 days ago
    ]);

    const points = await service.getHistory('30d');
    expect(points).toEqual([
      {
        date: new Date('2026-12-30T10:00:00Z'),
        total: 150,
        members: 140,
        f2p: 10,
        hardcore: 40,
        byLocation: { US: 100, GB: 60, DE: 40 },
      },
      { date: new Date('2026-12-30T12:00:00Z'), total: 300, members: 290, f2p: 10, byLocation: { US: 300 } },
    ]);
    expect(points[1]).not.toHaveProperty('hardcore');
  });

  it("returns 24h's samples oldest first, and the newest sample of all as the latest", async () => {
    await store([
      sample('2026-12-31T11:50:00Z', 3),
      sample('2026-12-30T12:00:00Z', 1),
      sample('2026-12-30T11:50:00Z', 0),
      sample('2026-12-31T00:00:00Z', 2),
    ]);

    expect((await service.getHistory('24h')).map(({ total }) => total)).toEqual([1, 2, 3]);
    expect((await service.getLatest())!.total).toBe(3);
  });

  it('reads 1y and all from the daily averages', async () => {
    const day = (date: string, total: number) => ({ ...sample(date, total), peak: total + 5, samples: 144 });
    await store([sample('2026-12-31T11:50:00Z', 3)]);
    await database.db
      .collection(PLAYER_COUNTS_DAILY_COLLECTION)
      .insertMany([day('2026-12-30', 20), day('2025-12-30', 10)]);

    expect((await service.getHistory('all')).map(({ total }) => total)).toEqual([10, 20]);
    expect((await service.getHistory('1y')).map(({ total, peak }) => [total, peak])).toEqual([[20, 25]]);
  });
});
