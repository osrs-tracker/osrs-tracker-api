import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BulkheadFullError,
  CircuitBreakerPolicy,
  CircuitOpenError,
  ResiliencePolicy,
  ResilienceService,
} from '@nestjs/resilience';
import { getHiscore, HiscoreResult } from '@osrs-tracker/hiscores';
import {
  encodeHiscoreEntry,
  HiscoreEntry,
  HiscoreLayoutNames,
  Player,
  PlayerType,
  SkillEnum,
  StoredPlayer,
} from '@osrs-tracker/models';
import { LRUCache } from 'lru-cache';
import { Collection, Db } from 'mongodb';
import { Agent, fetch } from 'undici';
import { AGENT, USER_AGENT } from '../../common/agent/agent.provider';
import { PLAYER_HISTORY_WEEKLY_COLLECTION, PLAYERS_COLLECTION } from '../../common/mongo/collections';
import { MONGODB_DATABASE } from '../../common/mongo/mongo.provider';
import { Env } from '../../config/env';
import { PlayerHistoryWeek } from '../../ingester/clean-hiscores';
import { HiscoreLayoutsService } from './hiscore-layouts.service';
import { JAGEX_HISCORES, NOT_FOUND_CACHE_MAX, NOT_FOUND_CACHE_TTL_MS } from './player.config';
import { entriesForOffset, HISCORE_ENTRIES, PLAYER_PROJECTION } from './player-queries';
import { buildSitemapPlayersPipeline, SitemapPlayer } from './player-sitemap';
import { buildLookupUpdate, buildRefreshUpdate } from './player.policy';
import { PlayerUtils } from './player.utils';
import {
  buildTopGainersPipeline,
  rankTopGainers,
  TOP_GAINERS_CACHE_TTL_MS,
  TopGainer,
  TopGainerPlayer,
  topGainersSlot,
} from './top-gainers';

type PartialHiscoreEntry = Pick<HiscoreEntry, 'skills' | 'activities'>;

/** A hiscore request that answered `failed`, thrown inside the policy so its circuit breaker counts it. */
class HiscoreFailedError extends Error {}

export type RefreshResult = 'refreshed' | 'notFound' | 'failed';

/** How much of each player's entry `getLastFetchedPlayers` returns: `overall` keeps only Overall (the web's rows). */
export const RECENT_PLAYERS_ENTRY = { Overall: 'overall' } as const;
export type RecentPlayersEntry = (typeof RECENT_PLAYERS_ENTRY)[keyof typeof RECENT_PLAYERS_ENTRY];

/** The entry with only its Overall skill and no activities, still a valid `HiscoreEntry`. */
function toOverallEntry({ date, scrapingOffset, skills }: HiscoreEntry): HiscoreEntry {
  const overall = skills[SkillEnum.Overall];
  return {
    date,
    scrapingOffset,
    skills: overall === undefined ? {} : { [SkillEnum.Overall]: overall },
    activities: {},
  };
}

type PlayerStatusAndType =
  | { status: 'found'; player: Player; partialHiscoreEntry: PartialHiscoreEntry; layout: HiscoreLayoutNames }
  | { status: 'notFound' | 'failed' };

/** Usernames passed in are expected normalized, as `ParseUsernamePipe` returns them. */
@Injectable()
export class PlayersService {
  private readonly logger = new Logger(PlayersService.name);

  /**
   * Caps the requests to Jagex, so a burst of lookups can't get the proxy (shared with process-players) throttled, and
   * stops asking while Jagex is down (`JAGEX_HISCORES_PRESET`).
   */
  private readonly hiscoresPolicy: ResiliencePolicy;
  /** `hiscoresPolicy`'s breaker, read to ask the normal table alone while it lets only a probe through. */
  private readonly hiscoresBreaker: CircuitBreakerPolicy;
  /** Hiscore lookups in flight by username, shared by concurrent previews and refreshes of one name. */
  private readonly pendingLookups = new Map<string, Promise<PlayerStatusAndType>>();
  /** Names recently not on the hiscores, so repeated previews (crawlers, SSR) don't ask Jagex again. */
  private readonly notFoundNames = new LRUCache<string, true>({
    max: NOT_FOUND_CACHE_MAX,
    ttl: NOT_FOUND_CACHE_TTL_MS,
  });
  /**
   * The ranked top gainers by slot start (`topGainersSlot`), so a new slot misses at once; the ttl picks up entries
   * stored late (a requeued scrape). Reading them means every candidate's two newest entries, so not per request.
   */
  private readonly topGainersCache = new LRUCache<number, TopGainer[]>({
    max: 1,
    ttl: TOP_GAINERS_CACHE_TTL_MS,
    fetchMethod: (slot) => this.fetchTopGainers(new Date(slot)),
  });

  private readonly collection: Collection<StoredPlayer>;
  /**
   * Read without a `hint`: the ingester creates its index, so on a new database the API can be up before it exists, and
   * a hint on a missing index fails the query.
   */
  private readonly weekly: Collection<PlayerHistoryWeek>;

  constructor(
    @Inject(AGENT) private readonly agent: Agent,
    @Inject(MONGODB_DATABASE) db: Db,
    private readonly config: ConfigService<Env, true>,
    private readonly layouts: HiscoreLayoutsService,
    resilience: ResilienceService,
  ) {
    this.collection = db.collection(PLAYERS_COLLECTION);
    this.weekly = db.collection(PLAYER_HISTORY_WEEKLY_COLLECTION);
    this.hiscoresPolicy = resilience.preset(JAGEX_HISCORES);
    this.hiscoresBreaker = resilience.circuitBreaker(JAGEX_HISCORES);
  }

  async getPlayer(
    username: string,
    scrapingOffset: number,
    includeLatestHiscoreEntry: boolean,
  ): Promise<Player | null> {
    const oldestWeek = this.weekly.findOne(
      { username, o: scrapingOffset },
      { sort: { w: 1 }, projection: { _id: 0, d: 1 } },
    );
    const storedPlayer = this.collection.findOne<StoredPlayer>(
      { username: username },
      {
        hint: { username: 1 },
        projection: {
          ...PLAYER_PROJECTION,
          pausedScrapingOffsets: 1, // Still tracked (they have a history), resumed by the next successful refresh
          hiscoreNotFoundSince: 1, // For the web's page of a player who left the hiscores
          ...(includeLatestHiscoreEntry ? { hiscoreEntries: { $elemMatch: { o: scrapingOffset } } } : {}),
          // Date of the oldest daily entry for this offset (entries are stored newest first), replaced below by the
          // oldest weekly one: the ingester's clean job moves entries older than MAX_AGE_IN_DAYS there, one per week.
          // This is where the history starts, which can be later than when tracking started.
          trackedSince: {
            $ifNull: [
              { $getField: { field: 'd', input: { $last: entriesForOffset(HISCORE_ENTRIES, scrapingOffset) } } },
              null,
            ],
          },
        },
      },
    );

    const [player, week] = await Promise.all([storedPlayer, oldestWeek]);
    if (!player) return null;

    const { hiscoreEntries, ...fields } = player;
    const rest = { ...fields, trackedSince: week?.d ?? fields.trackedSince };
    // The newest entry for an offset is always stored in full, so it decodes on its own
    return includeLatestHiscoreEntry
      ? { ...rest, hiscoreEntries: await this.layouts.decode(hiscoreEntries ?? []) }
      : rest;
  }

  async getPlayerHiscores(
    username: string,
    scrapingOffset: number,
    size: number,
    skip: number,
  ): Promise<HiscoreEntry[] | null> {
    const player = await this.collection
      .aggregate<StoredPlayer>(
        [
          { $match: { username: username } },
          {
            $project: {
              _id: 0,
              username: 1,
              hiscoreEntries: {
                $slice: [
                  // Not `HISCORE_ENTRIES`: a stored player without entries answers `null` (an empty body), not `[]`
                  entriesForOffset('$hiscoreEntries', scrapingOffset),
                  // From the newest: an unchanged value is stored as a bare rank, resolved from a newer entry
                  0,
                  skip + size,
                ],
              },
            },
          },
        ],
        { hint: { username: 1 } },
      )
      .next();

    if (!player?.hiscoreEntries) return null;

    return (await this.layouts.decode(player.hiscoreEntries)).slice(skip);
  }

  /**
   * A page of the weekly entries from before the daily ones (`playerHistoryWeekly`), newest first; `null` for a player
   * that isn't stored.
   */
  async getPlayerWeeklyHiscores(
    username: string,
    scrapingOffset: number,
    size: number,
    skip: number,
  ): Promise<HiscoreEntry[] | null> {
    const [player, weeks] = await Promise.all([
      // Only whether it's stored, answered from the index alone
      this.collection.findOne({ username }, { hint: { username: 1 }, projection: { _id: 0, username: 1 } }),
      this.weekly
        .find({ username, o: scrapingOffset }, { projection: { _id: 0, username: 0, w: 0 } })
        .sort({ w: -1 })
        .skip(skip)
        .limit(size)
        .toArray(),
    ]);

    // Each weekly entry is stored in full, so a page decodes without the newer ones
    return player && this.layouts.decode(weeks);
  }

  /**
   * Records a visitor's lookup for the recent players list and for `scrapingOffset` (`buildLookupUpdate`). Doesn't
   * create unknown players.
   */
  async recordLookup(username: string, scrapingOffset: number): Promise<void> {
    await this.collection.updateOne({ username: username }, buildLookupUpdate(scrapingOffset, new Date()), {
      hint: { username: 1 },
    });
  }

  /** The tracked players for the web app's sitemap (`buildSitemapPlayersPipeline`). */
  getSitemapPlayers(now: Date): Promise<SitemapPlayer[]> {
    return this.collection.aggregate<SitemapPlayer>(buildSitemapPlayersPipeline(now)).toArray();
  }

  /** The `limit` largest Overall XP gains in the newest settled offset-0 slot (`rankTopGainers`), from the cache. */
  async getTopGainers(limit: number, now: Date): Promise<TopGainer[]> {
    const topGainers = await this.topGainersCache.forceFetch(topGainersSlot(now).getTime());
    return topGainers.slice(0, limit);
  }

  private async fetchTopGainers(slot: Date): Promise<TopGainer[]> {
    const players = await this.collection
      .aggregate<TopGainerPlayer & Pick<StoredPlayer, 'hiscoreEntries'>>(buildTopGainersPipeline(slot))
      .toArray();
    const decoded = await Promise.all(
      players.map(async ({ hiscoreEntries, ...player }) => ({
        ...player,
        entries: await this.layouts.decode(hiscoreEntries ?? []),
      })),
    );
    return rankTopGainers(decoded, slot);
  }

  /**
   * Returns the most recently looked up players with their newest hiscore entry, for `scrapingOffset` when given or for
   * any offset otherwise; with `entry`, cut to that part (`RECENT_PLAYERS_ENTRY`).
   */
  async getLastFetchedPlayers(limit: number, scrapingOffset?: number, entry?: RecentPlayersEntry): Promise<Player[]> {
    const players = await this.collection
      .aggregate<StoredPlayer>(
        [
          { $match: { lastHiscoreFetch: { $exists: true } } }, // Ensure lastHiscoreFetch exists
          { $sort: { lastHiscoreFetch: -1 } }, // Sort by lastHiscoreFetch in descending order
          { $limit: limit },
          {
            $project: {
              ...PLAYER_PROJECTION,
              hiscoreEntries: {
                $slice: [
                  scrapingOffset === undefined ? HISCORE_ENTRIES : entriesForOffset(HISCORE_ENTRIES, scrapingOffset),
                  1,
                ],
              },
            },
          },
        ],
        { hint: { lastHiscoreFetch: -1 } }, // Use the index on lastHiscoreFetch
      )
      .toArray();

    // Each player's first entry is the newest for its offset, so always stored in full
    return Promise.all(
      players.map(async (player) => {
        const hiscoreEntries = await this.layouts.decode(player.hiscoreEntries ?? []);
        return {
          ...player,
          hiscoreEntries: entry === RECENT_PLAYERS_ENTRY.Overall ? hiscoreEntries.map(toOverallEntry) : hiscoreEntries,
        };
      }),
    );
  }

  /**
   * Builds a live preview of a player that isn't stored, straight from the hiscores, without storing anything. Shaped
   * like `getPlayer`, with no `scrapingOffsets` and no `trackedSince`.
   *
   * @returns `notFound` when the player isn't on the normal hiscores, `failed` when the hiscores couldn't be reached.
   */
  async previewPlayer(
    username: string,
    scrapingOffset: number,
    includeLatestHiscoreEntry: boolean,
  ): Promise<{ status: 'found'; player: Player } | { status: 'notFound' | 'failed' }> {
    if (this.notFoundNames.has(username)) return { status: 'notFound' };

    const result = await this.determinePlayerStatusAndType(username);

    if (result.status === 'notFound') this.notFoundNames.set(username, true);
    if (result.status !== 'found') return result;

    const { player, partialHiscoreEntry } = result;

    return {
      status: 'found',
      player: {
        ...player,
        scrapingOffsets: [],
        trackedSince: null,
        ...(includeLatestHiscoreEntry
          ? {
              hiscoreEntries: [{ scrapingOffset, date: player.lastModified, ...partialHiscoreEntry }],
            }
          : {}),
      },
    };
  }

  /**
   * Refreshes the player info for the given `username`.
   *
   * Pause/resume contract with the ingester (from process-players' `notFound` usernames; DATA-MODEL.md): the ingester
   * owns the not-found bookkeeping (`hiscoreNotFoundCount`, `hiscoreNotFoundSince`) and, after 7 days of 404s, moves
   * `scrapingOffsets` into `pausedScrapingOffsets` so the player is no longer queued. A successful refresh here resumes
   * tracking by merging the paused offsets back and removing the pause fields. A refresh that isn't `refreshed` writes
   * nothing and leaves them untouched: the ingester does the 404 counting.
   *
   * @param scrapingOffset Added to the player's `scrapingOffsets` if not already present, with an initial
   *   `hiscoreEntry`.
   * @returns `notFound` when the player isn't on the normal hiscores, `failed` when the hiscores couldn't be reached.
   */
  async refreshPlayerInfo(username: string, scrapingOffset: number): Promise<RefreshResult> {
    // Never upsert a name that isn't a valid OSRS name (e.g. a double URL-encoded one that the hiscores still resolve).
    if (!PlayerUtils.isValidUsername(username)) throw new Error(`Refusing to store invalid username '${username}'`);

    const result = await this.determinePlayerStatusAndType(username);

    if (result.status !== 'found') return result.status;

    const { player, partialHiscoreEntry, layout } = result;

    const hiscoreEntry: HiscoreEntry = {
      scrapingOffset,
      date: new Date(),
      ...partialHiscoreEntry,
    };
    // Stores the layout before the entry that refers to it
    const storedEntry = encodeHiscoreEntry(hiscoreEntry, await this.layouts.ensure(layout));

    const { upsertedCount, matchedCount } = await this.collection.updateOne(
      { username: player.username },
      buildRefreshUpdate(player, storedEntry, scrapingOffset),
      {
        upsert: true,
        hint: { username: 1 },
      },
    );

    // Not `modifiedCount`: concurrent lookups share one hiscore result, so the second update can change nothing
    if (!upsertedCount && !matchedCount) throw new Error('Player failed to be upserted');

    return 'refreshed';
  }

  /** Shares the lookup of `username` with any already in flight, so concurrent requests for one name ask Jagex once. */
  private determinePlayerStatusAndType(username: string): Promise<PlayerStatusAndType> {
    let pending = this.pendingLookups.get(username);
    if (!pending) {
      pending = this.fetchPlayerStatusAndType(username).finally(() => this.pendingLookups.delete(username));
      this.pendingLookups.set(username, pending);
    }
    return pending;
  }

  /**
   * Determines the player's type and status from the five hiscore tables, asked at once: the normal table, the three
   * ironman tables and Hardcore Worlds'. The normal table alone settles `notFound` and `failed`, without waiting for the
   * others, which are then cancelled. Fails when any table couldn't be reached, since a missing table would otherwise
   * look like the player not being on it and change their type.
   */
  private async fetchPlayerStatusAndType(username: string): Promise<PlayerStatusAndType> {
    const normalRequest = this.getHiscore(username, PlayerType.Normal);
    if (this.hiscoresBreaker.state !== 'closed') {
      // After an outage the breaker lets one request through as a probe and refuses the rest until it answers: asking
      // all five at once would fail this lookup even with Jagex back up
      const probe = await normalRequest;
      if (probe.status !== 'found') return { status: probe.status };
    }

    const cancellation = new AbortController();
    const otherRequests = Promise.all(
      [PlayerType.Ironman, PlayerType.Ultimate, PlayerType.Hardcore, PlayerType.HardcoreMain].map((type) =>
        this.getHiscore(username, type, cancellation.signal),
      ),
    );
    otherRequests.catch(() => undefined); // Handled below, unless the normal table settles the lookup first

    const normalResult = await normalRequest;
    if (normalResult.status !== 'found') {
      cancellation.abort(); // Frees their slots, and the breaker doesn't count them
      return { status: normalResult.status };
    }

    const results = await otherRequests;

    if (results.some((result) => result.status === 'failed')) return { status: 'failed' };

    const normal = normalResult.hiscore;
    const [ironmanResult, ultimateResult, hardcoreResult, hardcoreMainResult] = results.map((result) =>
      result.status === 'found' ? result : null,
    );
    const ironman = ironmanResult?.hiscore ?? null;
    const ultimate = ultimateResult?.hiscore ?? null;
    const hardcore = hardcoreResult?.hiscore ?? null;
    // A transferred character is a main account again: its dead row on Hardcore Worlds' table no longer counts
    const transferred = PlayerUtils.transferredFromHardcoreWorlds(normal, hardcoreMainResult);
    const type = PlayerUtils.determineType({
      ironman,
      ultimate,
      hardcore,
      hardcoreMain: transferred ? null : (hardcoreMainResult?.hiscore ?? null),
    });
    // A Hardcore main's normal entry is a frozen stub from before Hardcore Worlds opened: its progress is on its own table
    const tracked = type === PlayerType.HardcoreMain && hardcoreMainResult ? hardcoreMainResult : normalResult;

    return {
      status: 'found',
      player: {
        username,
        combatLevel: PlayerUtils.getCombatLevel(tracked.hiscore.skills),
        type,
        status: PlayerUtils.determineStatus(normal, ironman, ultimate),
        // Jagex's death record on either hardcore table, which every dead hardcore ironman checked had (deaths from 2017
        // to 2026, osrs-tracker/osrs-tracker-api#251); a Hardcore Worlds row keeps it before a Reset or a Transfer and
        // after a Transfer
        diedAsHardcore: !!hardcoreResult?.diedAt || !!hardcoreMainResult?.diedAt,
        lastModified: new Date(),
      } satisfies Player,
      partialHiscoreEntry: { skills: tracked.hiscore.skills, activities: tracked.hiscore.activities },
      layout: tracked.layout,
    };
  }

  /**
   * Fetches one hiscore table with the shared client from `@osrs-tracker/hiscores` (see its `HiscoreResult`), through
   * the shared agent and the `jagex-hiscores` policy, and logs why it failed. A request the policy refuses (queue full,
   * circuit open) is `failed` too, without asking Jagex, and isn't logged here: `ResilienceEventsListener` logs the
   * circuit opening and bulkhead rejections (throttled), so an outage doesn't log a line per lookup.
   *
   * Aborting `cancelled` drops the request, queued or in flight, and answers `failed` without logging it here.
   */
  private async getHiscore(username: string, type: PlayerType, cancelled?: AbortSignal): Promise<HiscoreResult> {
    try {
      const request = async ({ signal }: { signal: AbortSignal }): Promise<HiscoreResult> => {
        const result = await getHiscore({
          baseUrl: this.config.get('OSRS_API_BASE_URL', { infer: true }),
          username,
          table: PlayerUtils.getHiscoreTable(type),
          fetch: (url, init) =>
            fetch(url, {
              ...init,
              headers: { ...init.headers, 'user-agent': USER_AGENT },
              dispatcher: this.agent,
              signal: AbortSignal.any([init.signal, signal]),
            }),
        });

        // The package only checks for a usable Overall: a hiscore without the combat skills would store a wrong combat
        // level, so it counts as failed like any other bad response
        if (result.status === 'found' && !PlayerUtils.hasCombatSkills(result.hiscore.skills)) {
          throw new HiscoreFailedError('missing combat skills');
        }
        if (result.status === 'failed') throw new HiscoreFailedError(result.reason);

        return result; // Found or not found: both mean Jagex answered
      };
      return await this.hiscoresPolicy.execute(request, { signal: cancelled });
    } catch (error) {
      if (cancelled?.aborted) return { status: 'failed', reason: 'cancelled' };
      if (error instanceof BulkheadFullError) {
        const reason = error.reason === 'full' ? 'too many requests queued' : 'timed out waiting for a request slot';
        return { status: 'failed', reason };
      }
      if (error instanceof CircuitOpenError) {
        return {
          status: 'failed',
          reason: `circuit open, Jagex is asked again in ${Math.ceil(error.retryAfterMs / 1000)}s`,
        };
      }
      if (!(error instanceof HiscoreFailedError)) throw error;

      this.logger.warn(`Hiscores (${type}) failed for '${username}': ${error.message}`);
      return { status: 'failed', reason: error.message };
    }
  }
}
