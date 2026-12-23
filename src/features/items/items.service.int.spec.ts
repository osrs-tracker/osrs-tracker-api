import { Item } from '@osrs-tracker/models';
import { beforeEach, describe, expect, it } from 'vitest';
import { ITEMS_COLLECTION } from '../../common/mongo/collections';
import { useTestDatabase } from '../../testing/test-database';
import { BROWSE_LETTERS } from './item-browse';
import { ItemsService } from './items.service';

const database = useTestDatabase();
const day = (date: number) => new Date(Date.UTC(2026, 11, date));

describe('ItemsService on MongoDB', () => {
  let service: ItemsService;

  beforeEach(() => void (service = new ItemsService(database.db)));

  const insert = (items: Partial<Item>[]) => database.db.collection(ITEMS_COLLECTION).insertMany(items);
  const names = (items: Item[]) => items.map(({ name }) => name);

  it('browses each name under exactly one letter, whatever its case or accent, in name order', async () => {
    const byLetter: Record<string, string[]> = {
      '0': ['(g) Bones', '3rd age amulet'],
      'a': ['abyssal bludgeon', 'Abyssal whip', 'Amulet'],
      'b': ['bones', 'Bronze axe'],
      'e': ['Eclectic impling jar', 'Édouard', 'Egg'],
      'z': ['Zamorak brew', 'zulrah scales'],
    };
    await insert(
      Object.values(byLetter)
        .flat()
        .reverse()
        .map((name, id) => ({ id, name })),
    );

    for (const letter of BROWSE_LETTERS)
      expect(names(await service.browseItems(letter)), letter).toEqual(byLetter[letter] ?? []);
  });

  it("keeps each world's recent lookups apart, newest first", async () => {
    await insert([
      { id: 1, name: 'Main only', lastFetch: day(3) },
      { id: 2, name: 'Both', lastFetch: day(4), lastFetchHardcore: day(1) },
      { id: 3, name: 'Never' },
      { id: 4, name: 'Hardcore only', lastFetchHardcore: day(2) },
    ]);

    expect(names(await service.getLastFetchedItems(10))).toEqual(['Both', 'Main only']);
    expect(names(await service.getLastFetchedItems(10, 'hardcore'))).toEqual(['Hardcore only', 'Both']);

    await service.recordLookup(1, 'hardcore');
    await service.recordLookup(5);
    expect(names(await service.getLastFetchedItems(1, 'hardcore'))).toEqual(['Main only']);
    expect(names(await service.getLastFetchedItems(10))).toEqual(['Both', 'Main only']);
  });

  it('reads the lists from their indexes', async () => {
    await insert([{ id: 1, name: 'Egg', addedAt: day(1), lastFetch: day(1), lastFetchHardcore: day(1) }]);

    expect(await database.plansOf(() => service.browseItems('e'))).toEqual(['IXSCAN { name: 1 }']);
    expect(await database.plansOf(() => service.getNewItems(10))).toEqual(['IXSCAN { addedAt: -1 }']);
    expect(await database.plansOf(() => service.getLastFetchedItems(10))).toEqual(['IXSCAN { lastFetch: -1 }']);
    expect(await database.plansOf(() => service.getLastFetchedItems(10, 'hardcore'))).toEqual([
      'IXSCAN { lastFetchHardcore: -1 }',
    ]);
  });
});
