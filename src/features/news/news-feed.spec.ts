import type { OsrsNewsItem } from '@osrs-tracker/models';
import { describe, expect, it } from 'vitest';
import { buildFeedWrites } from './news-feed';

const post = (link: string, date: string, image: string): OsrsNewsItem => ({
  title: link,
  link,
  pubDate: new Date(date),
  category: 'Game Updates',
  description: '',
  enclosure: { url: image, type: 'image/png' },
});

/** The links of `stored` the writes for `feed` hide, by the link that replaced them. */
function replaced(stored: OsrsNewsItem[], feed: OsrsNewsItem[]): Record<string, string> {
  const hidden: Record<string, string> = {};
  for (const write of buildFeedWrites(feed)) {
    if (!('updateMany' in write)) continue;
    const { filter, update } = write.updateMany as unknown as {
      filter: { 'pubDate': Date; 'enclosure.url': string; 'link': { $nin: string[] } };
      update: { $set: { replacedBy: string } };
    };
    for (const { link, pubDate, enclosure } of stored) {
      if (pubDate.getTime() !== filter.pubDate.getTime() || enclosure.url !== filter['enclosure.url']) continue;
      if (!filter.link.$nin.includes(link)) hidden[link] = update.$set.replacedBy;
    }
  }
  return hidden;
}

describe('buildFeedWrites', () => {
  const xmas = post('christmas-and-native', '2026-12-16', 'xmas.jpg');
  const last = post('last', '2026-11-28', 'last.jpg');

  it('upserts every post by link, unhiding one that was replaced before', () => {
    expect(buildFeedWrites([xmas])).toEqual([
      {
        updateOne: { filter: { link: xmas.link }, update: { $set: xmas, $unset: { replacedBy: '' } }, upsert: true },
      },
    ]);
  });

  it('hides the earlier links of a post Jagex retitled', () => {
    const old = [post('christmas--native', '2026-12-16', 'xmas.jpg'), post('christmas-amp', '2026-12-16', 'xmas.jpg')];

    expect(replaced([...old, xmas, last], [xmas, last])).toEqual({
      'christmas--native': xmas.link,
      'christmas-amp': xmas.link,
    });
  });

  it('keeps different posts that share a date and image, and other posts of that day', () => {
    const twin = post('part-2', '2026-12-16', 'xmas.jpg');
    const other = post('other', '2026-12-16', 'other.jpg');

    expect(replaced([xmas, twin, other], [xmas, twin, last])).toEqual({});
  });

  it("keeps a post from the feed's oldest day, which may only have dropped off its end", () => {
    expect(replaced([post('dropped', '2026-11-28', 'last.jpg')], [xmas, last])).toEqual({});
  });
});
