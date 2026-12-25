import "../src/env.js";
import { closeStateStore, getStorageDriver, migratePostgres, withState } from "../src/storage.js";

if (getStorageDriver() !== "postgres") {
  throw new Error("DATABASE_URL is required; no database URL was printed or modified.");
}

try {
  await migratePostgres();
  await withState(() => undefined);
  console.log("Connected to PostgreSQL; pending migrations applied and schema verified.");
} finally {
  await closeStateStore();
}
