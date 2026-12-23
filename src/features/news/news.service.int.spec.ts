import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ResilienceService } from '@nestjs/resilience';
import type { OsrsNewsItem } from '@osrs-tracker/models';
import { XMLParser } from 'fast-xml-parser';
import { Agent, fetch } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NEWS_COLLECTION } from '../../common/mongo/collections';
import { useTestDatabase } from '../../testing/test-database';
import { XMLParserProvider } from '../../common/xml/xml.provider';
import { Env } from '../../config/env';
import { decodeNewsCursor } from './news-archive';
import { NewsDocument } from './news-feed';
import { NewsService } from './news.service';

vi.mock('undici', async (importOriginal) => ({ ...(await importOriginal<typeof import('undici')>()), fetch: vi.fn() }));

const mockFetch = vi.mocked(fetch);
const database = useTestDatabase();
const news = () => database.db.collection<NewsDocument>(NEWS_COLLECTION);

const post = (link: string, date: string, image = `${link}.png`, category = 'Game Updates'): OsrsNewsItem => ({
  title: link,
  link,
  pubDate: new Date(date),
  category,
  description: 'Teaser',
  enclosure: { url: image, type: 'image/png' },
});

const rss = (feed: OsrsNewsItem[]) =>
  `<rss><channel>${feed
    .map(
      ({ title, link, pubDate, category, description, enclosure: { url, type } }) =>
        `<item><title>${title}</title><link>${link}</link><pubDate>${pubDate.toUTCString()}</pubDate>` +
        `<category>${category}</category><description>${description}</description>` +
        `<enclosure url="${url}" type="${type}"/></item>`,
    )
    .join('')}</channel></rss>`;

/** A service with nothing cached, so its first read of the news fetches `feed`; Jagex is down without one. */
function serviceWith(feed?: OsrsNewsItem[]): NewsService {
  mockFetch.mockImplementation(async () => {
    if (!feed) throw new Error('Jagex is down');
    return { ok: true, text: async () => rss(feed) } as unknown as Awaited<ReturnType<typeof fetch>>;
  });
  return new NewsService(
    {} as Agent,
    {} as Agent,
    XMLParserProvider.useFactory() as XMLParser,
    database.db,
    { get: () => 'https://news.invalid' } as unknown as ConfigService<Env, true>,
    { preset: () => undefined } as unknown as ResilienceService,
  );
}

/** The archive's links after a refresh with `feed`. */
const archiveAfter = async (feed: OsrsNewsItem[]) =>
  (await serviceWith(feed).getNewsArchive(50)).posts.map(({ link }) => link);

describe('NewsService on MongoDB', () => {
  beforeEach(() => void vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  const oldest = post('oldest', '2026-12-01');
  const retitled = (version: number) => post(`christmas-${version}`, '2026-12-20', 'christmas.png');

  it('shows a post Jagex retitled three times once, and keeps its old copies stored', async () => {
    for (const version of [1, 2, 3]) await news().insertOne({ ...retitled(version) });

    expect(await archiveAfter([retitled(4), oldest])).toEqual(['christmas-4', 'oldest']);
    expect(await news().distinct('link', { replacedBy: 'christmas-4' })).toEqual([
      'christmas-1',
      'christmas-2',
      'christmas-3',
    ]);
  });

  it('shows a replaced post again when Jagex puts its old title back', async () => {
    await archiveAfter([retitled(1), oldest]);
    expect(await archiveAfter([retitled(2), oldest])).toEqual(['christmas-2', 'oldest']);

    expect(await archiveAfter([retitled(1), oldest])).toEqual(['christmas-1', 'oldest']);
  });

  it('keeps different posts with one date and image, and posts that only dropped off the feed', async () => {
    const dropped = post('dropped', '2026-12-01', 'oldest.png');
    const otherDay = post('other-day', '2026-12-19', 'christmas.png');
    for (const stored of [dropped, otherDay]) await news().insertOne({ ...stored });

    expect(await archiveAfter([retitled(1), retitled(2), oldest])).toEqual([
      'christmas-2',
      'christmas-1',
      'other-day',
      'oldest',
      'dropped',
    ]);
  });

  it('changes nothing when the same feed is stored again', async () => {
    await news().insertOne({ ...retitled(1) });
    await archiveAfter([retitled(2), oldest]);
    const before = await news().find().toArray();

    await archiveAfter([retitled(2), oldest]);
    expect(await news().find().toArray()).toEqual(before);
  });

  it('pages through posts that share a date without skipping or repeating one, per category too', async () => {
    const posts = Array.from({ length: 11 }, (_, i) =>
      post(`post-${i}`, `2026-12-${i < 7 ? '10' : '11'}`, `${i}.png`, i % 2 ? 'Community' : 'Game Updates'),
    );
    await news().insertMany(posts.map((stored) => ({ ...stored })));
    await news().insertOne({ ...post('hidden', '2026-12-10'), replacedBy: 'post-0' });

    const service = serviceWith();
    const readAll = async (category?: string) => {
      const links: string[] = [];
      let before: string | null | undefined;
      do {
        const page = await service.getNewsArchive(3, before ? decodeNewsCursor(before) : undefined, category);
        links.push(...page.posts.map(({ link }) => link));
        before = page.next;
      } while (before);
      return links;
    };

    // Newest day first, then by link downwards as text (`post-9` before `post-10`)
    const newestFirst = [9, 8, 7, 10, 6, 5, 4, 3, 2, 1, 0].map((i) => `post-${i}`);
    expect(await readAll()).toEqual(newestFirst);
    expect(await readAll('Community')).toEqual(newestFirst.filter((link) => Number(link.slice(5)) % 2));
  });

  it('pages the archive through its index', async () => {
    await news().insertMany(Array.from({ length: 50 }, (_, i) => post(`post-${i}`, '2026-12-10')));
    const cursor = { pubDate: new Date('2026-12-10'), link: 'post-30' };

    expect(await database.plansOf(() => serviceWith().getNewsArchive(5))).toEqual(['IXSCAN { pubDate: -1, link: -1 }']);
    expect(await database.plansOf(() => serviceWith().getNewsArchive(5, cursor))).toEqual([
      'IXSCAN { pubDate: -1, link: -1 }',
    ]);
  });
});
