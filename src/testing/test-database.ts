import { ConfigService } from '@nestjs/config';
import { Db, MongoClient } from 'mongodb';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, inject } from 'vitest';
import { mongoClientProvider, mongoDBProvider } from '../common/mongo/mongo.provider';
import { MongoEnv } from '../config/env';

export interface TestDatabase {
  /** Connected with the API's own client options and holding the API's indexes, from `beforeAll` on. */
  readonly db: Db;
  /** The distinct scans (`IXSCAN { username: 1 }`, `COLLSCAN`) of the queries `run` sends, from MongoDB's profiler. */
  plansOf(run: () => Promise<unknown>): Promise<string[]>;
}

/**
 * A database of its own for the calling spec file on the throwaway MongoDB (`mongodb.global-setup.ts`), emptied after
 * each test. Client and indexes come from the API's providers. The address comes only from that setup, never from the
 * environment or `.env`, so a spec can't reach production: don't add a way to pass one.
 */
export function useTestDatabase(): TestDatabase {
  let client: MongoClient;
  let db: Db;

  beforeAll(async () => {
    const { uri, username, password } = inject('testMongo');
    const env: MongoEnv = {
      MONGODB_URI: uri,
      MONGODB_USERNAME: username,
      MONGODB_PASSWORD: password,
      MONGODB_DATABASE: `spec-${randomUUID()}`,
    };
    // Not a real `ConfigService`: that one reads `process.env` first
    const config = { get: (key: keyof MongoEnv) => env[key] } as unknown as ConfigService<MongoEnv, true>;
    client = await mongoClientProvider.useFactory(config);
    db = await mongoDBProvider.useFactory(client, config);
  });

  afterEach(async () => {
    const collections = await db.listCollections({ name: { $not: /^system\./ } }, { nameOnly: true }).toArray();
    await Promise.all(collections.map(({ name }) => db.collection(name).deleteMany({})));
  });

  afterAll(() => client?.close());

  return {
    get db() {
      return db;
    },
    async plansOf(run) {
      await db.command({ profile: 2 });
      try {
        await run();
      } finally {
        await db.command({ profile: 0 });
      }
      const queries = await db
        .collection('system.profile')
        .find({ planSummary: { $exists: true } }, { sort: { ts: 1 } })
        .toArray();
      await db.dropCollection('system.profile');
      // A plan with two scans, like an `$or`'s, lists both: `IXSCAN { a: 1 }, IXSCAN { b: 1 }`
      return [...new Set(queries.flatMap(({ planSummary }) => (planSummary as string).split(/, (?=[A-Z])/)))];
    },
  };
}
