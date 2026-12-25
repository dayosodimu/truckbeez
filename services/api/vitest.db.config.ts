import { defineConfig } from "vitest/config";

// Needs TEST_DATABASE_URL. The tests empty the account tables, so it must be a throwaway database.
export default defineConfig({
  test: {
    include: ["test/accounts.test.ts", "test/db/**/*.test.ts"],
    environment: "node",
    globalSetup: ["test/helpers/dbSetup.ts"],
    fileParallelism: false,
  },
});
