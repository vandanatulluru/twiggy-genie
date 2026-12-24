import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../data");
const defaultDatabasePath = process.env.VERCEL
  ? path.join(os.tmpdir(), "twiggy-genie", "app-state.sqlite")
  : path.join(dataDir, "app-state.sqlite");
const databasePath = path.resolve(process.env.APP_DATABASE_FILE || defaultDatabasePath);
fs.mkdirSync(path.dirname(databasePath), { recursive: true });

const database = new Database(databasePath);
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

function freshState() {
  return { users: {}, sessions: {}, carts: {}, confirmations: {}, orders: {} };
}

function parseJson(value) {
  return JSON.parse(value);
}

function readState() {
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

const saveState = database.transaction((state) => {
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
});

function hasRows(state) {
  return Object.values(state).some((records) => Object.keys(records).length > 0);
}

function importLegacyJson() {
  const imported = database.prepare("SELECT value FROM storage_metadata WHERE key = 'legacy_json_imported'").get();
  if (imported) return;

  const legacyPath = path.resolve(process.env.APP_STATE_FILE || path.join(dataDir, "app-state.json"));
  try {
    const legacyState = { ...freshState(), ...parseJson(fs.readFileSync(legacyPath, "utf8")) };
    if (hasRows(legacyState)) saveState(legacyState);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  database.prepare("INSERT INTO storage_metadata (key, value) VALUES ('legacy_json_imported', 'true')").run();
}

if (process.env.APP_DISABLE_LEGACY_IMPORT !== "1") importLegacyJson();

export function loadState() {
  return readState();
}

export function persistState(state) {
  saveState(state);
}

export function closeStateStore() {
  if (database.open) database.close();
}
