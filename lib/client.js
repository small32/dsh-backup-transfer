/**
 * The WebDAV backup client: optional Basic auth, MKCOL for missing parent
 * collections, a single PUT of the ZIP archive, a GET (following redirects
 * without leaking credentials across origins), and a PROPFIND listing of the
 * backup folder. Both http:// and https:// targets are supported; the address
 * policy comes from `lib/policy.js`.
 */
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { webdavParentCollections } from './backup.js';
import { WebdavUrlError, bareHostname, buildBackupFile, createPolicy, directoryUrlOf } from './policy.js';

const MAX_REDIRECTS = 5;
const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>'
  + '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>';

function describeUploadFailure(status) {
  if (status === 401) {
    return 'WebDAV 上传被拒绝（HTTP 401）：用户名或密码没填/填错，或服务端不接受 HTTP Basic 认证（例如只开启 Digest）。 / WebDAV upload rejected (HTTP 401): the username or password is missing or wrong, or the server does not accept HTTP Basic authentication.';
  }
  if (status === 403) {
    return 'WebDAV 上传被拒绝（HTTP 403）：账号可能没有该路径的写权限，或被服务器/代理策略拦截。请检查账号权限、目标路径和服务端设置。 / WebDAV upload rejected (HTTP 403): the account may lack write permission for that path, or a server/proxy policy blocked it.';
  }
  if (status === 404) {
    return 'WebDAV upload failed: HTTP 404 — the target folder does not exist and could not be created. Some providers refuse files at the root: use a path inside a folder, e.g. https://dav.example.com/dsh/ / 目标目录不存在且无法自动创建；部分服务商不允许在根目录放文件，请使用子目录路径（例如 http://192.168.1.10:5005/dsh/）';
  }
  return `WebDAV upload failed: HTTP ${status} — 服务器没有接受这次上传。 / the server did not accept the upload.`;
}

function describeDownloadFailure(status) {
  if (status === 401) {
    return 'WebDAV 下载被拒绝（HTTP 401）：用户名或密码没填/填错，或服务端不接受 HTTP Basic 认证（例如只开启 Digest）。 / WebDAV download rejected (HTTP 401): the username or password is missing or wrong, or the server does not accept HTTP Basic authentication.';
  }
  if (status === 403) {
    return 'WebDAV 下载被拒绝（HTTP 403）：账号可能没有读取该文件的权限，或被服务器/代理策略拦截。 / WebDAV download rejected (HTTP 403): the account may lack read permission for that file, or a server/proxy policy blocked it.';
  }
  if (status === 404) {
    return 'WebDAV download failed: HTTP 404 — no backup at that path yet. Upload one first, and check the URL points at the backup FILE (…/dsh/DSH_14Air_20261217111455.zip), not its folder / 该路径下还没有备份文件。请先执行一次上传，并确认地址指向备份文件本身（…/dsh/<备份名>_<机器名>_<时间戳>.zip）而不是目录';
  }
  return `WebDAV download failed: HTTP ${status} — 服务器没有返回备份内容。 / the server did not return the backup.`;
}

/** Turn raw socket/TLS failures into something a NAS user can act on. */
function describeNetworkFailure(error, timeoutMs) {
  const name = error !== null && typeof error === 'object' ? error.name : '';
  const code = error !== null && typeof error === 'object' ? error.code : undefined;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new Error(`WebDAV 连接超时（${timeoutMs} ms）：请确认服务器在线、端口和地址正确，并检查防火墙。 / WebDAV request timed out after ${timeoutMs} ms: check that the server is running, the port and URL are right, and the firewall allows the connection.`);
  }
  if (code === 'ECONNREFUSED') {
    return new Error('WebDAV 连接被拒绝：服务器可能没有在该端口运行，或端口写错了。 / WebDAV connection refused: nothing is listening on that host and port, or the port is wrong.');
  }
  if (code === 'ENOTFOUND') {
    return new Error('找不到 WebDAV 主机：请检查域名拼写和 DNS。 / WebDAV host not found: check the hostname and DNS.');
  }
  if (code === 'ECONNRESET') {
    return new Error('WebDAV 连接被重置：服务器或代理中断了连接。 / The WebDAV connection was reset by the server or a proxy.');
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return new Error('无法到达 WebDAV 主机：请检查本机网络、IP 地址和路由。 / The WebDAV host is unreachable: check the local network, IP address and route.');
  }
  if (code === 'EACCES') {
    return new Error('本机拒绝连接该 WebDAV 地址（权限或防火墙限制）。 / The local machine refused the connection (permission or firewall).');
  }
  if (['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(code)) {
    return new Error('WebDAV 服务器的 HTTPS 证书校验失败。 / The WebDAV server\'s HTTPS certificate failed verification.');
  }
  return error;
}

function describeDeleteFailure(status) {
  if (status === 401) {
    return 'WebDAV 删除被拒绝（HTTP 401）：用户名或密码没填/填错，或服务端不接受 HTTP Basic 认证。 / WebDAV delete rejected (HTTP 401): the username or password is missing or wrong, or the server does not accept HTTP Basic authentication.';
  }
  if (status === 403) {
    return 'WebDAV 删除被拒绝（HTTP 403）：账号没有删除该文件的权限，或服务端禁止删除。 / WebDAV delete rejected (HTTP 403): the account may lack permission to delete that file, or the server forbids deletion.';
  }
  if (status === 404) {
    return '这个备份文件已经不存在（HTTP 404），可能已被其他设备删除。 / The backup file no longer exists (HTTP 404); it may have been deleted elsewhere.';
  }
  if (status === 405 || status === 501) {
    return '这个 WebDAV 服务器不支持删除（DELETE）。 / This WebDAV server does not support deletion (DELETE).';
  }
  return `WebDAV 删除失败：HTTP ${status}。 / WebDAV delete failed: HTTP ${status}.`;
}

function describeListFailure(status) {
  if (status === 401) {
    return '读取 WebDAV 目录被拒绝（HTTP 401）：用户名或密码没填/填错，或服务端不接受 HTTP Basic 认证（例如只开启 Digest）。 / Listing the WebDAV directory was rejected (HTTP 401): the username or password is missing or wrong, or the server does not accept HTTP Basic authentication.';
  }
  if (status === 403) {
    return '读取 WebDAV 目录被拒绝（HTTP 403）：账号可能没有读取该目录的权限，或被服务器/代理策略拦截。 / Listing the WebDAV directory was rejected (HTTP 403): the account may lack read permission for that directory, or a server/proxy policy blocked it.';
  }
  if (status === 404) {
    return 'WebDAV 目录不存在（HTTP 404）：请检查上面填写的地址是否指向备份文件所在的目录。 / The WebDAV directory was not found (HTTP 404): check that the URL points at the folder holding the backup files.';
  }
  if (status === 405 || status === 501) {
    return '这个 WebDAV 服务器不支持列出目录（PROPFIND），无法在列表里选择备份。 / This WebDAV server does not support directory listings (PROPFIND), so the backup list cannot be loaded.';
  }
  return `读取 WebDAV 目录失败：HTTP ${status}。 / Listing the WebDAV directory failed: HTTP ${status}.`;
}

function decodeXml(text) {
  const named = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => named[name]);
}

function elementText(block, localName) {
  const pattern = new RegExp(`<((?:[A-Za-z0-9_.-]+:)?)${localName}\\b[^>]*>([\\s\\S]*?)<\\/\\1${localName}>`, 'i');
  const match = pattern.exec(block);
  return match === null ? null : decodeXml(match[2].trim());
}

/**
 * Parse a WebDAV `multistatus` body into the backup files directly inside
 * `directoryUrl`: non-collection resources whose name ends in `.zip` (any
 * letter case — the archives this plugin writes), same origin and same folder.
 * Legacy `.json` backups and unrelated files are not listed. Newest
 * modification time first, then file name descending (timestamped names sort
 * newest first).
 */
export function parseBackupList(xml, directoryUrl) {
  const directory = new URL(directoryUrl);
  const dirPath = directory.pathname.endsWith('/') ? directory.pathname : `${directory.pathname}/`;
  const byUrl = new Map();
  const responseRe = /<((?:[A-Za-z0-9_.-]+:)?)response\b[^>]*>([\s\S]*?)<\/\1response>/gi;
  let match;
  while ((match = responseRe.exec(xml)) !== null) {
    const block = match[2];
    const href = elementText(block, 'href');
    if (href === null || href === '') continue;
    const resourceType = elementText(block, 'resourcetype');
    if (resourceType !== null && /\bcollection\b/i.test(resourceType)) continue;
    let resolved;
    try {
      resolved = new URL(href, directory);
    } catch {
      continue;
    }
    if (resolved.origin !== directory.origin || !resolved.pathname.startsWith(dirPath)) continue;
    const rest = resolved.pathname.slice(dirPath.length);
    if (rest === '' || rest.includes('/')) continue;
    let name;
    try {
      name = decodeURIComponent(rest);
    } catch {
      name = rest;
    }
    if (!/\.zip$/i.test(name)) continue;
    const sizeText = elementText(block, 'getcontentlength');
    const size = sizeText !== null && /^\d+$/.test(sizeText) ? Number(sizeText) : null;
    const modifiedText = elementText(block, 'getlastmodified');
    const time = modifiedText === null ? NaN : Date.parse(modifiedText);
    byUrl.set(resolved.href, {
      name,
      url: resolved.href,
      size,
      lastModified: Number.isFinite(time) ? new Date(time).toISOString() : null,
    });
  }
  return [...byUrl.values()].sort((a, b) => {
    const left = a.lastModified === null ? -Infinity : Date.parse(a.lastModified);
    const right = b.lastModified === null ? -Infinity : Date.parse(b.lastModified);
    if (left !== right) return right - left;
    return b.name.localeCompare(a.name, undefined, { numeric: true });
  });
}

/**
 * @param deps.settings - normalized settings from `normalizeSettings`.
 */
export function createHttpWebdavClient({ settings }) {
  const policy = createPolicy();

  function attempt(options, transport, body, method) {
    return new Promise((resolveRequest, reject) => {
      const outgoing = transport.request(options, (response) => {
        const chunks = [];
        let size = 0;
        const maxBytes = method === 'GET'
          ? settings.maxArchiveBytes
          : method === 'PROPFIND' ? 1024 * 1024 : 64 * 1024;
        response.once('error', reject);
        const declared = Number(response.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          response.destroy(new Error('WebDAV response is too large'));
          return;
        }
        response.on('data', (chunk) => {
          const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += value.byteLength;
          if (size > maxBytes) {
            response.destroy(new Error('WebDAV response is too large'));
            return;
          }
          chunks.push(value);
        });
        response.once('end', () => resolveRequest({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks),
          ...(typeof response.headers.location === 'string' ? { location: response.headers.location } : {}),
        }));
      });
      outgoing.once('error', reject);
      outgoing.end(body);
    });
  }

  async function request(url, username, password, method, body, extraHeaders) {
    const { parsed, addresses } = await policy.resolveTarget(url, settings);
    const secure = parsed.protocol === 'https:';
    const headers = { host: parsed.host, ...(extraHeaders ?? {}) };
    if (body !== undefined) {
      if (headers['content-type'] === undefined) headers['content-type'] = 'application/zip';
      headers['content-length'] = String(Buffer.byteLength(body));
    }
    if (username !== '') {
      headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    }
    const originalHostname = bareHostname(parsed.hostname);
    const baseOptions = {
      protocol: parsed.protocol,
      port: parsed.port === '' ? (secure ? 443 : 80) : Number(parsed.port),
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      signal: AbortSignal.timeout(settings.timeoutMs),
    };
    if (secure) {
      baseOptions.servername = isIP(originalHostname.split('%')[0]) === 0 ? originalHostname : undefined;
    }
    const transport = secure ? https : http;
    // Connect to the addresses the policy just approved instead of resolving a
    // second time, so DNS rebinding cannot swap in a refused address. A host
    // name can map to several approved addresses (localhost → ::1, 127.0.0.1);
    // a connection-level refusal on one falls through to the next.
    let lastError;
    for (let index = 0; index < addresses.length; index += 1) {
      const entry = addresses[index];
      try {
        return await attempt({ ...baseOptions, hostname: entry.address, family: entry.family }, transport, body, method);
      } catch (error) {
        lastError = error;
        const retryable = error !== null && typeof error === 'object'
          && ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EACCES'].includes(error.code);
        if (!retryable || index === addresses.length - 1) throw describeNetworkFailure(error, settings.timeoutMs);
      }
    }
    throw lastError;
  }

  /**
   * Follow up to five redirects, re-running the whole target policy on every
   * hop. Credentials only travel to the same origin: a redirect is the server
   * choosing the next URL, and forwarding Basic auth there would hand the
   * password to a third party. Every method (MKCOL, PUT, PROPFIND, GET) uses
   * this path, and the final URL is returned so callers key their results to
   * the redirected resource rather than the pre-redirect one.
   */
  async function requestFollowingRedirects(url, username, password, method, body, extraHeaders) {
    policy.checkShape(url, settings);
    let currentUrl = url;
    let currentMethod = method;
    let currentBody = body;
    let currentHeaders = extraHeaders;
    let response = await request(currentUrl, username, password, currentMethod, currentBody, currentHeaders);
    for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
      if (response.status !== 301 && response.status !== 302 && response.status !== 303
        && response.status !== 307 && response.status !== 308) {
        break;
      }
      if (response.location === undefined) break;
      let next;
      try {
        next = new URL(response.location, currentUrl);
      } catch {
        throw new WebdavUrlError('webdav_bad_url', 'invalid WebDAV redirect URL');
      }
      const sameOrigin = next.origin === new URL(currentUrl).origin;
      currentUrl = next.toString();
      if (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders = currentHeaders === undefined ? undefined : { ...currentHeaders };
        if (currentHeaders !== undefined) {
          delete currentHeaders['content-type'];
          delete currentHeaders.depth;
        }
      }
      response = sameOrigin
        ? await request(currentUrl, username, password, currentMethod, currentBody, currentHeaders)
        : await request(currentUrl, '', '', currentMethod, currentBody, currentHeaders);
    }
    return { response, url: currentUrl };
  }

  /** Validate the user's URL and compute the timestamped file a backup writes. */
  function backupTarget(url, now = new Date(), targetSettings = settings) {
    policy.checkShape(url, settings);
    return buildBackupFile(url, targetSettings, now);
  }

  /** Upload raw bytes (the ZIP archive) to `url`, creating parent collections. */
  async function uploadBytes(url, username, password, body, contentType = 'application/zip') {
    policy.checkShape(url, settings);
    if (!Buffer.isBuffer(body)) throw new Error('upload body must be a Buffer');
    if (body.length > settings.maxArchiveBytes) {
      throw new Error(`备份压缩包超过 maxArchiveBytes 上限（${settings.maxArchiveBytes} 字节）。 / the backup archive exceeds maxArchiveBytes (${settings.maxArchiveBytes} bytes).`);
    }
    for (const collection of webdavParentCollections(url)) {
      try {
        await requestFollowingRedirects(collection, username, password, 'MKCOL');
      } catch {
        // Fall through: the PUT below reports the real problem, and some
        // servers reject MKCOL on existing collections while accepting PUT.
      }
    }
    const { response } = await requestFollowingRedirects(
      url, username, password, 'PUT', body, { 'content-type': contentType },
    );
    if (response.status < 200 || response.status >= 300) {
      throw new Error(describeUploadFailure(response.status));
    }
  }

  /** Download the raw bytes of a backup file; the caller decodes and validates. */
  async function downloadBytes(url, username, password) {
    const { response } = await requestFollowingRedirects(url, username, password, 'GET');
    if (response.status < 200 || response.status >= 300) {
      throw new Error(describeDownloadFailure(response.status));
    }
    return response.body;
  }

  /** List the `.zip` backup archives directly inside the folder that `url` names. */
  async function listBackups(url, username, password) {
    const directoryUrl = directoryUrlOf(url);
    if (directoryUrl === null) throw new WebdavUrlError('webdav_bad_url', 'invalid WebDAV URL');
    policy.checkShape(url, settings);
    const { response, url: finalUrl } = await requestFollowingRedirects(
      directoryUrl, username, password, 'PROPFIND', PROPFIND_BODY,
      { depth: '1', 'content-type': 'application/xml; charset=utf-8' },
    );
    if (response.status < 200 || response.status >= 300) {
      throw new Error(describeListFailure(response.status));
    }
    const effectiveDirectory = directoryUrlOf(finalUrl) ?? directoryUrl;
    return {
      directoryUrl: effectiveDirectory,
      files: parseBackupList(response.body.toString('utf8'), effectiveDirectory),
    };
  }

  /** Delete one backup file. The caller must first check it belongs to the listed folder. */
  async function deleteBackup(url, username, password) {
    policy.checkShape(url, settings);
    const { response } = await requestFollowingRedirects(url, username, password, 'DELETE');
    if (response.status < 200 || response.status >= 300) {
      throw new Error(describeDeleteFailure(response.status));
    }
  }

  return { uploadBytes, downloadBytes, listBackups, deleteBackup, backupTarget };
}
