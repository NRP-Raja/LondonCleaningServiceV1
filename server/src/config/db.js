import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { env } from './env.js';

let db = null;
let txDepth = 0;

const normalizeRow = (r) => (r ? { ...r } : null);

function normalizeParam(val) {
  if (val === undefined) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  return val;
}

function normalizeParams(params = []) {
  if (params === undefined || params === null) return [];
  if (Array.isArray(params)) {
    return params.map(normalizeParam);
  }
  if (typeof params === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(params)) {
      out[k] = normalizeParam(v);
    }
    return [out];
  }
  return [normalizeParam(params)];
}

function resolveDbPath(customPath) {
  const target = customPath || env.dbPath;
  if (target === ':memory:') return ':memory:';
  return path.isAbsolute(target) ? target : path.resolve(env.rootDir, target);
}

export function initDb(customPath = env.dbPath) {
  closeDb();
  const resolved = resolveDbPath(customPath);
  if (resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  db = new DatabaseSync(resolved);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  txDepth = 0;
  return db;
}

export function getDb() {
  if (!db) {
    return initDb(env.dbPath);
  }
  return db;
}

export function closeDb() {
  if (db) {
    try {
      db.close();
    } catch {
      // Ignore close error if already closed
    }
    db = null;
  }
  txDepth = 0;
}

export function checkpointAndCloseDb() {
  if (db) {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint error on :memory: or already-closed handles
    }
  }
  closeDb();
}

export function getDbHealth() {
  try {
    const ping = queryGet('SELECT 1 AS ok');
    const journalRow = queryGet('PRAGMA journal_mode');
    const migrationsTable = queryGet(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    );
    let migrationsApplied = 0;
    if (migrationsTable) {
      const countRow = queryGet('SELECT COUNT(*) AS count FROM schema_migrations');
      migrationsApplied = Number(countRow?.count || 0);
    }
    return {
      ok: Boolean(ping?.ok),
      journalMode: journalRow?.journal_mode || 'unknown',
      migrationsApplied
    };
  } catch {
    return {
      ok: false,
      journalMode: 'unavailable',
      migrationsApplied: 0
    };
  }
}

export function queryAll(sql, params = []) {
  const database = getDb();
  const stmt = database.prepare(sql);
  const rows = stmt.all(...normalizeParams(params));
  return rows.map(normalizeRow);
}

export function queryGet(sql, params = []) {
  const database = getDb();
  const stmt = database.prepare(sql);
  const row = stmt.get(...normalizeParams(params));
  return normalizeRow(row);
}

export function execute(sql, params = []) {
  const database = getDb();
  const stmt = database.prepare(sql);
  const res = stmt.run(...normalizeParams(params));
  return {
    lastInsertRowid: Number(res.lastInsertRowid),
    changes: Number(res.changes)
  };
}

export function withTransaction(fn) {
  const database = getDb();
  const isOuter = txDepth === 0;
  const savepointName = `sp_${txDepth}`;

  if (isOuter) {
    database.exec('BEGIN IMMEDIATE');
  } else {
    database.exec(`SAVEPOINT ${savepointName}`);
  }
  txDepth += 1;

  let settled = false;

  const commit = () => {
    if (settled) return;
    settled = true;
    txDepth -= 1;
    if (isOuter) {
      database.exec('COMMIT');
    } else {
      database.exec(`RELEASE SAVEPOINT ${savepointName}`);
    }
  };

  const rollback = () => {
    if (settled) return;
    settled = true;
    txDepth -= 1;
    try {
      if (isOuter) {
        database.exec('ROLLBACK');
      } else {
        database.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        database.exec(`RELEASE SAVEPOINT ${savepointName}`);
      }
    } catch {
      // Ignore if SQLite already rolled back due to constraint/error
    }
  };

  try {
    const result = fn(database);
    if (result && typeof result.then === 'function') {
      if (typeof result.catch === 'function') {
        result.catch(() => {});
      }
      rollback();
      throw new Error(
        'withTransaction() only supports synchronous callbacks on node:sqlite; perform async/network I/O outside transactions.'
      );
    }
    commit();
    return result;
  } catch (err) {
    rollback();
    throw err;
  }
}
