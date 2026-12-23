// @ts-check
import { defineConfig } from 'vitest/config';

// `npm test` runs both projects, `npm test -- --project unit` only the one that needs no MongoDB. The includes hold only
// this checkout's specs, not those of worktrees under .claude/worktrees.
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.spec.ts'], exclude: ['src/**/*.int.spec.ts'] } },
      // The database queries, on a throwaway MongoDB that the setup starts
      { test: { name: 'int', include: ['src/**/*.int.spec.ts'], globalSetup: 'src/testing/mongodb.global-setup.ts' } },
    ],
  },
});
