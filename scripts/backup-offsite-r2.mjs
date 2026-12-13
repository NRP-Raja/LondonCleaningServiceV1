import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOnlineBackup, resolveDefaultDbPath } from './backup-db.mjs';
import { env } from '../server/src/config/env.js';
import { createR2Client } from '../server/src/utils/r2Client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function resolveDefaultUploadsDir(envVars = process.env, rootDir = ROOT_DIR) {
  const explicit = String(envVars.UPLOADS_DIR || '').trim();
  if (explicit) {
    return path.isAbsolute(explicit)
      ? path.resolve(explicit)
      : path.resolve(rootDir, explicit);
  }
  const volumeDir = String(
    envVars.DATA_DIR || envVars.RAILWAY_VOLUME_MOUNT_PATH || ''
  ).trim();
  if (volumeDir) {
    const resolvedVol = path.isAbsolute(volumeDir)
      ? path.resolve(volumeDir)
      : path.resolve(rootDir, volumeDir);
    return path.join(resolvedVol, 'uploads');
  }
  return path.resolve(rootDir, 'server', 'uploads');
}

function formatKeyTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export async function runOffsiteBackup({
  dbPath = resolveDefaultDbPath(),
  uploadsDir = resolveDefaultUploadsDir(),
  r2Client = null,
  backupPrefix = env.r2.backupPrefix || 'backups',
  retentionDays = env.r2.retentionDays || 30,
  syncUploads = true,
  now = new Date()
} = {}) {
  const client = r2Client || createR2Client();
  const cleanPrefix = String(backupPrefix || 'backups')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  const timestamp = formatKeyTimestamp(now);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmc-r2-backup-'));
  const tempBackupPath = path.join(tempDir, `cleaning-backup-${timestamp}.db`);

  try {
    const localBackup = createOnlineBackup({
      dbPath,
      outputPath: tempBackupPath
    });

    const dbBuffer = fs.readFileSync(localBackup.outputPath);
    const sha256 = crypto.createHash('sha256').update(dbBuffer).digest('hex');

    const dbKey = `${cleanPrefix}/db/cleaning-backup-${timestamp}.db`;
    const checksumKey = `${dbKey}.sha256`;

    await client.putObject({
      key: dbKey,
      body: dbBuffer,
      contentType: 'application/x-sqlite3',
      metadata: {
        sha256,
        integrity: localBackup.integrity,
        created_at: localBackup.createdAt
      }
    });

    await client.putObject({
      key: checksumKey,
      body: `${sha256}  cleaning-backup-${timestamp}.db\n`,
      contentType: 'text/plain; charset=utf-8'
    });

    const uploadedUploads = [];
    if (syncUploads && uploadsDir && fs.existsSync(uploadsDir)) {
      const files = fs
        .readdirSync(uploadsDir)
        .filter((f) => f !== '.gitkeep' && !f.startsWith('.'));
      for (const file of files) {
        const fullPath = path.join(uploadsDir, file);
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        const uploadKey = `${cleanPrefix}/uploads/${file}`;
        const fileBuf = fs.readFileSync(fullPath);
        await client.putObject({
          key: uploadKey,
          body: fileBuf,
          contentType: 'application/octet-stream'
        });
        uploadedUploads.push(uploadKey);
      }
    }

    const prunedKeys = [];
    const days = Math.max(1, Number(retentionDays) || 30);
    const cutoffMs = now.getTime() - days * 24 * 60 * 60 * 1000;
    const existingObjects = await client.listObjects({
      prefix: `${cleanPrefix}/db/`
    });

    for (const obj of existingObjects) {
      if (!obj.key || obj.key === dbKey || obj.key === checksumKey) continue;
      const modifiedMs = obj.lastModified ? Date.parse(obj.lastModified) : NaN;
      if (!Number.isNaN(modifiedMs) && modifiedMs < cutoffMs) {
        await client.deleteObject({ key: obj.key });
        prunedKeys.push(obj.key);
      }
    }

    return {
      dbKey,
      checksumKey,
      sha256,
      sizeBytes: localBackup.sizeBytes,
      integrity: localBackup.integrity,
      uploadedUploadsCount: uploadedUploads.length,
      prunedKeys
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup errors
    }
  }
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runOffsiteBackup()
    .then((res) => {
      console.log(
        `[backup:r2] Uploaded ${res.dbKey} (${res.sizeBytes} bytes, sha256=${res.sha256}, uploads=${res.uploadedUploadsCount}, pruned=${res.prunedKeys.length}).`
      );
    })
    .catch((err) => {
      console.error(`[backup:r2] Failed: ${err.message}`);
      process.exit(1);
    });
}
