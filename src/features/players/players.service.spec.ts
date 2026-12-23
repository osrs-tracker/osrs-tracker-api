import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ResilienceModule, ResilienceService } from '@nestjs/resilience';
import { Test } from '@nestjs/testing';
import { HiscoreTable } from '@osrs-tracker/hiscores';
import {
  createHiscoreLayout,
  encodeHiscoreEntry,
  HiscoreEntry,
  PlayerType,
  SkillEnum,
  StoredHiscoreEntry,
  stripUnchangedValues,
} from '@osrs-tracker/models';
import { Document } from 'mongodb';
import { fetch } from 'undici';
import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from 'vitest';
import { HISCORE_LAYOUTS_COLLECTION } from '../../common/mongo/collections';
import { AGENT, USER_AGENT } from '../../common/agent/agent.provider';
import { MONGODB_DATABASE } from '../../common/mongo/mongo.provider';
import {
  HISCORE_QUEUE_TIMEOUT_MS,
  JAGEX_HISCORES,
  JAGEX_HISCORES_PRESET,
  MAX_CONCURRENT_HISCORE_REQUESTS,
  MAX_QUEUED_HISCORE_REQUESTS,
} from './player.config';
import { HiscoreLayoutsService } from './hiscore-layouts.service';
import { COMBAT_SKILLS } from './player.utils';
import { PlayersService, RECENT_PLAYERS_ENTRY } from './players.service';

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: vi.fn(),
}));

const mockFetch = vi.mocked(fetch);

/** What the fake Jagex answers: a player on the table, a 404, or a 503. */
type Answer = 'found' | 'notFound' | 'failed';

/** Jagex's JSON for Overall and the seven combat skills, enough for the combat level. */
const skills = COMBAT_SKILLS.map((name, id) => ({ id, name, rank: 1, level: 10, xp: 1000 }));

/** Jagex's JSON with every combat skill (and Overall) at `rank`, `level` and `xp`, plus Overall's `death` if given. */
const jagexHiscore = (rank: number, level: number, xp: number, death?: { timeStamp: number }) => ({
  name: 'player',
  skills: COMBAT_SKILLS.map((name, id) => ({
    id,
    name,
    rank,
    level,
    xp,
    ...(name === SkillEnum.Overall && death && { death }),
  })),
  activities: [],
});

function response(answer: Answer, body: unknown = { name: 'player', skills, activities: [] }) {
  const status = { found: 200, notFound: 404, failed: 503 }[answer];
  return { status, ok: status === 200, json: async () => body } as unknown as Awaited<ReturnType<typeof fetch>>;
}

/** The username a hiscore request asked for. */
const requestedName = (url: unknown) => new URL(String(url)).searchParams.get('player');

/** The hiscore table a request asked for. */
const requestedTable = (url: unknown) => new URL(String(url)).pathname.split('/')[1].replace(/^m=/, '') as HiscoreTable;

/** The tables one lookup asks, in the order it asks them. */
const TABLES: HiscoreTable[] = [
  'hiscore_oldschool',
  'hiscore_oldschool_ironman',
  'hiscore_oldschool_ultimate',
  'hiscore_oldschool_hardcore_ironman',
  'hiscore_oldschool_hardcore_mains',
];

/** Answers every hiscore request with `answer` (and `body`) after a few milliseconds. */
function answerWith(answer: Answer, body?: unknown) {
  mockFetch.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return response(answer, body);
  });
}

/**
 * Holds every hiscore request open until answered or, like the real `fetch`, aborted, in the order they reach `fetch`,
 * tracking how many run at once.
 */
function holdRequests() {
  const stats = { running: 0, maxRunning: 0 };
  const held: { name: string | null; table: HiscoreTable; aborted: boolean; answer: (answer: Answer) => void }[] = [];
  mockFetch.mockImplementation(
    (url, init) =>
      new Promise((resolve, reject) => {
        stats.maxRunning = Math.max(stats.maxRunning, ++stats.running);
        let answered = false;
        const request = {
          name: requestedName(url),
          table: requestedTable(url),
          aborted: false,
          answer: (answer: Answer) => {
            answered = true;
            stats.running--;
            resolve(response(answer));
          },
        };
        init?.signal?.addEventListener('abort', () => {
          if (answered) return;
          stats.running--;
          request.aborted = true;
          reject(init.signal?.reason as Error);
        });
        held.push(request);
      }),
  );

  /** Answers `name`'s request for `table` once it reaches `fetch`. */
  const answer = async (name: string, table: HiscoreTable, status: Answer) => {
    const request = await vi.waitFor(() => {
      const found = held.find((candidate) => candidate.name === name && candidate.table === table);
      if (!found) throw new Error(`${table} not asked for '${name}'`);
      return found;
    });
    request.answer(status);
  };

  return { held, stats, answer };
}

describe('PlayersService hiscore lookups', () => {
  let service: PlayersService;
  let resilience: ResilienceService;
  let warn: MockInstance<Logger['warn']>;
  let getConfig: MockInstance<() => string>;

  /** Every slot and queue place is given back. */
  const expectNoSlotsHeld = () =>
    vi.waitFor(() => expect(resilience.bulkhead(JAGEX_HISCORES)).toMatchObject({ active: 0, queued: 0 }));

  beforeEach(async () => {
    mockFetch.mockReset();
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    getConfig = vi.fn(() => 'https://secure.runescape.com');
    // The same module options and preset as AppModule, so the limits tested are production's
    const moduleRef = await Test.createTestingModule({
      imports: [ResilienceModule.forRoot({ mapErrors: false, presets: { [JAGEX_HISCORES]: JAGEX_HISCORES_PRESET } })],
      providers: [
        PlayersService,
        { provide: AGENT, useValue: {} },
        { provide: MONGODB_DATABASE, useValue: { collection: () => ({}) } }, // Previews never touch the database
        { provide: HiscoreLayoutsService, useValue: {} }, // Nor its layouts
        { provide: ConfigService, useValue: { get: getConfig } },
      ],
    }).compile();
    service = moduleRef.get(PlayersService);
    resilience = moduleRef.get(ResilienceService);
  });

  afterEach(() => vi.restoreAllMocks());

  it('asks all five tables at once, before any of them answers', async () => {
    const { held, answer } = holdRequests();
    const preview = service.previewPlayer('toxsick', 0, false);

    await vi.waitFor(() => expect(held).toHaveLength(5));
    expect(held.map(({ table }) => table)).toEqual(TABLES);
    // Our user agent is added to the package's headers, not in their place
    expect(mockFetch.mock.calls[0][1]?.headers).toEqual({
      'cache-control': expect.any(String),
      'user-agent': USER_AGENT,
    });

    for (const table of TABLES) await answer('toxsick', table, 'found');
    expect((await preview).status).toBe('found');
    await expectNoSlotsHeld();
  });

  it.each(['notFound', 'failed'] as const)(
    'answers %s as soon as the normal table does, and cancels the others without counting or logging them',
    async (status) => {
      const { held, answer } = holdRequests();
      const preview = service.previewPlayer('player', 0, false);
      await vi.waitFor(() => expect(held).toHaveLength(5));

      await answer('player', 'hiscore_oldschool', status);

      expect(await preview).toEqual({ status });
      expect(held.map(({ aborted }) => aborted)).toEqual([false, true, true, true, true]);
      await expectNoSlotsHeld();
      expect(resilience.circuitBreaker(JAGEX_HISCORES).stats).toMatchObject({
        total: 1,
        failures: status === 'failed' ? 1 : 0,
      });
      expect(warn).toHaveBeenCalledTimes(status === 'failed' ? 1 : 0); // The normal table's own failure
    },
  );

  it.each(TABLES.slice(1))('fails when only %s fails, whichever table answers first', async (failing) => {
    for (const order of [TABLES, TABLES.toReversed()]) {
      const { answer } = holdRequests();
      const preview = service.previewPlayer('player', 0, false);
      for (const table of order) await answer('player', table, table === failing ? 'failed' : 'found');
      expect(await preview).toEqual({ status: 'failed' });
    }
  });

  it('is not found when the normal table says so, even after another table failed', async () => {
    const { answer } = holdRequests();
    const preview = service.previewPlayer('nobody', 0, false);
    await answer('nobody', 'hiscore_oldschool_ironman', 'failed');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    await answer('nobody', 'hiscore_oldschool', 'notFound');
    expect(await preview).toEqual({ status: 'notFound' });
  });

  // Vitest fails the run on an unhandled rejection, which would end the process in production
  it('leaves no unhandled rejection when another table throws before the normal one answers', async () => {
    const { answer } = holdRequests();
    getConfig.mockReturnValueOnce('https://secure.runescape.com').mockImplementation(() => {
      throw new Error('unexpected');
    });
    const preview = service.previewPlayer('nobody', 0, false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await answer('nobody', 'hiscore_oldschool', 'notFound');
    expect(await preview).toEqual({ status: 'notFound' });
  });

  it('fails on a hiscore without the combat skills instead of throwing or storing a wrong combat level', async () => {
    answerWith('found', { name: 'truncated', skills: skills.slice(0, 5), activities: [] });
    expect(await service.previewPlayer('truncated', 0, false)).toEqual({ status: 'failed' });
    expect(await service.refreshPlayerInfo('truncated', 0)).toBe('failed');
  });

  /** Answers each table in `tables` with its hiscore, and 404s the others. */
  function answerByTable(tables: Partial<Record<HiscoreTable, unknown>>) {
    mockFetch.mockImplementation(async (url) => {
      const table = requestedTable(url);
      return table in tables ? response('found', tables[table]) : response('notFound');
    });
  }

  async function preview(username: string) {
    const result = await service.previewPlayer(username, 0, true);
    if (result.status !== 'found') throw new Error(`Expected found, got ${result.status}`);
    return result.player;
  }

  describe('Hardcore Worlds', () => {
    // A main entry frozen before Hardcore Worlds opened, and the character's progress on its own table
    const stub = jagexHiscore(-1, 1, 1_154);
    const progress = jagexHiscore(5, 50, 101_333);
    const dead = jagexHiscore(5, 50, 101_333, { timeStamp: Date.parse('2026-11-04T18:00:00Z') });

    it("takes a Hardcore main's combat level and entry from its own table, not the main table's stub", async () => {
      answerByTable({ hiscore_oldschool: stub, hiscore_oldschool_hardcore_mains: progress });

      const player = await preview('hcmain');
      expect(player).toMatchObject({ type: PlayerType.HardcoreMain, combatLevel: 63, diedAsHardcore: false });
      expect(player.hiscoreEntries?.[0].skills[SkillEnum.Attack]).toEqual({ rank: 5, level: 50, xp: 101_333 });
    });

    it('keeps a dead Hardcore main on its own table, died as hardcore, while its main entry is the stub or equal to the dead row', async () => {
      answerByTable({ hiscore_oldschool: stub, hiscore_oldschool_hardcore_mains: dead });
      expect(await preview('dead hcmain')).toMatchObject({ type: PlayerType.HardcoreMain, diedAsHardcore: true });

      // As FailedHcMain at 17:59 UTC on 2026-11-04: main unranked at the dead row's xp, a Transfer or not yet
      answerByTable({ hiscore_oldschool: jagexHiscore(-1, 50, 101_333), hiscore_oldschool_hardcore_mains: dead });
      expect(await preview('failedhcmain')).toMatchObject({ type: PlayerType.HardcoreMain, diedAsHardcore: true });
    });

    it('makes a dead row whose main entry grew past it a Transfer: a main account that died as hardcore, from main', async () => {
      answerByTable({ hiscore_oldschool: jagexHiscore(4_000, 50, 101_400), hiscore_oldschool_hardcore_mains: dead });

      const player = await preview('transferred');
      expect(player).toMatchObject({ type: PlayerType.Normal, combatLevel: 63, diedAsHardcore: true });
      expect(player.hiscoreEntries?.[0].skills[SkillEnum.Attack]).toEqual({ rank: 4_000, level: 50, xp: 101_400 });
    });

    it('sees a main account once the row is gone (404): the stored type marks that Transfer (buildRefreshUpdate)', async () => {
      answerByTable({ hiscore_oldschool: jagexHiscore(4_000, 50, 101_333) });

      expect(await preview('gone')).toMatchObject({ type: PlayerType.Normal, diedAsHardcore: false });
    });
  });

  describe('hardcore ironmen', () => {
    // On the main, ironman and hardcore tables with the same xp
    const alive = jagexHiscore(5, 99, 26_207_134);
    // A dead row keeps its xp from the death, and Overall gets Jagex's death record (8 of 8 dead ones, 2017-2026)
    const dead = jagexHiscore(5, 99, 26_116_135, { timeStamp: Date.parse('2017-12-07T09:29:00Z') });

    it("reads a death from the hardcore table's death record, even with no xp gained since", async () => {
      answerByTable({
        hiscore_oldschool: dead,
        hiscore_oldschool_ironman: dead,
        hiscore_oldschool_hardcore_ironman: dead,
      });

      expect(await preview('itti')).toMatchObject({ type: PlayerType.Hardcore, diedAsHardcore: true });
    });

    it('is alive without a death record, even with the hardcore row behind the ironman one (no xp inference)', async () => {
      answerByTable({
        hiscore_oldschool: alive,
        hiscore_oldschool_ironman: alive,
        hiscore_oldschool_hardcore_ironman: alive,
      });
      expect(await preview('anypurps')).toMatchObject({ type: PlayerType.Hardcore, diedAsHardcore: false });

      const behind = jagexHiscore(5, 99, 26_000_000);
      answerByTable({
        hiscore_oldschool: alive,
        hiscore_oldschool_ironman: alive,
        hiscore_oldschool_hardcore_ironman: behind,
      });
      expect(await preview('no record')).toMatchObject({ type: PlayerType.Hardcore, diedAsHardcore: false });
    });
  });

  it('shares one lookup between concurrent requests for a name', async () => {
    answerWith('found');
    const results = await Promise.all([
      service.previewPlayer('toxsick', 0, false),
      service.previewPlayer('toxsick', 0, true),
      service.previewPlayer('toxsick', 0, false),
    ]);
    expect(results.map((result) => result.status)).toEqual(['found', 'found', 'found']);
    expect(mockFetch).toHaveBeenCalledTimes(5);

    await service.previewPlayer('toxsick', 0, false); // Not cached once settled
    expect(mockFetch).toHaveBeenCalledTimes(10);
  });

  it('remembers names that are not on the hiscores for previews, but not failures', async () => {
    answerWith('notFound');
    await service.previewPlayer('nobody', 0, false);
    expect(await service.previewPlayer('nobody', 0, false)).toEqual({ status: 'notFound' });
    expect(mockFetch).toHaveBeenCalledTimes(5);

    expect(await service.refreshPlayerInfo('nobody', 0)).toBe('notFound'); // A lookup asks again
    expect(mockFetch).toHaveBeenCalledTimes(10);

    answerWith('failed');
    await service.previewPlayer('down', 0, false);
    await service.previewPlayer('down', 0, false);
    expect(mockFetch).toHaveBeenCalledTimes(20);
  });

  it('caps the hiscore requests in flight across names, first come first served, and a settled lookup frees all its slots', async () => {
    const { held, stats, answer } = holdRequests();
    const names = ['player0', 'player1', 'player2'];
    const previews = Promise.all(names.map((name) => service.previewPlayer(name, 0, false)));

    await vi.waitFor(() => expect(held).toHaveLength(MAX_CONCURRENT_HISCORE_REQUESTS));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held).toHaveLength(MAX_CONCURRENT_HISCORE_REQUESTS); // The rest wait

    await answer('player0', 'hiscore_oldschool', 'failed'); // Its own slot, and those of the four it cancels
    await vi.waitFor(() => expect(held).toHaveLength(MAX_CONCURRENT_HISCORE_REQUESTS + TABLES.length));
    for (const table of TABLES) await answer('player1', table, 'found');
    await answer('player2', 'hiscore_oldschool', 'notFound');

    expect((await previews).map((result) => result.status)).toEqual(['failed', 'found', 'notFound']);
    const asked = names.flatMap((name) => TABLES.map((table) => ({ name, table })));
    expect(held.map(({ name, table }) => ({ name, table }))).toEqual(asked.slice(0, held.length));
    expect(stats.maxRunning).toBe(MAX_CONCURRENT_HISCORE_REQUESTS);
    await expectNoSlotsHeld();
  });

  it('takes the requests of a settled lookup out of the queue', async () => {
    const { held, answer } = holdRequests();
    const previews = ['player0', 'player1'].map((name) => service.previewPlayer(name, 0, false));
    await vi.waitFor(() => expect(held).toHaveLength(MAX_CONCURRENT_HISCORE_REQUESTS));
    expect(resilience.bulkhead(JAGEX_HISCORES).queued).toBe(2); // Both of player1

    await answer('player1', 'hiscore_oldschool', 'notFound');
    expect(await previews[1]).toEqual({ status: 'notFound' });
    await vi.waitFor(() =>
      expect(resilience.bulkhead(JAGEX_HISCORES)).toMatchObject({ active: TABLES.length, queued: 0 }),
    );

    await answer('player0', 'hiscore_oldschool', 'notFound');
    await previews[0];
    // The normal table's slot goes to the first in the queue before the lookup hears its answer, so that one starts and
    // is aborted at once; the last never starts
    const others = held.filter(({ name, table }) => name === 'player1' && table !== 'hiscore_oldschool');
    expect(others.map(({ table, aborted }) => ({ table, aborted }))).toEqual(
      TABLES.slice(1, 4).map((table) => ({ table, aborted: true })),
    );
    await expectNoSlotsHeld();
  });

  it('holds eight lookups at once, and fails the next at once without asking Jagex', async () => {
    const { held, answer } = holdRequests();
    const names = Array.from({ length: 8 }, (_, i) => `player${i}`);
    expect(names.length * TABLES.length).toBe(MAX_CONCURRENT_HISCORE_REQUESTS + MAX_QUEUED_HISCORE_REQUESTS);
    const previews = Promise.all(names.map((name) => service.previewPlayer(name, 0, false)));
    await vi.waitFor(() => expect(held).toHaveLength(MAX_CONCURRENT_HISCORE_REQUESTS));

    expect(await service.previewPlayer('one-too-many', 0, false)).toEqual({ status: 'failed' });
    expect(mockFetch).toHaveBeenCalledTimes(MAX_CONCURRENT_HISCORE_REQUESTS);
    expect(warn).not.toHaveBeenCalled(); // ResilienceEventsListener logs rejections, throttled

    for (const name of names) await answer(name, 'hiscore_oldschool', 'notFound');
    expect((await previews).every((result) => result.status === 'notFound')).toBe(true);
    expect(held.map(({ name }) => name)).not.toContain('one-too-many');
    await expectNoSlotsHeld();
  });

  it('fails a request that waits longer than the queue timeout for a slot, without asking Jagex', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { held, answer } = holdRequests();
      const previews = Promise.all(['player0', 'player1'].map((name) => service.previewPlayer(name, 0, false)));
      await vi.waitFor(() => expect(held).toHaveLength(MAX_CONCURRENT_HISCORE_REQUESTS));
      const queued = service.previewPlayer('waits-too-long', 0, false);

      await vi.advanceTimersByTimeAsync(HISCORE_QUEUE_TIMEOUT_MS);
      expect(await queued).toEqual({ status: 'failed' });
      expect(held.map(({ name }) => name)).not.toContain('waits-too-long');

      for (const name of ['player0', 'player1']) await answer(name, 'hiscore_oldschool', 'notFound');
      await previews;
      await expectNoSlotsHeld();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops asking Jagex once enough requests failed', async () => {
    answerWith('failed');
    const { minimumCalls } = JAGEX_HISCORES_PRESET.circuitBreaker as { minimumCalls: number };
    // At least one counted failure per lookup: the others are often cancelled before they answer
    for (let i = 0; i < minimumCalls && resilience.circuitBreaker(JAGEX_HISCORES).state === 'closed'; i++) {
      expect(await service.previewPlayer(`down${i}`, 0, false)).toEqual({ status: 'failed' });
    }
    expect(resilience.circuitBreaker(JAGEX_HISCORES).state).toBe('open');

    warn.mockClear();
    mockFetch.mockClear();
    expect(await service.previewPlayer('toxsick', 0, false)).toEqual({ status: 'failed' });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled(); // An open circuit isn't logged per lookup
  });

  it('keeps asking Jagex after one lookup whose five requests all failed, whatever succeeded before or after it', async () => {
    for (const found of [0, 1, 2]) {
      resilience.circuitBreaker(JAGEX_HISCORES).reset();
      answerWith('found');
      for (let i = 0; i < found; i++) await service.previewPlayer(`before${i}`, 0, false);

      const { answer } = holdRequests();
      const unlucky = service.previewPlayer('unlucky', 0, false);
      for (const table of TABLES.toReversed()) {
        const { failures } = resilience.circuitBreaker(JAGEX_HISCORES).stats;
        await answer('unlucky', table, 'failed');
        await vi.waitFor(() => expect(resilience.circuitBreaker(JAGEX_HISCORES).stats.failures).toBe(failures + 1));
      }
      expect(await unlucky).toEqual({ status: 'failed' });

      answerWith('found');
      expect((await service.previewPlayer('unlucky', 0, false)).status).toBe('found');
      expect(resilience.circuitBreaker(JAGEX_HISCORES).state).toBe('closed');
    }
  });

  it('asks the normal table first after an outage, so the one probe the breaker allows can succeed the lookup', async () => {
    const breaker = resilience.circuitBreaker(JAGEX_HISCORES);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    breaker.trip();
    clock.mockReturnValue(now + 30_000);

    const { held, answer } = holdRequests();
    const preview = service.previewPlayer('toxsick', 0, false);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    for (const table of TABLES) await answer('toxsick', table, 'found');

    expect((await preview).status).toBe('found');
    expect(breaker.state).toBe('closed');
  });

  it('counts players that are not on the hiscores as successes, not failures', async () => {
    answerWith('notFound');
    for (let i = 0; i < 11; i++) await service.previewPlayer(`nobody${i}`, 0, false);
    answerWith('failed');
    for (let i = 0; i < 9; i++) await service.previewPlayer(`down${i}`, 0, false); // 45% of the last 20 failed

    expect(resilience.circuitBreaker(JAGEX_HISCORES).state).toBe('closed');
    expect(resilience.circuitBreaker(JAGEX_HISCORES).stats).toMatchObject({ total: 20, failures: 9 });
  });
});

describe('PlayersService stored hiscore entries', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const layout = createHiscoreLayout({ skills: [...COMBAT_SKILLS], activities: ['Clue Scrolls (all)'] }, new Date(0));
  /** The level `decode` derives for each XP value these specs use. */
  const LEVEL_FOR_XP: Record<number, number> = { 1000: 9, 2000: 13 };
  /** A domain entry where every skill has `xp` (levels as `decode` derives them) and the activity `score`. */
  const entry = (day: number, xp: number, score: number): HiscoreEntry => ({
    date: new Date(day * DAY_MS),
    scrapingOffset: 0,
    skills: Object.fromEntries(COMBAT_SKILLS.map((name) => [name, { rank: 5, level: LEVEL_FOR_XP[xp], xp }])),
    activities: { 'Clue Scrolls (all)': { rank: 7, score } },
  });

  let service: PlayersService;
  let calls: string[];
  let storedEntries: StoredHiscoreEntry[];
  let pipeline: Document[];

  beforeEach(async () => {
    mockFetch.mockReset();
    calls = [];
    const players = {
      aggregate: (stages: Document[]) => {
        pipeline = stages;
        return {
          next: async () => {
            const [, position, n] = stages[1].$project.hiscoreEntries.$slice as [unknown, number, number]; // What MongoDB's `$slice` returns
            return { hiscoreEntries: storedEntries.slice(position, position + n) };
          },
          toArray: async () => [{ username: 'toxsick', hiscoreEntries: storedEntries.slice(0, 1) }], // The recent players
        };
      },
      updateOne: async () => {
        calls.push('players.updateOne');
        return { upsertedCount: 1, matchedCount: 0 };
      },
    };
    const layouts = {
      findOne: async () => layout,
      findOneAndUpdate: async ({ _id }: { _id: number }, { $setOnInsert }: Document) => {
        calls.push('hiscoreLayouts.findOneAndUpdate');
        return { _id, ...$setOnInsert };
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [ResilienceModule.forRoot({ mapErrors: false, presets: { [JAGEX_HISCORES]: JAGEX_HISCORES_PRESET } })],
      providers: [
        PlayersService,
        HiscoreLayoutsService,
        { provide: AGENT, useValue: {} },
        {
          provide: MONGODB_DATABASE,
          useValue: { collection: (name: string) => (name === HISCORE_LAYOUTS_COLLECTION ? layouts : players) },
        },
        { provide: ConfigService, useValue: { get: () => 'https://secure.runescape.com' } },
      ],
    }).compile();
    service = moduleRef.get(PlayersService);
  });

  afterEach(() => vi.restoreAllMocks());

  it('reads a page from the newest entry, so its bare values resolve from entries before the page', async () => {
    const [newest, middle, oldest] = [entry(3, 2000, 10), entry(2, 2000, 10), entry(1, 1000, 10)].map((e) =>
      encodeHiscoreEntry(e, layout),
    );
    // As the write expression leaves them: each older entry stripped against the one written after it
    storedEntries = [newest, stripUnchangedValues(newest, middle), stripUnchangedValues(middle, oldest)];

    const page = await service.getPlayerHiscores('toxsick', 0, 1, 1);

    expect(pipeline[1].$project.hiscoreEntries.$slice.slice(1)).toEqual([0, 2]);
    expect(page).toEqual([entry(2, 2000, 10)]);
  });

  it('returns the recent players with their newest entry whole, or only its Overall with `entry=overall`', async () => {
    storedEntries = [encodeHiscoreEntry(entry(3, 2000, 10), layout)];

    expect(await service.getLastFetchedPlayers(5)).toEqual([
      { username: 'toxsick', hiscoreEntries: [entry(3, 2000, 10)] },
    ]);
    expect(await service.getLastFetchedPlayers(5, 0, RECENT_PLAYERS_ENTRY.Overall)).toEqual([
      {
        username: 'toxsick',
        hiscoreEntries: [
          {
            date: new Date(3 * DAY_MS),
            scrapingOffset: 0,
            skills: { [SkillEnum.Overall]: { rank: 5, level: LEVEL_FOR_XP[2000], xp: 2000 } },
            activities: {},
          },
        ],
      },
    ]);
  });

  it('stores the layout before the entry that uses it', async () => {
    answerWith('found');
    expect(await service.refreshPlayerInfo('toxsick', 0)).toBe('refreshed');
    expect(calls).toEqual(['hiscoreLayouts.findOneAndUpdate', 'players.updateOne']);
  });
});
