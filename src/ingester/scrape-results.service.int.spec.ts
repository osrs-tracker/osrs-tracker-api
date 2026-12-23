import { Logger } from '@nestjs/common';
import {
  HiscoreEntry,
  HiscoresResultMessage,
  PlayerCountResultMessage,
  SkillEnum,
  StoredPlayer,
} from '@osrs-tracker/models';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLAYER_COUNTS_COLLECTION,
  PLAYER_COUNTS_DAILY_COLLECTION,
  PLAYERS_COLLECTION,
} from '../common/mongo/collections';
import { HiscoreLayoutsService } from '../features/players/hiscore-layouts.service';
import { useTestDatabase } from '../testing/test-database';
import { DiscordAlerts } from './discord-alerts';
import { ScrapeResultsService } from './scrape-results.service';

const database = useTestDatabase();
const send = vi.fn(async () => undefined);
let layouts: HiscoreLayoutsService;
let service: ScrapeResultsService;

beforeAll(async () => {
  // Creates the ingester's indexes, which the upsert and the `$merge` need, on top of the API's
  await new ScrapeResultsService(database.db, {} as HiscoreLayoutsService, {} as DiscordAlerts).ensureIndexes();
});

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  send.mockClear();
  layouts = new HiscoreLayoutsService(database.db);
  service = new ScrapeResultsService(database.db, layouts, { send } as unknown as DiscordAlerts);
});

afterEach(() => vi.restoreAllMocks());

describe('ScrapeResultsService hiscores on MongoDB', () => {
  const layout = { skills: [SkillEnum.Overall, SkillEnum.Attack, SkillEnum.Magic], activities: ['Zulrah'] };

  /** Attack changes with `xp`, Magic and Zulrah never do; the ranks always change. */
  const found = (username: string, rank: number, xp: number): HiscoresResultMessage['found'][number] => ({
    username,
    layout,
    hiscore: {
      skills: {
        [SkillEnum.Overall]: { rank, level: 100, xp: 200_000 + xp },
        [SkillEnum.Attack]: { rank, level: 2, xp },
        [SkillEnum.Magic]: { rank, level: 1, xp: 50 },
      },
      activities: { Zulrah: { rank, score: 7 } },
    } as HiscoresResultMessage['found'][number]['hiscore'],
  });

  const message = (scrapedAt: string, fields: Partial<HiscoresResultMessage>): HiscoresResultMessage => ({
    v: 1,
    type: 'hiscores',
    scrapedAt,
    scrapingOffset: 0,
    found: [],
    notFound: [],
    ...fields,
  });

  const players = () => database.db.collection<StoredPlayer>(PLAYERS_COLLECTION);
  const store = (username: string, fields: Partial<StoredPlayer> = {}) =>
    players().insertOne({ username, scrapingOffsets: [0], ...fields } as StoredPlayer);
  const stored = (username: string) => players().findOne({ username }, { projection: { _id: 0 } });
  const entryDates = async (username: string) =>
    (await stored(username))?.hiscoreEntries?.map(({ d }) => d.toISOString());

  it('prepends the entry and reduces the values it repeats to bare ranks, still decoding to both full entries', async () => {
    await store('lynx titan');
    await service.apply(message('2026-12-10T00:00:30.000Z', { found: [found('Lynx_Titan', 5, 100)] }));
    const [first] = (await stored('lynx titan'))!.hiscoreEntries!;

    expect(await service.apply(message('2026-12-11T00:00:30.000Z', { found: [found('Lynx_Titan', 4, 101)] }))).toBe(
      'applied',
    );

    const entries = (await stored('lynx titan'))!.hiscoreEntries!;
    expect(entries).toHaveLength(2);
    expect(entries[0].s.every(Array.isArray)).toBe(true);
    // Overall and Attack gained xp, Magic and Zulrah didn't
    expect(entries[1]).toEqual({ ...first, s: [first.s[0], first.s[1], 5], a: [5] });

    const expected = (date: string, rank: number, xp: number): HiscoreEntry => ({
      date: new Date(date),
      scrapingOffset: 0,
      ...found('', rank, xp).hiscore,
    });
    expect(await layouts.decode(entries)).toEqual([
      expected('2026-12-11T00:00:30Z', 4, 101),
      expected('2026-12-10T00:00:30Z', 5, 100),
    ]);
  });

  it("drops a repeated, a second and a late entry of a slot, without holding back the message's other players", async () => {
    await store('toxsick');
    await store('zezima');
    const second = message('2026-12-11T00:00:30.000Z', { found: [found('toxsick', 4, 101)] });
    await service.apply(second);
    const before = await stored('toxsick');

    expect(await service.apply(second)).toBe('stale');
    expect(await service.apply(message('2026-12-11T00:20:00.000Z', { found: [found('toxsick', 3, 102)] }))).toBe(
      'stale',
    );
    const late = message('2026-12-10T00:00:30.000Z', { found: [found('toxsick', 5, 100), found('zezima', 1, 100)] });
    expect(await service.apply(late)).toBe('applied');

    expect(await stored('toxsick')).toEqual(before);
    expect(await entryDates('zezima')).toEqual(['2026-12-10T00:00:30.000Z']);
  });

  it("stores another offset's entry of the same day", async () => {
    await store('toxsick', { scrapingOffsets: [0, 5] });
    await service.apply(message('2026-12-11T05:00:30.000Z', { scrapingOffset: 5, found: [found('toxsick', 4, 101)] }));

    expect(await service.apply(message('2026-12-11T00:00:30.000Z', { found: [found('toxsick', 5, 100)] }))).toBe(
      'applied',
    );
    expect(await entryDates('toxsick')).toEqual(['2026-12-11T00:00:30.000Z', '2026-12-11T05:00:30.000Z']);
  });

  it('counts a not-found streak, pauses the player once it is 7 days old and alerts once', async () => {
    await store('toxsick', { scrapingOffsets: [5, 0], pausedScrapingOffsets: [-3] });
    const notFoundOn = (day: number) =>
      service.apply(message(`2026-12-${String(day).padStart(2, '0')}T00:00:30.000Z`, { notFound: ['ToxSick'] }));

    await notFoundOn(1);
    await notFoundOn(7);
    expect(await stored('toxsick')).toEqual({
      username: 'toxsick',
      scrapingOffsets: [5, 0],
      pausedScrapingOffsets: [-3],
      hiscoreNotFoundSince: new Date('2026-12-01T00:00:30Z'),
      hiscoreNotFoundCount: 2,
    });
    expect(send).not.toHaveBeenCalled();

    await notFoundOn(8);
    const paused = await stored('toxsick');
    expect(paused).not.toHaveProperty('scrapingOffsets');
    expect(paused!.pausedScrapingOffsets!.toSorted((a, b) => a - b)).toEqual([-3, 0, 5]);

    // The same message again, after a failure further on: still paused, with every offset kept
    await notFoundOn(8);
    expect(await stored('toxsick')).toEqual({ ...paused, hiscoreNotFoundCount: 4 });
    expect(send).toHaveBeenCalledExactlyOnceWith('Paused scraping', expect.any(String), ['ToxSick']);
  });

  it('ends the not-found streak when the player is found again, and adds no pause fields to one never paused', async () => {
    await store('toxsick');
    await service.apply(message('2026-12-01T00:00:30.000Z', { notFound: ['toxsick'] }));
    expect(await stored('toxsick')).not.toHaveProperty('pausedScrapingOffsets');

    await service.apply(message('2026-12-02T00:00:30.000Z', { found: [found('toxsick', 5, 100)] }));
    expect(Object.keys((await stored('toxsick'))!)).toEqual(['username', 'scrapingOffsets', 'hiscoreEntries']);
  });
});

describe('ScrapeResultsService player counts on MongoDB', () => {
  const sample = (date: string, total: number, extra: object = {}): PlayerCountResultMessage =>
    ({
      v: 1,
      type: 'playerCount',
      playerCount: { date, total, members: total - 10, f2p: 10, worlds: 2, byLocation: { US: total }, ...extra },
    }) as unknown as PlayerCountResultMessage;

  const all = (collection: string) =>
    database.db
      .collection(collection)
      .find({}, { projection: { _id: 0 }, sort: { date: 1 } })
      .toArray();

  it('stores a sample once and averages its day, leaving the other days alone', async () => {
    await service.apply(sample('2026-12-10T23:50:00.000Z', 1000));
    await service.apply(sample('2026-12-11T00:00:00.000Z', 100));
    const last = sample('2026-12-11T00:10:00.000Z', 201, { hardcore: 30, byLocation: { US: 101, GB: 100 } });

    expect(await service.apply(last)).toBe('applied');
    const counts = await all(PLAYER_COUNTS_COLLECTION);
    const days = await all(PLAYER_COUNTS_DAILY_COLLECTION);
    expect(await service.apply(last)).toBe('stale');

    expect(counts).toHaveLength(3);
    expect(await all(PLAYER_COUNTS_COLLECTION)).toEqual(counts);
    expect(await all(PLAYER_COUNTS_DAILY_COLLECTION)).toEqual(days);
    expect(days.map(({ byLocation, ...day }) => ({ ...day, US: byLocation.US, GB: byLocation.GB }))).toEqual([
      { date: new Date('2026-12-10'), total: 1000, members: 990, f2p: 10, peak: 1000, samples: 1, US: 1000 },
      {
        date: new Date('2026-12-11'),
        total: 150, // 150.5: `$round` rounds a half to even
        members: 140,
        f2p: 10,
        hardcore: 30, // over the one sample that has it
        peak: 201,
        samples: 2,
        US: 100, // 100.5
        GB: 100, // over the one sample that has it
      },
    ]);
  });

  it('recomputes a day when a late sample of it arrives', async () => {
    await service.apply(sample('2026-12-10T12:00:00.000Z', 100));
    await service.apply(sample('2026-12-11T12:00:00.000Z', 500));
    await service.apply(sample('2026-12-10T11:50:00.000Z', 300));

    expect((await all(PLAYER_COUNTS_DAILY_COLLECTION)).map(({ total, samples }) => [total, samples])).toEqual([
      [200, 2],
      [500, 1],
    ]);
  });
});
