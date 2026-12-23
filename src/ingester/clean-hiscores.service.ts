import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { encodeHiscoreEntry, HiscoreLayout, StoredHiscoreEntry, StoredPlayer } from '@osrs-tracker/models';
import { subDays } from 'date-fns';
import { Collection, Db } from 'mongodb';
import {
  HISCORE_LAYOUTS_COLLECTION,
  PLAYER_HISTORY_WEEKLY_COLLECTION,
  PLAYERS_COLLECTION,
} from '../common/mongo/collections';
import { MONGODB_DATABASE } from '../common/mongo/mongo.provider';
import { HiscoreLayoutsService } from '../features/players/hiscore-layouts.service';
import {
  DROP_PIPELINE_FIELDS,
  dropUnusedScrapingOffsetsPipeline,
  entriesToKeepWeekly,
  HAS_NO_HISCORE_ENTRIES,
  HAS_SCRAPING_OFFSETS,
  PlayerHistoryWeek,
  weeklyEntryUpsert,
  weeklyOfRemoved,
} from './clean-hiscores';
import { DiscordAlerts } from './discord-alerts';
import {
  CLEAN_HISCORES_CRON,
  CLEAN_HISCORES_INTERVAL_MS,
  MAX_AGE_IN_DAYS,
  MAX_DAYS_WITHOUT_SCRAPES,
  UNUSED_SCRAPING_OFFSET_DAYS,
} from './ingester.config';
import { JobRunsService } from './job-runs.service';
import { startOfUTCDay } from './scrape-results';

/** Players read at a time for the weekly copy: each has up to 91 entries per offset, and the pod 256 MiB. */
const WEEKLY_COPY_BATCH_SIZE = 20;

/**
 * Cleans `players` and `hiscoreLayouts` every night: unused scraping offsets, old hiscore entries (one per week is kept
 * in `playerHistoryWeekly`), unused layouts and players left without entries, then alerts when scraping stopped. Ported from osrs-tracker-aws's clean-hiscores Lambda.
 */
@Injectable()
export class CleanHiscoresService implements OnApplicationBootstrap {
  private readonly logger = new Logger('CleanHiscores');
  private readonly players: Collection<StoredPlayer>;
  private readonly weekly: Collection<PlayerHistoryWeek>;
  private readonly layouts: Collection<HiscoreLayout>;

  constructor(
    @Inject(MONGODB_DATABASE) db: Db,
    private readonly hiscoreLayouts: HiscoreLayoutsService,
    private readonly jobs: JobRunsService,
    private readonly alerts: DiscordAlerts,
  ) {
    this.players = db.collection<StoredPlayer>(PLAYERS_COLLECTION);
    this.weekly = db.collection<PlayerHistoryWeek>(PLAYER_HISTORY_WEEKLY_COLLECTION);
    this.layouts = db.collection<HiscoreLayout>(HISCORE_LAYOUTS_COLLECTION);
  }

  onApplicationBootstrap(): void {
    void this.jobs.catchUp('clean', CLEAN_HISCORES_INTERVAL_MS, (signal) => this.clean(signal));
  }

  @Cron(CLEAN_HISCORES_CRON, { name: 'clean', timeZone: 'UTC', waitForCompletion: true })
  scheduled(): Promise<void> {
    return this.jobs.run('clean', (signal) => this.clean(signal));
  }

  /**
   * In this order, each step seeing what the one before removed: drops unused scraping offsets with their entries,
   * copies one entry per week of those older than `MAX_AGE_IN_DAYS` (from the start of the UTC day) to
   * `playerHistoryWeekly`, pulls them, deletes unused layouts, then the players left without entries. Nothing is pulled
   * unsaved: a failed copy throws before the pull, and a player whose entries can't be read keeps them all. Last, alerts
   * and throws (so the run counts as failed) when no player has an entry from the last `MAX_DAYS_WITHOUT_SCRAPES` days:
   * every hour scrapes some players, so scraping stopped.
   */
  async clean(signal: AbortSignal): Promise<void> {
    const now = new Date();

    const dropped = await this.dropUnusedScrapingOffsets(subDays(now, UNUSED_SCRAPING_OFFSET_DAYS), now);
    this.logger.log(
      `Dropped scraping offsets not looked up for ${UNUSED_SCRAPING_OFFSET_DAYS} days from ${dropped.length} players`,
      { dropped },
    );
    signal.throwIfAborted();

    // One cutoff for the copy and the pull, so nothing is pulled that the copy didn't see
    const cutoff = subDays(startOfUTCDay(now), MAX_AGE_IN_DAYS);
    const { kept, unreadable } = await this.keepWeeklyEntries(cutoff, signal);
    this.logger.log(`Kept ${kept} hiscores older than ${MAX_AGE_IN_DAYS} days as their week's`);
    signal.throwIfAborted();

    // The whole collection without an index: seconds, within the Deployment's 60 s grace period
    const { modifiedCount } = await this.players.updateMany(
      { username: { $nin: unreadable } },
      { $pull: { hiscoreEntries: { d: { $lt: cutoff } } } },
    );
    this.logger.log(`Cleaned hiscores older than ${MAX_AGE_IN_DAYS} days for ${modifiedCount} players`);
    signal.throwIfAborted();

    // after the pull, since only pulled entries can leave a layout unused. Layouts from the last day are kept: a writer
    // stores a layout before the first entry that uses it
    const used = [...(await this.players.distinct('hiscoreEntries.l')), ...(await this.weekly.distinct('l'))];
    const layouts = await this.layouts.deleteMany({ _id: { $nin: used }, since: { $lt: subDays(now, 1) } });
    this.logger.log(`Deleted ${layouts.deletedCount} unused hiscore layouts`);
    signal.throwIfAborted();

    // a player whose last entry was just pulled hasn't been scraped or looked up for MAX_AGE_IN_DAYS; a lookup through
    // the API creates it again
    const empty = await this.players.find(HAS_NO_HISCORE_ENTRIES, { projection: { _id: 0, username: 1 } }).toArray();
    const players = await this.players.deleteMany(HAS_NO_HISCORE_ENTRIES);
    await this.deleteWeeklyOfRemoved(empty);
    this.logger.log(`Deleted ${players.deletedCount} players without hiscore entries`);

    // Not "nothing was pulled": that's also expected for MAX_AGE_IN_DAYS nights after a raise of it
    const scraped = await this.players.findOne(
      { 'hiscoreEntries.d': { $gte: subDays(now, MAX_DAYS_WITHOUT_SCRAPES) } },
      { projection: { _id: 1 } },
    );
    if (!scraped) {
      const message = `No hiscores were scraped in the last ${MAX_DAYS_WITHOUT_SCRAPES} days.`;
      await this.alerts.sendText('No hiscores scraped', message);
      throw new Error(message);
    }

    // Last, so one bad player doesn't stop the clean-up of the others, but the run still counts as failed
    if (unreadable.length) throw new Error(`Couldn't read the hiscores of ${unreadable.join(', ')}`);
  }

  /**
   * Copies the entries `entriesToKeepWeekly` picks to `playerHistoryWeekly`. Returns how many were new, and the players
   * whose entries couldn't be read, which must keep them. A failed write throws.
   */
  private async keepWeeklyEntries(cutoff: Date, signal: AbortSignal): Promise<{ kept: number; unreadable: string[] }> {
    const players = this.players.find(
      { 'hiscoreEntries.d': { $lt: cutoff } },
      { projection: { _id: 0, username: 1, hiscoreEntries: 1 }, batchSize: WEEKLY_COPY_BATCH_SIZE },
    );
    const unreadable: string[] = [];
    let kept = 0;
    for await (const { username, hiscoreEntries = [] } of players) {
      signal.throwIfAborted();
      let entries: StoredHiscoreEntry[];
      try {
        entries = await this.fullWeeklyEntries(hiscoreEntries, cutoff);
      } catch (error) {
        this.logger.error(`Couldn't read the hiscores of '${username}', so its old ones stay: ${error}`);
        unreadable.push(username);
        continue;
      }
      kept += (await this.weekly.bulkWrite(entries.map((entry) => weeklyEntryUpsert(username, entry)))).upsertedCount;
    }
    return { kept, unreadable };
  }

  /** Decoded and encoded again: a stored entry's bare values only mean something next to the newer entries. */
  private async fullWeeklyEntries(stored: StoredHiscoreEntry[], cutoff: Date): Promise<StoredHiscoreEntry[]> {
    const entries = entriesToKeepWeekly(await this.hiscoreLayouts.decode(stored), cutoff);
    return Promise.all(
      entries.map(async (entry) => {
        // Decoded entries have every name of their layout, in its order, so this is the layout they were stored with
        const names = { skills: Object.keys(entry.skills), activities: Object.keys(entry.activities) };
        return encodeHiscoreEntry(entry, await this.hiscoreLayouts.ensure(names, entry.date));
      }),
    );
  }

  /**
   * Deletes the weekly entries of `candidates` (a player, or some of its offsets) that `players` really no longer has:
   * a lookup or a scrape can bring one back between the read that listed it and its delete. Run after that delete. A
   * run that stops in between leaves entries nobody reads, unless the player returns: then they're its own history.
   */
  private async deleteWeeklyOfRemoved(candidates: { username: string; dropped?: number[] }[]): Promise<void> {
    if (!candidates.length) return;
    const players = await this.players
      .find(
        { username: { $in: candidates.map(({ username }) => username) } },
        { projection: { _id: 0, username: 1, scrapingOffsets: 1, pausedScrapingOffsets: 1 } },
      )
      .toArray();
    const filters = weeklyOfRemoved(candidates, players);
    if (filters.length) await this.weekly.deleteMany({ $or: filters });
  }

  /**
   * Returns the players that lost offsets, read before the update with the same pipeline, and deletes the weekly entries
   * of those offsets.
   */
  private async dropUnusedScrapingOffsets(cutoff: Date, now: Date): Promise<{ username: string; dropped: number[] }[]> {
    const pipeline = dropUnusedScrapingOffsetsPipeline(cutoff, now);
    const dropped = await this.players
      .aggregate<{ username: string; dropped: number[] }>([
        { $match: HAS_SCRAPING_OFFSETS },
        ...pipeline,
        { $match: { '_dropped.0': { $exists: true } } },
        { $project: { _id: 0, username: 1, dropped: '$_dropped' } },
      ])
      .toArray();

    await this.players.updateMany(HAS_SCRAPING_OFFSETS, [...pipeline, { $unset: DROP_PIPELINE_FIELDS }]);
    await this.deleteWeeklyOfRemoved(dropped);
    return dropped;
  }
}
