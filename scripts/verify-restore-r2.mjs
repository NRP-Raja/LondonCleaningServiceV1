import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { env } from '../server/src/config/env.js';
import { createR2Client } from '../server/src/utils/r2Client.js';

const REQUIRED_CORE_TABLES = [
  'schema_migrations',
  'users',
  'bookings',
  'payments'
];

export function verifyBackupArtifact({ buffer, expectedSha256 = null } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Backup artifact buffer is empty.');
  }

  const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  if (expectedSha256) {
    const cleanExpected = String(expectedSha256).trim().split(/\s+/)[0].toLowerCase();
    if (cleanExpected !== actualSha256) {
      throw new Error(
        `Backup SHA-256 checksum mismatch: expected ${cleanExpected}, got ${actualSha256}.`
      );
    }
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmc-r2-verify-'));
  const restorePath = path.join(tempDir, 'restore-verify.db');

  try {
    fs.writeFileSync(restorePath, buffer);
    const db = new DatabaseSync(restorePath, { readOnly: true });
    try {
      const integrityRows = db.prepare('PRAGMA integrity_check').all();
      const integrityOk =
        Array.isArray(integrityRows) &&
        integrityRows.length === 1 &&
        String(integrityRows[0]?.integrity_check || '').toLowerCase() === 'ok';
      if (!integrityOk) {
        const detail = Array.isArray(integrityRows)
          ? integrityRows.map((r) => r.integrity_check).join('; ')
          : 'unknown error';
        throw new Error(`SQLite PRAGMA integrity_check failed: ${detail}`);
      }

      const fkRows = db.prepare('PRAGMA foreign_key_check').all();
      if (Array.isArray(fkRows) && fkRows.length > 0) {
        throw new Error(
          `SQLite PRAGMA foreign_key_check found ${fkRows.length} violation(s).`
        );
      }

      const existingTables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => r.name)
      );
      for (const table of REQUIRED_CORE_TABLES) {
        if (!existingTables.has(table)) {
          throw new Error(`Restored backup is missing required table: ${table}`);
        }
      }

      const counts = {};
      for (const table of REQUIRED_CORE_TABLES) {
        const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
        counts[table] = Number(row?.count || 0);
      }

      return {
        ok: true,
        sha256: actualSha256,
        sizeBytes: buffer.length,
        integrity: 'ok',
        foreignKeyViolations: 0,
        counts
      };
    } finally {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
    }
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup error
    }
  }
}

export async function runVerifyRestoreR2({
  key = null,
  r2Client = null,
  backupPrefix = env.r2.backupPrefix || 'backups'
} = {}) {
  const client = r2Client || createR2Client();
  const cleanPrefix = String(backupPrefix || 'backups')
    .trim()
    .replace(/^\/+|\/+$/g, '');

  let targetKey = key ? String(key).trim() : '';
  if (!targetKey) {
    const objects = await client.listObjects({ prefix: `${cleanPrefix}/db/` });
    const dbBackups = objects
      .filter((obj) => obj.key && obj.key.endsWith('.db'))
      .sort((a, b) => {
        const tA = a.lastModified ? Date.parse(a.lastModified) : 0;
        const tB = b.lastModified ? Date.parse(b.lastModified) : 0;
        if (tA !== tB) return tB - tA;
        return b.key.localeCompare(a.key);
      });

    if (dbBackups.length === 0) {
      throw new Error(`No .db backups found under ${cleanPrefix}/db/ in R2.`);
    }
    targetKey = dbBackups[0].key;
  }

  const backupObj = await client.getObject({ key: targetKey });

  let expectedSha256 = null;
  try {
    const checksumObj = await client.getObject({ key: `${targetKey}.sha256` });
    expectedSha256 = checksumObj.body.toString('utf8').trim();
  } catch {
    // Checksum sidecar is optional if verifying a legacy backup
  }

  const verified = verifyBackupArtifact({
    buffer: backupObj.body,
    expectedSha256
  });

  return {
    key: targetKey,
    checksumVerified: Boolean(expectedSha256),
    ...verified
  };
}

function parseKeyArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--key' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--key=')) return argv[i].slice('--key='.length);
  }
  return null;
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const targetKey = parseKeyArg(process.argv.slice(2));
  runVerifyRestoreR2({ key: targetKey })
    .then((res) => {
      console.log(
        `[backup:verify-restore] Verified ${res.key} (integrity=${res.integrity}, fkViolations=${res.foreignKeyViolations}, checksumVerified=${res.checksumVerified}, sha256=${res.sha256}, counts=${JSON.stringify(res.counts)}).`
      );
    })
    .catch((err) => {
      console.error(`[backup:verify-restore] Failed: ${err.message}`);
      process.exit(1);
    });
}
