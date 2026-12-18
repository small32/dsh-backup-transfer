/**
 * The profile configuration snapshot stored as `manifest.json` inside every
 * backup archive, plus the WebDAV parent-collection helper.
 *
 * The document mirrors dshmarket's `dsh-profile-backup` shape (configuration
 * files only, never installed packages, 2 MB cap) so archives stay
 * interoperable, but it is built entirely by this plugin — there is no runtime
 * dependency on dshmarket.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';

export const BACKUP_FORMAT = 'dsh-profile-backup';
export const MAX_BACKUP_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 256;
/**
 * Never part of the configuration snapshot. `plugin-data` is runtime data
 * (possibly large or binary), not profile configuration, and must not be able
 * to block the raw archive through the interop manifest's size caps.
 */
const SKIP_NAMES = new Set(['node_modules', 'local-plugins', '.dsh-market', '.git', 'pnpm-lock.yaml', 'plugin-data']);
const SKIP_DIRS = new Set(['cache']);

function profileFiles(root, dir = root, strict = true) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // .bak/.tmp markers are recovery wreckage, not configuration.
    if (SKIP_NAMES.has(entry.name) || /\.(?:bak|tmp)\b/i.test(entry.name)) continue;
    if (entry.isDirectory()) {
      // Hidden directories are plugin caches (.plugin-manager, .dsh-*);
      // hidden FILES stay — `.env` and `.npmrc` are real profile config.
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      files.push(...profileFiles(root, resolve(dir, entry.name), strict));
      continue;
    }
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    files.push(relative(root, resolve(dir, entry.name)).split(sep).join('/'));
    if (strict && files.length > MAX_FILES) {
      throw new Error(`这个 profile 的配置文件超过 ${MAX_FILES} 个，整份备份放不下。 / this profile has more than ${MAX_FILES} configuration files, which is too many for one whole-profile backup`);
    }
  }
  return files;
}

/**
 * Trim a profile package.json down to the picked plugins: `dependencies` keeps
 * only the picked names and `dsh.profile.bundles` drops the unpicked
 * dependencies while keeping every bundle that is not a profile dependency
 * (the built-in `@deepseek-ai/*` bundles). Used for picked-plugin archives so
 * the manifest, `profile/package.json`, `plugins/` and `backup-info.json` all
 * describe the same plugin set. Returns a deep copy.
 */
export function trimProfilePackageJson(pkg, picked) {
  const copy = JSON.parse(JSON.stringify(pkg));
  const deps = copy.dependencies;
  if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) return copy;
  const selected = picked instanceof Set ? picked : new Set(picked);
  const nextDeps = {};
  for (const name of Object.keys(deps)) {
    if (selected.has(name)) nextDeps[name] = deps[name];
  }
  copy.dependencies = nextDeps;
  const bundles = copy.dsh?.profile?.bundles;
  if (Array.isArray(bundles)) {
    copy.dsh.profile.bundles = bundles.filter(name => !(name in deps) || selected.has(name));
  }
  return copy;
}

/**
 * Build the native backup document for a profile: every configuration file
 * except dependencies, lock state, runtime data and market cache. With
 * `strict: false` the caps truncate the document instead of failing the whole
 * archive, so the interop helper can never block a raw profile backup.
 * `plugins` (an array of names) trims package.json to the picked plugins.
 */
export function createProfileBackup(profileName, profileDir, { strict = true, plugins = null } = {}) {
  const root = resolve(profileDir);
  if (!existsSync(resolve(root, 'package.json'))) {
    throw new Error('profile package.json is missing');
  }
  const paths = profileFiles(root, root, strict).sort();
  const files = [];
  let bytes = 0;
  const document = { format: BACKUP_FORMAT, version: 0.2, createdAt: new Date().toISOString(), profile: profileName, files };
  // package.json is the document's anchor; include it before any truncation.
  if (paths.includes('package.json')) {
    const content = readFileSync(resolve(root, 'package.json'), 'utf8');
    const pkg = JSON.parse(content);
    files.push({ path: 'package.json', json: Array.isArray(plugins) ? trimProfilePackageJson(pkg, plugins) : pkg });
  }
  for (const path of paths) {
    if (path === 'package.json') continue;
    if (strict && files.length > MAX_FILES) {
      throw new Error(`这个 profile 的配置文件超过 ${MAX_FILES} 个，整份备份放不下。 / this profile has more than ${MAX_FILES} configuration files, which is too many for one whole-profile backup`);
    }
    if (!strict && files.length >= MAX_FILES) {
      document.truncated = { maxFiles: MAX_FILES, maxBytes: MAX_BACKUP_BYTES, omittedFiles: paths.length - files.length };
      break;
    }
    const content = readFileSync(resolve(root, path), 'utf8');
    const entry = path === 'package.json'
      ? { path, json: JSON.parse(content) }
      : { path, lines: content.split(/\r?\n/) };
    const size = Buffer.byteLength(JSON.stringify(document.files.concat(entry)));
    if (size > MAX_BACKUP_BYTES) {
      if (strict) {
        throw new Error(`这个 profile 的配置超过 ${MAX_BACKUP_BYTES / (1024 * 1024)} MB，整份备份放不下。 / this profile's configuration is larger than ${MAX_BACKUP_BYTES / (1024 * 1024)} MB and cannot be backed up as a whole`);
      }
      document.truncated = { maxFiles: MAX_FILES, maxBytes: MAX_BACKUP_BYTES, omittedFiles: paths.length - files.length };
      break;
    }
    bytes = size;
    files.push(entry);
  }
  if (!files.some(file => file.path === 'package.json')) {
    throw new Error('profile package.json is missing');
  }
  if (!strict && document.truncated === undefined && files.length >= paths.length) {
    // Nothing was omitted; leave the document clean.
  }
  if (bytes > MAX_BACKUP_BYTES && strict) {
    throw new Error(`这个 profile 的配置超过 ${MAX_BACKUP_BYTES / (1024 * 1024)} MB，整份备份放不下。 / this profile's configuration is larger than ${MAX_BACKUP_BYTES / (1024 * 1024)} MB and cannot be backed up as a whole`);
  }
  return document;
}

/**
 * Every parent collection of `url`, shallowest first, each ending in `/`.
 * WebDAV servers do not create intermediate collections implicitly, so the
 * client MKCOLs these before the PUT. Returns `[]` for an invalid URL.
 */
export function webdavParentCollections(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const parts = parsed.pathname.split('/').filter(part => part !== '');
  parts.pop(); // the file itself
  const collections = [];
  let path = '';
  for (const part of parts) {
    path += `/${part}`;
    collections.push(`${parsed.origin}${path}/${parsed.search}`);
  }
  return collections;
}
