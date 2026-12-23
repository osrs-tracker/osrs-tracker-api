import type { OsrsNewsItem, StoredNewsItem } from '@osrs-tracker/models';
import { AnyBulkWriteOperation } from 'mongodb';

/** A `news` document: `replacedBy` is the link of the post Jagex replaced it with, which hides it from the archive. */
export type NewsDocument = StoredNewsItem & { replacedBy?: string };

/**
 * The writes that store the feed's posts: an upsert per post keyed on `link`, then hiding the stored posts they replaced.
 * Jagex builds a post's link from its title, so editing the title gives it a new link, and the old one would stay in the
 * archive beside it (one post showed four times on 2026-12-23).
 *
 * A stored post counts as replaced when it has the date and image of a post in the feed and isn't in the feed itself,
 * while newer than the feed's oldest day: a post from that day or before may only have dropped off the end. Different
 * posts do share a date and image, but then both are in the feed. Marked, not deleted, and a post that returns to the
 * feed is unmarked.
 */
export function buildFeedWrites(items: OsrsNewsItem[]): AnyBulkWriteOperation<NewsDocument>[] {
  const links = items.map(({ link }) => link);
  const oldest = Math.min(...items.map(({ pubDate }) => pubDate.getTime()));

  return [
    ...items.map((item): AnyBulkWriteOperation<NewsDocument> => ({
      updateOne: { filter: { link: item.link }, update: { $set: item, $unset: { replacedBy: '' } }, upsert: true },
    })),
    ...items
      .filter(({ pubDate }) => pubDate.getTime() > oldest)
      .map(({ pubDate, enclosure, link }): AnyBulkWriteOperation<NewsDocument> => ({
        updateMany: {
          filter: { pubDate, 'enclosure.url': enclosure.url, 'link': { $nin: links } },
          update: { $set: { replacedBy: link } },
        },
      })),
  ];
}
