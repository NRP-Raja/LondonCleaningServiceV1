import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function resolvePathFromRoot(targetPath, rootDir = ROOT_DIR) {
  return path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootDir, targetPath);
}

export function resolveDefaultDbPath(envVars = process.env, rootDir = ROOT_DIR) {
  const explicitDbPath = String(envVars.DB_PATH || '').trim();
  if (explicitDbPath) {
    if (explicitDbPath === ':memory:') return ':memory:';
    return resolvePathFromRoot(explicitDbPath, rootDir);
  }

  const volumeDirRaw = String(
    envVars.DATA_DIR || envVars.RAILWAY_VOLUME_MOUNT_PATH || ''
  ).trim();
  if (volumeDirRaw) {
    const volumeDir = resolvePathFromRoot(volumeDirRaw, rootDir);
    return path.join(volumeDir, 'db', 'cleaning.db');
  }

  return path.resolve(rootDir, 'server', 'data', 'cleaning.db');
}

function formatBackupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function createOnlineBackup({ dbPath, outputPath } = {}) {
  const rawDbPath = dbPath !== undefined && dbPath !== null && String(dbPath).trim() !== ''
    ? String(dbPath).trim()
    : resolveDefaultDbPath();

  if (rawDbPath === ':memory:') {
    throw new Error('Cannot create an online file backup of an :memory: SQLite database.');
  }

  const resolvedDbPath = resolvePathFromRoot(rawDbPath);
  if (!fs.existsSync(resolvedDbPath)) {
    throw new Error(`Source SQLite database not found at: ${resolvedDbPath}`);
  }

  const defaultOutputPath = path.join(
    path.dirname(resolvedDbPath),
    'backups',
    `cleaning-backup-${formatBackupTimestamp()}.db`
  );
  const rawOutputPath =
    outputPath !== undefined && outputPath !== null && String(outputPath).trim() !== ''
      ? String(outputPath).trim()
      : defaultOutputPath;

  if (rawOutputPath.includes('\0')) {
    throw new Error('Backup output path contains invalid NUL characters.');
  }

  const resolvedOutputPath = resolvePathFromRoot(rawOutputPath);
  if (resolvedOutputPath === resolvedDbPath) {
    throw new Error('Backup output path must differ from the source database path.');
  }

  if (fs.existsSync(resolvedOutputPath)) {
    throw new Error(`Backup target already exists: ${resolvedOutputPath}`);
  }

  fs.mkdirSync(path.dirname(resolvedOutputPath), { recursive: true });

  const sourceDb = new DatabaseSync(resolvedDbPath);
  try {
    sourceDb.exec('PRAGMA busy_timeout = 5000;');
    sourceDb.prepare('VACUUM INTO ?').run(resolvedOutputPath);
  } catch (err) {
    try {
      if (fs.existsSync(resolvedOutputPath)) {
        fs.unlinkSync(resolvedOutputPath);
      }
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  } finally {
    try {
      sourceDb.close();
    } catch {
      // Ignore close error
    }
  }

  const backupDb = new DatabaseSync(resolvedOutputPath, { readOnly: true });
  let integrityRows;
  try {
    integrityRows = backupDb.prepare('PRAGMA integrity_check').all();
  } finally {
    try {
      backupDb.close();
    } catch {
      // Ignore close error
    }
  }

  const isIntegrityOk =
    Array.isArray(integrityRows) &&
    integrityRows.length === 1 &&
    String(integrityRows[0]?.integrity_check || '').toLowerCase() === 'ok';

  if (!isIntegrityOk) {
    try {
      if (fs.existsSync(resolvedOutputPath)) {
        fs.unlinkSync(resolvedOutputPath);
      }
    } catch {
      // Ignore cleanup failure
    }
    const details = Array.isArray(integrityRows)
      ? integrityRows.map((r) => r.integrity_check).join('; ')
      : 'unknown integrity failure';
    throw new Error(`SQLite backup failed PRAGMA integrity_check: ${details}`);
  }

  const stats = fs.statSync(resolvedOutputPath);
  return {
    dbPath: resolvedDbPath,
    outputPath: resolvedOutputPath,
    sizeBytes: stats.size,
    integrity: 'ok',
    createdAt: new Date().toISOString()
  };
}

function parseCliArgs(argv) {
  let dbPath;
  let outputPath;
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[i + 1];
      i += 1;
    } else if ((arg === '--out' || arg === '--output') && argv[i + 1]) {
      outputPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--db=')) {
      dbPath = arg.slice('--db='.length);
    } else if (arg.startsWith('--out=')) {
      outputPath = arg.slice('--out='.length);
    } else if (arg.startsWith('--output=')) {
      outputPath = arg.slice('--output='.length);
    } else if (!arg.startsWith('--')) {
      positional.push(arg);
    }
  }

  if (positional.length === 1 && !outputPath) {
    outputPath = positional[0];
  } else if (positional.length >= 2) {
    if (!dbPath) dbPath = positional[0];
    if (!outputPath) outputPath = positional[1];
  }

  return { dbPath, outputPath };
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  try {
    const { dbPath, outputPath } = parseCliArgs(process.argv.slice(2));
    const result = createOnlineBackup({ dbPath, outputPath });
    console.log(
      `Online SQLite backup created and verified (integrity=${result.integrity}, ${result.sizeBytes} bytes): ${result.outputPath}`
    );
  } catch (err) {
    console.error(`[backup:db] Failed: ${err.message}`);
    process.exit(1);
  }
}
