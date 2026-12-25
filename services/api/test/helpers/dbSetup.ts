import { migrate } from "../../src/db/migrations.js";
import { createPool } from "../../src/db/pool.js";
import { Secret } from "../../src/secrets.js";

export default async function setup() {
  const url = process.env.TEST_DATABASE_URL;
  // Fails rather than skips, so CI can't go green without a database.
  if (!url) throw new Error("Set TEST_DATABASE_URL to run the database tests");
  if (!new URL(url).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a database ending in _test: these tests empty it");
  const pool = createPool(new Secret("TEST_DATABASE_URL", url));
  await migrate(pool);
  await pool.end();
}
