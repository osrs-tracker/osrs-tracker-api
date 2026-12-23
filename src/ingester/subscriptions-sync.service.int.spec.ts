import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlayerType, StoredPlayer } from '@osrs-tracker/models';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAYERS_COLLECTION } from '../common/mongo/collections';
import { IngesterEnv } from '../config/env';
import { useTestDatabase } from '../testing/test-database';
import { DiscordAlerts } from './discord-alerts';
import { JobRunsService, JobTask } from './job-runs.service';
import { SubscriptionsSyncService } from './subscriptions-sync.service';

const database = useTestDatabase();

describe('SubscriptionsSyncService on MongoDB', () => {
  beforeEach(() => void vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  it('subscribes exactly the players with offsets to scrape, a Hardcore main on its own table', async () => {
    await database.db.collection<Partial<StoredPlayer>>(PLAYERS_COLLECTION).insertMany([
      { username: 'main', scrapingOffsets: [0, -5], type: PlayerType.Normal },
      { username: 'hardcore', scrapingOffsets: [3], type: PlayerType.HardcoreMain },
      { username: 'paused', pausedScrapingOffsets: [0], type: PlayerType.Normal },
      { username: 'no offsets', scrapingOffsets: [], type: PlayerType.Normal },
    ]);
    // An empty table, and nothing leaves the process: every DynamoDB request goes through `send`
    const send = vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({}));
    const jobs = { run: (_job: string, task: JobTask) => task(new AbortController().signal) };
    const config = { get: () => 'eu-west-1' };

    await new SubscriptionsSyncService(
      config as unknown as ConfigService<IngesterEnv, true>,
      database.db,
      jobs as unknown as JobRunsService,
      {} as DiscordAlerts,
    ).scheduled();

    const puts = send.mock.calls.map(([command]) => command).filter((command) => command instanceof PutCommand);
    expect(puts.map(({ input }) => input.Item)).toEqual([
      { username: 'main', scrapingOffsets: new Set([0, -5]) },
      { username: 'hardcore', scrapingOffsets: new Set([3]), table: 'hiscore_oldschool_hardcore_mains' },
    ]);
  });
});
