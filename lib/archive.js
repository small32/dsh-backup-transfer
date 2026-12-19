/**
 * The ZIP backup archive: what goes into it and how a restore takes it out of
 * the archive and onto disk.
 *
 * Layout of one archive (`<backupName>_<machineName>_<timestamp>.zip`):
 *
 *   backup-info.json   archive metadata (format, counts, machine, profile)
 *   manifest.json      the native `dsh-profile-backup` document (configuration
 *                      only), kept for interoperability
 *   profile/…          raw profile configuration: the root config files,
 *                      plugin-data/, .plugin-manager/, .dsh-market/ (minus the
 *                      remembered WebDAV password), plus local-plugin sources
 *   plugins/<name>/…   every third-party plugin package directory from the
 *                      profile's package.json dependencies, symlinks resolved
 *
 * Plugin *dependencies* (zod, undici, native binaries, …) are deliberately
 * not archived; a full restore of a machine with registry access reinstalls
 * them through pnpm from the manifest, the way package managers do.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createProfileBackup } from './backup.js';
import { assertSafeEntryName, createZip, readZip, DEFAULT_ZIP_MAX_BYTES } from './zip.js';

export const ARCHIVE_FORMAT = 'dsh-webdav-archive';
export const ARCHIVE_VERSION = 2;

/** Profile subdirectories copied into `profile/`. */
const PROFILE_DIRS = ['plugin-data', '.plugin-manager', '.dsh-market'];
/** Where local-package sources are embedded so links survive a profile move. */
const LOCAL_PLUGINS_DIR = 'local-plugins';
/** File names that carry credentials and are never archived or restored. */
const SECRET_FILE_NAMES = new Set(['webdav.json']);
/** Old configuration backups the profile accumulates (cordis.patch.yml.bak-*). */
const SKIP_FILE_RE = /(?:\.bak(?:-|\d|\.|$)|(?:\.log|\.ndjson|\.journal))$/i;
/** Directories never descended into while walking. */
const SKIP_DIRS = new Set(['node_modules', '.git', 'cache', 'logs']);
/** Per-file size cap while walking; larger files are skipped and reported. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 0xfffe;

function walkDirectory(dir, prefix, push, skipped) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    skipped.push({ path: prefix.replace(/\/$/, ''), size: 0, reason: `unreadable: ${error instanceof Error ? error.message : String(error)}` });
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkDirectory(path, `${prefix}${entry.name}/`, push, skipped);
      continue;
    }
    if (!entry.isFile()) continue; // symlinks and other special files are skipped
    if (SKIP_FILE_RE.test(entry.name)) continue;
    if (SECRET_FILE_NAMES.has(entry.name)) continue;
    let stats;
    try {
      stats = lstatSync(path);
    } catch {
      skipped.push({ path: `${prefix}${entry.name}`, size: 0, reason: 'unreadable' });
      continue;
    }
    if (!stats.isFile()) continue;
    if (stats.size > MAX_FILE_BYTES) {
      skipped.push({ path: `${prefix}${entry.name}`, size: stats.size, reason: 'too-large' });
      continue;
    }
    try {
      push(`${prefix}${entry.name}`, readFileSync(path), stats.mtime);
    } catch (error) {
      skipped.push({ path: `${prefix}${entry.name}`, size: stats.size, reason: `unreadable: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
}

function isSymlinkPath(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Resolve a symlinked plugin root; fall back to the link path itself. */
function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Classify a plugin link: a broken link is safe to replace, a live outside link is left alone. */
function symlinkState(path, root) {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return { symlink: false, broken: false, escaping: false };
  }
  if (!stats.isSymbolicLink()) return { symlink: false, broken: false, escaping: false };
  try {
    return { symlink: true, broken: false, escaping: !isInside(root, realpathSync(path)) };
  } catch {
    return { symlink: true, broken: true, escaping: false };
  }
}

function isLocalDependencySpec(spec) {
  return typeof spec === 'string' && /^(?:link|file|workspace):/.test(spec);
}

function profileLocalLinkSpec(name) {
  return `link:./${LOCAL_PLUGINS_DIR}/${name.replace(/\\/g, '/')}`;
}

function stableLocalLinkSpec(name, spec) {
  return spec === profileLocalLinkSpec(name) ? spec : undefined;
}

function localReplacementsFromNames(names) {
  const replacements = {};
  for (const name of names) replacements[name] = profileLocalLinkSpec(name);
  return replacements;
}

function rewriteDependencySpecs(pkg, replacements, localOnly) {
  if (Object.keys(replacements).length === 0 || pkg === null
    || typeof pkg !== 'object' || Array.isArray(pkg)) return false;
  const dependencies = pkg.dependencies;
  if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) return false;
  let changed = false;
  for (const name of Object.keys(replacements)) {
    const spec = dependencies[name];
    if (typeof spec !== 'string') continue;
    if (localOnly && !isLocalDependencySpec(spec)) continue;
    dependencies[name] = replacements[name];
    changed = true;
  }
  return changed;
}

function jsonDependencySpecs(bytes) {
  try {
    const manifest = JSON.parse(bytes.toString('utf8'));
    const dependencies = manifest?.dependencies;
    return dependencies !== null && typeof dependencies === 'object' && !Array.isArray(dependencies)
      ? dependencies
      : {};
  } catch {
    return {};
  }
}

function lockSpecs(bytes) {
  const specs = {};
  let current = null;
  let indent = 0;
  for (const line of bytes.toString('utf8').split('\n')) {
    const key = /^(\s*)([^\s#][^:]*):\s*$/.exec(line);
    if (key !== null) {
      const level = key[1].length;
      if (current !== null && level <= indent) current = null;
      const name = yamlKeyName(key[2]);
      current = name;
      indent = level;
      specs[current] = {};
      continue;
    }
    if (current === null) continue;
    const specifier = /^\s*specifier:\s*(\S+)/.exec(line);
    if (specifier !== null) specs[current].specifier = specifier[1];
    const version = /^\s*version:\s*(\S+)/.exec(line);
    if (version !== null) specs[current].version = version[1];
  }
  return specs;
}

function yamlKeyName(key) {
  const value = key.trim();
  return value.length >= 2
    && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))
    ? value.slice(1, -1)
    : value;
}

function archivedPluginVersion(entries, plugin) {
  const entry = entries.get(`plugins/${plugin}/package.json`);
  if (entry === undefined) return undefined;
  try {
    const manifest = JSON.parse(entry.data.toString('utf8'));
    return manifest !== null && typeof manifest === 'object' && typeof manifest.version === 'string' && manifest.version !== ''
      ? manifest.version
      : undefined;
  } catch {
    return undefined;
  }
}

/** Materialized plugins no longer use their old absolute `link:` specifier. */
function rewriteRestoredPackageJson(bytes, replacements) {
  if (Object.keys(replacements).length === 0) return bytes;
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch {
    return bytes;
  }
  return rewriteDependencySpecs(manifest, replacements, true)
    ? Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
    : bytes;
}

/** Local packages archived here are profile-local relative links. */
function rewriteArchivedPackageJson(bytes, replacements) {
  if (Object.keys(replacements).length === 0) return bytes;
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch {
    return bytes;
  }
  return rewriteDependencySpecs(manifest, replacements, false)
    ? Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
    : bytes;
}

/** Keep pnpm from recreating the old link on the next install. */
function rewritePnpmLockSpecs(bytes, replacements) {
  const names = Object.keys(replacements);
  if (names.length === 0) return bytes;
  const lines = bytes.toString('utf8').split('\n');
  let current = null;
  let currentIndent = 0;
  let changed = false;
  for (let index = 0; index < lines.length; index += 1) {
    const key = /^(\s*)([^\s#][^:]*):\s*$/.exec(lines[index]);
    if (key !== null) {
      const indent = key[1].length;
      if (current !== null && indent <= currentIndent) current = null;
      const name = yamlKeyName(key[2]);
      if (Object.hasOwn(replacements, name)) {
        current = name;
        currentIndent = indent;
      }
      continue;
    }
    if (current === null) continue;
    const replacement = replacements[current];
    const version = typeof replacement === 'string' ? replacement : replacement.version;
    const specifierValue = typeof replacement === 'string' ? replacement : replacement.specifier;
    const specifier = /^(\s*)specifier:\s*(?:link:.*|\S+)$/.exec(lines[index]);
    if (specifier !== null && specifierValue !== undefined) {
      lines[index] = `${specifier[1]}specifier: ${specifierValue}`;
      changed = true;
      continue;
    }
    const lockVersion = /^(\s*)version:\s*(?:link:.*|\S+)$/.exec(lines[index]);
    if (lockVersion !== null && version !== undefined) {
      lines[index] = `${lockVersion[1]}version: ${version}`;
      changed = true;
    }
  }
  return changed ? Buffer.from(lines.join('\n')) : bytes;
}

/**
 * Build the backup archive for a profile.
 *
 * @param options.profile - `{ name, dir }` of the active profile.
 * @param options.settings - normalized plugin settings (uses `maxArchiveBytes`).
 * @param options.now - timestamp for generated entries.
 * @param options.plugins - optional array of plugin names to include (one or
 *   several); when omitted every third-party plugin is archived. Profile
 *   configuration is always included so a picked-plugin archive restores
 *   through the same path.
 * @returns `{ bytes, info }` — the ZIP bytes and the archive metadata.
 */
export function collectArchive({ profile, settings, now = new Date(), plugins = null }) {
  const profileDir = profile.dir;
  if (typeof profileDir !== 'string' || profileDir === '' || !isAbsolute(profileDir)) {
    throw new Error('no usable profile directory for the backup');
  }
  const selected = Array.isArray(plugins) ? new Set(plugins) : null;
  if (selected !== null && selected.size === 0) {
    throw new Error('no plugin selected for the backup / 没有选中要备份的插件');
  }
  let manifestJson;
  try {
    manifestJson = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
  } catch {
    manifestJson = null;
  }
  const dependencies = manifestJson !== null && manifestJson.dependencies !== null
    && typeof manifestJson.dependencies === 'object' && !Array.isArray(manifestJson.dependencies)
    ? manifestJson.dependencies
    : {};
  const profileRoot = resolve(profileDir);
  const localPluginSources = new Map();
  for (const name of Object.keys(dependencies)) {
    if (selected !== null && !selected.has(name)) continue;
    const dir = join(profileDir, 'node_modules', name);
    if (!existsSync(dir)) continue;
    const state = symlinkState(dir, profileRoot);
    if (!isLocalDependencySpec(dependencies[name]) && !state.escaping && !state.broken) continue;
    const real = isSymlinkPath(dir) ? safeRealpath(dir) : dir;
    if (existsSync(real)) localPluginSources.set(name, real);
  }
  const localReplacements = localReplacementsFromNames(localPluginSources.keys());
  // The interop manifest is best-effort: profile runtime data must not prevent
  // a raw archive from being produced. Cap truncation is recorded inside the
  // manifest document itself. A picked-plugin archive trims package.json
  // (dependencies + dsh.profile.bundles) to the picked plugins so the manifest,
  // profile/package.json, plugins/ and backup-info.json describe the same set.
  const manifest = createProfileBackup(profile.name, profileDir, {
    strict: false, plugins: selected === null ? null : [...selected],
  });
  for (const file of manifest.files) {
    if (file.path === 'package.json') rewriteDependencySpecs(file.json, localReplacements, false);
  }
  const manifestPackageJson = manifest.files.find(file => file.path === 'package.json')?.json ?? null;
  const entries = [];
  const skipped = [];
  let total = 0;
  const maxTotal = settings.maxArchiveBytes;
  const push = (name, data, mtime) => {
    if (entries.length >= MAX_ENTRIES) throw new Error('backup archive has too many entries');
    total += data.length;
    if (total > maxTotal) {
      throw new Error(`备份压缩包超过 maxArchiveBytes 上限（${maxTotal} 字节），请减小插件数量或调大该配置。 / the backup archive would exceed maxArchiveBytes (${maxTotal} bytes); remove plugins or raise the setting.`);
    }
    entries.push({ name: assertSafeEntryName(name), data, mtime });
  };

  push('manifest.json', Buffer.from(JSON.stringify(manifest)), now);

  // Copy every root-level file (including hidden files such as .npmrc and
  // .env), not just a fixed allowlist. Credentials and accumulated backups /
  // logs stay out. Sorting keeps archives reproducible.
  let rootNames;
  try {
    rootNames = readdirSync(profileDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.isSymbolicLink())
      .map(entry => entry.name)
      .sort();
  } catch (error) {
    throw new Error(`cannot read profile directory: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const name of rootNames) {
    if (SECRET_FILE_NAMES.has(name) || SKIP_FILE_RE.test(name)) continue;
    const path = join(profileDir, name);
    try {
      const stats = lstatSync(path);
      if (!stats.isFile()) continue;
      if (stats.size > MAX_FILE_BYTES) {
        skipped.push({ path: `profile/${name}`, size: stats.size, reason: 'too-large' });
        continue;
      }
      if (name === 'package.json') {
        const bytes = selected !== null && manifestPackageJson !== null
          ? Buffer.from(`${JSON.stringify(manifestPackageJson, null, 2)}\n`)
          : readFileSync(path);
        push('profile/package.json', rewriteArchivedPackageJson(bytes, localReplacements), stats.mtime);
        continue;
      }
      if (name === 'pnpm-lock.yaml') {
        push('profile/pnpm-lock.yaml', rewritePnpmLockSpecs(readFileSync(path), localReplacements), stats.mtime);
        continue;
      }
      push(`profile/${name}`, readFileSync(path), stats.mtime);
    } catch (error) {
      skipped.push({ path: `profile/${name}`, size: 0, reason: `unreadable: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  for (const dirName of PROFILE_DIRS) {
    const dir = join(profileDir, dirName);
    if (!existsSync(dir)) continue;
    walkDirectory(dir, `profile/${dirName}/`, push, skipped);
  }

  let pluginCount = 0;
  for (const name of Object.keys(dependencies)) {
    if (selected !== null && !selected.has(name)) continue; // picked-plugin backup
    const dir = join(profileDir, 'node_modules', name);
    if (!existsSync(dir)) {
      skipped.push({ path: `plugins/${name}`, size: 0, reason: 'not-installed' });
      continue;
    }
    pluginCount += 1;
    const real = localPluginSources.get(name) ?? (isSymlinkPath(dir) ? safeRealpath(dir) : dir);
    walkDirectory(real, `plugins/${name}/`, push, skipped);
    if (localPluginSources.has(name)) {
      walkDirectory(real, `profile/${LOCAL_PLUGINS_DIR}/${name}/`, push, skipped);
    }
  }

  const info = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    createdAt: now.toISOString(),
    profile: profile.name,
    machineName: settings.machineName,
    backupName: settings.backupName,
    pluginCount,
    ...(selected !== null ? { pickedPlugins: [...selected] } : {}),
    ...(localPluginSources.size > 0 ? { localPlugins: [...localPluginSources.keys()].sort() } : {}),
    fileCount: entries.length + 1,
    bytes: total,
    rawBytes: total,
    skipped,
  };
  // Two passes make `rawBytes` include backup-info.json itself even though its
  // own length depends on that number.
  let infoBuffer = Buffer.from(JSON.stringify(info));
  const finalRaw = total + infoBuffer.length;
  info.bytes = finalRaw;
  info.rawBytes = finalRaw;
  infoBuffer = Buffer.from(JSON.stringify(info));
  push('backup-info.json', infoBuffer, now);
  const zipBytes = createZip(entries, now);
  if (zipBytes.length > settings.maxArchiveBytes) {
    throw new Error(`备份压缩包超过 maxArchiveBytes 上限（${settings.maxArchiveBytes} 字节）：最终 ZIP 为 ${zipBytes.length} 字节。 / the final backup archive exceeds maxArchiveBytes (${settings.maxArchiveBytes} bytes): ${zipBytes.length} bytes.`);
  }
  info.zipBytes = zipBytes.length;
  return { bytes: zipBytes, info };
}

/** Read the `manifest.json` document out of an archive (interop helper). */
export function extractManifest(bytes, { maxBytes = DEFAULT_ZIP_MAX_BYTES } = {}) {
  const entries = readZip(bytes, { maxBytes });
  const entry = entries.get('manifest.json');
  if (entry === undefined) throw new Error('zip 备份里缺少 manifest.json，不是本插件生成的有效备份。 / the zip backup has no manifest.json — it is not a valid backup from this plugin.');
  try {
    return JSON.parse(entry.data.toString('utf8'));
  } catch {
    throw new Error('zip 备份里的 manifest.json 无法解析。 / the manifest.json inside the zip backup cannot be parsed.');
  }
}

/**
 * Restore: take the archive's entries and write them into the profile
 * directory. `scope: 'full'` (default) writes `profile/` and `plugins/`;
 * `scope: 'config'` writes only profile configuration files and explicitly
 * refuses `node_modules`, `.pnpm` and credential files. Every path is
 * validated before any file is written, so a late unsafe entry cannot leave a
 * partially restored profile. Locked files are collected into `errors`.
 *
 * @param options.plugins - optional array of plugin names to write back (only
 *   meaningful for `scope: 'full'`). When provided, just those plugins' files
 *   are written; omit it (or pass `null`) to write every plugin in the archive.
 *
 * Portable `link:./local-plugins/<name>` dependencies keep that relative link
 * and write the embedded source into the profile. Legacy absolute links are
 * skipped when a valid outside dev link exists; broken links or fresh target
 * profiles materialize the plugin and rewrite the dependency to its archived
 * version. Those plugins are listed in `relinkedPlugins`.
 * @returns `{ files, plugins, errors, skippedPlugins, relinkedPlugins, localPlugins, configLocalLinks, unrepairedLinks }`.
 */
export function extractForRestore(bytes, profileDir, {
  scope = 'full', maxBytes = DEFAULT_ZIP_MAX_BYTES, plugins = null,
} = {}) {
  if (scope !== 'full' && scope !== 'config') {
    throw new Error(`invalid restore scope: ${String(scope)}`);
  }
  if (typeof profileDir !== 'string' || profileDir === '' || !isAbsolute(profileDir)) {
    throw new Error('no usable profile directory for the restore');
  }
  const entries = readZip(bytes, { maxBytes });
  const infoEntry = entries.get('backup-info.json');
  if (infoEntry === undefined) {
    throw new Error('这个文件不是本插件生成的压缩包备份（缺少 backup-info.json）。 / this file is not a zip backup produced by this plugin (backup-info.json is missing).');
  }
  let info;
  try {
    info = JSON.parse(infoEntry.data.toString('utf8'));
  } catch {
    throw new Error('backup-info.json 无法解析，压缩包已损坏。 / backup-info.json cannot be parsed; the archive is corrupt.');
  }
  if (info === null || typeof info !== 'object' || info.format !== ARCHIVE_FORMAT) {
    throw new Error('不支持的备份压缩包格式。 / unsupported backup archive format.');
  }
  const version = info.version === undefined ? 1 : info.version;
  if (!Number.isInteger(version) || version < 1 || version > ARCHIVE_VERSION) {
    throw new Error(`不支持的备份压缩包版本 ${String(version)}。 / unsupported backup archive version ${String(version)}.`);
  }

  const root = resolve(profileDir);
  const report = { files: 0, plugins: [], errors: [], skippedPlugins: [], relinkedPlugins: [], localPlugins: [], configLocalLinks: [], unrepairedLinks: [] };
  const plans = [];
  const brokenSymlinks = new Set();
  const failedRemovals = new Set();
  const unrepairedLinks = new Set();
  const relinkedPlugins = new Set();
  const dependencyReplacements = {};
  const lockReplacements = {};
  const archivedPackageEntry = entries.get('profile/package.json');
  const archivedDependencies = archivedPackageEntry === undefined ? {} : jsonDependencySpecs(archivedPackageEntry.data);
  const currentPackagePath = join(root, 'package.json');
  const currentPackageEntry = existsSync(currentPackagePath) ? readFileSync(currentPackagePath) : null;
  const currentDependencies = currentPackageEntry === null ? {} : jsonDependencySpecs(currentPackageEntry);
  const currentLockPath = join(root, 'pnpm-lock.yaml');
  const currentLockSpecs = existsSync(currentLockPath) ? lockSpecs(readFileSync(currentLockPath)) : {};
  const pluginFilter = Array.isArray(plugins) ? new Set(plugins) : null;
  const localSourcesWritten = new Set();
  for (const [rawName, entry] of entries) {
    if (rawName.endsWith('/')) continue; // directory marker
    if (rawName === 'backup-info.json' || rawName === 'manifest.json') continue;
    const name = assertSafeEntryName(rawName);
    let target;
    let plugin;
    if (name.startsWith('profile/')) {
      const parts = name.slice('profile/'.length).split('/').filter(part => part !== '');
      if (parts.length === 0) continue;
      if (parts.some(part => part === 'node_modules' || part === '.pnpm')) {
        throw new Error(`压缩包路径不安全，已中止：${rawName} / unsafe archive path, aborted: ${rawName}`);
      }
      if (SECRET_FILE_NAMES.has(parts[parts.length - 1])) continue; // never restore a remembered password
      if (parts[0] === LOCAL_PLUGINS_DIR) {
        if (parts.length < 3) throw new Error(`unsafe local plugin archive path: ${rawName}`);
        const localSourcePlugin = parts[1].startsWith('@') && parts.length >= 4
          ? `${parts[1]}/${parts[2]}`
          : parts[1];
        if (scope === 'config') continue;
        if (pluginFilter !== null && !pluginFilter.has(localSourcePlugin)) continue;
        localSourcesWritten.add(localSourcePlugin);
      }
      target = join(root, ...parts);
    } else if (name.startsWith('plugins/')) {
      const parts = name.slice('plugins/'.length).split('/').filter(part => part !== '');
      if (parts.length < 2) throw new Error(`unsafe plugin archive path: ${rawName}`);
      let fileParts;
      if (parts[0].startsWith('@')) {
        if (parts.length < 3) throw new Error(`unsafe plugin archive path: ${rawName}`);
        plugin = `${parts[0]}/${parts[1]}`;
        fileParts = parts.slice(2);
      } else {
        plugin = parts[0];
        fileParts = parts.slice(1);
      }
      if (pluginFilter !== null && !pluginFilter.has(plugin)) continue; // plugin not selected for write-back
      const state = symlinkState(join(root, 'node_modules', plugin), root);
      if (scope === 'config') {
        // Configuration-only restores must not touch plugin files. Any local
        // link in the archive (the portable `link:./local-plugins/<name>` or a
        // legacy absolute `link:`) points at a source this scope never writes,
        // so keep the target's current spec instead of installing a dangling
        // path, and report that a full write-back is still needed.
        if (state.broken) unrepairedLinks.add(plugin);
        const archivedSpec = archivedDependencies[plugin];
        if (isLocalDependencySpec(archivedSpec)) {
          const currentSpec = currentDependencies[plugin];
          if (typeof currentSpec === 'string') {
            dependencyReplacements[plugin] = currentSpec;
            lockReplacements[plugin] = {
              specifier: currentLockSpecs[plugin]?.specifier ?? currentSpec,
              version: currentLockSpecs[plugin]?.version ?? currentSpec,
            };
          }
          if (!report.configLocalLinks.includes(plugin)) report.configLocalLinks.push(plugin);
          unrepairedLinks.add(plugin);
        }
        continue;
      }
      const archivedSpec = archivedDependencies[plugin];
      const portableSpec = stableLocalLinkSpec(plugin, archivedSpec);
      if (state.escaping && portableSpec === undefined) {
        if (!report.skippedPlugins.includes(plugin)) report.skippedPlugins.push(plugin);
        // The local dev link wins: do not let a backup from another machine
        // overwrite its recorded specifier with an unusable absolute path.
        if (typeof archivedSpec === 'string' && archivedSpec.startsWith('link:')) {
          const currentSpec = currentDependencies[plugin];
          if (typeof currentSpec === 'string' && currentSpec.startsWith('link:')) {
            dependencyReplacements[plugin] = currentSpec;
            lockReplacements[plugin] = {
              specifier: currentLockSpecs[plugin]?.specifier ?? currentSpec,
              version: currentLockSpecs[plugin]?.version ?? currentSpec,
            };
          }
        }
        continue;
      }
      if (state.broken || state.escaping) brokenSymlinks.add(plugin);
      if (portableSpec !== undefined) {
        dependencyReplacements[plugin] = portableSpec;
        lockReplacements[plugin] = { specifier: portableSpec, version: portableSpec };
        if (!report.localPlugins.includes(plugin)) report.localPlugins.push(plugin);
      } else if (typeof archivedSpec === 'string' && archivedSpec.startsWith('link:')) {
        const version = archivedPluginVersion(entries, plugin);
        if (version !== undefined) {
          dependencyReplacements[plugin] = version;
          lockReplacements[plugin] = { specifier: version, version };
          relinkedPlugins.add(plugin);
        }
      }
      if (fileParts.length === 0) throw new Error(`unsafe plugin archive path: ${rawName}`);
      target = join(root, 'node_modules', plugin, ...fileParts);
    } else {
      continue; // unknown top-level entries are ignored
    }
    assertSafeTarget(root, target, new Set([...brokenSymlinks].map((name) => join(root, 'node_modules', name))));
    plans.push({ name, target, entry, plugin });
    if (plugin !== undefined && !report.plugins.includes(plugin)) report.plugins.push(plugin);
  }

  if (plans.length === 0) {
    throw new Error('压缩包里没有任何可写回的 profile/ 或 plugins/ 内容。 / the archive contains no profile/ or plugins/ content to write back.');
  }
  // A full write-back filtered to some plugins skips both `plugins/<name>/` and
  // `profile/local-plugins/<name>/` for the rest, yet `profile/package.json` is
  // still written whole. Left alone that would install a `link:` pointing at a
  // source this run never wrote, silently breaking a working dev link, so an
  // unselected local package keeps the target's current spec and is reported.
  for (const name of Object.keys(archivedDependencies)) {
    if (!isLocalDependencySpec(archivedDependencies[name])) continue;
    if (localSourcesWritten.has(name) || dependencyReplacements[name] !== undefined) continue;
    const currentSpec = currentDependencies[name];
    if (typeof currentSpec === 'string') {
      dependencyReplacements[name] = currentSpec;
      lockReplacements[name] = {
        specifier: currentLockSpecs[name]?.specifier ?? currentSpec,
        version: currentLockSpecs[name]?.version ?? currentSpec,
      };
    }
    unrepairedLinks.add(name);
  }
  for (const plugin of brokenSymlinks) {
    const version = archivedPluginVersion(entries, plugin);
    if (version !== undefined && dependencyReplacements[plugin] === undefined) {
      dependencyReplacements[plugin] = version;
      lockReplacements[plugin] = { specifier: version, version };
      relinkedPlugins.add(plugin);
    }
    try {
      const linkPath = join(root, 'node_modules', plugin);
      const stillLink = lstatSync(linkPath, { throwIfNoEntry: false });
      if (stillLink !== undefined && stillLink.isSymbolicLink()) {
        try {
          unlinkSync(linkPath);
        } catch (error) {
          const afterUnlink = lstatSync(linkPath, { throwIfNoEntry: false });
          if (afterUnlink === undefined || !afterUnlink.isSymbolicLink()) throw error;
          // Windows junctions cannot always be unlinked; rmdir removes the
          // reparse point itself without following into its target.
          rmdirSync(linkPath);
        }
      }
    } catch (error) {
      failedRemovals.add(plugin);
      const currentSpec = currentDependencies[plugin];
      if (typeof currentSpec === 'string') {
        dependencyReplacements[plugin] = currentSpec;
        lockReplacements[plugin] = {
          specifier: currentLockSpecs[plugin]?.specifier ?? currentSpec,
          version: currentLockSpecs[plugin]?.version ?? currentSpec,
        };
      } else {
        delete dependencyReplacements[plugin];
        delete lockReplacements[plugin];
      }
      report.plugins = report.plugins.filter(name => name !== plugin);
      report.localPlugins = report.localPlugins.filter(name => name !== plugin);
      relinkedPlugins.delete(plugin);
      report.errors.push({ path: `node_modules/${plugin}`, error: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const plan of plans) {
    if (plan.plugin !== undefined && failedRemovals.has(plan.plugin)) continue;
    try {
      mkdirSync(dirname(plan.target), { recursive: true });
      let data = plan.entry.data;
      if (plan.name === 'profile/package.json') {
        if (Array.isArray(info.pickedPlugins)) data = mergePickedPackageJson(plan.target, data);
        data = rewriteRestoredPackageJson(data, dependencyReplacements);
      } else if (plan.name === 'profile/pnpm-lock.yaml') {
        data = rewritePnpmLockSpecs(data, lockReplacements);
      }
      writeFileSync(plan.target, data);
      report.files += 1;
    } catch (error) {
      report.errors.push({ path: plan.name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const plugin of relinkedPlugins) {
    if (report.plugins.includes(plugin)) report.relinkedPlugins.push(plugin);
  }
  report.unrepairedLinks = [...unrepairedLinks];
  return report;
}

/**
 * A picked-plugin archive's profile/package.json lists only the picked
 * plugins. Restoring it must not wipe the target profile's other dependencies:
 * merge the archive's picked dependencies (and their bundles) into the existing
 * package.json, keeping every other dependency/bundle already there. When the
 * target has no usable package.json the archive's trimmed one is written as is.
 */
function mergePickedPackageJson(targetPath, archiveBytes) {
  let archivePkg;
  try {
    archivePkg = JSON.parse(archiveBytes.toString('utf8'));
  } catch {
    return archiveBytes;
  }
  if (archivePkg === null || typeof archivePkg !== 'object' || Array.isArray(archivePkg)) return archiveBytes;
  let existing = null;
  try {
    existing = JSON.parse(readFileSync(targetPath, 'utf8'));
  } catch {
    existing = null;
  }
  if (existing === null || typeof existing !== 'object' || Array.isArray(existing)) return archiveBytes;
  const pickedDeps = archivePkg.dependencies !== null && typeof archivePkg.dependencies === 'object' && !Array.isArray(archivePkg.dependencies)
    ? archivePkg.dependencies : {};
  const existingDeps = existing.dependencies !== null && typeof existing.dependencies === 'object' && !Array.isArray(existing.dependencies)
    ? existing.dependencies : {};
  const next = { ...existing, dependencies: { ...existingDeps, ...pickedDeps } };
  const bundles = existing.dsh?.profile?.bundles;
  if (Array.isArray(bundles)) {
    const nextBundles = [...bundles];
    for (const name of Object.keys(pickedDeps)) {
      if (!nextBundles.includes(name)) nextBundles.push(name);
    }
    next.dsh = { ...existing.dsh, profile: { ...existing.dsh.profile, bundles: nextBundles } };
  }
  return Buffer.from(`${JSON.stringify(next, null, 2)}\n`);
}

/**
 * The plugin packages contained in an archive, for the restore/import plugin
 * picker: `[{ name, files, bytes, symlinked }]` sorted by name. `files` counts
 * the archived files of that plugin and `bytes` their total uncompressed size.
 * With `profileDir`, `symlinked` marks plugins whose installed directory is a
 * symlink escaping the profile (those are skipped on write-back).
 */
export function listArchivePlugins(bytes, { profileDir } = {}) {
  const entries = readZip(bytes);
  const map = new Map();
  for (const [rawName, entry] of entries) {
    if (rawName.endsWith('/')) continue;
    if (!rawName.startsWith('plugins/')) continue;
    const name = assertSafeEntryName(rawName);
    const parts = name.slice('plugins/'.length).split('/').filter(part => part !== '');
    if (parts.length === 0) continue;
    const plugin = parts[0].startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    const current = map.get(plugin) ?? { name: plugin, files: 0, bytes: 0, symlinked: false };
    current.files += 1;
    current.bytes += entry.data.length;
    map.set(plugin, current);
  }
  const result = [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (typeof profileDir === 'string' && profileDir !== '') {
    const root = resolve(profileDir);
    for (const plugin of result) {
      plugin.symlinked = symlinkState(join(root, 'node_modules', plugin.name), root).escaping;
    }
  }
  return result;
}

/**
 * The third-party plugins declared in a profile's `package.json`, for the
 * single-plugin backup picker: `[{ name, symlinked, files, bytes }]` sorted by
 * name. `symlinked` marks a plugin directory pointing outside the profile; its
 * real files are still backed up, while the restore mode follows the archived
 * dependency spec.
 */
export function listProfilePlugins(profileDir) {
  if (typeof profileDir !== 'string' || profileDir === '' || !isAbsolute(profileDir)) {
    throw new Error('no usable profile directory to list plugins');
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
  } catch {
    return [];
  }
  const dependencies = manifest !== null && manifest.dependencies !== null
    && typeof manifest.dependencies === 'object' && !Array.isArray(manifest.dependencies)
    ? manifest.dependencies
    : {};
  const root = resolve(profileDir);
  const result = [];
  for (const name of Object.keys(dependencies)) {
    const dir = join(profileDir, 'node_modules', name);
    if (!existsSync(dir)) continue;
    const real = isSymlinkPath(dir) ? safeRealpath(dir) : dir;
    let files = 0;
    let bytes = 0;
    const count = (_name, data) => { files += 1; bytes += data.length; };
    // Skip credentials/logs the same way collectArchive does.
    const collect = (path, prefix) => {
      let entries;
      try {
        entries = readdirSync(path, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          collect(join(path, entry.name), `${prefix}${entry.name}/`);
        } else if (entry.isFile() && !SKIP_FILE_RE.test(entry.name) && !SECRET_FILE_NAMES.has(entry.name)) {
          try {
            const stats = lstatSync(join(path, entry.name));
            if (stats.isFile() && stats.size <= MAX_FILE_BYTES) count(entry.name, readFileSync(join(path, entry.name)));
          } catch { /* unreadable files are counted as zero */ }
        }
      }
    };
    collect(real, `${name}/`);
    result.push({ name, symlinked: symlinkState(dir, root).escaping, files, bytes });
  }
  // Local/linked plugins first so the picker shows them at the very top;
  // within each group keep the stable alphabetical order.
  return result.sort((a, b) => {
    if (a.symlinked !== b.symlinked) return a.symlinked ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** Resolve a target without following a symlink that escapes the profile root. */
function assertSafeTarget(root, target, replaceable = new Set()) {
  const resolved = resolve(target);
  if (!isInside(root, resolved)) {
    throw new Error(`压缩包路径不安全，已中止：${target} / unsafe archive path, aborted: ${target}`);
  }
  const relativePath = relative(root, resolved);
  if (relativePath === '' || isAbsolute(relativePath)) {
    throw new Error(`压缩包路径不安全，已中止：${target} / unsafe archive path, aborted: ${target}`);
  }
  const parts = relativePath.split(sep).filter(part => part !== '');
  let cursor = root;
  for (const part of parts.slice(0, -1)) {
    cursor = join(cursor, part);
    let stats;
    try {
      stats = lstatSync(cursor);
    } catch (error) {
      if (!existsSync(cursor)) break; // will be created by mkdirSync
      throw error;
    }
    if (stats.isSymbolicLink()) {
      let real;
      try {
        real = realpathSync(cursor);
      } catch (error) {
        if (replaceable.has(cursor)) continue;
        throw error;
      }
      if (!isInside(root, real)) {
        if (replaceable.has(cursor)) continue;
        throw new Error(`unsafe symlink in archive target: ${cursor}`);
      }
      cursor = real;
    }
  }
  const final = join(cursor, parts[parts.length - 1]);
  try {
    const stats = lstatSync(final);
    if (stats.isSymbolicLink()) {
      const real = realpathSync(final);
      if (!isInside(root, real) && !replaceable.has(final)) throw new Error(`unsafe symlink in archive target: ${final}`);
    }
  } catch (error) {
    if (existsSync(final)) throw error;
  }
  if (!isInside(root, resolve(final))) throw new Error(`unsafe archive target: ${final}`);
}

function isInside(root, target) {
  return target === root || target.startsWith(root + sep) || target.startsWith(root + '/');
}
