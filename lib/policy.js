/**
 * URL, hostname and address policy for the WebDAV backup plugin, plus the
 * backup file naming (timestamp + machine name) and settings validation.
 *
 * The plugin dials http:// and https:// targets that dshmarket's own client
 * would refuse (LAN/NAS included); this module decides which targets it may
 * dial instead. The caller re-runs the whole policy on every redirect hop.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { hostname } from 'node:os';

const INVALID_NAME_PART = /[\/\\:*?"<>|\u0000-\u001f\u007f]/;
const MAX_NAME_PART = 64;

/** Host name used when `config.machineName` is not set; falls back to `unknown` when the OS name is not file-safe. */
export function defaultMachineName() {
  const raw = hostname().trim();
  return raw !== '' && raw.length <= MAX_NAME_PART && !INVALID_NAME_PART.test(raw) && !/[. ]$/.test(raw)
    ? raw
    : 'unknown';
}

export const DEFAULT_SETTINGS = Object.freeze({
  allowHttp: true,
  allowPrivateNetwork: true,
  allowLinkLocal: false,
  allowedHosts: [],
  timeoutMs: 30_000,
  backupName: 'DSH',
  machineName: defaultMachineName(),
  maxArchiveBytes: 512 * 1024 * 1024,
});

const MAX_TIMEOUT_MS = 10 * 60_000;
const MIN_ARCHIVE_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;

/** The error the route serializes with `code` / `address` fields. */
export class WebdavUrlError extends Error {
  constructor(code, message, address) {
    super(message);
    this.name = 'WebdavUrlError';
    this.code = code;
    if (address !== undefined) this.address = address;
  }
}

/** Validate the plugin row's `config` and fill defaults. Throws on wrong types. */
export function normalizeSettings(raw) {
  const value = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const flag = (key, fallback) => {
    const candidate = value[key];
    if (candidate === undefined) return fallback;
    if (typeof candidate !== 'boolean') {
      throw new TypeError(`dsh-backup-transfer: config.${key} must be a boolean`);
    }
    return candidate;
  };
  const allowedHosts = value.allowedHosts === undefined ? [] : value.allowedHosts;
  if (!Array.isArray(allowedHosts)
    || allowedHosts.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new TypeError('dsh-backup-transfer: config.allowedHosts must be an array of non-empty host names or IP addresses');
  }
  const timeoutMs = value.timeoutMs === undefined ? DEFAULT_SETTINGS.timeoutMs : value.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`dsh-backup-transfer: config.timeoutMs must be an integer between 1000 and ${MAX_TIMEOUT_MS}`);
  }
  const maxArchiveBytes = value.maxArchiveBytes === undefined ? DEFAULT_SETTINGS.maxArchiveBytes : value.maxArchiveBytes;
  if (!Number.isInteger(maxArchiveBytes) || maxArchiveBytes < MIN_ARCHIVE_BYTES || maxArchiveBytes > MAX_ARCHIVE_BYTES) {
    throw new TypeError(`dsh-backup-transfer: config.maxArchiveBytes must be an integer between ${MIN_ARCHIVE_BYTES} and ${MAX_ARCHIVE_BYTES}`);
  }
  const namePart = (key, fallback) => {
    const candidate = value[key];
    if (candidate === undefined) return fallback;
    if (typeof candidate !== 'string') {
      throw new TypeError(`dsh-backup-transfer: config.${key} must be a string`);
    }
    const trimmed = candidate.trim();
    if (trimmed === '' || trimmed.length > MAX_NAME_PART || trimmed === '.' || trimmed === '..'
      || INVALID_NAME_PART.test(trimmed) || /[. ]$/.test(trimmed)) {
      throw new TypeError(`dsh-backup-transfer: config.${key} must be 1-${MAX_NAME_PART} characters and cannot contain path separators, control characters or : * ? " < > |`);
    }
    return trimmed;
  };
  return {
    allowHttp: flag('allowHttp', DEFAULT_SETTINGS.allowHttp),
    allowPrivateNetwork: flag('allowPrivateNetwork', DEFAULT_SETTINGS.allowPrivateNetwork),
    allowLinkLocal: flag('allowLinkLocal', DEFAULT_SETTINGS.allowLinkLocal),
    allowedHosts: allowedHosts.map(entry => entry.trim()),
    timeoutMs,
    backupName: namePart('backupName', DEFAULT_SETTINGS.backupName),
    machineName: namePart('machineName', defaultMachineName()),
    maxArchiveBytes,
  };
}

/**
 * Local-time timestamp in the `YYYYMMDDHH24MMSS` shape, e.g.
 * 2026-12-17 11:14:55 → `20261217111455`.
 */
export function formatBackupTimestamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * The backup folder for a URL the user typed. The whole URL **is** the folder:
 * it is normalized to end in `/` and the plugin writes its generated,
 * timestamped file inside it (a backup never needs a file URL, because the
 * file name is always auto-generated). The query string is kept because some
 * WebDAV endpoints carry an access token there; a hash fragment is dropped
 * because it is never sent to the server. Returns `null` for non-http(s) URLs.
 */
export function directoryUrlOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  let pathname = parsed.pathname;
  if (!pathname.endsWith('/')) pathname = `${pathname}/`;
  return `${parsed.origin}${pathname}${parsed.search}`;
}

/** Whether two URLs name files (or a directory) inside the same WebDAV directory (query included). */
export function sameDirectory(a, b) {
  const left = directoryUrlOf(a);
  return left !== null && left === directoryUrlOf(b);
}

/**
 * The directory that contains the backup file `url` names, or `null` when the
 * URL does not name a backup file. Only a last path segment ending in `.zip`
 * (case-insensitive) counts as a file, so a dotted directory name such as
 * `/dav/backup.v1` stays a directory and is never demoted to its parent.
 * Lets a password remembered for a directory match a backup file URL such as
 * `.../DSH/DSH_14Air_20261217120000.zip`. Query strings are kept.
 */
export function containingDirectoryUrlOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const pathname = parsed.pathname;
  if (pathname.endsWith('/')) return null;
  const cut = pathname.lastIndexOf('/');
  const lastSegment = pathname.slice(cut + 1);
  if (lastSegment === '' || !/\.zip$/i.test(lastSegment)) return null;
  const parentPath = cut <= 0 ? '/' : pathname.slice(0, cut + 1);
  return `${parsed.origin}${parentPath}${parsed.search}`;
}

/**
 * Whether `target` is a backup file directly inside `directory`: same http(s)
 * origin, a `.zip` file (any case), and no nested path. Used by the delete
 * action so it can never remove an arbitrary resource on the WebDAV server.
 * The query string is not compared: some providers omit it from PROPFIND hrefs
 * while requiring it on the request itself.
 */
export function isBackupFileInDirectory(target, directory) {
  let file;
  let dir;
  try {
    file = new URL(target);
    dir = new URL(directory);
  } catch {
    return false;
  }
  if (file.protocol !== 'http:' && file.protocol !== 'https:') return false;
  if (dir.protocol !== 'http:' && dir.protocol !== 'https:') return false;
  if (file.origin !== dir.origin) return false;
  const dirPath = dir.pathname.endsWith('/') ? dir.pathname : `${dir.pathname}/`;
  if (!file.pathname.startsWith(dirPath)) return false;
  const rest = file.pathname.slice(dirPath.length);
  return rest !== '' && !rest.includes('/') && /\.zip$/i.test(rest);
}

/**
 * The generated backup file name: `<backupName>_<machineName>_<timestamp>.zip`.
 * Used for both the WebDAV upload and the local ZIP export.
 */
export function backupFileName(settings, now = new Date()) {
  return `${settings.backupName}_${settings.machineName}_${formatBackupTimestamp(now)}.zip`;
}

/**
 * Name and URL of the file a backup run writes **inside the folder `url`
 * names**: `<backupName>_<machineName>_<timestamp>.zip`. The folder is created
 * automatically (MKCOL) if it does not exist yet.
 * @returns `{ fileName, directoryUrl, url }`; throws when the URL is not http(s).
 */
export function buildBackupFile(url, settings, now = new Date()) {
  const directoryUrl = directoryUrlOf(url);
  if (directoryUrl === null) throw new Error('invalid WebDAV URL');
  const fileName = backupFileName(settings, now);
  const fileUrl = new URL(encodeURIComponent(fileName), directoryUrl);
  // A relative URL resolution replaces the base query; carry the folder's
  // query string over to the generated file URL explicitly.
  fileUrl.search = new URL(directoryUrl).search;
  return { fileName, directoryUrl, url: fileUrl.href };
}

/** `[::1]` → `::1`; other hostnames are returned unchanged. */
export function bareHostname(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * Classify an IPv4 literal as `public`, `private`, `link-local`, `reserved`
 * or `invalid`. `private` covers loopback, RFC1918, CGNAT and nothing else;
 * `reserved` includes benchmarking (198.18/15, used by fake-ip proxies),
 * documentation, multicast and broadcast ranges.
 */
export function classifyIpv4(ip) {
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    return 'invalid';
  }
  const [a, b, c] = octets;
  if (a === 0) return 'reserved';
  if (a === 10) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private';
  if (a === 127) return 'private';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'reserved';
  if (a === 192 && b === 88 && c === 99) return 'reserved';
  if (a === 198 && (b === 18 || b === 19)) return 'reserved';
  if (a === 198 && b === 51 && c === 100) return 'reserved';
  if (a === 203 && b === 0 && c === 113) return 'reserved';
  if (a >= 224) return 'reserved';
  return 'public';
}

/** Expand an IPv6 literal (optionally with `%zone` and an IPv4 tail) to eight 16-bit groups. */
function ipv6Groups(input) {
  let text = input.toLowerCase();
  const zoneAt = text.indexOf('%');
  if (zoneAt !== -1) text = text.slice(0, zoneAt);
  if (text.includes('.')) {
    const tailAt = text.lastIndexOf(':');
    const v4 = text.slice(tailAt + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    text = `${text.slice(0, tailAt + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const rest = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - head.length - rest.length;
    if (missing < 0) return null;
    groups = [...head, ...Array.from({ length: missing }, () => '0'), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const numbers = groups.map(group => Number.parseInt(group, 16));
  if (numbers.some(number => !Number.isInteger(number) || number < 0 || number > 0xffff)) return null;
  return numbers;
}

/**
 * Classify an IPv6 literal. IPv4-mapped addresses (`::ffff:a.b.c.d`) inherit
 * the IPv4 classification; ULA and loopback are `private`; fe80::/10 is
 * `link-local`; multicast and everything outside global unicast are `reserved`.
 */
export function classifyIpv6(ip) {
  const groups = ipv6Groups(ip);
  if (groups === null) return 'invalid';
  if (groups.every(group => group === 0)) return 'reserved';
  if (groups.slice(0, 7).every(group => group === 0) && groups[7] === 1) return 'private';
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    return classifyIpv4(`${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`);
  }
  if ((groups[0] & 0xffc0) === 0xfe80) return 'link-local';
  if ((groups[0] & 0xfe00) === 0xfc00) return 'private';
  if ((groups[0] & 0xff00) === 0xff00) return 'reserved';
  if ((groups[0] & 0xe000) === 0x2000) return 'public';
  return 'reserved';
}

/** Classify any IPv4/IPv6 literal; `invalid` when it is not an IP address. */
export function classifyAddress(address) {
  const bare = bareHostname(address);
  const family = isIP(bare.split('%')[0]);
  if (family === 4) return classifyIpv4(bare);
  if (family === 6) return classifyIpv6(bare);
  return 'invalid';
}

/** Whether `hostname` matches one of `patterns` (exact name/IP, or `*.example.com`). */
export function hostnameMatches(hostname, patterns) {
  const host = bareHostname(hostname).toLowerCase().replace(/\.$/, '');
  return patterns.some((pattern) => {
    let candidate = pattern.trim().toLowerCase();
    if (candidate.startsWith('[') && candidate.endsWith(']')) candidate = candidate.slice(1, -1);
    candidate = candidate.replace(/\.$/, '');
    if (candidate.startsWith('*.')) {
      const suffix = candidate.slice(1);
      return host.length > suffix.length && host.endsWith(suffix);
    }
    return host === candidate;
  });
}

/** Shape, scheme, credentials-in-URL and allowlist checks, then address policy. */
export function createPolicy() {
  const fail = (code, message, address) => new WebdavUrlError(code, message, address);

  function checkShape(url, settings) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw fail('webdav_bad_url', 'invalid WebDAV URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw fail('webdav_bad_url', 'invalid WebDAV URL');
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw fail('webdav_bad_url', 'invalid WebDAV URL');
    }
    if (parsed.protocol === 'http:' && !settings.allowHttp) {
      throw new Error('WebDAV requires an https:// URL');
    }
    if (settings.allowedHosts.length > 0 && !hostnameMatches(parsed.hostname, settings.allowedHosts)) {
      throw fail('webdav_bad_url', `WebDAV 主机 ${parsed.hostname} 不在本插件的 allowedHosts 白名单中。 / WebDAV host ${parsed.hostname} is not in this plugin's allowedHosts list.`);
    }
    return parsed;
  }

  function checkAddress(address, settings, hostname) {
    const kind = classifyAddress(address);
    if (kind === 'public') return;
    if (kind === 'private' && settings.allowPrivateNetwork) return;
    if (kind === 'link-local' && settings.allowLinkLocal) return;
    let hint;
    if (kind === 'private') {
      hint = '若这是你自己的内网 WebDAV，请把插件配置 allowPrivateNetwork 设为 true。 / For your own LAN WebDAV server, set the plugin option allowPrivateNetwork to true.';
    } else if (kind === 'link-local') {
      hint = '链路本地地址（包括云元数据 169.254.169.254）默认被拒绝；确需连接时把插件配置 allowLinkLocal 设为 true。 / Link-local addresses (including cloud metadata 169.254.169.254) are refused; set the plugin option allowLinkLocal to true only when you really need one.';
    } else {
      hint = '该地址属于保留网段（含 fake-ip 常用的 198.18.0.0/15），插件不会连接。 / This address is in a reserved range (including 198.18.0.0/15, used by fake-ip proxies); the plugin will not dial it.';
    }
    throw fail('webdav_private_resolution', `WebDAV 主机 ${hostname} 解析到地址 ${address}（${kind}），当前插件策略拒绝连接。${hint}`, address);
  }

  /**
   * Resolve the URL's host once and return every checked address to pin the
   * socket to. Every resolved address must pass; the client tries the returned
   * addresses in order (e.g. ::1 then 127.0.0.1 for `localhost`).
   */
  async function resolveTarget(url, settings) {
    const parsed = checkShape(url, settings);
    const hostname = bareHostname(parsed.hostname);
    const literalFamily = isIP(hostname.split('%')[0]);
    if (literalFamily === 4 || literalFamily === 6) {
      checkAddress(hostname, settings, parsed.hostname);
      return { parsed, addresses: [{ address: hostname, family: literalFamily }] };
    }
    const lowered = hostname.toLowerCase().replace(/\.$/, '');
    if (lowered === '' || lowered === 'metadata.google.internal') {
      throw fail('webdav_bad_url', 'invalid WebDAV URL');
    }
    let addresses;
    try {
      addresses = await lookup(hostname, { all: true, verbatim: true });
    } catch {
      addresses = [];
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw fail('webdav_unresolvable', `域名 ${hostname} 没有解析出任何地址，插件无法连接。请检查域名拼写和本机 DNS。 / ${hostname} did not resolve to any address. Check the hostname and the machine's DNS.`);
    }
    for (const entry of addresses) {
      if (entry.family !== 4 && entry.family !== 6) {
        throw fail('webdav_unresolvable', `域名 ${hostname} 的解析结果不可用 / the addresses ${hostname} resolved to are not usable`);
      }
      checkAddress(entry.address, settings, parsed.hostname);
    }
    return { parsed, addresses: addresses.map(entry => ({ address: entry.address, family: entry.family })) };
  }

  return { checkShape, resolveTarget };
}
