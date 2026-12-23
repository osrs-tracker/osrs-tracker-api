import { ConfigService } from '@nestjs/config';
import { ResilienceModule } from '@nestjs/resilience';
import { Test } from '@nestjs/testing';
import {
  createHiscoreLayout,
  encodeHiscoreEntry,
  Player,
  PlayerStatus,
  PlayerType,
  SkillEnum,
  StoredHiscoreEntry,
  StoredPlayer,
} from '@osrs-tracker/models';
import { fetch } from 'undici';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT } from '../../common/agent/agent.provider';
import {
  HISCORE_LAYOUTS_COLLECTION,
  PLAYER_HISTORY_WEEKLY_COLLECTION,
  PLAYERS_COLLECTION,
} from '../../common/mongo/collections';
import { MONGODB_DATABASE } from '../../common/mongo/mongo.provider';
import { weeklyEntryUpsert, PlayerHistoryWeek } from '../../ingester/clean-hiscores';
import { DiscordAlerts } from '../../ingester/discord-alerts';
import { ScrapeResultsService } from '../../ingester/scrape-results.service';
import { useTestDatabase } from '../../testing/test-database';
import { HiscoreLayoutsService } from './hiscore-layouts.service';
import { JAGEX_HISCORES, JAGEX_HISCORES_PRESET } from './player.config';
import { buildRefreshUpdate } from './player.policy';
import { COMBAT_SKILLS } from './player.utils';
import { PlayersService } from './players.service';

vi.mock('undici', async (importOriginal) => ({ ...(await importOriginal<typeof import('undici')>()), fetch: vi.fn() }));

const mockFetch = vi.mocked(fetch);
const database = useTestDatabase();

/** Every player is on the main table only, with every combat skill (and Overall) at `xp`. */
function answerHiscores(xp: number) {
  const skills = COMBAT_SKILLS.map((name, id) => ({ id, name, rank: 1, level: 10, xp }));
  mockFetch.mockImplementation(async (url) => {
    const onMainTable = new URL(String(url)).pathname.split('/')[1] === 'm=hiscore_oldschool';
    const status = onMainTable ? 200 : 404;
    const body = { name: 'player', skills, activities: [] };
    return { status, ok: onMainTable, json: async () => body } as unknown as Awaited<ReturnType<typeof fetch>>;
  });
}

/** A `PlayersService` as in one pod of the API. */
async function createService(): Promise<PlayersService> {
  const moduleRef = await Test.createTestingModule({
    imports: [ResilienceModule.forRoot({ mapErrors: false, presets: { [JAGEX_HISCORES]: JAGEX_HISCORES_PRESET } })],
    providers: [
      PlayersService,
      HiscoreLayoutsService,
      { provide: AGENT, useValue: {} },
      { provide: MONGODB_DATABASE, useValue: database.db },
      { provide: ConfigService, useValue: { get: () => 'https://hiscores.invalid' } },
    ],
  }).compile();
  return moduleRef.get(PlayersService);
}

const layout = createHiscoreLayout({ skills: [SkillEnum.Overall], activities: [] }, new Date('2026-12-01'));

/** A stored entry with only Overall, at `xp`. */
const entry = (date: string, xp: number, scrapingOffset = 0): StoredHiscoreEntry =>
  encodeHiscoreEntry(
    {
      date: new Date(date),
      scrapingOffset,
      skills: { [SkillEnum.Overall]: { rank: 1, level: 10, xp } },
      activities: {},
    },
    layout,
  );

const player = (username: string, fields: Partial<StoredPlayer> = {}): StoredPlayer => ({
  username,
  combatLevel: 3,
  type: PlayerType.Normal,
  status: PlayerStatus.Default,
  diedAsHardcore: false,
  lastModified: new Date('2026-12-01'),
  ...fields,
});

const players = () => database.db.collection<StoredPlayer>(PLAYERS_COLLECTION);
const stored = (username: string) => players().findOne({ username }, { projection: { _id: 0 } });
const overallXp = (entries: Player['hiscoreEntries']) => entries?.map(({ skills }) => skills[SkillEnum.Overall]?.xp);

let service: PlayersService;

beforeEach(async () => {
  answerHiscores(1000);
  service = await createService();
  const layouts = new HiscoreLayoutsService(database.db);
  await new ScrapeResultsService(database.db, layouts, {} as DiscordAlerts).ensureIndexes(); // The weekly entries' index
  await database.db.collection<typeof layout>(HISCORE_LAYOUTS_COLLECTION).insertOne({ ...layout });
});

describe('PlayersService refresh on MongoDB', () => {
  it('stores one player with one initial entry when first lookups of a name run at once, in one pod or two', async () => {
    const otherPod = await createService();

    for (let i = 0; i < 10; i++) {
      const name = `new player ${i}`;
      const lookups = [service, service, otherPod].map((pod) => pod.refreshPlayerInfo(name, 0));
      expect(await Promise.all(lookups)).toEqual(['refreshed', 'refreshed', 'refreshed']);

      const documents = await players().find({ username: name }).toArray();
      expect(documents).toHaveLength(1);
      expect(documents[0].hiscoreEntries).toHaveLength(1);
      expect(documents[0].scrapingOffsets).toEqual([0]);
    }
  });

  it('resumes a paused player with its old offsets, and prepends to the history it kept', async () => {
    await players().insertOne(
      player('toxsick', {
        pausedScrapingOffsets: [-5, 3],
        hiscoreNotFoundSince: new Date('2026-12-01'),
        hiscoreNotFoundCount: 9,
        hiscoreEntries: [entry('2026-11-30T03:00:00Z', 900, 3)],
      }),
    );

    await service.refreshPlayerInfo('toxsick', 3);

    const resumed = (await stored('toxsick'))!;
    expect(resumed.scrapingOffsets!.toSorted((a, b) => a - b)).toEqual([-5, 3]);
    expect(resumed).not.toHaveProperty('pausedScrapingOffsets');
    expect(resumed).not.toHaveProperty('hiscoreNotFoundSince');
    expect(resumed).not.toHaveProperty('hiscoreNotFoundCount');
    expect(overallXp((await service.getPlayerHiscores('toxsick', 3, 10, 0))!)).toEqual([1000, 900]);
  });

  it('adds an entry on a later refresh only for an offset not tracked yet', async () => {
    await service.refreshPlayerInfo('toxsick', 0);
    answerHiscores(2000);
    await service.refreshPlayerInfo('toxsick', 0);
    expect((await stored('toxsick'))!.hiscoreEntries).toHaveLength(1);

    await service.refreshPlayerInfo('toxsick', -5);
    expect((await stored('toxsick'))!.hiscoreEntries!.map(({ o }) => o)).toEqual([-5, 0]);
  });

  it("stores names and values starting with '$' as they are, not as the field they'd name", async () => {
    const odd = player('$status', { status: '$type' as PlayerStatus });

    for (const scrapingOffset of [0, 1])
      await players().updateOne(
        { username: odd.username },
        buildRefreshUpdate(odd as Player, entry('2026-12-02', 1, scrapingOffset), scrapingOffset),
        { upsert: true, hint: { username: 1 } },
      );

    expect(await players().countDocuments()).toBe(1);
    expect(await stored('$status')).toMatchObject({ username: '$status', status: '$type', scrapingOffsets: [0, 1] });
  });

  it('marks a Hardcore main that became a main account as died, and keeps it marked', async () => {
    await players().insertMany([player('transferred', { type: PlayerType.HardcoreMain }), player('always main')]);

    for (const name of ['transferred', 'transferred', 'always main', 'unknown'])
      await service.refreshPlayerInfo(name, 0);

    expect((await stored('transferred'))!.diedAsHardcore).toBe(true);
    expect((await stored('always main'))!.diedAsHardcore).toBe(false);
    expect((await stored('unknown'))!.diedAsHardcore).toBe(false);
  });

  it("records a lookup under its offset, leaving the other offsets' dates, and creates no player", async () => {
    const earlier = new Date('2026-12-01');
    await players().insertOne(player('toxsick', { scrapingOffsetLookups: { '-12': earlier, '0': earlier } }));

    await service.recordLookup('toxsick', -12);
    await service.recordLookup('nobody', 0);

    const { lastHiscoreFetch, scrapingOffsetLookups } = (await stored('toxsick'))!;
    expect(lastHiscoreFetch!.getTime()).toBeGreaterThan(earlier.getTime());
    expect(scrapingOffsetLookups).toEqual({ '-12': lastHiscoreFetch, '0': earlier });
    expect(await stored('nobody')).toBeNull();
  });
});

describe('PlayersService reads on MongoDB', () => {
  it("returns an offset's newest entry, its pages and where its history starts", async () => {
    await players().insertOne(
      player('toxsick', {
        hiscoreEntries: [
          entry('2026-12-04T05:00:00Z', 40, 5),
          entry('2026-12-04T00:00:00Z', 30),
          entry('2026-12-03T00:00:00Z', 20),
          entry('2026-12-02T00:00:00Z', 10),
          entry('2026-12-01T05:00:00Z', 5, 5),
        ],
      }),
    );

    const found = (await service.getPlayer('toxsick', 0, true))!;
    expect(overallXp(found.hiscoreEntries)).toEqual([30]);
    expect(found.trackedSince).toEqual(new Date('2026-12-02T00:00:00Z'));
    expect((await service.getPlayer('toxsick', 7, false))!.trackedSince).toBeNull();
    expect(overallXp((await service.getPlayerHiscores('toxsick', 0, 1, 1))!)).toEqual([20]);
    expect(overallXp((await service.getPlayerHiscores('toxsick', 0, 5, 2))!)).toEqual([10]);
  });

  it('returns since when a player is off the hiscores, paused or not, and nothing for the others', async () => {
    const hiscoreNotFoundSince = new Date('2026-12-01T00:00:30Z');
    await players().insertMany([
      player('still scraped', { scrapingOffsets: [0], hiscoreNotFoundSince, hiscoreNotFoundCount: 2 }),
      player('paused', { pausedScrapingOffsets: [0], hiscoreNotFoundSince, hiscoreNotFoundCount: 8 }),
      player('found', { scrapingOffsets: [0] }),
    ]);

    expect(await service.getPlayer('still scraped', 0, false)).toMatchObject({ hiscoreNotFoundSince });
    expect(await service.getPlayer('paused', 0, true)).toMatchObject({ hiscoreNotFoundSince });
    expect(await service.getPlayer('found', 0, false)).not.toHaveProperty('hiscoreNotFoundSince');
  });

  it('lists the latest lookups first, each with the newest entry of the offset asked for', async () => {
    const hiscoreEntries = [entry('2026-12-04T05:00:00Z', 40, 5), entry('2026-12-04T00:00:00Z', 30)];
    await players().insertMany([
      player('older', { lastHiscoreFetch: new Date('2026-12-01'), hiscoreEntries }),
      player('never looked up', { hiscoreEntries }),
      player('newest', { lastHiscoreFetch: new Date('2026-12-03') }),
      player('newer', { lastHiscoreFetch: new Date('2026-12-02'), hiscoreEntries }),
    ]);

    const list = async (limit: number, offset?: number) =>
      (await service.getLastFetchedPlayers(limit, offset)).map((p) => [p.username, overallXp(p.hiscoreEntries)]);
    expect(await list(2, 0)).toEqual([
      ['newest', []],
      ['newer', [30]],
    ]);
    expect(await list(10)).toEqual([
      ['newest', []],
      ['newer', [40]],
      ['older', [40]],
    ]);
  });

  it('ranks the top gainers of the players still scraped, by their two newest offset-0 entries', async () => {
    // The newest settled slot at 02:00 is the one that started at 00:00
    const now = new Date('2026-12-04T02:00:00Z');
    const gained = (xp: number) => [
      entry('2026-12-04T00:01:00Z', 100 + xp),
      entry('2026-12-03T05:00:00Z', 1, 5),
      entry('2026-12-03T00:01:00Z', 100),
      entry('2026-12-02T00:01:00Z', 0),
    ];
    const tracked = { scrapingOffsets: [0, 5] };
    await players().insertMany([
      player('some', { ...tracked, hiscoreEntries: gained(10) }),
      player('most', { ...tracked, hiscoreEntries: gained(20) }),
      player('paused', { pausedScrapingOffsets: [0], hiscoreEntries: gained(30) }),
      player('not found', { ...tracked, hiscoreNotFoundCount: 1, hiscoreEntries: gained(30) }),
      player('other offset', { scrapingOffsets: [5], hiscoreEntries: gained(30) }),
      player('not scraped today', { ...tracked, hiscoreEntries: gained(30).slice(1) }),
    ]);

    expect((await service.getTopGainers(10, now)).map(({ username, gain }) => [username, gain])).toEqual([
      ['most', 20],
      ['some', 10],
    ]);
  });

  it('puts only players still scraped and recently updated in the sitemap, by name', async () => {
    const tracked = { scrapingOffsets: [0], hiscoreEntries: [entry('2026-12-03', 2), entry('2026-10-01', 1)] };
    await players().insertMany([
      player('zezima', tracked),
      player('b0aty', tracked),
      player('paused', { ...tracked, scrapingOffsets: undefined, pausedScrapingOffsets: [0] }),
      player('no offsets', { ...tracked, scrapingOffsets: [] }),
      player('not found', { ...tracked, hiscoreNotFoundCount: 1 }),
      player('old', { ...tracked, hiscoreEntries: [entry('2026-10-01', 1)] }),
      player('no entries', { ...tracked, hiscoreEntries: [] }),
    ]);

    expect(await service.getSitemapPlayers(new Date('2026-12-04'))).toEqual([
      { username: 'b0aty', lastEntry: new Date('2026-12-03') },
      { username: 'zezima', lastEntry: new Date('2026-12-03') },
    ]);
  });

  it('finds a player, its weekly entries and the recent players through their indexes', async () => {
    await players().insertOne(player('toxsick', { lastHiscoreFetch: new Date() }));

    const playerAndWeeks = ['IXSCAN { username: 1 }', 'IXSCAN { username: 1, o: 1, w: -1 }'];
    // Sorted: each reads the player and its weeks at once
    expect((await database.plansOf(() => service.getPlayer('toxsick', 0, true))).toSorted()).toEqual(playerAndWeeks);
    expect((await database.plansOf(() => service.getPlayerWeeklyHiscores('toxsick', 0, 1, 0))).toSorted()).toEqual(
      playerAndWeeks,
    );
    expect(await database.plansOf(() => service.getPlayerHiscores('toxsick', 0, 1, 0))).toEqual([
      'IXSCAN { username: 1 }',
    ]);
    expect(await database.plansOf(() => service.getLastFetchedPlayers(10))).toEqual([
      'IXSCAN { lastHiscoreFetch: -1 }',
    ]);
  });
});

describe('PlayersService weekly history on MongoDB', () => {
  const weekly = () => database.db.collection<PlayerHistoryWeek>(PLAYER_HISTORY_WEEKLY_COLLECTION);
  /** Stores weekly entries as the clean job does. */
  const storeWeeks = (username: string, entries: StoredHiscoreEntry[]) =>
    weekly().bulkWrite(entries.map((stored) => weeklyEntryUpsert(username, stored)));

  it("pages an offset's weekly entries newest first, in the shape of the daily ones", async () => {
    await players().insertMany([
      player('toxsick', { hiscoreEntries: [entry('2026-12-04T00:00:00Z', 99)] }),
      player('zezima'),
    ]);
    await storeWeeks('toxsick', [
      entry('2026-08-10T00:00:00Z', 20),
      entry('2026-08-03T00:00:00Z', 10),
      entry('2026-08-17T00:00:00Z', 30),
      entry('2026-08-17T05:00:00Z', 5, 5),
    ]);
    await storeWeeks('zezima', [entry('2026-08-24T00:00:00Z', 7)]);

    const page = async (offset: number, size: number, skip: number) =>
      overallXp((await service.getPlayerWeeklyHiscores('toxsick', offset, size, skip))!);
    expect(await page(0, 10, 0)).toEqual([30, 20, 10]);
    expect(await page(0, 1, 1)).toEqual([20]);
    expect(await page(0, 10, 3)).toEqual([]);
    expect(await page(5, 10, 0)).toEqual([5]);
    expect(await service.getPlayerWeeklyHiscores('toxsick', 0, 1, 0)).toEqual([
      {
        date: new Date('2026-08-17T00:00:00Z'),
        scrapingOffset: 0,
        skills: { [SkillEnum.Overall]: { rank: 1, level: 10, xp: 30 } },
        activities: {},
      },
    ]);
    expect(overallXp((await service.getPlayerHiscores('toxsick', 0, 10, 0))!)).toEqual([99]);
  });

  it('gives each entry its own values on a page that spans two layouts', async () => {
    const names = { skills: [SkillEnum.Overall, SkillEnum.Attack], activities: [] };
    const wider = createHiscoreLayout(names, new Date('2026-08-10'));
    await database.db.collection<typeof wider>(HISCORE_LAYOUTS_COLLECTION).insertOne({ ...wider });
    const withAttack = (date: string, xp: number, attackXp: number | null) =>
      encodeHiscoreEntry(
        {
          date: new Date(date),
          scrapingOffset: 0,
          skills: {
            [SkillEnum.Overall]: { rank: 1, level: 10, xp },
            [SkillEnum.Attack]: attackXp === null ? null : { rank: 2, level: 1, xp: attackXp },
          },
          activities: {},
        },
        wider,
      );
    await players().insertOne(player('toxsick'));
    await storeWeeks('toxsick', [
      withAttack('2026-08-24T00:00:00Z', 40, 4),
      withAttack('2026-08-17T00:00:00Z', 30, null),
      withAttack('2026-08-10T00:00:00Z', 20, 2),
      entry('2026-08-03T00:00:00Z', 10),
    ]);

    const entries = (await service.getPlayerWeeklyHiscores('toxsick', 0, 10, 0))!;
    expect(overallXp(entries)).toEqual([40, 30, 20, 10]);
    expect(entries.map(({ skills }) => skills[SkillEnum.Attack])).toEqual([
      { rank: 2, level: 1, xp: 4 },
      null,
      { rank: 2, level: 1, xp: 2 },
      undefined,
    ]);
  });

  it("answers [] for a stored player without weekly entries, and null for one that isn't stored", async () => {
    await players().insertOne(player('toxsick'));
    await storeWeeks('deleted', [entry('2026-08-03T00:00:00Z', 10)]);

    expect(await service.getPlayerWeeklyHiscores('toxsick', 0, 10, 0)).toEqual([]);
    expect(await service.getPlayerWeeklyHiscores('deleted', 0, 10, 0)).toBeNull();
  });

  it("starts a player's history at the offset's oldest weekly entry, else at its oldest daily one", async () => {
    const hiscoreEntries = [
      entry('2026-12-04T05:00:00Z', 40, 5),
      entry('2026-12-04T00:00:00Z', 30),
      entry('2026-12-03T00:00:00Z', 20),
    ];
    // 'returned' has no daily entries left: they expired, or its next one is still to be scraped
    await players().insertMany([
      player('toxsick', { hiscoreEntries }),
      player('returned'),
      player('zezima', { hiscoreEntries }),
    ]);
    await storeWeeks('toxsick', [entry('2026-08-10T00:01:00Z', 2), entry('2026-08-04T00:01:00Z', 1)]);
    await storeWeeks('returned', [entry('2026-07-06T00:01:00Z', 1)]);

    const trackedSince = async (username: string, offset: number) =>
      (await service.getPlayer(username, offset, true))!.trackedSince;
    expect(await trackedSince('toxsick', 0)).toEqual(new Date('2026-08-04T00:01:00Z'));
    expect(await trackedSince('toxsick', 5)).toEqual(new Date('2026-12-04T05:00:00Z'));
    expect(await trackedSince('toxsick', 7)).toBeNull();
    expect(await trackedSince('returned', 0)).toEqual(new Date('2026-07-06T00:01:00Z'));
    expect(await trackedSince('zezima', 0)).toEqual(new Date('2026-12-03T00:00:00Z'));
    expect(await service.getPlayer('nobody', 0, true)).toBeNull();
  });
});
