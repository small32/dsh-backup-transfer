/**
 * The plugin's own remembered-password storage: `~/.dsh/webdav-backup/webdav.json`.
 *
 * Standalone — it does not read or write dshmarket's secret file. The password
 * is stored in plain text (like dshmarket's own WebDAV secret), so the file
 * lives under the user's DSH home and is never archived into a backup.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

function dshHome() {
  const configured = process.env.DSH_HOME;
  return typeof configured === 'string' && configured.trim() !== ''
    ? configured.trim()
    : join(homedir(), '.dsh');
}

export function secretPath() {
  return join(dshHome(), 'webdav-backup', 'webdav.json');
}

/** `{ url, username, password }` or `null` when nothing is stored / unreadable. */
export function readWebdavSecret() {
  const path = secretPath();
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value === null || typeof value !== 'object') return null;
    const { url, username, password } = value;
    if (typeof url !== 'string' || typeof username !== 'string' || typeof password !== 'string') return null;
    return { url, username, password };
  } catch {
    return null;
  }
}

export function writeWebdavSecret({ url, username, password }) {
  const path = secretPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ url, username, password }), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(dirname(path), 0o700);
    chmodSync(path, 0o600);
  } catch {
    // Windows ignores POSIX modes; the write itself still succeeded.
  }
}

export function clearWebdavSecret() {
  const path = secretPath();
  if (existsSync(path)) rmSync(path, { force: true });
}
