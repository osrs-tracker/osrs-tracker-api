import { HiscoreEntry, StoredHiscoreEntry, StoredPlayer } from '@osrs-tracker/models';
import { millisecondsInDay as DAY } from 'date-fns/constants';
import { AnyBulkWriteOperation, Document, Filter } from 'mongodb';
import { startOfUTCDay } from './scrape-results';

/** A `playerHistoryWeekly` document: the entry kept for a player, offset (`o`) and week, always stored in full. */
export interface PlayerHistoryWeek extends StoredHiscoreEntry {
  username: string;
  /** The start of the entry's week (`startOfUTCWeek`) */
  w: Date;
}

/** The start of `date`'s week: Monday 00:00 UTC. */
export function startOfUTCWeek(date: Date): Date {
  const day = startOfUTCDay(date);
  return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY);
}

/**
 * Which of a player's entries to keep before those older than `cutoff` are pulled: per offset and week, the oldest one
 * about to go. The rest of that week goes on later nights, when the week is stored already (`weeklyEntryUpsert`).
 */
export function entriesToKeepWeekly(entries: readonly HiscoreEntry[], cutoff: Date): HiscoreEntry[] {
  const kept = new Map<string, HiscoreEntry>();
  for (const entry of entries) {
    if (entry.date >= cutoff) continue;
    const key = `${entry.scrapingOffset} ${startOfUTCWeek(entry.date).getTime()}`;
    const other = kept.get(key);
    if (!other || entry.date < other.date) kept.set(key, entry);
  }
  return [...kept.values()];
}

/** Stores `entry` (in full, from `encodeHiscoreEntry`) as its week's, unless that week has one. Safe to repeat. */
export function weeklyEntryUpsert(
  username: string,
  { o, ...fields }: StoredHiscoreEntry,
): AnyBulkWriteOperation<PlayerHistoryWeek> {
  return {
    updateOne: {
      filter: { username, o, w: startOfUTCWeek(fields.d) },
      update: { $setOnInsert: fields },
      upsert: true,
    },
  };
}

/**
 * The filters for the weekly entries of `candidates` that are gone from `players` (read after the delete): all of a
 * player's when it no longer exists, else those of its `dropped` offsets it has neither active nor paused.
 */
export function weeklyOfRemoved(
  candidates: readonly { username: string; dropped?: number[] }[],
  players: readonly Pick<StoredPlayer, 'username' | 'scrapingOffsets' | 'pausedScrapingOffsets'>[],
): Filter<PlayerHistoryWeek>[] {
  const byName = new Map(players.map((player) => [player.username, player]));
  return candidates.flatMap(({ username, dropped = [] }) => {
    const player = byName.get(username);
    if (!player) return [{ username }];
    const offsets = [...(player.scrapingOffsets ?? []), ...(player.pausedScrapingOffsets ?? [])];
    const gone = dropped.filter((offset) => !offsets.includes(offset));
    return gone.length ? [{ username, o: { $in: gone } }] : [];
  });
}

/** The players `dropUnusedScrapingOffsetsPipeline` runs on: those with an offset, active or paused. */
export const HAS_SCRAPING_OFFSETS: Filter<StoredPlayer> = {
  $or: [{ 'scrapingOffsets.0': { $exists: true } }, { 'pausedScrapingOffsets.0': { $exists: true } }],
};

/** The players the clean-up deletes: none left after the pull, or never any. */
export const HAS_NO_HISCORE_ENTRIES: Filter<StoredPlayer> = {
  $or: [{ hiscoreEntries: { $exists: false } }, { hiscoreEntries: { $size: 0 } }],
};

/** The temporary fields `dropUnusedScrapingOffsetsPipeline` sets, to unset when it's used as an update. */
export const DROP_PIPELINE_FIELDS = ['_lookups', '_keep', '_dropped'];

/**
 * Pipeline that drops the scraping offsets (active or paused) nobody looked up since `cutoff`, together with all their
 * hiscore entries, but always keeps the most recently looked up one, and leaves the dropped offsets in `_dropped`. An
 * offset without a lookup date gets `now`, so offsets from before the API recorded lookups (or merged back from a
 * pause) count from their first run. Ported from clean-hiscores (osrs-tracker-aws `MU.dropUnusedScrapingOffsets`).
 */
export function dropUnusedScrapingOffsetsPipeline(cutoff: Date, now: Date): Document[] {
  const offsets = { $setUnion: [{ $ifNull: ['$scrapingOffsets', []] }, { $ifNull: ['$pausedScrapingOffsets', []] }] };
  const lookupOf = (offset: unknown) => ({
    $getField: { field: { $toString: offset }, input: { $ifNull: ['$scrapingOffsetLookups', {}] } },
  });
  const keepFilter = (field: string) => ({
    $cond: [{ $isArray: field }, { $filter: { input: field, cond: { $in: ['$$this', '$_keep.o'] } } }, '$$REMOVE'],
  });

  return [
    // the lookup date of every offset the player has, `now` when it has none yet
    {
      $set: {
        _lookups: {
          $map: { input: offsets, in: { o: '$$this', d: { $ifNull: [lookupOf('$$this'), now] } } },
        },
      },
    },
    // the offsets looked up since `cutoff`, or else only the most recently looked up one
    {
      $set: {
        _keep: {
          $let: {
            vars: { used: { $filter: { input: '$_lookups', cond: { $gte: ['$$this.d', cutoff] } } } },
            in: {
              $cond: [
                { $gt: [{ $size: '$$used' }, 0] },
                '$$used',
                [{ $first: { $sortArray: { input: '$_lookups', sortBy: { d: -1 } } } }],
              ],
            },
          },
        },
      },
    },
    {
      $set: {
        _dropped: { $setDifference: [offsets, '$_keep.o'] },
        scrapingOffsetLookups: {
          $arrayToObject: { $map: { input: '$_keep', in: { k: { $toString: '$$this.o' }, v: '$$this.d' } } },
        },
      },
    },
    {
      $set: {
        scrapingOffsets: keepFilter('$scrapingOffsets'),
        pausedScrapingOffsets: keepFilter('$pausedScrapingOffsets'),
        hiscoreEntries: {
          $cond: [
            { $isArray: '$hiscoreEntries' },
            { $filter: { input: '$hiscoreEntries', cond: { $not: [{ $in: ['$$this.o', '$_dropped'] }] } } },
            '$$REMOVE',
          ],
        },
      },
    },
  ];
}
