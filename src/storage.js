import "./env.js";
import { AsyncLocalStorage } from "node:async_hooks";
import Database from "better-sqlite3";
import { attachDatabasePool } from "@vercel/functions";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../data");
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
const usePostgres = Boolean(process.env.DATABASE_URL) && process.env.APP_STORAGE !== "sqlite";
const stateContext = new AsyncLocalStorage();
const advisoryLockId = 614_273_901;

function freshState() {
  return { users: {}, sessions: {}, carts: {}, confirmations: {}, orders: {} };
}

let database;
let pool;
let migrationPool;
let schemaReady;
let fallbackState = freshState();

if (usePostgres) {
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 5,
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 10000,
  });
  pool.on("error", (error) => {
    console.error("Unexpected idle Postgres connection error:", error.message);
  });
  if (process.env.VERCEL) attachDatabasePool(pool);
} else {
  const defaultDatabasePath = process.env.VERCEL
    ? path.join(os.tmpdir(), "twiggy-genie", "app-state.sqlite")
    : path.join(dataDir, "app-state.sqlite");
  const databasePath = path.resolve(process.env.APP_DATABASE_FILE || defaultDatabasePath);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  database = new Database(databasePath);
  if (process.platform !== "win32") fs.chmodSync(databasePath, 0o600);
  database.pragma("journal_mode = WAL");
  database.pragma("synchronous = FULL");
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL DEFAULT '',
      password_salt TEXT NOT NULL,
      password_hash TEXT,
      profile_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique
      ON users(email) WHERE email <> '';
    CREATE TABLE IF NOT EXISTS sessions (
      token_digest TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS carts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      items_json TEXT NOT NULL,
      constraints_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS confirmations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      budget_cap REAL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      high_value_acknowledged INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS confirmations_user ON confirmations(user_id);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      restaurant_id TEXT NOT NULL,
      items_json TEXT NOT NULL,
      total REAL NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      history_json TEXT NOT NULL,
      eta_minutes INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id);
    CREATE TABLE IF NOT EXISTS storage_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

function parseJson(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function readSqliteState() {
  const state = freshState();
  for (const row of database.prepare("SELECT * FROM users").all()) {
    state.users[row.id] = {
      id: row.id,
      email: row.email,
      passwordSalt: row.password_salt,
      passwordHash: row.password_hash,
      profile: parseJson(row.profile_json),
      createdAt: row.created_at,
    };
  }
  for (const row of database.prepare("SELECT * FROM sessions").all()) {
    state.sessions[row.token_digest] = { userId: row.user_id, expiresAt: row.expires_at };
  }
  for (const row of database.prepare("SELECT * FROM carts").all()) {
    state.carts[row.user_id] = {
      items: parseJson(row.items_json),
      constraints: parseJson(row.constraints_json),
      updatedAt: row.updated_at,
    };
  }
  for (const row of database.prepare("SELECT * FROM confirmations").all()) {
    state.confirmations[row.id] = {
      userId: row.user_id,
      fingerprint: row.fingerprint,
      budgetCap: row.budget_cap,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
      highValueAcknowledged: Boolean(row.high_value_acknowledged),
    };
  }
  for (const row of database.prepare("SELECT * FROM orders").all()) {
    state.orders[row.id] = {
      id: row.id,
      userId: row.user_id,
      restaurantId: row.restaurant_id,
      items: parseJson(row.items_json),
      total: row.total,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      history: parseJson(row.history_json),
      etaMinutes: row.eta_minutes,
    };
  }
  return state;
}

const saveSqliteState = database ? database.transaction((state) => {
  database.exec(`
    DELETE FROM orders;
    DELETE FROM confirmations;
    DELETE FROM carts;
    DELETE FROM sessions;
    DELETE FROM users;
  `);
  const insertUser = database.prepare(`
    INSERT INTO users (id, email, password_salt, password_hash, profile_json, created_at)
    VALUES (@id, @email, @passwordSalt, @passwordHash, @profile, @createdAt)
  `);
  for (const user of Object.values(state.users)) {
    insertUser.run({
      id: user.id,
      email: user.email || "",
      passwordSalt: user.passwordSalt,
      passwordHash: user.passwordHash,
      profile: JSON.stringify(user.profile),
      createdAt: user.createdAt,
    });
  }
  const insertSession = database.prepare(`
    INSERT INTO sessions (token_digest, user_id, expires_at) VALUES (@digest, @userId, @expiresAt)
  `);
  for (const [digest, session] of Object.entries(state.sessions)) insertSession.run({ digest, ...session });
  const insertCart = database.prepare(`
    INSERT INTO carts (user_id, items_json, constraints_json, updated_at)
    VALUES (@userId, @items, @constraints, @updatedAt)
  `);
  for (const [userId, cart] of Object.entries(state.carts)) {
    insertCart.run({
      userId,
      items: JSON.stringify(cart.items),
      constraints: JSON.stringify(cart.constraints),
      updatedAt: cart.updatedAt,
    });
  }
  const insertConfirmation = database.prepare(`
    INSERT INTO confirmations
      (id, user_id, fingerprint, budget_cap, created_at, expires_at, used_at, high_value_acknowledged)
    VALUES (@id, @userId, @fingerprint, @budgetCap, @createdAt, @expiresAt, @usedAt, @highValueAcknowledged)
  `);
  for (const [id, confirmation] of Object.entries(state.confirmations)) {
    insertConfirmation.run({
      id,
      ...confirmation,
      highValueAcknowledged: Number(confirmation.highValueAcknowledged),
    });
  }
  const insertOrder = database.prepare(`
    INSERT INTO orders
      (id, user_id, restaurant_id, items_json, total, status, created_at, updated_at, history_json, eta_minutes)
    VALUES (@id, @userId, @restaurantId, @items, @total, @status, @createdAt, @updatedAt, @history, @etaMinutes)
  `);
  for (const order of Object.values(state.orders)) {
    insertOrder.run({
      ...order,
      items: JSON.stringify(order.items),
      history: JSON.stringify(order.history),
    });
  }
}) : null;

function hasRows(state) {
  return Object.values(state).some((records) => Object.keys(records).length > 0);
}

function importLegacyJson() {
  const imported = database.prepare("SELECT value FROM storage_metadata WHERE key = 'legacy_json_imported'").get();
  if (imported) return;
  const legacyPath = path.resolve(process.env.APP_STATE_FILE || path.join(dataDir, "app-state.json"));
  try {
    const legacyState = { ...freshState(), ...parseJson(fs.readFileSync(legacyPath, "utf8")) };
    if (hasRows(legacyState)) saveSqliteState(legacyState);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  database.prepare("INSERT INTO storage_metadata (key, value) VALUES ('legacy_json_imported', 'true')").run();
}

if (!usePostgres) {
  importLegacyJson();
  fallbackState = readSqliteState();
}

async function applyPostgresMigrations() {
  const connectionString = process.env.DATABASE_URL_UNPOOLED;
  if (!connectionString) {
    throw new Error("DATABASE_URL_UNPOOLED is required to apply schema migrations safely.");
  }
  let migrationHost;
  try {
    migrationHost = new URL(connectionString).hostname;
  } catch {
    throw new Error("DATABASE_URL_UNPOOLED is not a valid PostgreSQL URL.");
  }
  if (migrationHost.includes("-pooler")) {
    throw new Error("Use the direct, unpooled DATABASE_URL_UNPOOLED for schema migrations.");
  }
  migrationPool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10000 });
  let client;
  try {
    client = await migrationPool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [advisoryLockId]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const migrationNames = fs.readdirSync(migrationsDir)
      .filter((name) => /^\d+_.*\.sql$/.test(name))
      .sort();
    for (const name of migrationNames) {
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
      if (applied.rowCount) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, name), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    }
    await client.query("COMMIT");
  } catch (error) {
    if (client) await client.query("ROLLBACK");
    throw error;
  } finally {
    client?.release();
    await migrationPool.end();
    migrationPool = null;
  }
  schemaReady = null;
}

async function ensurePostgresSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const migrationNames = fs.readdirSync(migrationsDir)
        .filter((name) => /^\d+_.*\.sql$/.test(name))
        .sort();
      for (const name of migrationNames) {
        const applied = await pool.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
        if (!applied.rowCount) {
          throw new Error(`Database schema is missing migration ${name}; run npm run db:check before serving traffic.`);
        }
      }
    })().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  await schemaReady;
}

async function readPostgresState(client) {
  const state = freshState();
  const users = await client.query("SELECT * FROM users");
  for (const row of users.rows) {
    state.users[row.id] = {
      id: row.id,
      email: row.email,
      passwordSalt: row.password_salt,
      passwordHash: row.password_hash,
      profile: parseJson(row.profile_json),
      createdAt: row.created_at.toISOString(),
    };
  }
  const sessions = await client.query("SELECT * FROM sessions");
  for (const row of sessions.rows) {
    state.sessions[row.token_digest] = { userId: row.user_id, expiresAt: Number(row.expires_at) };
  }
  const carts = await client.query("SELECT * FROM carts");
  for (const row of carts.rows) {
    state.carts[row.user_id] = {
      items: parseJson(row.items_json),
      constraints: parseJson(row.constraints_json),
      updatedAt: row.updated_at.toISOString(),
    };
  }
  const confirmations = await client.query("SELECT * FROM confirmations");
  for (const row of confirmations.rows) {
    state.confirmations[row.id] = {
      userId: row.user_id,
      fingerprint: row.fingerprint,
      budgetCap: row.budget_cap,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      usedAt: row.used_at == null ? null : Number(row.used_at),
      highValueAcknowledged: row.high_value_acknowledged,
    };
  }
  const orders = await client.query("SELECT * FROM orders");
  for (const row of orders.rows) {
    state.orders[row.id] = {
      id: row.id,
      userId: row.user_id,
      restaurantId: row.restaurant_id,
      items: parseJson(row.items_json),
      total: row.total,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      history: parseJson(row.history_json),
      etaMinutes: row.eta_minutes,
    };
  }
  return state;
}

async function writePostgresState(client, state) {
  await client.query(`
    DELETE FROM orders;
    DELETE FROM confirmations;
    DELETE FROM carts;
    DELETE FROM sessions;
    DELETE FROM users;
  `);
  for (const user of Object.values(state.users)) {
    await client.query(`
      INSERT INTO users (id, email, password_salt, password_hash, profile_json, created_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6)
    `, [user.id, user.email || "", user.passwordSalt, user.passwordHash, JSON.stringify(user.profile), user.createdAt]);
  }
  for (const [digest, session] of Object.entries(state.sessions)) {
    await client.query(
      "INSERT INTO sessions (token_digest, user_id, expires_at) VALUES ($1, $2, $3)",
      [digest, session.userId, session.expiresAt],
    );
  }
  for (const [userId, cart] of Object.entries(state.carts)) {
    await client.query(`
      INSERT INTO carts (user_id, items_json, constraints_json, updated_at)
      VALUES ($1, $2::jsonb, $3::jsonb, $4)
    `, [userId, JSON.stringify(cart.items), JSON.stringify(cart.constraints), cart.updatedAt]);
  }
  for (const [id, confirmation] of Object.entries(state.confirmations)) {
    await client.query(`
      INSERT INTO confirmations
        (id, user_id, fingerprint, budget_cap, created_at, expires_at, used_at, high_value_acknowledged)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
      id,
      confirmation.userId,
      confirmation.fingerprint,
      confirmation.budgetCap,
      confirmation.createdAt,
      confirmation.expiresAt,
      confirmation.usedAt,
      confirmation.highValueAcknowledged,
    ]);
  }
  for (const order of Object.values(state.orders)) {
    await client.query(`
      INSERT INTO orders
        (id, user_id, restaurant_id, items_json, total, status, created_at, updated_at, history_json, eta_minutes)
      VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb, $10)
    `, [
      order.id,
      order.userId,
      order.restaurantId,
      JSON.stringify(order.items),
      order.total,
      order.status,
      order.createdAt,
      order.updatedAt,
      JSON.stringify(order.history),
      order.etaMinutes,
    ]);
  }
}

export function getState() {
  return stateContext.getStore()?.state || fallbackState;
}

export async function withState(callback) {
  const existingContext = stateContext.getStore();
  if (existingContext) return callback();

  if (!usePostgres) {
    const context = { state: readSqliteState(), dirty: false };
    const result = await stateContext.run(context, callback);
    if (context.dirty) saveSqliteState(context.state);
    fallbackState = context.state;
    return result;
  }

  await ensurePostgresSchema();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [advisoryLockId]);
    const context = { state: await readPostgresState(client), dirty: false };
    const result = await stateContext.run(context, callback);
    if (context.dirty) await writePostgresState(client, context.state);
    await client.query("COMMIT");
    fallbackState = context.state;
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function migratePostgres() {
  if (!usePostgres) throw new Error("DATABASE_URL is required to apply Postgres migrations.");
  await applyPostgresMigrations();
}

export function persistState(state) {
  const context = stateContext.getStore();
  if (context) {
    if (context.state !== state) throw new Error("Cannot persist state from a different request context");
    context.dirty = true;
    return;
  }
  if (usePostgres) throw new Error("Postgres state changes must run inside a request transaction");
  saveSqliteState(state);
  fallbackState = state;
}

export async function closeStateStore() {
  if (database?.open) database.close();
  if (pool) await pool.end();
  if (migrationPool) await migrationPool.end();
}

export function getStorageDriver() {
  return usePostgres ? "postgres" : "sqlite";
}
