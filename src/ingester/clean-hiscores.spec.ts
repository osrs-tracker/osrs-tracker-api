import { HiscoreEntry, SkillEnum } from '@osrs-tracker/models';
import { describe, expect, it } from 'vitest';
import { entriesToKeepWeekly, startOfUTCWeek, weeklyEntryUpsert, weeklyOfRemoved } from './clean-hiscores';

const entry = (date: string, scrapingOffset = 0): HiscoreEntry => ({
  date: new Date(date),
  scrapingOffset,
  skills: { [SkillEnum.Overall]: { rank: 1, level: 10, xp: 1200 } },
  activities: {},
});
const dates = (entries: HiscoreEntry[]) => entries.map(({ date }) => date.toISOString().slice(0, 10)).sort();

describe('startOfUTCWeek', () => {
  it.each([
    ['2026-09-21T00:00:00.000Z', '2026-09-21'], // Monday
    ['2026-09-27T23:59:59.999Z', '2026-09-21'], // Sunday
    ['2026-09-28T00:00:00.000Z', '2026-09-28'],
    ['2027-01-01T12:00:00.000Z', '2026-12-28'], // over a year's end
  ])('puts %s in the week of %s', (date, week) => {
    expect(startOfUTCWeek(new Date(date))).toEqual(new Date(`${week}T00:00:00Z`));
  });
});

describe('entriesToKeepWeekly', () => {
  const cutoff = new Date('2026-09-30T00:00:00Z');

  it('keeps the oldest entry of each week that is older than the cutoff', () => {
    const entries = ['10-01', '09-30', '09-29', '09-28', '09-27', '09-24', '09-22'].map((day) =>
      entry(`2026-${day}T00:00:20Z`),
    );
    expect(dates(entriesToKeepWeekly(entries, cutoff))).toEqual(['2026-09-22', '2026-09-28']);
  });

  it('skips weeks without entries', () => {
    const entries = [entry('2026-09-29T00:00:20Z'), entry('2026-09-08T00:00:20Z')];
    expect(dates(entriesToKeepWeekly(entries, cutoff))).toEqual(['2026-09-08', '2026-09-29']);
  });

  it('keeps one per offset', () => {
    const entries = [entry('2026-09-29T00:00:20Z'), entry('2026-09-28T22:00:20Z', -2), entry('2026-09-28T00:00:20Z')];
    const kept = entriesToKeepWeekly(entries, cutoff);
    expect(kept).toHaveLength(2);
    expect(kept).toEqual(expect.arrayContaining([entries[1], entries[2]]));
  });

  it('keeps nothing when every entry is newer', () => {
    expect(entriesToKeepWeekly([entry('2026-09-30T00:00:00Z')], cutoff)).toEqual([]);
  });
});

describe('weeklyOfRemoved', () => {
  it('takes all weekly entries of a deleted player, and only the dropped offsets of one that stays', () => {
    const candidates = [{ username: 'gone' }, { username: 'zezima', dropped: [3, 5] }];
    expect(weeklyOfRemoved(candidates, [{ username: 'zezima', scrapingOffsets: [0] }])).toEqual([
      { username: 'gone' },
      { username: 'zezima', o: { $in: [3, 5] } },
    ]);
  });

  it('spares a player or an offset that came back in the meantime', () => {
    const candidates = [{ username: 'back' }, { username: 'zezima', dropped: [3, 5] }];
    const players = [{ username: 'back' }, { username: 'zezima', scrapingOffsets: [3], pausedScrapingOffsets: [5] }];
    expect(weeklyOfRemoved(candidates, players)).toEqual([]);
  });
});

describe('weeklyEntryUpsert', () => {
  it("only writes when the player's offset has no entry for the week, so a later day never replaces it", () => {
    const d = new Date('2026-09-23T00:00:20Z');
    expect(weeklyEntryUpsert('zezima', { d, o: -2, l: 1, s: [[1, 10, 1200]], a: [] })).toEqual({
      updateOne: {
        filter: { username: 'zezima', o: -2, w: new Date('2026-09-21T00:00:00Z') },
        update: { $setOnInsert: { d, l: 1, s: [[1, 10, 1200]], a: [] } },
        upsert: true,
      },
    });
  });
});
