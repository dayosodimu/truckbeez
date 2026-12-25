import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/db/**"], // needs PostgreSQL: npm run test:db
    environment: "node",
  },
});
