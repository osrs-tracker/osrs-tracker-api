import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import type { TestProject } from 'vitest/node';

/** Production's MongoDB version (fremen-cluster's `cluster/mongodb/mongodb.yaml`): change it when the cluster's changes. */
const MONGODB_VERSION = '8.0.38';

/** The throwaway server's address and its own made-up user, for `useTestDatabase`. */
export interface TestMongo {
  uri: string;
  username: string;
  password: string;
}

declare module 'vitest' {
  interface ProvidedContext {
    testMongo: TestMongo;
  }
}

/**
 * Vitest `globalSetup` of the `int` project: starts one throwaway MongoDB for its specs, on 127.0.0.1 and a free port,
 * and stops it after them. A single-member replica set with authentication, like production's. The first run downloads
 * the binary (a 100 MB download) to `~/.cache/mongodb-binaries`; here, once, since spec files downloading it in parallel race.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const user = { username: 'int-specs', password: 'int-specs' };
  const server = await MongoMemoryReplSet.create({
    binary: { version: MONGODB_VERSION },
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger',
      auth: { enable: true, customRootName: user.username, customRootPwd: user.password },
    },
  }).catch((error: unknown) => {
    throw new Error(
      `No MongoDB ${MONGODB_VERSION} for the *.int.spec.ts files (the first run needs the network to download it). ` +
        'Run the other specs with `npm test -- --project unit`.',
      { cause: error },
    );
  });
  project.provide('testMongo', { uri: server.getUri(), ...user });

  return async () => void (await server.stop());
}
