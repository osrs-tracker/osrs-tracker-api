import { Logger } from '@nestjs/common';
import { createHiscoreLayout, HiscoresResultMessage, SkillEnum } from '@osrs-tracker/models';
import { Db } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HiscoreLayoutsService } from '../features/players/hiscore-layouts.service';
import { DiscordAlerts } from './discord-alerts';
import { ScrapeResultsService } from './scrape-results.service';

const layout = { skills: [SkillEnum.Overall], activities: [] };
const found = (username: string): HiscoresResultMessage['found'][number] => ({
  username,
  layout,
  hiscore: { skills: { [SkillEnum.Overall]: { rank: 1, level: 10, xp: 1200 } }, activities: {} },
});
const message = (fields: Partial<HiscoresResultMessage>): HiscoresResultMessage => ({
  v: 1,
  type: 'hiscores',
  scrapedAt: '2026-12-10T00:00:30.000Z',
  scrapingOffset: 0,
  found: [],
  notFound: [],
  ...fields,
});

/** A service on a fake `players` collection; `calls` holds the order of the layout and entry writes. */
function setup({ matchedCount = 0, before = null as object | null } = {}) {
  const calls: string[] = [];
  const players = {
    bulkWrite: vi.fn<(writes: { updateOne: { filter: { username: string } } }[]) => Promise<object>>(async () => {
      calls.push('entries');
      return { matchedCount };
    }),
    findOneAndUpdate: vi.fn(async () => before),
  };
  const ensure = vi.fn(async (_names: object, since: Date) => {
    calls.push('layout');
    return createHiscoreLayout(layout, since);
  });
  const send = vi.fn(async () => undefined);
  const service = new ScrapeResultsService(
    { collection: () => players } as unknown as Db,
    { ensure } as unknown as HiscoreLayoutsService,
    { send } as unknown as DiscordAlerts,
  );
  return { service, players, ensure, send, calls };
}

describe('ScrapeResultsService hiscores', () => {
  beforeEach(() => void vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  it('stores the layout before the entries that need it, at the scrape time, under the stored form of the name', async () => {
    const { service, players, ensure, calls } = setup({ matchedCount: 1 });

    expect(await service.apply(message({ found: [found('Lynx_Titan')] }))).toBe('applied');
    expect(calls).toEqual(['layout', 'entries']);
    expect(ensure).toHaveBeenCalledWith(layout, new Date('2026-12-10T00:00:30Z'));
    expect(players.bulkWrite.mock.calls[0][0][0].updateOne.filter.username).toBe('lynx titan');
  });

  it('is stale when the slot guard matched no player', async () => {
    expect(await setup().service.apply(message({ found: [found('toxsick')] }))).toBe('stale');
  });

  it('alerts only when a not-found player gets paused', async () => {
    const day = (date: string) => ({ scrapingOffsets: [0], hiscoreNotFoundSince: new Date(date) });

    const streak = setup({ before: day('2026-12-08') });
    expect(await streak.service.apply(message({ notFound: ['toxsick'] }))).toBe('applied');
    expect(streak.send).not.toHaveBeenCalled();

    const paused = setup({ before: day('2026-12-03') });
    await paused.service.apply(message({ notFound: ['toxsick'] }));
    expect(paused.send).toHaveBeenCalledWith('Paused scraping', expect.any(String), ['toxsick']);
  });

  it('ignores a not-found player that is no longer stored', async () => {
    expect(await setup().service.apply(message({ notFound: ['toxsick'] }))).toBe('stale');
  });
});
