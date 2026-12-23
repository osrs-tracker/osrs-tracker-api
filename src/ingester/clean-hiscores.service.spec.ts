import { createHiscoreLayout, SkillEnum, StoredHiscoreEntry } from '@osrs-tracker/models';
import { Db } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HISCORE_LAYOUTS_COLLECTION,
  PLAYER_HISTORY_WEEKLY_COLLECTION,
  PLAYERS_COLLECTION,
} from '../common/mongo/collections';
import { HiscoreLayoutsService } from '../features/players/hiscore-layouts.service';
import { CleanHiscoresService } from './clean-hiscores.service';
import { HAS_NO_HISCORE_ENTRIES, HAS_SCRAPING_OFFSETS } from './clean-hiscores';
import { DiscordAlerts } from './discord-alerts';
import { JobRunsService } from './job-runs.service';

const NOW = new Date('2026-10-14T00:00:30Z');
const DAY = 24 * 60 * 60 * 1000;
/** 90 days before the start of the UTC day: a Thursday */
const CUTOFF = new Date('2026-07-16T00:00:00Z');

const LAYOUT = createHiscoreLayout({ skills: [SkillEnum.Overall, SkillEnum.Attack], activities: ['Zulrah'] }, NOW);

/** One expiring entry, stored in full */
const ENTRIES: StoredHiscoreEntry[] = [
  {
    d: new Date('2026-07-15T00:00:20Z'),
    o: 0,
    l: LAYOUT._id,
    s: [
      [9, 50, 5000],
      [8, 4000],
    ],
    a: [[7, 60]],
  },
];

/** A service on fake collections, for the order of its steps: `clean-hiscores.service.int.spec.ts` covers what they do. */
function setup() {
  const players = {
    aggregate: vi.fn(() => ({ toArray: async () => [{ username: 'zezima', dropped: [3] }] })),
    updateMany: vi.fn(async () => ({ modifiedCount: 1 })),
    distinct: vi.fn(async () => [1, 2]),
    find: vi.fn((filter: unknown) => ({
      // Read again after the deletes: zezima is still there, without offset 3
      toArray: async () => [{ username: filter === HAS_NO_HISCORE_ENTRIES ? 'gone' : 'zezima' }],
      async *[Symbol.asyncIterator]() {
        yield { username: 'zezima', hiscoreEntries: ENTRIES };
      },
    })),
    deleteMany: vi.fn(async () => ({ deletedCount: 1 })),
    findOne: vi.fn(async () => ({ _id: 'id' })),
  };
  const weekly = {
    bulkWrite: vi.fn(async () => ({ upsertedCount: 1 })),
    deleteMany: vi.fn(async () => ({ deletedCount: 1 })),
    distinct: vi.fn(async () => [3]),
  };
  const layouts = { deleteMany: vi.fn(async () => ({ deletedCount: 1 })), findOne: vi.fn(async () => LAYOUT) };
  const collections: Record<string, unknown> = {
    [PLAYERS_COLLECTION]: players,
    [PLAYER_HISTORY_WEEKLY_COLLECTION]: weekly,
    [HISCORE_LAYOUTS_COLLECTION]: layouts,
  };
  const db = { collection: (name: string) => collections[name] } as unknown as Db;
  const alerts = { sendText: vi.fn(async () => undefined) };
  const service = new CleanHiscoresService(
    db,
    new HiscoreLayoutsService(db),
    {} as JobRunsService,
    alerts as unknown as DiscordAlerts,
  );
  return { service, players, weekly, layouts, alerts };
}

describe('CleanHiscoresService', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => vi.useRealTimers());

  it('drops offsets, keeps weekly entries, pulls old ones, deletes unused layouts and empty players, in order', async () => {
    const { service, players, weekly, layouts, alerts } = setup();
    await service.clean(new AbortController().signal);

    const [dropUpdate, pull] = players.updateMany.mock.calls as unknown[][];
    expect(dropUpdate[0]).toEqual(HAS_SCRAPING_OFFSETS);
    expect(pull).toEqual([{ username: { $nin: [] } }, { $pull: { hiscoreEntries: { d: { $lt: CUTOFF } } } }]);
    // a layout only weekly entries use stays
    expect(layouts.deleteMany).toHaveBeenCalledWith({
      _id: { $nin: [1, 2, 3] },
      since: { $lt: new Date(+NOW - DAY) },
    });
    expect(players.deleteMany).toHaveBeenCalledWith(HAS_NO_HISCORE_ENTRIES);
    expect(players.findOne).toHaveBeenCalledWith(
      { 'hiscoreEntries.d': { $gte: new Date(+NOW - 2 * DAY) } },
      { projection: { _id: 1 } },
    );

    const [dropOrder, pullOrder] = players.updateMany.mock.invocationCallOrder;
    const [copyOrder] = weekly.bulkWrite.mock.invocationCallOrder;
    expect(copyOrder).toBeGreaterThan(dropOrder);
    expect(copyOrder).toBeLessThan(pullOrder);
    expect(players.updateMany).toHaveBeenCalledBefore(players.distinct);
    expect(players.distinct).toHaveBeenCalledBefore(layouts.deleteMany);
    expect(layouts.deleteMany).toHaveBeenCalledBefore(players.deleteMany);
    expect(alerts.sendText).not.toHaveBeenCalled();
  });

  it('deletes the weekly entries of dropped offsets and deleted players, after those themselves', async () => {
    const { service, players, weekly } = setup();
    await service.clean(new AbortController().signal);

    expect(weekly.deleteMany.mock.calls).toEqual([
      [{ $or: [{ username: 'zezima', o: { $in: [3] } }] }],
      [{ $or: [{ username: 'gone' }] }],
    ]);
    const [dropped, deleted] = weekly.deleteMany.mock.invocationCallOrder;
    expect(dropped).toBeGreaterThan(players.updateMany.mock.invocationCallOrder[0]);
    expect(deleted).toBeGreaterThan(players.deleteMany.mock.invocationCallOrder[0]);
  });

  it('stops before the next step once the shutdown aborts', async () => {
    const { service, players, weekly, layouts } = setup();
    const stopping = new AbortController();
    players.updateMany.mockImplementationOnce(async () => {
      stopping.abort();
      return { modifiedCount: 1 };
    });
    await expect(service.clean(stopping.signal)).rejects.toThrow();

    expect(players.updateMany).toHaveBeenCalledOnce();
    expect(weekly.bulkWrite).not.toHaveBeenCalled();
    expect(layouts.deleteMany).not.toHaveBeenCalled();
  });
});
