import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { encodeHiscoreEntry, HiscoreLayout, StoredPlayer } from '@osrs-tracker/models';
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
   * `playerHistoryWeekly`, pulls them, deletes unused layouts, then the players left without entries. A failed copy
   * throws before the pull: nothing is deleted unsaved. Last, alerts and throws (so the run counts as failed) when no player has an entry from the
   * last `MAX_DAYS_WITHOUT_SCRAPES` days: every hour scrapes some players, so scraping stopped.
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
    const kept = await this.keepWeeklyEntries(cutoff, signal);
    this.logger.log(`Kept ${kept} hiscores older than ${MAX_AGE_IN_DAYS} days as their week's`);
    signal.throwIfAborted();

    // The whole collection without an index: seconds, within the Deployment's 60 s grace period
    const { modifiedCount } = await this.players.updateMany({}, { $pull: { hiscoreEntries: { d: { $lt: cutoff } } } });
    this.logger.log(`Cleaned hiscores older than ${MAX_AGE_IN_DAYS} days for ${modifiedCount} players`);
    signal.throwIfAborted();

    // after the pull, since only pulled entries can leave a layout unused. Layouts from the last day are kept: a writer
    // stores a layout before the first entry that uses it
    const used = [...(await this.players.distinct('hiscoreEntries.l')), ...(await this.weekly.distinct('l'))];
    const layouts = await this.layouts.deleteMany({ _id: { $nin: used }, since: { $lt: subDays(now, 1) } });
    this.logger.log(`Deleted ${layouts.deletedCount} unused hiscore layouts`);
    signal.throwIfAborted();

    // a player whose last entry was just pulled hasn't been scraped or looked up for MAX_AGE_IN_DAYS; a lookup through
    // the API creates it again. Its weekly entries go first: a run that stops in between finds the player again
    const empty = await this.players.find(HAS_NO_HISCORE_ENTRIES, { projection: { _id: 0, username: 1 } }).toArray();
    if (empty.length) await this.weekly.deleteMany({ username: { $in: empty.map(({ username }) => username) } });
    const players = await this.players.deleteMany(HAS_NO_HISCORE_ENTRIES);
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
  }

  /**
   * Copies the entries `entriesToKeepWeekly` picks to `playerHistoryWeekly` and returns how many were new. They're
   * decoded and encoded again: a stored entry's bare values only mean something next to the newer entries.
   */
  private async keepWeeklyEntries(cutoff: Date, signal: AbortSignal): Promise<number> {
    const players = this.players.find(
      { 'hiscoreEntries.d': { $lt: cutoff } },
      { projection: { _id: 0, username: 1, hiscoreEntries: 1 }, batchSize: WEEKLY_COPY_BATCH_SIZE },
    );
    let kept = 0;
    for await (const { username, hiscoreEntries = [] } of players) {
      signal.throwIfAborted();
      try {
        const entries = entriesToKeepWeekly(await this.hiscoreLayouts.decode(hiscoreEntries), cutoff);
        const writes = await Promise.all(
          entries.map(async (entry) => {
            // Decoded entries have every name of their layout, in its order, so this is the layout they were stored with
            const names = { skills: Object.keys(entry.skills), activities: Object.keys(entry.activities) };
            const layout = await this.hiscoreLayouts.ensure(names, entry.date);
            return weeklyEntryUpsert(username, encodeHiscoreEntry(entry, layout));
          }),
        );
        kept += (await this.weekly.bulkWrite(writes)).upsertedCount;
      } catch (error) {
        throw new Error(`Couldn't keep the weekly hiscores of '${username}'`, { cause: error });
      }
    }
    return kept;
  }

  /**
   * Returns the players that lost offsets, read before the update with the same pipeline. Their weekly entries go before
   * the update, so a run that stops in between drops the same offsets again.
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

    if (dropped.length) {
      await this.weekly.deleteMany({
        $or: dropped.map((player) => ({ username: player.username, o: { $in: player.dropped } })),
      });
    }
    await this.players.updateMany(HAS_SCRAPING_OFFSETS, [...pipeline, { $unset: DROP_PIPELINE_FIELDS }]);
    return dropped;
  }
}
