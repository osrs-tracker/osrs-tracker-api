import { Logger } from '@nestjs/common';
import {
  createHiscoreLayout,
  HiscoreEntry,
  HiscoreLayout,
  HiscoreLayoutNames,
  HiscoresResultMessage,
  SkillEnum,
  StoredHiscoreEntry,
  StoredPlayer,
} from '@osrs-tracker/models';
import { differenceInDays, subDays, subHours } from 'date-fns';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HISCORE_LAYOUTS_COLLECTION,
  PLAYER_HISTORY_WEEKLY_COLLECTION,
  PLAYERS_COLLECTION,
} from '../common/mongo/collections';
import { HiscoreLayoutsService } from '../features/players/hiscore-layouts.service';
import { useTestDatabase } from '../testing/test-database';
import { PlayerHistoryWeek } from './clean-hiscores';
import { CleanHiscoresService } from './clean-hiscores.service';
import { DiscordAlerts } from './discord-alerts';
import { JobRunsService } from './job-runs.service';
import { ScrapeResultsService } from './scrape-results.service';

/** Entries from before Thursday 2026-07-16 00:00 UTC are over 90 days old: its week started on Monday the 13th. */
const NOW = new Date('2026-10-14T00:00:30Z');

const LAYOUT: HiscoreLayoutNames = {
  skills: [SkillEnum.Overall, SkillEnum.Attack, SkillEnum.Magic, SkillEnum.Cooking],
  activities: ['Zulrah', 'Vorkath'],
};

const database = useTestDatabase();
const sendText = vi.fn(async () => undefined);
let scrapes: ScrapeResultsService;

beforeAll(() =>
  new ScrapeResultsService(database.db, {} as HiscoreLayoutsService, {} as DiscordAlerts).ensureIndexes(),
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  sendText.mockClear();
  scrapes = new ScrapeResultsService(database.db, new HiscoreLayoutsService(database.db), {} as DiscordAlerts);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const players = () => database.db.collection<StoredPlayer>(PLAYERS_COLLECTION);
const weekly = () => database.db.collection<PlayerHistoryWeek>(PLAYER_HISTORY_WEEKLY_COLLECTION);
const layouts = () => database.db.collection<HiscoreLayout>(HISCORE_LAYOUTS_COLLECTION);

const store = (username: string, fields: Partial<StoredPlayer> = {}) =>
  players().insertOne({ username, scrapingOffsets: [0], ...fields } as StoredPlayer);
const stored = (username: string) => players().findOne({ username }, { projection: { _id: 0 } });
const everything = async () => ({
  players: await players().find().sort({ username: 1 }).toArray(),
  weekly: await weekly().find().sort({ username: 1, o: 1, w: 1 }).toArray(),
  layouts: await layouts().find().sort({ _id: 1 }).toArray(),
});

/** Runs the nightly clean-up as a freshly started ingester: no layout in memory. */
const clean = () =>
  new CleanHiscoresService(
    database.db,
    new HiscoreLayoutsService(database.db),
    {} as JobRunsService,
    { sendText } as unknown as DiscordAlerts,
  ).clean(new AbortController().signal);

/** Decodes with the layouts still stored, not ones in memory. */
const decode = (entries: StoredHiscoreEntry[]) => new HiscoreLayoutsService(database.db).decode(entries);

/** Overall and Attack gain xp every day and every rank changes; Magic and Zulrah stay the same, so they're stored bare. */
function hiscoreOf(
  date: Date,
  { skills, activities }: HiscoreLayoutNames,
): Omit<HiscoreEntry, 'date' | 'scrapingOffset'> {
  const day = differenceInDays(date, new Date('2026-01-01'));
  const rank = 10_000 - day;
  const attack = 1000 + day;
  const all: HiscoreEntry['skills'] = {
    [SkillEnum.Overall]: { rank, level: 100, xp: 200_000 + attack },
    [SkillEnum.Attack]: { rank: rank + 1, level: 10, xp: attack },
    [SkillEnum.Magic]: { rank: rank + 2, level: 20, xp: 5000 },
    [SkillEnum.Cooking]: null,
  };
  const scores: HiscoreEntry['activities'] = { Zulrah: { rank: rank + 3, score: 7 }, Vorkath: null };
  return {
    skills: Object.fromEntries(skills.map((name) => [name, all[name as SkillEnum]])),
    activities: Object.fromEntries(activities.map((name) => [name, scores[name]])),
  } as Omit<HiscoreEntry, 'date' | 'scrapingOffset'>;
}

/** Stores a scrape of every day in `days` (oldest first) the way the ingester does, and returns what was scraped. */
async function scrape(username: string, days: string[], scrapingOffset = 0, layout = LAYOUT): Promise<HiscoreEntry[]> {
  const scraped: HiscoreEntry[] = [];
  for (const day of days) {
    const date = new Date(`2026-${day}T${String(scrapingOffset).padStart(2, '0')}:00:20Z`);
    const hiscore = hiscoreOf(date, layout);
    const found = [{ username, layout, hiscore }] as HiscoresResultMessage['found'];
    expect(
      await scrapes.apply({
        v: 1,
        type: 'hiscores',
        scrapedAt: date.toISOString(),
        scrapingOffset,
        found,
        notFound: [],
      }),
    ).toBe('applied');
    scraped.push({ date, scrapingOffset, ...hiscore });
  }
  return scraped;
}

const offsetAndDay = ({ o, d }: StoredHiscoreEntry) => `${o} ${d.toISOString().slice(5, 10)}`;
/** `offset day` of every weekly entry stored, oldest first per offset. */
const weeklyDays = async (username: string) =>
  (await weekly().find({ username }).sort({ o: 1, w: 1 }).toArray()).map(offsetAndDay);
/** `offset day` of every entry left on the player, newest first. */
const entryDays = async (username: string) => (await stored(username))?.hiscoreEntries?.map(offsetAndDay);

describe('CleanHiscoresService on MongoDB', () => {
  it("copies each old week's oldest entry in full, as it was scraped, and pulls only what is over 90 days old", async () => {
    await store('zezima', { scrapingOffsets: [0, 5] });
    const scraped = [
      ...(await scrape('zezima', ['07-08', '07-10', '07-14', '07-15', '07-16'])),
      ...(await scrape('zezima', ['07-12', '07-13'], 5)),
      ...(await scrape('zezima', ['10-13'])),
      ...(await scrape('zezima', ['10-13'], 5)),
    ];
    // What makes this worth testing: the entries to copy only hold ranks for what later scrapes repeated
    const before = (await stored('zezima'))!.hiscoreEntries!;
    expect(before.filter(({ s, a }) => typeof s[2] === 'number' && typeof a[0] === 'number')).toHaveLength(7);

    await clean();

    const weeks = await weekly().find().sort({ o: 1, w: 1 }).toArray();
    expect(weeks.map(({ username, o, w }) => [username, o, w.toISOString()])).toEqual([
      ['zezima', 0, '2026-07-06T00:00:00.000Z'],
      ['zezima', 0, '2026-07-13T00:00:00.000Z'],
      ['zezima', 5, '2026-07-06T00:00:00.000Z'],
      ['zezima', 5, '2026-07-13T00:00:00.000Z'],
    ]);
    // Each decoded on its own: nothing newer to take a value from
    const decoded = (await Promise.all(weeks.map((week) => decode([week])))).flat();
    expect(decoded).toEqual([scraped[0], scraped[2], scraped[5], scraped[6]]);

    const left = (await stored('zezima'))!.hiscoreEntries!;
    expect(left).toEqual(before.filter(({ d }) => d >= new Date('2026-07-16')));
    expect(await decode(left)).toEqual([scraped[8], scraped[7], scraped[4]]);
    expect(sendText).not.toHaveBeenCalled();
  });

  it('changes nothing when it runs again, and never replaces a stored week with a later day of it', async () => {
    await store('zezima');
    await scrape('zezima', ['07-14', '07-16', '07-17', '10-13']);
    await clean();
    const after = await everything();
    expect(await weeklyDays('zezima')).toEqual(['0 07-14']);

    await clean();
    expect(await everything()).toEqual(after);

    // The next night the 16th expires too, in a week that is stored already
    vi.setSystemTime(new Date('2026-10-15T00:00:30Z'));
    await scrape('zezima', ['10-14']);
    await clean();
    expect(await entryDays('zezima')).toEqual(['0 10-14', '0 10-13', '0 07-17']);
    expect((await everything()).weekly).toEqual(after.weekly);
  });

  it("keeps every entry of a player it can't decode, cleans the others, then fails the run", async () => {
    for (const username of ['adam', 'broken', 'zezima']) {
      await store(username);
      await scrape(username, ['07-08', '07-14', '10-12', '10-13']);
    }
    // Without the newest entry, the values the others repeat are gone
    await players().updateOne({ username: 'broken' }, { $pop: { hiscoreEntries: -1 } });
    const broken = await stored('broken');

    await expect(clean()).rejects.toThrow("Couldn't read the hiscores of broken");

    expect((await stored('broken'))!.hiscoreEntries).toEqual(broken!.hiscoreEntries);
    expect(await weeklyDays('broken')).toEqual([]);
    for (const username of ['adam', 'zezima']) {
      expect(await entryDays(username)).toEqual(['0 10-13', '0 10-12']);
      expect(await weeklyDays(username)).toEqual(['0 07-08', '0 07-14']);
    }
  });

  it("pulls nothing while a weekly entry can't be written, and catches up on the next run", async () => {
    for (const username of ['adam', 'zezima']) {
      await store(username);
      await scrape(username, ['07-08', '07-14', '10-13']);
    }
    const all = ['0 10-13', '0 07-14', '0 07-08'];
    const validateWeekly = (validator: object) =>
      database.db.command({ collMod: PLAYER_HISTORY_WEEKLY_COLLECTION, validator });

    // MongoDB refuses only the second player's second week
    await validateWeekly({ $nor: [{ username: 'zezima', d: { $gte: new Date('2026-07-13') } }] });
    try {
      await expect(clean()).rejects.toThrow('Document failed validation');
    } finally {
      await validateWeekly({});
    }
    expect(await entryDays('adam')).toEqual(all);
    expect(await entryDays('zezima')).toEqual(all);

    await clean();
    for (const username of ['adam', 'zezima']) {
      expect(await entryDays(username)).toEqual(['0 10-13']);
      expect(await weeklyDays(username)).toEqual(['0 07-08', '0 07-14']);
    }
  });

  it('drops an offset not looked up for 180 days with its entries, recent and weekly, and keeps the others', async () => {
    const lookups = { 0: subDays(NOW, 1), 5: subDays(NOW, 179), 7: subDays(NOW, 179) };
    for (const username of ['toxsick', 'zezima']) {
      // 7 is paused, and has no fewer rights
      await store(username, { scrapingOffsets: [0, 5], pausedScrapingOffsets: [7], scrapingOffsetLookups: lookups });
      for (const offset of [0, 5, 7]) await scrape(username, ['07-14', '10-13'], offset);
    }
    await clean();
    const allWeekly = ['0 07-14', '5 07-14', '7 07-14'];
    expect(await weeklyDays('toxsick')).toEqual(allWeekly);
    expect(await weeklyDays('zezima')).toEqual(allWeekly);

    await players().updateOne(
      { username: 'zezima' },
      { $set: { 'scrapingOffsetLookups.5': subDays(NOW, 181), 'scrapingOffsetLookups.7': subDays(NOW, 181) } },
    );
    const toxsick = await stored('toxsick');
    await clean();

    expect(await weeklyDays('zezima')).toEqual(['0 07-14']);
    const zezima = await stored('zezima');
    expect(zezima).toEqual({
      username: 'zezima',
      scrapingOffsets: [0],
      pausedScrapingOffsets: [],
      scrapingOffsetLookups: { 0: lookups[0] },
      hiscoreEntries: [expect.objectContaining({ o: 0 })],
    });
    expect(await weeklyDays('toxsick')).toEqual(allWeekly);
    expect(await stored('toxsick')).toEqual(toxsick);
  });

  it('deletes players left without entries with their weekly history, and no one else', async () => {
    await store('zezima');
    await scrape('zezima', ['07-14', '10-13']);
    await store('gone');
    await scrape('gone', ['07-08', '07-20']); // its last entry expires four nights later
    await store('never scraped');
    await clean();
    expect(await weeklyDays('gone')).toEqual(['0 07-08']);
    expect(await stored('never scraped')).toBeNull();

    vi.setSystemTime(new Date('2026-10-19T00:00:30Z'));
    await scrape('zezima', ['10-18']);
    await clean();

    expect(await players().distinct('username')).toEqual(['zezima']);
    expect(await weekly().distinct('username')).toEqual(['zezima']);
  });

  it('keeps layouts that only weekly entries use and those from the last day, and deletes the other unused ones', async () => {
    const old = { skills: [SkillEnum.Overall, SkillEnum.Magic], activities: ['Zulrah'] };
    await store('zezima');
    const [scraped] = await scrape('zezima', ['07-14'], 0, old);
    await scrape('zezima', ['10-13']);
    const unused = createHiscoreLayout({ skills: [SkillEnum.Overall], activities: ['Unused'] }, subHours(NOW, 25));
    const fresh = createHiscoreLayout({ skills: [SkillEnum.Overall], activities: ['Fresh'] }, subHours(NOW, 23));
    await layouts().insertMany([unused, fresh]);

    await clean();
    await clean(); // by now no player has an entry with the old layout

    const kept = [createHiscoreLayout(old, NOW), createHiscoreLayout(LAYOUT, NOW), fresh].map(({ _id }) => _id);
    expect((await layouts().distinct('_id')).toSorted()).toEqual(kept.toSorted());
    expect(await decode(await weekly().find().toArray())).toEqual([scraped]);
  });

  it('alerts and fails the run when nothing was scraped in the last 2 days, after cleaning', async () => {
    await store('zezima');
    await scrape('zezima', ['07-14', '10-11']);

    const message = 'No hiscores were scraped in the last 2 days.';
    await expect(clean()).rejects.toThrow(message);
    expect(sendText).toHaveBeenCalledExactlyOnceWith('No hiscores scraped', message);
    expect(await entryDays('zezima')).toEqual(['0 10-11']);
    expect(await weeklyDays('zezima')).toEqual(['0 07-14']);
  });
});
