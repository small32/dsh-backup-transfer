// Unit tests for dsh-backup-transfer: policy, ZIP codec, archive collect/restore,
// WebDAV client against a local mock server, and the route handler.
// DSH_HOME points at a temp dir so the remembered-password file is never real.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  WebdavUrlError, bareHostname, buildBackupFile, classifyAddress, classifyIpv4, classifyIpv6,
  createPolicy, defaultMachineName, directoryUrlOf, formatBackupTimestamp, hostnameMatches,
  normalizeSettings, containingDirectoryUrlOf, isBackupFileInDirectory, sameDirectory,
} from '../lib/policy.js';
import { createProfileBackup, webdavParentCollections } from '../lib/backup.js';
import { createHttpWebdavClient, parseBackupList } from '../lib/client.js';
import { collectArchive, extractForRestore, extractManifest, listArchivePlugins, listProfilePlugins } from '../lib/archive.js';
import { assertSafeEntryName, createZip, crc32, isZipBuffer, readZip } from '../lib/zip.js';
import * as secretStore from '../lib/secret.js';
import { createWebdavHandler } from '../lib/routes.js';
import { ROUTE_PATH, resolveProfile } from '../index.js';

const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-backup-transfer-test-'));
const fakeProfileDir = join(tmpRoot, 'profile');
mkdirSync(fakeProfileDir);
writeFileSync(join(fakeProfileDir, 'package.json'), JSON.stringify({
  name: 'dsh-profile-test',
  private: true,
  dependencies: { 'demo-plugin': '1.0.0' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'demo-plugin'] } },
}));
writeFileSync(join(fakeProfileDir, 'settings.txt'), 'hello\nworld\n');
// A fake third-party plugin package, a plugin-data file, and a .dsh-market
// folder holding a password file that must never be archived.
mkdirSync(join(fakeProfileDir, 'node_modules', 'demo-plugin'), { recursive: true });
writeFileSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'package.json'), JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }));
writeFileSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'index.js'), 'module.exports = 1;\n');
mkdirSync(join(fakeProfileDir, 'plugin-data'), { recursive: true });
writeFileSync(join(fakeProfileDir, 'plugin-data', 'state.json'), '{"seen":true}');
mkdirSync(join(fakeProfileDir, '.dsh-market'), { recursive: true });
writeFileSync(join(fakeProfileDir, '.dsh-market', 'catalog.json'), '{"cached":true}');
writeFileSync(join(fakeProfileDir, '.dsh-market', 'webdav.json'), JSON.stringify({ url: 'http://secret', username: 'u', password: 'p' }));

const previousDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = join(tmpRoot, 'home');

function startDavServer({ username, password, redirects = {}, statusOverrides = {}, propfindExtra = [] } = {}) {
  const state = { files: new Map(), collections: new Set(), modified: new Map(), requests: [] };
  const escapeXml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const encodePath = pathname => pathname.split('/').map(part => encodeURIComponent(part)).join('/');
  const propResponse = (href, { collection = false, size, modified } = {}) => `<D:response><D:href>${escapeXml(href)}</D:href><D:propstat><D:prop>`
    + (collection ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>')
    + (size === undefined ? '' : `<D:getcontentlength>${size}</D:getcontentlength>`)
    + (modified === undefined ? '' : `<D:getlastmodified>${modified}</D:getlastmodified>`)
    + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  const expected = username === undefined
    ? null
    : `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const target = new URL(req.url, 'http://placeholder');
      state.requests.push({
        method: req.method,
        path: target.pathname,
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        host: req.headers.host,
        body,
      });
      if (req.method === 'GET' && redirects[target.pathname] !== undefined) {
        res.writeHead(302, { location: redirects[target.pathname] });
        res.end();
        return;
      }
      if (statusOverrides[target.pathname] !== undefined) {
        res.writeHead(statusOverrides[target.pathname]);
        res.end('override');
        return;
      }
      if (expected !== null && req.headers.authorization !== expected) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' });
        res.end('unauthorized');
        return;
      }
      if (req.method === 'MKCOL') {
        if (state.collections.has(target.pathname)) {
          res.writeHead(405);
          res.end();
        } else {
          state.collections.add(target.pathname);
          res.writeHead(201);
          res.end();
        }
        return;
      }
      if (req.method === 'PUT') {
        state.files.set(target.pathname, body);
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        if (!state.files.has(target.pathname)) {
          res.writeHead(404);
          res.end('missing');
          return;
        }
        state.files.delete(target.pathname);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'PROPFIND') {
        const dirPath = target.pathname.endsWith('/') ? target.pathname : `${target.pathname}/`;
        const responses = [propResponse(encodePath(dirPath), { collection: true })];
        for (const [filePath, stored] of state.files) {
          if (!filePath.startsWith(dirPath)) continue;
          const rest = filePath.slice(dirPath.length);
          if (rest === '' || rest.includes('/')) continue;
          responses.push(propResponse(encodePath(filePath), {
            size: stored.length,
            modified: state.modified.get(filePath) ?? new Date().toUTCString(),
          }));
        }
        for (const collection of state.collections) {
          if (!collection.startsWith(dirPath) || collection === dirPath) continue;
          const rest = collection.slice(dirPath.length).replace(/\/$/, '');
          if (rest === '' || rest.includes('/')) continue;
          responses.push(propResponse(encodePath(`${dirPath}${rest}/`), { collection: true }));
        }
        for (const extra of propfindExtra) responses.push(extra);
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`);
        return;
      }
      if (req.method === 'GET') {
        const stored = state.files.get(target.pathname);
        if (stored === undefined) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': stored.length });
        res.end(stored);
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      state,
      port: server.address().port,
      close: () => new Promise(done => server.close(done)),
    }));
  });
}

function makeBackup() {
  return createProfileBackup('test', fakeProfileDir);
}

/** Rename all raw occurrences of a ZIP entry name; used to craft unsafe archives. */
function renameZipEntry(buf, from, to) {
  const out = Buffer.from(buf);
  const source = Buffer.from(from);
  const target = Buffer.from(to);
  let at = 0;
  while ((at = out.indexOf(source, at)) !== -1) {
    target.copy(out, at);
    at += target.length;
  }
  return out;
}

describe('policy', () => {
  test('defaults and validation', () => {
    assert.deepEqual(normalizeSettings(undefined), {
      allowHttp: true, allowPrivateNetwork: true, allowLinkLocal: false, allowedHosts: [], timeoutMs: 30_000,
      backupName: 'DSH', machineName: defaultMachineName(), maxArchiveBytes: 512 * 1024 * 1024,
    });
    assert.throws(() => normalizeSettings({ allowHttp: 'yes' }), /must be a boolean/);
    assert.throws(() => normalizeSettings({ allowedHosts: [''] }), /allowedHosts/);
    assert.throws(() => normalizeSettings({ timeoutMs: 10 }), /timeoutMs/);
    assert.throws(() => normalizeSettings({ maxArchiveBytes: 1024 }), /maxArchiveBytes/);
    assert.throws(() => normalizeSettings({ maxArchiveBytes: 'big' }), /maxArchiveBytes/);
    assert.equal(normalizeSettings({ maxArchiveBytes: 1024 * 1024 }).maxArchiveBytes, 1024 * 1024);
    assert.equal(normalizeSettings({ backupName: ' DSH ', machineName: ' 14Air ' }).machineName, '14Air');
    assert.equal(normalizeSettings({ backupName: ' DSH ', machineName: ' 14Air ' }).backupName, 'DSH');
    assert.throws(() => normalizeSettings({ machineName: 'a/b' }), /machineName/);
    assert.throws(() => normalizeSettings({ machineName: 'a:b' }), /machineName/);
    assert.throws(() => normalizeSettings({ backupName: '..' }), /backupName/);
    assert.throws(() => normalizeSettings({ backupName: '' }), /backupName/);
    assert.throws(() => normalizeSettings({ machineName: 42 }), /machineName/);
    assert.throws(() => normalizeSettings({ backupName: 'x'.repeat(65) }), /backupName/);
  });

  test('timestamped backup file names', () => {
    const localDate = new Date(2026, 11, 17, 11, 14, 55);
    assert.equal(formatBackupTimestamp(localDate), '20261217111455');
    assert.equal(formatBackupTimestamp(new Date(2026, 0, 2, 3, 4, 5)), '20260102030405');
    const settings = normalizeSettings({ backupName: 'DSH', machineName: '14Air' });
    // The typed URL is the folder; the generated file is written inside it.
    assert.deepEqual(buildBackupFile('http://nas.example/dav/dsh', settings, localDate), {
      fileName: 'DSH_14Air_20261217111455.zip',
      directoryUrl: 'http://nas.example/dav/dsh/',
      url: 'http://nas.example/dav/dsh/DSH_14Air_20261217111455.zip',
    });
    assert.equal(buildBackupFile('http://nas.example/dav/dsh/', settings, localDate).url,
      'http://nas.example/dav/dsh/DSH_14Air_20261217111455.zip');
    assert.equal(buildBackupFile('https://nas.example/dav/dsh', settings, localDate).url,
      'https://nas.example/dav/dsh/DSH_14Air_20261217111455.zip');
    const chinese = normalizeSettings({ backupName: 'DSH', machineName: '书房 NAS' });
    const built = buildBackupFile('http://nas.example/dav/dsh/', chinese, localDate);
    assert.equal(built.fileName, 'DSH_书房 NAS_20261217111455.zip');
    assert.equal(decodeURIComponent(new URL(built.url).pathname.split('/').pop()), built.fileName);
    // The whole URL is the folder, normalized to a trailing slash.
    assert.equal(directoryUrlOf('http://nas.example/dav/dsh'), 'http://nas.example/dav/dsh/');
    assert.equal(directoryUrlOf('http://nas.example/dav/dsh/'), 'http://nas.example/dav/dsh/');
    assert.equal(directoryUrlOf('http://nas.example/'), 'http://nas.example/');
    assert.equal(directoryUrlOf('ftp://nas.example/dav/dsh'), null);
    assert.equal(directoryUrlOf('not a url'), null);
    assert.equal(sameDirectory('http://nas.example/dav/dsh', 'http://nas.example/dav/dsh/'), true);
    assert.equal(sameDirectory('http://nas.example/dav/dsh', 'http://nas.example/other/'), false);
    // A backup file URL belongs to the directory that contains it; a plain
    // directory URL is never mistaken for a file.
    assert.equal(containingDirectoryUrlOf('http://nas.example/dav/dsh'), null);
    assert.equal(containingDirectoryUrlOf('http://nas.example/dav/dsh/'), null);
    assert.equal(containingDirectoryUrlOf('http://nas.example/dav/dsh/DSH_14Air_20261217120000.zip'), 'http://nas.example/dav/dsh/');
    assert.equal(containingDirectoryUrlOf('https://dav.example.com/share/DSH/DSH_Box_20261217120000.zip?token=secret'), 'https://dav.example.com/share/DSH/?token=secret');
    assert.equal(containingDirectoryUrlOf('http://nas.example/backup.zip'), 'http://nas.example/');
    assert.equal(containingDirectoryUrlOf('ftp://nas.example/dav/dsh/x.zip'), null);
    assert.equal(containingDirectoryUrlOf('not a url'), null);
    // Only real backup files (.zip) count as files; a dotted directory name
    // like `backup.v1` stays a directory and is never demoted to its parent.
    assert.equal(containingDirectoryUrlOf('http://nas.example/dav/backup.v1'), null);
    assert.equal(containingDirectoryUrlOf('http://nas.example/dav/backup.v1/'), null);
    assert.equal(containingDirectoryUrlOf('http://nas.example/dav/backup.v1/DSH_14Air_20261218000000.ZIP'), 'http://nas.example/dav/backup.v1/');
    assert.equal(sameDirectory('http://nas.example/dav/backup.v1', containingDirectoryUrlOf('http://nas.example/dav/backup.v1/DSH_14Air_20261218000000.zip')), true);
    assert.equal(sameDirectory('http://nas.example/dav', containingDirectoryUrlOf('http://nas.example/dav/backup.v1/DSH_14Air_20261218000000.zip')), false);
    assert.equal(sameDirectory('http://nas.example/dav/dsh', containingDirectoryUrlOf('http://nas.example/dav/dsh/DSH_14Air_20261217120000.zip')), true);
    assert.equal(sameDirectory('http://nas.example/dav/dsh', containingDirectoryUrlOf('http://nas.example/other/DSH_14Air_20261217120000.zip')), false);
    // A delete target must be a .zip directly inside the listed folder.
    assert.equal(isBackupFileInDirectory('http://nas.example/dav/dsh/DSH_14Air_20261218000000.zip', 'http://nas.example/dav/dsh'), true);
    assert.equal(isBackupFileInDirectory('http://nas.example/dav/dsh/DSH_14Air_20261218000000.ZIP', 'http://nas.example/dav/dsh/'), true);
    assert.equal(isBackupFileInDirectory('http://nas.example/dav/dsh/sub/DSH_14Air_20261218000000.zip', 'http://nas.example/dav/dsh/'), false, 'no nested paths');
    assert.equal(isBackupFileInDirectory('http://nas.example/dav/other/DSH_14Air_20261218000000.zip', 'http://nas.example/dav/dsh/'), false, 'no sibling folders');
    assert.equal(isBackupFileInDirectory('http://nas.example/dav/dsh/notes.json', 'http://nas.example/dav/dsh/'), false, 'only .zip');
    assert.equal(isBackupFileInDirectory('http://evil.example/dav/dsh/DSH_14Air_20261218000000.zip', 'http://nas.example/dav/dsh/'), false, 'same origin only');
    assert.equal(isBackupFileInDirectory('http://nas.example/dav/dsh/', 'http://nas.example/dav/dsh/'), false, 'not a file');
    assert.equal(isBackupFileInDirectory('ftp://nas.example/dav/dsh/a.zip', 'http://nas.example/dav/dsh/'), false);
    assert.equal(isBackupFileInDirectory('not a url', 'http://nas.example/dav/dsh/'), false);
  });

  test('query strings are preserved in backup folder and file URLs', () => {
    const settings = normalizeSettings({ backupName: 'DSH', machineName: 'Box' });
    const date = new Date(2026, 11, 17, 12, 0, 0);
    assert.equal(
      directoryUrlOf('https://dav.example.com/share/DSH?token=secret'),
      'https://dav.example.com/share/DSH/?token=secret',
    );
    const built = buildBackupFile('https://dav.example.com/share/DSH?token=secret', settings, date);
    assert.equal(built.url, 'https://dav.example.com/share/DSH/DSH_Box_20261217120000.zip?token=secret');
    assert.equal(sameDirectory(
      'https://dav.example.com/share/DSH?token=a',
      'https://dav.example.com/share/DSH?token=b',
    ), false);
    assert.deepEqual(
      webdavParentCollections('https://dav.example.com/share/DSH/DSH_Box_20261217120000.zip?token=secret'),
      ['https://dav.example.com/share/?token=secret', 'https://dav.example.com/share/DSH/?token=secret'],
    );
  });

  test('IPv4 classification', () => {
    const cases = {
      '10.1.2.3': 'private', '172.16.0.1': 'private', '172.31.255.255': 'private', '172.32.0.1': 'public',
      '192.168.1.5': 'private', '127.0.0.1': 'private', '100.64.0.1': 'private', '169.254.169.254': 'link-local',
      '8.8.8.8': 'public', '198.18.0.1': 'reserved', '198.19.255.254': 'reserved', '0.0.0.0': 'reserved',
      '224.0.0.1': 'reserved', '255.255.255.255': 'reserved', '192.0.2.1': 'reserved', '1.2.3.999': 'invalid',
    };
    for (const [ip, kind] of Object.entries(cases)) assert.equal(classifyIpv4(ip), kind, ip);
  });

  test('IPv6 classification', () => {
    const cases = {
      '::1': 'private', 'fc00::1': 'private', 'fd12:3456::1': 'private', 'fe80::1': 'link-local',
      '::ffff:192.168.1.1': 'private', '::ffff:8.8.8.8': 'public', '2001:4860:4860::8888': 'public',
      'ff02::1': 'reserved', '::': 'reserved', 'fe80::1%eth0': 'link-local', 'not-an-ip': 'invalid',
      '1:2:3': 'invalid', '1:2:3:4:5:6:7:8:9': 'invalid',
    };
    for (const [ip, kind] of Object.entries(cases)) assert.equal(classifyIpv6(ip), kind, ip);
    assert.equal(classifyAddress('[::1]'), 'private');
    assert.equal(bareHostname('[::1]'), '::1');
  });

  test('hostname allowlist', () => {
    assert.equal(hostnameMatches('dav.example.com', ['dav.example.com']), true);
    assert.equal(hostnameMatches('DAV.Example.COM.', ['dav.example.com']), true);
    assert.equal(hostnameMatches('a.example.com', ['*.example.com']), true);
    assert.equal(hostnameMatches('example.com', ['*.example.com']), false);
    assert.equal(hostnameMatches('[::1]', ['::1']), true);
    assert.equal(hostnameMatches('192.168.1.5', ['192.168.1.5']), true);
    assert.equal(hostnameMatches('192.168.1.6', ['192.168.1.5']), false);
  });

  test('URL shape and allowlist errors use WebdavUrlError codes', () => {
    const policy = createPolicy();
    const settings = normalizeSettings({});
    assert.throws(() => policy.checkShape('ftp://x/y', settings), error => error instanceof WebdavUrlError && error.code === 'webdav_bad_url');
    assert.throws(() => policy.checkShape('http://user:pass@x/y', settings), error => error.code === 'webdav_bad_url');
    assert.throws(() => policy.checkShape('not a url', settings), error => error.code === 'webdav_bad_url');
    assert.throws(() => policy.checkShape('http://x/y', normalizeSettings({ allowHttp: false })), /requires an https/);
    assert.throws(
      () => policy.checkShape('http://x/y', normalizeSettings({ allowedHosts: ['nas.lan'] })),
      error => error.code === 'webdav_bad_url',
    );
    assert.equal(policy.checkShape('http://x/y', normalizeSettings({ allowedHosts: ['x'] })).hostname, 'x');
  });

  test('webdavParentCollections lists every parent folder', () => {
    assert.deepEqual(webdavParentCollections('http://h/dav/dsh/file.zip'),
      ['http://h/dav/', 'http://h/dav/dsh/']);
    // A file at the server root needs no MKCOL: the root collection exists.
    assert.deepEqual(webdavParentCollections('http://h/file.zip'), []);
    assert.deepEqual(webdavParentCollections('not a url'), []);
  });
});

describe('profile backup document', () => {
  test('createProfileBackup carries configuration only', () => {
    const backup = makeBackup();
    assert.equal(backup.format, 'dsh-profile-backup');
    assert.equal(backup.version, 0.2);
    assert.equal(backup.profile, 'test');
    assert.ok(backup.files.some(file => file.path === 'package.json' && file.json.name === 'dsh-profile-test'));
    assert.ok(backup.files.some(file => file.path === 'settings.txt'));
    assert.ok(!backup.files.some(file => file.path.startsWith('node_modules/')));
    assert.ok(!backup.files.some(file => file.path.startsWith('.dsh-market/')));
    assert.ok(!backup.files.some(file => file.path === 'pnpm-lock.yaml'));
  });

  test('missing package.json is refused', () => {
    const empty = mkdtempSync(join(tmpRoot, 'empty-'));
    assert.throws(() => createProfileBackup('x', empty), /package.json/);
  });
});

describe('zip archive', () => {
  test('round-trips entries and verifies checksums', () => {
    const text = Buffer.from('hello world, hello world, hello world');
    const binary = Buffer.from([0, 1, 2, 255, 254, 253]);
    const zip = createZip([
      { name: 'dir/a.txt', data: text, mtime: new Date(2026, 11, 17, 11, 14, 55) },
      { name: 'dir/b.bin', data: binary },
      { name: 'empty.txt', data: Buffer.alloc(0) },
    ]);
    assert.equal(isZipBuffer(zip), true);
    assert.equal(isZipBuffer(Buffer.from('not a zip')), false);
    const entries = readZip(zip);
    assert.equal(entries.size, 3);
    assert.deepEqual(entries.get('dir/a.txt').data, text);
    assert.deepEqual(entries.get('dir/b.bin').data, binary);
    assert.deepEqual(entries.get('empty.txt').data, Buffer.alloc(0));
    const corrupted = Buffer.from(zip);
    const eocdAt = corrupted.length - 22;
    const centralOffset = corrupted.readUInt32LE(eocdAt + 16);
    corrupted[centralOffset + 16] ^= 0xff;
    assert.throws(() => readZip(corrupted), /checksum mismatch/);
    assert.throws(() => readZip(Buffer.from('nope')), /not a zip/);
  });

  test('crc32 matches the standard check value', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
    assert.equal(crc32(Buffer.alloc(0)), 0);
  });

  test('entry names are validated', () => {
    assert.equal(assertSafeEntryName('profile/cordis.yml'), 'profile/cordis.yml');
    assert.equal(assertSafeEntryName('plugins\\demo\\index.js'), 'plugins/demo/index.js');
    assert.throws(() => assertSafeEntryName('../evil.txt'), /unsafe|absolute/);
    assert.throws(() => assertSafeEntryName('profile/../../evil.txt'), /unsafe/);
    assert.throws(() => assertSafeEntryName('/etc/passwd'), /absolute/);
    assert.throws(() => assertSafeEntryName('C:\\windows\\x'), /drive letter/);
    assert.throws(() => assertSafeEntryName(''), /empty/);
    assert.throws(() => createZip([{ name: '../evil.txt', data: Buffer.from('x') }]), /unsafe|absolute/);
  });

  test('readZip bounds total uncompressed output', () => {
    const zip = createZip([{ name: 'big.bin', data: Buffer.alloc(8 * 1024 * 1024, 0x41) }]);
    assert.equal(readZip(zip).get('big.bin').data.length, 8 * 1024 * 1024);
    assert.throws(() => readZip(zip, { maxBytes: 1024 * 1024 }), /uncompressed size limit/);
  });
});

describe('backup archive (collect + restore)', () => {
  test('collects manifest, profile config and plugin packages; excludes secrets', () => {
    const settings = normalizeSettings({ backupName: 'DSH', machineName: '14Air' });
    const { bytes, info } = collectArchive({ profile: { name: 'test', dir: fakeProfileDir }, settings });
    assert.equal(isZipBuffer(bytes), true);
    assert.equal(info.format, 'dsh-webdav-archive');
    assert.equal(info.pluginCount, 1);
    assert.equal(info.machineName, '14Air');
    const entries = readZip(bytes);
    const manifest = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
    assert.equal(manifest.format, 'dsh-profile-backup');
    assert.ok(manifest.files.some(file => file.path === 'package.json'));
    assert.deepEqual(entries.get('profile/settings.txt').data.toString('utf8'), 'hello\nworld\n');
    assert.deepEqual(entries.get('profile/package.json').data.toString('utf8'),
      readFileSync(join(fakeProfileDir, 'package.json'), 'utf8'));
    assert.deepEqual(entries.get('profile/plugin-data/state.json').data.toString('utf8'), '{"seen":true}');
    assert.deepEqual(entries.get('profile/.dsh-market/catalog.json').data.toString('utf8'), '{"cached":true}');
    assert.equal(entries.has('profile/.dsh-market/webdav.json'), false);
    assert.deepEqual(entries.get('plugins/demo-plugin/index.js').data.toString('utf8'), 'module.exports = 1;\n');
    assert.equal(extractManifest(bytes).format, 'dsh-profile-backup');
  });

  test('full and config-only write-back restore files onto a profile directory', () => {
    const settings = normalizeSettings({ backupName: 'DSH', machineName: '14Air' });
    const { bytes } = collectArchive({ profile: { name: 'test', dir: fakeProfileDir }, settings });
    const targetDir = mkdtempSync(join(tmpRoot, 'restore-'));
    writeFileSync(join(targetDir, 'settings.txt'), 'changed-locally\n');
    const full = extractForRestore(bytes, targetDir);
    assert.ok(full.files > 0);
    assert.deepEqual(full.plugins, ['demo-plugin']);
    assert.deepEqual(full.errors, []);
    assert.equal(readFileSync(join(targetDir, 'settings.txt'), 'utf8'), 'hello\nworld\n');
    assert.equal(readFileSync(join(targetDir, 'node_modules', 'demo-plugin', 'index.js'), 'utf8'), 'module.exports = 1;\n');

    const configDir = mkdtempSync(join(tmpRoot, 'restore-config-'));
    writeFileSync(join(configDir, 'settings.txt'), 'changed-locally\n');
    const configOnly = extractForRestore(bytes, configDir, { scope: 'config' });
    assert.deepEqual(configOnly.plugins, []);
    assert.equal(readFileSync(join(configDir, 'settings.txt'), 'utf8'), 'hello\nworld\n');
    assert.equal(existsSync(join(configDir, 'node_modules', 'demo-plugin', 'index.js')), false);
  });

  test('lists the plugin packages inside an archive', () => {
    const dir = mkdtempSync(join(tmpRoot, 'list-plugins-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'listp', private: true, dependencies: { alpha: '1.0.0', beta: '1.0.0' } }));
    for (const plugin of ['alpha', 'beta']) {
      mkdirSync(join(dir, 'node_modules', plugin), { recursive: true });
      writeFileSync(join(dir, 'node_modules', plugin, 'index.js'), plugin);
    }
    const { bytes } = collectArchive({ profile: { name: 'listp', dir }, settings: normalizeSettings({}) });
    const plugins = listArchivePlugins(bytes);
    assert.deepEqual(plugins.map((plugin) => plugin.name), ['alpha', 'beta']);
    assert.ok(plugins.every((plugin) => plugin.files >= 1 && plugin.bytes > 0));
  });

  test('collectArchive can pack a picked subset of plugins (one or several)', () => {
    const dir = mkdtempSync(join(tmpRoot, 'picked-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'picked', private: true,
      dependencies: { alpha: '1.0.0', beta: '1.0.0', gamma: '1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'alpha', 'beta', 'gamma'] } },
    }));
    writeFileSync(join(dir, 'settings.txt'), 'hello\n');
    for (const plugin of ['alpha', 'beta', 'gamma']) {
      mkdirSync(join(dir, 'node_modules', plugin), { recursive: true });
      writeFileSync(join(dir, 'node_modules', plugin, 'index.js'), plugin);
    }
    const { bytes, info } = collectArchive({ profile: { name: 'picked', dir }, settings: normalizeSettings({}), plugins: ['alpha', 'gamma'] });
    assert.equal(info.pluginCount, 2);
    assert.deepEqual(info.pickedPlugins, ['alpha', 'gamma']);
    const entries = readZip(bytes);
    assert.equal(entries.has('plugins/alpha/index.js'), true);
    assert.equal(entries.has('plugins/gamma/index.js'), true);
    assert.equal(entries.has('plugins/beta/index.js'), false, 'unpicked plugin is left out');
    assert.ok(entries.has('profile/settings.txt'), 'profile configuration is still included');
    assert.ok(entries.has('profile/package.json'));
    assert.ok(entries.has('manifest.json'));
    assert.ok(entries.has('backup-info.json'));

    // The manifest, profile/package.json, plugins/ and backup-info all agree:
    // only the picked plugins are declared (built-in bundles are kept).
    const manifest = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
    const manifestPkg = manifest.files.find(file => file.path === 'package.json').json;
    assert.deepEqual(Object.keys(manifestPkg.dependencies), ['alpha', 'gamma']);
    assert.deepEqual(manifestPkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'alpha', 'gamma']);
    const profilePkg = JSON.parse(entries.get('profile/package.json').data.toString('utf8'));
    assert.deepEqual(Object.keys(profilePkg.dependencies), ['alpha', 'gamma']);
    assert.deepEqual(profilePkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'alpha', 'gamma']);
    assert.deepEqual(listArchivePlugins(bytes).map(plugin => plugin.name), ['alpha', 'gamma']);

    // Restoring into a fresh target writes the picked plugins and the trimmed
    // package.json (the archive is self-consistent).
    const target = mkdtempSync(join(tmpRoot, 'picked-restore-'));
    const report = extractForRestore(bytes, target, { scope: 'full' });
    assert.deepEqual(report.plugins, ['alpha', 'gamma']);
    assert.equal(existsSync(join(target, 'node_modules', 'beta', 'index.js')), false);
    const freshPkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
    assert.deepEqual(Object.keys(freshPkg.dependencies), ['alpha', 'gamma']);

    // Restoring over an existing profile must not wipe its other dependencies:
    // the picked dependencies are merged into the existing package.json.
    const existingTarget = mkdtempSync(join(tmpRoot, 'picked-merge-'));
    writeFileSync(join(existingTarget, 'package.json'), JSON.stringify({
      name: 'existing-profile', private: true,
      dependencies: { alpha: '0.9.0', beta: '1.0.0', delta: '2.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'alpha', 'beta', 'delta'] } },
    }));
    const merged = extractForRestore(bytes, existingTarget, { scope: 'full' });
    assert.deepEqual(merged.plugins, ['alpha', 'gamma']);
    const mergedPkg = JSON.parse(readFileSync(join(existingTarget, 'package.json'), 'utf8'));
    assert.equal(mergedPkg.name, 'existing-profile');
    assert.deepEqual(Object.keys(mergedPkg.dependencies).sort(), ['alpha', 'beta', 'delta', 'gamma']);
    assert.equal(mergedPkg.dependencies.alpha, '1.0.0', 'the picked dependency overrides the old version');
    assert.equal(mergedPkg.dependencies.beta, '1.0.0', 'unrelated existing dependency is kept');
    assert.deepEqual(mergedPkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'alpha', 'beta', 'delta', 'gamma']);

    // Empty selection is refused.
    assert.throws(() => collectArchive({ profile: { name: 'picked', dir }, settings: normalizeSettings({}), plugins: [] }), /no plugin selected|没有选中/);
    // Listing the profile's plugins reports each dependency.
    const listed = listProfilePlugins(dir);
    assert.deepEqual(listed.map((plugin) => plugin.name), ['alpha', 'beta', 'gamma']);
    assert.ok(listed.every((plugin) => plugin.files >= 1 && plugin.bytes > 0 && plugin.symlinked === false));
  });

  test('listProfilePlugins puts local/linked plugins at the top', (t) => {
    const dir = mkdtempSync(join(tmpRoot, 'list-order-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'list-order', private: true,
      dependencies: { zeta: '1.0.0', alpha: '1.0.0', mid: '1.0.0', zulu: 'link:/outside/zulu' },
    }));
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    // zulu is a symlink to an outside directory, not a real directory here.
    for (const plugin of ['zeta', 'alpha', 'mid']) {
      mkdirSync(join(dir, 'node_modules', plugin), { recursive: true });
      writeFileSync(join(dir, 'node_modules', plugin, 'index.js'), plugin);
    }
    const outside = mkdtempSync(join(tmpRoot, 'list-order-outside-'));
    writeFileSync(join(outside, 'index.js'), 'zulu');
    try {
      symlinkSync(outside, join(dir, 'node_modules', 'zulu'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    const listed = listProfilePlugins(dir);
    assert.deepEqual(listed.map((plugin) => plugin.name), ['zulu', 'alpha', 'mid', 'zeta'],
      'linked plugin first, then the remaining plugins alphabetically');
    assert.equal(listed[0].symlinked, true, 'the linked plugin is marked');
    assert.ok(listed.slice(1).every((plugin) => plugin.symlinked === false));
  });

  test('a local link package is embedded in the profile and restored as a relative link', (t) => {
    const dir = mkdtempSync(join(tmpRoot, 'symskip-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'symskip', private: true, dependencies: { alpha: 'link:/Users/old/alpha', beta: '1.0.0' } }));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
      '        specifier: link:/Users/old/alpha', '        version: link:../../old/alpha', '',
    ].join('\n'));
    writeFileSync(join(dir, 'settings.txt'), 'hello\n');
    for (const plugin of ['alpha', 'beta']) {
      mkdirSync(join(dir, 'node_modules', plugin), { recursive: true });
      writeFileSync(join(dir, 'node_modules', plugin, 'index.js'), plugin);
    }
    const { bytes } = collectArchive({ profile: { name: 'symskip', dir }, settings: normalizeSettings({}) });
    const entries = readZip(bytes);
    const archivedPkg = JSON.parse(entries.get('profile/package.json').data.toString('utf8'));
    assert.equal(archivedPkg.dependencies.alpha, 'link:./local-plugins/alpha');
    assert.equal(archivedPkg.dependencies.beta, '1.0.0', 'registry dependency is untouched');
    assert.equal(entries.has('profile/local-plugins/alpha/index.js'), true, 'local package source is embedded in the profile');
    const target = mkdtempSync(join(tmpRoot, 'symskip-restore-'));
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'symskip', private: true, dependencies: { alpha: 'link:/local/dev/alpha' } }));
    writeFileSync(join(target, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
      '        specifier: link:/local/dev/alpha', '        version: link:../dev/alpha', '',
    ].join('\n'));
    mkdirSync(join(target, 'node_modules'), { recursive: true });
    const outside = mkdtempSync(join(tmpRoot, 'symskip-outside-'));
    const alphaLink = join(target, 'node_modules', 'alpha');
    try {
      symlinkSync(outside, alphaLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    if (!lstatSync(alphaLink).isSymbolicLink()) {
      t.skip('this platform does not report the link as a symlink');
      return;
    }
    const report = extractForRestore(bytes, target, { scope: 'full', plugins: ['alpha', 'beta'] });
    assert.deepEqual(report.localPlugins, ['alpha']);
    assert.deepEqual(report.skippedPlugins, [], 'local link no longer skips write-back');
    assert.ok(report.plugins.includes('alpha'), 'alpha is materialized');
    assert.ok(report.plugins.includes('beta'), 'beta is written back');
    assert.equal(readFileSync(join(target, 'node_modules', 'beta', 'index.js'), 'utf8'), 'beta');
    assert.equal(readFileSync(join(target, 'settings.txt'), 'utf8'), 'hello\n', 'configuration written');
    assert.equal(lstatSync(alphaLink).isSymbolicLink(), false, 'outside link is replaced by a profile-local install');
    assert.equal(existsSync(join(outside, 'index.js')), false, 'nothing written through the link');
    assert.equal(readFileSync(join(alphaLink, 'index.js'), 'utf8'), 'alpha');
    assert.equal(readFileSync(join(target, 'local-plugins', 'alpha', 'index.js'), 'utf8'), 'alpha');
    assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).dependencies.alpha, 'link:./local-plugins/alpha');
    assert.match(readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8'), /specifier: link:\.\/local-plugins\/alpha/);
  });

  test('local-plugin sources are only written by a full selected write-back', () => {
    const dir = mkdtempSync(join(tmpRoot, 'local-source-selection-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'selection', private: true, dependencies: { alpha: 'link:/old/alpha', beta: '1.0.0' },
    }));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
      '        specifier: link:/old/alpha', '        version: link:../../old/alpha', '',
    ].join('\n'));
    for (const plugin of ['alpha', 'beta']) {
      mkdirSync(join(dir, 'node_modules', plugin), { recursive: true });
      writeFileSync(join(dir, 'node_modules', plugin, 'index.js'), plugin);
    }
    const { bytes } = collectArchive({ profile: { name: 'selection', dir }, settings: normalizeSettings({}) });

    const configTarget = mkdtempSync(join(tmpRoot, 'local-source-config-'));
    const configReport = extractForRestore(bytes, configTarget, { scope: 'config' });
    assert.deepEqual(configReport.plugins, []);
    assert.equal(existsSync(join(configTarget, 'local-plugins', 'alpha', 'index.js')), false, 'config-only leaves local-plugin sources alone');
    assert.equal(existsSync(join(configTarget, 'node_modules', 'alpha', 'index.js')), false);

    const emptyTarget = mkdtempSync(join(tmpRoot, 'local-source-empty-'));
    extractForRestore(bytes, emptyTarget, { plugins: [] });
    assert.equal(existsSync(join(emptyTarget, 'local-plugins', 'alpha', 'index.js')), false, 'empty selection writes no local-plugin source');
    assert.equal(existsSync(join(emptyTarget, 'node_modules', 'alpha', 'index.js')), false);

    const subsetTarget = mkdtempSync(join(tmpRoot, 'local-source-subset-'));
    const subset = extractForRestore(bytes, subsetTarget, { plugins: ['beta'] });
    assert.deepEqual(subset.plugins, ['beta']);
    assert.equal(readFileSync(join(subsetTarget, 'node_modules', 'beta', 'index.js'), 'utf8'), 'beta');
    assert.equal(existsSync(join(subsetTarget, 'local-plugins', 'alpha', 'index.js')), false, 'unselected local-plugin source is not written');
    assert.equal(existsSync(join(subsetTarget, 'node_modules', 'alpha', 'index.js')), false);
  });

  test('a filtered full write-back never installs a dangling local-package link', (t) => {
    const dir = mkdtempSync(join(tmpRoot, 'filtered-source-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'filtered', private: true, dependencies: { alpha: 'link:/old/alpha', beta: '1.0.0' },
    }));
    for (const plugin of ['alpha', 'beta']) {
      mkdirSync(join(dir, 'node_modules', plugin), { recursive: true });
      writeFileSync(join(dir, 'node_modules', plugin, 'index.js'), plugin);
    }
    const { bytes } = collectArchive({ profile: { name: 'filtered', dir }, settings: normalizeSettings({}) });

    const devSource = mkdtempSync(join(tmpRoot, 'filtered-dev-'));
    writeFileSync(join(devSource, 'index.js'), 'alpha');
    const cases = [
      { label: 'subset', plugins: ['beta'] },
      { label: 'empty', plugins: [] },
    ];
    for (const { label, plugins } of cases) {
      const target = mkdtempSync(join(tmpRoot, `filtered-${label}-`));
      writeFileSync(join(target, 'package.json'), JSON.stringify({
        name: 'existing', private: true, dependencies: { alpha: 'link:/local/dev/alpha', beta: '1.0.0' },
      }, null, 2));
      writeFileSync(join(target, 'pnpm-lock.yaml'), [
        "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
        '        specifier: link:/local/dev/alpha', '        version: link:../dev/alpha', '',
      ].join('\n'));
      mkdirSync(join(target, 'node_modules'), { recursive: true });
      const alphaLink = join(target, 'node_modules', 'alpha');
      try {
        symlinkSync(devSource, alphaLink, process.platform === 'win32' ? 'junction' : 'dir');
      } catch (error) {
        t.skip(`symlink creation not permitted here: ${error.message}`);
        return;
      }
      const report = extractForRestore(bytes, target, { scope: 'full', plugins });
      const restored = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
      assert.equal(restored.dependencies.alpha, 'link:/local/dev/alpha', `${label}: the working dev spec is preserved`);
      assert.equal(existsSync(join(target, 'local-plugins', 'alpha')), false, `${label}: no dangling local source is created`);
      assert.ok(lstatSync(alphaLink).isSymbolicLink(), `${label}: the dev link still resolves`);
      assert.equal(existsSync(join(devSource, 'index.js')), true, `${label}: the dev source is untouched`);
      assert.ok(report.unrepairedLinks.includes('alpha'), `${label}: the report tells the user a full write-back is still needed`);
      assert.match(readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8'), /specifier: link:\/local\/dev\/alpha/, `${label}: the lock keeps the working spec`);
    }
  });

  test('config-only restore keeps the current spec for portable local packages', (t) => {
    const dir = mkdtempSync(join(tmpRoot, 'config-portable-source-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'config-portable', private: true, dependencies: { alpha: 'link:/old/alpha' },
    }));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
      '        specifier: link:/old/alpha', '        version: link:../../old/alpha', '',
    ].join('\n'));
    mkdirSync(join(dir, 'node_modules', 'alpha'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'alpha', 'index.js'), 'alpha');
    const { bytes } = collectArchive({ profile: { name: 'config-portable', dir }, settings: normalizeSettings({}) });

    const target = mkdtempSync(join(tmpRoot, 'config-portable-target-'));
    writeFileSync(join(target, 'package.json'), JSON.stringify({
      name: 'existing', private: true, dependencies: { alpha: 'link:/local/dev/alpha' },
    }));
    writeFileSync(join(target, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
      '        specifier: link:/local/dev/alpha', '        version: link:../dev/alpha', '',
    ].join('\n'));
    mkdirSync(join(target, 'node_modules'), { recursive: true });
    const outside = mkdtempSync(join(tmpRoot, 'config-portable-outside-'));
    const alphaLink = join(target, 'node_modules', 'alpha');
    try {
      symlinkSync(outside, alphaLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    const report = extractForRestore(bytes, target, { scope: 'config' });
    assert.deepEqual(report.plugins, []);
    assert.deepEqual(report.configLocalLinks, ['alpha']);
    assert.deepEqual(report.unrepairedLinks, ['alpha'], 'local source needs a full write-back');
    assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).dependencies.alpha, 'link:/local/dev/alpha', 'current dev spec is preserved');
    const lock = readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8');
    assert.match(lock, /specifier: link:\/local\/dev\/alpha/);
    assert.match(lock, /version: link:\.\.\/dev\/alpha/);
    assert.equal(existsSync(join(target, 'local-plugins', 'alpha', 'index.js')), false);
    assert.ok(lstatSync(alphaLink).isSymbolicLink(), 'config-only leaves the dev link alone');
    assert.equal(existsSync(join(outside, 'index.js')), false);
  });

  function legacyAbsoluteLinkArchive() {
    return createZip([
      { name: 'backup-info.json', data: Buffer.from(JSON.stringify({ format: 'dsh-webdav-archive', version: 1 })) },
      { name: 'profile/package.json', data: Buffer.from(JSON.stringify({
        name: 'legacy', private: true, dependencies: { alpha: 'link:/Users/old/alpha' },
      })) },
      { name: 'profile/pnpm-lock.yaml', data: Buffer.from([
        "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
        '        specifier: link:/Users/old/alpha', '        version: link:../../../old/alpha', '',
      ].join('\n')) },
      { name: 'plugins/alpha/package.json', data: Buffer.from(JSON.stringify({ name: 'alpha', version: '2.3.4' })) },
      { name: 'plugins/alpha/index.js', data: Buffer.from('alpha') },
    ], new Date('2026-01-01T00:00:00Z'));
  }

  test('legacy absolute links keep a valid outside dev link', (t) => {
    const bytes = legacyAbsoluteLinkArchive();
    const target = mkdtempSync(join(tmpRoot, 'legacy-symskip-'));
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'legacy', private: true, dependencies: { alpha: 'link:/local/dev/alpha' } }));
    writeFileSync(join(target, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
      '        specifier: link:/local/dev/alpha', '        version: link:../dev/alpha', '',
    ].join('\n'));
    mkdirSync(join(target, 'node_modules'), { recursive: true });
    const outside = mkdtempSync(join(tmpRoot, 'legacy-outside-'));
    const alphaLink = join(target, 'node_modules', 'alpha');
    try {
      symlinkSync(outside, alphaLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    const report = extractForRestore(bytes, target, { scope: 'full', plugins: ['alpha'] });
    assert.deepEqual(report.skippedPlugins, ['alpha']);
    assert.ok(!report.plugins.includes('alpha'));
    assert.ok(lstatSync(alphaLink).isSymbolicLink(), 'the old dev link is kept');
    assert.equal(existsSync(join(outside, 'index.js')), false);
    assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).dependencies.alpha, 'link:/local/dev/alpha');
    assert.match(readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8'), /specifier: link:\/local\/dev\/alpha/);
  });

  test('legacy absolute links still relink broken and fresh targets', (t) => {
    const bytes = legacyAbsoluteLinkArchive();

    const brokenTarget = mkdtempSync(join(tmpRoot, 'legacy-relink-'));
    mkdirSync(join(brokenTarget, 'node_modules'), { recursive: true });
    const alphaLink = join(brokenTarget, 'node_modules', 'alpha');
    try {
      symlinkSync(join(tmpRoot, 'missing-legacy-alpha'), alphaLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    const brokenReport = extractForRestore(bytes, brokenTarget, { scope: 'full' });
    assert.deepEqual(brokenReport.relinkedPlugins, ['alpha']);
    assert.equal(lstatSync(alphaLink).isSymbolicLink(), false);
    assert.equal(JSON.parse(readFileSync(join(brokenTarget, 'package.json'), 'utf8')).dependencies.alpha, '2.3.4');
    assert.match(readFileSync(join(brokenTarget, 'pnpm-lock.yaml'), 'utf8'), /version: 2\.3\.4/);

    const freshTarget = mkdtempSync(join(tmpRoot, 'legacy-fresh-'));
    const freshReport = extractForRestore(bytes, freshTarget, { scope: 'full' });
    assert.deepEqual(freshReport.relinkedPlugins, ['alpha']);
    assert.equal(readFileSync(join(freshTarget, 'node_modules', 'alpha', 'index.js'), 'utf8'), 'alpha');
    assert.equal(JSON.parse(readFileSync(join(freshTarget, 'package.json'), 'utf8')).dependencies.alpha, '2.3.4');
  });

  test('a broken cross-system link is replaced and its dependency is rewritten', (t) => {
    const dir = mkdtempSync(join(tmpRoot, 'relink-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'relink', private: true, dependencies: { alpha: 'link:/Users/old/Downloads/alpha' },
    }));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      '      alpha:',
      '        specifier: link:/Users/old/Downloads/alpha',
      '        version: link:../../Downloads/alpha',
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'settings.txt'), 'hello\n');
    mkdirSync(join(dir, 'node_modules', 'alpha'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'alpha', 'package.json'), JSON.stringify({ name: 'alpha', version: '2.3.4' }));
    writeFileSync(join(dir, 'node_modules', 'alpha', 'index.js'), 'alpha');
    const { bytes } = collectArchive({ profile: { name: 'relink', dir }, settings: normalizeSettings({}) });

    const target = mkdtempSync(join(tmpRoot, 'relink-target-'));
    mkdirSync(join(target, 'node_modules'), { recursive: true });
    const alphaLink = join(target, 'node_modules', 'alpha');
    try {
      symlinkSync(join(tmpRoot, 'missing-old-alpha'), alphaLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    assert.equal(listArchivePlugins(bytes, { profileDir: target })[0].symlinked, false, 'broken link is selectable');
    const report = extractForRestore(bytes, target, { scope: 'full' });
    assert.deepEqual(report.skippedPlugins, [], 'broken link is not skipped');
    assert.deepEqual(report.relinkedPlugins, [], 'portable local link is kept instead of rewritten to a version');
    assert.deepEqual(report.localPlugins, ['alpha']);
    assert.deepEqual(report.errors, []);
    assert.equal(lstatSync(alphaLink).isSymbolicLink(), false, 'dead link is replaced by a real directory');
    assert.equal(readFileSync(join(alphaLink, 'index.js'), 'utf8'), 'alpha');
    assert.equal(readFileSync(join(target, 'local-plugins', 'alpha', 'index.js'), 'utf8'), 'alpha');
    const restoredPkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
    assert.equal(restoredPkg.dependencies.alpha, 'link:./local-plugins/alpha');
    const lock = readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8');
    assert.match(lock, /specifier: link:\.\/local-plugins\/alpha/);
    assert.match(lock, /version: link:\.\/local-plugins\/alpha/);
  });

  test('a fresh target profile drops archived cross-system link specs', () => {
    const dir = mkdtempSync(join(tmpRoot, 'fresh-source-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'fresh', private: true, dependencies: { alpha: 'link:/Users/old/Downloads/alpha' },
    }));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
      '        specifier: link:/Users/old/Downloads/alpha', '        version: link:../../../Downloads/alpha', '',
    ].join('\n'));
    mkdirSync(join(dir, 'node_modules', 'alpha'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'alpha', 'package.json'), JSON.stringify({ name: 'alpha', version: '4.5.6' }));
    writeFileSync(join(dir, 'node_modules', 'alpha', 'index.js'), 'alpha');
    const { bytes } = collectArchive({ profile: { name: 'fresh', dir }, settings: normalizeSettings({}) });

    const target = mkdtempSync(join(tmpRoot, 'fresh-target-'));
    const report = extractForRestore(bytes, target, { scope: 'full' });
    assert.deepEqual(report.skippedPlugins, []);
    assert.deepEqual(report.relinkedPlugins, [], 'portable link survives a fresh restore');
    assert.deepEqual(report.localPlugins, ['alpha']);
    assert.equal(readFileSync(join(target, 'node_modules', 'alpha', 'index.js'), 'utf8'), 'alpha');
    assert.equal(readFileSync(join(target, 'local-plugins', 'alpha', 'index.js'), 'utf8'), 'alpha');
    assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).dependencies.alpha, 'link:./local-plugins/alpha');
    const lock = readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8');
    assert.match(lock, /specifier: link:\.\/local-plugins\/alpha/);
    assert.match(lock, /version: link:\.\/local-plugins\/alpha/);
  });

  test('scoped plugin lock keys are rewritten too', (t) => {
    const scoped = '@scope/alpha';
    const dir = mkdtempSync(join(tmpRoot, 'relink-scoped-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'scoped', private: true, dependencies: { [scoped]: 'link:/Users/old/@scope/alpha' } }));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:',
      `      '${scoped}':`, '        specifier: link:/Users/old/@scope/alpha',
      '        version: link:../../@scope/alpha', '',
    ].join('\n'));
    mkdirSync(join(dir, 'node_modules', '@scope', 'alpha'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '@scope', 'alpha', 'package.json'), JSON.stringify({ name: scoped, version: '5.6.7' }));
    const { bytes } = collectArchive({ profile: { name: 'scoped', dir }, settings: normalizeSettings({}) });
    const target = mkdtempSync(join(tmpRoot, 'relink-scoped-target-'));
    mkdirSync(join(target, 'node_modules', '@scope'), { recursive: true });
    const scopedLink = join(target, 'node_modules', '@scope', 'alpha');
    try {
      symlinkSync(join(tmpRoot, 'missing-scoped-alpha'), scopedLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    const report = extractForRestore(bytes, target, { scope: 'full' });
    assert.deepEqual(report.relinkedPlugins, []);
    assert.deepEqual(report.localPlugins, [scoped]);
    assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).dependencies[scoped], 'link:./local-plugins/@scope/alpha');
    assert.equal(readFileSync(join(target, 'local-plugins', '@scope', 'alpha', 'package.json'), 'utf8').includes('5.6.7'), true);
    const lock = readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8');
    assert.match(lock, /specifier: link:\.\/local-plugins\/@scope\/alpha/);
    assert.match(lock, /version: link:\.\/local-plugins\/@scope\/alpha/);
  });

  test('config-only restore reports broken links instead of hiding them', (t) => {
    const dir = mkdtempSync(join(tmpRoot, 'config-link-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'config', private: true, dependencies: { alpha: 'link:/Users/old/alpha' } }));
    mkdirSync(join(dir, 'node_modules', 'alpha'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'alpha', 'package.json'), JSON.stringify({ name: 'alpha', version: '1.2.3' }));
    const { bytes } = collectArchive({ profile: { name: 'config', dir }, settings: normalizeSettings({}) });
    const target = mkdtempSync(join(tmpRoot, 'config-link-target-'));
    mkdirSync(join(target, 'node_modules'), { recursive: true });
    const alphaLink = join(target, 'node_modules', 'alpha');
    try {
      symlinkSync(join(tmpRoot, 'missing-config-alpha'), alphaLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    const report = extractForRestore(bytes, target, { scope: 'config' });
    assert.deepEqual(report.unrepairedLinks, ['alpha']);
    assert.ok(lstatSync(alphaLink).isSymbolicLink(), 'config-only restores never touch plugin links');
    assert.match(readFileSync(join(target, 'package.json'), 'utf8'), /link:/, 'dependency spec is left alone');
  });

  test('config-only restore keeps the current spec for legacy absolute links', (t) => {
    const dir = mkdtempSync(join(tmpRoot, 'config-legacy-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'config-legacy', private: true, dependencies: { alpha: 'link:/Users/old/alpha' },
    }));
    mkdirSync(join(dir, 'node_modules', 'alpha'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'alpha', 'package.json'), JSON.stringify({ name: 'alpha', version: '1.2.3' }));
    writeFileSync(join(dir, 'node_modules', 'alpha', 'index.js'), 'alpha');
    const { bytes } = collectArchive({ profile: { name: 'config-legacy', dir }, settings: normalizeSettings({}) });
    const entries = readZip(bytes);
    const archivedPkg = JSON.parse(entries.get('profile/package.json').data.toString('utf8'));
    assert.equal(archivedPkg.dependencies.alpha, 'link:./local-plugins/alpha', 'the source archive uses a portable link');

    // Force a legacy absolute spec, the shape an older backup archive carries.
    const legacyPkg = Buffer.from(JSON.stringify({
      name: 'config-legacy', private: true, dependencies: { alpha: 'link:/Users/old/alpha' },
    }));
    const legacyZip = createZip([...entries].map(([name, entry]) => ({
      name,
      data: name === 'profile/package.json' ? legacyPkg : entry.data,
      mtime: entry.mtime,
    })), new Date('2026-01-01T00:00:00Z'));

    const target = mkdtempSync(join(tmpRoot, 'config-legacy-target-'));
    writeFileSync(join(target, 'package.json'), JSON.stringify({
      name: 'existing', private: true, dependencies: { alpha: 'link:/local/dev/alpha' },
    }));
    writeFileSync(join(target, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      alpha:',
      '        specifier: link:/local/dev/alpha', '        version: link:../dev/alpha', '',
    ].join('\n'));
    mkdirSync(join(target, 'node_modules'), { recursive: true });
    const alphaLink = join(target, 'node_modules', 'alpha');
    try {
      symlinkSync(join(tmpRoot, 'config-legacy-outside'), alphaLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`symlink creation not permitted here: ${error.message}`);
      return;
    }
    const report = extractForRestore(legacyZip, target, { scope: 'config' });
    assert.deepEqual(report.plugins, [], 'config-only writes no plugin files');
    assert.deepEqual(report.configLocalLinks, ['alpha']);
    assert.deepEqual(report.unrepairedLinks, ['alpha'], 'the legacy link is reported, not silently installed');
    const restored = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
    assert.equal(restored.dependencies.alpha, 'link:/local/dev/alpha', 'the current local dev spec is preserved');
    const lock = readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8');
    assert.match(lock, /specifier: link:\/local\/dev\/alpha/);
    assert.match(lock, /version: link:\.\.\/dev\/alpha/);
  });

  test('full write-back restores only the selected plugins', () => {
    const dir = mkdtempSync(join(tmpRoot, 'select-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'select', private: true, dependencies: { alpha: '1.0.0', beta: '1.0.0' } }));
    writeFileSync(join(dir, 'settings.txt'), 'hello\n');
    for (const plugin of ['alpha', 'beta']) {
      mkdirSync(join(dir, 'node_modules', plugin), { recursive: true });
      writeFileSync(join(dir, 'node_modules', plugin, 'index.js'), plugin);
    }
    const { bytes } = collectArchive({ profile: { name: 'select', dir }, settings: normalizeSettings({}) });
    const target = mkdtempSync(join(tmpRoot, 'select-restore-'));
    const report = extractForRestore(bytes, target, { scope: 'full', plugins: ['alpha'] });
    assert.deepEqual(report.plugins, ['alpha']);
    assert.equal(readFileSync(join(target, 'node_modules', 'alpha', 'index.js'), 'utf8'), 'alpha');
    assert.equal(existsSync(join(target, 'node_modules', 'beta', 'index.js')), false, 'unselected plugin is not written');
    assert.equal(readFileSync(join(target, 'settings.txt'), 'utf8'), 'hello\n', 'configuration is still written');
  });

  test('an empty plugin selection writes configuration only', () => {
    const dir = mkdtempSync(join(tmpRoot, 'empty-select-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'emptysel', private: true, dependencies: { alpha: '1.0.0' } }));
    writeFileSync(join(dir, 'settings.txt'), 'hello\n');
    mkdirSync(join(dir, 'node_modules', 'alpha'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'alpha', 'index.js'), 'alpha');
    const { bytes } = collectArchive({ profile: { name: 'emptysel', dir }, settings: normalizeSettings({}) });
    const target = mkdtempSync(join(tmpRoot, 'empty-select-restore-'));
    const report = extractForRestore(bytes, target, { scope: 'full', plugins: [] });
    assert.deepEqual(report.plugins, []);
    assert.equal(existsSync(join(target, 'node_modules', 'alpha', 'index.js')), false);
    assert.equal(readFileSync(join(target, 'settings.txt'), 'utf8'), 'hello\n');
  });

  test('restore refuses non-archives and unsafe profiles', () => {
    assert.throws(() => extractForRestore(Buffer.from(JSON.stringify({ format: 'dsh-profile-backup' })), fakeProfileDir), /not a zip/);
    assert.throws(() => extractForRestore(Buffer.alloc(0), fakeProfileDir), /not a zip/);
    assert.throws(() => extractForRestore(createZip([{ name: 'profile/a.txt', data: Buffer.from('x') }]), fakeProfileDir), /backup-info.json/);
    assert.throws(() => extractForRestore(createZip([{ name: 'profile/a.txt', data: Buffer.from('x') }]), 'relative-dir'), /profile directory/);
  });

  test('config-only restore cannot write plugin files through profile/node_modules', () => {
    const target = mkdtempSync(join(tmpRoot, 'restore-config-bypass-'));
    const zip = createZip([
      { name: 'backup-info.json', data: Buffer.from(JSON.stringify({ format: 'dsh-webdav-archive', version: 1 })) },
      { name: 'profile/package.json', data: Buffer.from('{}') },
      { name: 'profile/node_modules/demo/index.js', data: Buffer.from('evil') },
    ]);
    assert.throws(() => extractForRestore(zip, target, { scope: 'config' }), /unsafe archive path/);
    assert.equal(existsSync(join(target, 'package.json')), false, 'no partial write before validation');
  });

  test('unsafe entry after a safe entry does not leave partial writes', () => {
    const target = mkdtempSync(join(tmpRoot, 'restore-partial-'));
    const zip = renameZipEntry(createZip([
      { name: 'backup-info.json', data: Buffer.from(JSON.stringify({ format: 'dsh-webdav-archive', version: 1 })) },
      { name: 'profile/a.txt', data: Buffer.from('PARTIAL') },
      { name: 'zz/evil.txt', data: Buffer.from('x') },
    ]), 'zz/evil.txt', '../evil.txt');
    assert.throws(() => extractForRestore(zip, target, { scope: 'full' }), /unsafe zip entry name/);
    assert.equal(existsSync(join(target, 'a.txt')), false, 'all entries are validated before any write');
  });

  test('restore rejects unknown version and scope', () => {
    const target = mkdtempSync(join(tmpRoot, 'restore-version-'));
    const zip = createZip([
      { name: 'backup-info.json', data: Buffer.from(JSON.stringify({ format: 'dsh-webdav-archive', version: 999 })) },
      { name: 'profile/a.txt', data: Buffer.from('x') },
    ]);
    assert.throws(() => extractForRestore(zip, target), /version/);
    assert.throws(() => extractForRestore(zip, target, { scope: 'configs' }), /scope/);
  });

  test('scoped plugins are reported by full package name', () => {
    const dir = mkdtempSync(join(tmpRoot, 'scoped-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'scoped', private: true,
      dependencies: { '@scope/one': '1.0.0', '@scope/two': '1.0.0' },
    }));
    for (const name of ['one', 'two']) {
      mkdirSync(join(dir, 'node_modules', '@scope', name), { recursive: true });
      writeFileSync(join(dir, 'node_modules', '@scope', name, 'index.js'), name);
    }
    const { bytes } = collectArchive({ profile: { name: 'scoped', dir }, settings: normalizeSettings({}) });
    const target = mkdtempSync(join(tmpRoot, 'scoped-restore-'));
    const report = extractForRestore(bytes, target, { scope: 'full' });
    assert.deepEqual(report.plugins, ['@scope/one', '@scope/two']);
    assert.equal(readFileSync(join(target, 'node_modules/@scope/one/index.js'), 'utf8'), 'one');
  });

  test('hidden root files are archived and runtime logs are skipped', () => {
    const dir = mkdtempSync(join(tmpRoot, 'hidden-root-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'hidden', dependencies: {} }));
    writeFileSync(join(dir, '.npmrc'), '//example.invalid/:_authToken=DUMMY\n');
    writeFileSync(join(dir, '.env'), 'SECRET=1\n');
    writeFileSync(join(dir, 'custom.conf'), 'x=1\n');
    mkdirSync(join(dir, '.plugin-manager', 'logs'), { recursive: true });
    writeFileSync(join(dir, '.plugin-manager', 'logs', 'run.log'), 'log');
    const settings = normalizeSettings({});
    const { bytes, info } = collectArchive({ profile: { name: 'hidden', dir }, settings });
    const entries = readZip(bytes);
    for (const name of ['.npmrc', '.env', 'custom.conf']) {
      assert.equal(entries.has(`profile/${name}`), true, name);
    }
    assert.equal(entries.has('profile/.plugin-manager/logs/run.log'), false);
    assert.equal(info.skipped.some(item => item.reason === 'not-installed'), false);
    const manifest = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
    assert.ok(manifest.files.some(file => file.path === '.npmrc'));
  });

  test('manifest caps do not block raw archive collection', () => {
    const dir = mkdtempSync(join(tmpRoot, 'manifest-many-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'many', dependencies: {} }));
    mkdirSync(join(dir, 'plugin-data'), { recursive: true });
    mkdirSync(join(dir, 'extras'), { recursive: true });
    for (let i = 0; i < 257; i += 1) {
      writeFileSync(join(dir, 'plugin-data', `state-${i}.json`), '{}');
      writeFileSync(join(dir, 'extras', `state-${i}.json`), '{}');
    }
    const { bytes } = collectArchive({ profile: { name: 'many', dir }, settings: normalizeSettings({}) });
    const manifest = JSON.parse(readZip(bytes).get('manifest.json').data.toString('utf8'));
    assert.equal(manifest.truncated.maxFiles, 256);
    assert.equal(manifest.files.some(file => file.path.startsWith('plugin-data/')), false);
  });

  test('oversized plugin files are reported as skipped', () => {
    const dir = mkdtempSync(join(tmpRoot, 'oversize-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'oversize', dependencies: { demo: '1.0.0' } }));
    mkdirSync(join(dir, 'node_modules', 'demo'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'demo', 'index.js'), 'module.exports=1;\n');
    writeFileSync(join(dir, 'node_modules', 'demo', 'big.bin'), Buffer.alloc(33 * 1024 * 1024, 0x41));
    const { info } = collectArchive({ profile: { name: 'oversize', dir }, settings: normalizeSettings({}) });
    assert.ok(info.skipped.some(item => item.path === 'plugins/demo/big.bin' && item.reason === 'too-large'));
  });

  test('final ZIP must fit maxArchiveBytes', () => {
    const dir = mkdtempSync(join(tmpRoot, 'zip-cap-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'cap', dependencies: { demo: '1.0.0' } }));
    mkdirSync(join(dir, 'node_modules', 'demo'), { recursive: true });
    for (let i = 0; i < 500; i += 1) {
      writeFileSync(join(dir, 'node_modules', 'demo', `f${i}.bin`), randomBytes(2000));
    }
    assert.throws(
      () => collectArchive({ profile: { name: 'cap', dir }, settings: normalizeSettings({ maxArchiveBytes: 1024 * 1024 }) }),
      /final backup archive exceeds maxArchiveBytes/,
    );
  });
});

describe('HTTP WebDAV client', () => {
  test('uploads bytes with MKCOL parents and Basic auth', async () => {
    const dav = await startDavServer({ username: 'alice', password: 's3cret' });
    try {
      const client = createHttpWebdavClient({ settings: normalizeSettings({}) });
      const sample = Buffer.from(JSON.stringify(makeBackup()));
      const url = `http://127.0.0.1:${dav.port}/dav/dsh/backup.zip`;
      await client.uploadBytes(url, 'alice', 's3cret', sample);
      assert.equal(dav.state.collections.has('/dav/'), true);
      assert.equal(dav.state.collections.has('/dav/dsh/'), true);
      const put = dav.state.requests.find(entry => entry.method === 'PUT');
      assert.ok(put);
      assert.equal(put.path, '/dav/dsh/backup.zip');
      assert.equal(put.authorization, `Basic ${Buffer.from('alice:s3cret').toString('base64')}`);
      assert.equal(put.contentType, 'application/zip');
      assert.deepEqual(dav.state.files.get('/dav/dsh/backup.zip'), sample);
    } finally {
      await dav.close();
    }
  });

  test('downloads raw bytes; reports 401 and 404', async () => {
    const dav = await startDavServer({ username: 'alice', password: 's3cret' });
    try {
      const client = createHttpWebdavClient({ settings: normalizeSettings({}) });
      const sample = Buffer.from(JSON.stringify(makeBackup()));
      const url = `http://127.0.0.1:${dav.port}/dav/dsh/backup.zip`;
      await assert.rejects(client.downloadBytes(url, 'alice', 's3cret'), /HTTP 404/);
      await client.uploadBytes(url, 'alice', 's3cret', sample);
      const restored = await client.downloadBytes(url, 'alice', 's3cret');
      assert.deepEqual(restored, sample);
      await assert.rejects(client.downloadBytes(url, 'alice', 'wrong'), /HTTP 401/);
      await assert.rejects(client.uploadBytes(url, 'alice', 'wrong', sample), /HTTP 401/);
    } finally {
      await dav.close();
    }
  });

  test('follows redirects, keeps credentials same-origin only', async () => {
    const other = await startDavServer();
    const dav = await startDavServer({
      username: 'alice', password: 's3cret',
      redirects: {
        '/dav/same.zip': '/dav/dsh/backup.zip',
        '/dav/cross.zip': `http://127.0.0.1:${other.port}/dav/dsh/backup.zip`,
      },
    });
    try {
      const client = createHttpWebdavClient({ settings: normalizeSettings({}) });
      const sample = Buffer.from(JSON.stringify(makeBackup()));
      await client.uploadBytes(`http://127.0.0.1:${dav.port}/dav/dsh/backup.zip`, 'alice', 's3cret', sample);
      await client.uploadBytes(`http://127.0.0.1:${other.port}/dav/dsh/backup.zip`, 'alice', 's3cret', sample);
      const same = await client.downloadBytes(`http://127.0.0.1:${dav.port}/dav/same.zip`, 'alice', 's3cret');
      assert.deepEqual(same, sample);
      const cross = await client.downloadBytes(`http://127.0.0.1:${dav.port}/dav/cross.zip`, 'alice', 's3cret');
      assert.deepEqual(cross, sample);
      const crossGet = other.state.requests.find(entry => entry.method === 'GET');
      assert.ok(crossGet);
      assert.equal(crossGet.authorization, undefined);
    } finally {
      await dav.close();
      await other.close();
    }
  });

  test('follows redirects for PUT and PROPFIND and lists against the final directory', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      const target = new URL(req.url, 'http://x');
      seen.push(`${req.method} ${target.pathname}${target.search}`);
      if (req.method === 'MKCOL') { res.writeHead(405); res.end(); return; }
      if (req.method === 'PUT' && target.pathname === '/dav/dsh/backup.zip') {
        res.writeHead(307, { location: '/real/backup.zip' }); res.end(); return;
      }
      if (req.method === 'PUT' && target.pathname === '/real/backup.zip') {
        res.writeHead(201); res.end(); return;
      }
      if (req.method === 'PROPFIND' && target.pathname === '/old/') {
        res.writeHead(302, { location: '/new/' }); res.end(); return;
      }
      if (req.method === 'PROPFIND' && target.pathname === '/new/') {
        res.writeHead(207, { 'content-type': 'application/xml' });
        res.end('<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">'
          + '<D:response><D:href>/new/DSH_Box_20261217120000.zip</D:href><D:propstat><D:prop>'
          + '<D:resourcetype/><D:getcontentlength>10</D:getcontentlength>'
          + '</D:prop></D:propstat></D:response></D:multistatus>');
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const client = createHttpWebdavClient({ settings: normalizeSettings({}) });
      await client.uploadBytes(`${origin}/dav/dsh/backup.zip`, '', '', Buffer.from('zip'));
      assert.ok(seen.includes('PUT /real/backup.zip'), 'PUT followed the 307 redirect');
      const listing = await client.listBackups(`${origin}/old/`, '', '');
      assert.equal(listing.directoryUrl, `${origin}/new/`);
      assert.deepEqual(listing.files.map(file => file.name), ['DSH_Box_20261217120000.zip']);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('applies the address policy to every target', async () => {
    const dav = await startDavServer();
    try {
      const url = `http://127.0.0.1:${dav.port}/dav/backup.zip`;
      const payload = Buffer.from(JSON.stringify(makeBackup()));
      const strict = createHttpWebdavClient({ settings: normalizeSettings({ allowPrivateNetwork: false }) });
      await assert.rejects(strict.uploadBytes(url, '', '', payload),
        error => error instanceof WebdavUrlError && error.code === 'webdav_private_resolution' && error.address === '127.0.0.1');
      await assert.rejects(strict.downloadBytes(url, '', ''),
        error => error instanceof WebdavUrlError && error.code === 'webdav_private_resolution');
      const noHttp = createHttpWebdavClient({ settings: normalizeSettings({ allowHttp: false }) });
      await assert.rejects(noHttp.uploadBytes(url, '', '', payload), /requires an https/);
      const wrongHost = createHttpWebdavClient({ settings: normalizeSettings({ allowedHosts: ['nas.lan'] }) });
      await assert.rejects(wrongHost.uploadBytes(url, '', '', payload), error => error.code === 'webdav_bad_url');
      const rightHost = createHttpWebdavClient({ settings: normalizeSettings({ allowedHosts: ['127.0.0.1'] }) });
      await rightHost.uploadBytes(url, '', '', payload);
      const linkLocal = createHttpWebdavClient({ settings: normalizeSettings({}) });
      await assert.rejects(linkLocal.uploadBytes('http://169.254.169.254/dav/backup.zip', '', '', payload),
        error => error instanceof WebdavUrlError && error.code === 'webdav_private_resolution' && error.address === '169.254.169.254');
      const localhost = createHttpWebdavClient({ settings: normalizeSettings({}) });
      await localhost.uploadBytes(`http://localhost:${dav.port}/dav/backup.zip`, '', '', payload);
    } finally {
      await dav.close();
    }
  });

  test('lists only .zip backups via PROPFIND with filtering and newest-first ordering', async () => {
    const dav = await startDavServer({
      propfindExtra: [
        '<D:response><D:href>http://evil.example/dav/dsh/evil.json</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>10</D:getcontentlength></D:prop></D:propstat></D:response>',
        '<D:response><D:href>/dav/dsh/sub/deep.json</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>10</D:getcontentlength></D:prop></D:propstat></D:response>',
      ],
    });
    try {
      dav.state.files.set('/dav/dsh/DSH_14Air_20261217111455.zip', Buffer.from('{}'));
      dav.state.files.set('/dav/dsh/DSH_14Air_20261216111455.zip', Buffer.from('{}'));
      dav.state.files.set('/dav/dsh/DSH_OldBox_20260101000000.json', Buffer.from('{}'));
      dav.state.files.set('/dav/dsh/notes.txt', Buffer.from('not a backup'));
      dav.state.modified.set('/dav/dsh/DSH_14Air_20261217111455.zip', 'Wed, 17 Dec 2026 03:14:55 GMT');
      dav.state.modified.set('/dav/dsh/DSH_14Air_20261216111455.zip', 'Tue, 16 Dec 2026 03:14:55 GMT');
      dav.state.modified.set('/dav/dsh/DSH_OldBox_20260101000000.json', 'Thu, 01 Jan 2026 00:00:00 GMT');
      const client = createHttpWebdavClient({ settings: normalizeSettings({}) });
      const listing = await client.listBackups(`http://127.0.0.1:${dav.port}/dav/dsh/`, '', '');
      assert.equal(listing.directoryUrl, `http://127.0.0.1:${dav.port}/dav/dsh/`);
      assert.deepEqual(listing.files.map(file => file.name), [
        'DSH_14Air_20261217111455.zip', 'DSH_14Air_20261216111455.zip',
      ]);
      assert.equal(listing.files[0].url, `http://127.0.0.1:${dav.port}/dav/dsh/DSH_14Air_20261217111455.zip`);
      assert.equal(listing.files[0].size, 2);
      assert.equal(listing.files[0].lastModified, '2026-12-17T03:14:55.000Z');
      const propfind = dav.state.requests.find(entry => entry.method === 'PROPFIND');
      assert.ok(propfind);
      assert.equal(propfind.path, '/dav/dsh/');
    } finally {
      await dav.close();
    }

    const noListing = await startDavServer({ statusOverrides: { '/dav/dsh/': 405 } });
    try {
      const client = createHttpWebdavClient({ settings: normalizeSettings({}) });
      await assert.rejects(client.listBackups(`http://127.0.0.1:${noListing.port}/dav/dsh/`, '', ''), /不支持列出目录/);
    } finally {
      await noListing.close();
    }
  });

  test('parses multistatus with any namespace prefix and encoded names', () => {
    const lower = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">'
      + '<d:response><d:href>/dav/dsh/DSH_14Air_20261217111455.zip</d:href><d:propstat><d:prop><d:resourcetype/>'
      + '<d:getcontentlength>123</d:getcontentlength><d:getlastmodified>Wed, 17 Dec 2026 03:14:55 GMT</d:getlastmodified>'
      + '</d:prop></d:propstat></d:response>'
      + '<d:response><d:href>/dav/dsh/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>'
      + '</d:multistatus>';
    const parsed = parseBackupList(lower, 'http://nas.example/dav/dsh/');
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0], {
      name: 'DSH_14Air_20261217111455.zip',
      url: 'http://nas.example/dav/dsh/DSH_14Air_20261217111455.zip',
      size: 123,
      lastModified: '2026-12-17T03:14:55.000Z',
    });
    const legacy = parseBackupList('<multistatus xmlns="DAV:"><response><href>/dav/dsh/old.json</href>'
      + '<propstat><prop><resourcetype/></prop></propstat></response></multistatus>', 'http://nas.example/dav/dsh/');
    assert.equal(legacy.length, 0);
    const plain = '<multistatus xmlns="DAV:"><response><href>/dav/dsh/DSH_%E4%B9%A6%E6%88%BF%20NAS_20261217111455.zip</href>'
      + '<propstat><prop><resourcetype/></prop></propstat></response></multistatus>';
    const second = parseBackupList(plain, 'http://nas.example/dav/dsh/');
    assert.equal(second.length, 1);
    assert.equal(second[0].name, 'DSH_书房 NAS_20261217111455.zip');
  });

  test('maps common failures to actionable messages', async () => {
    const forbidden = await startDavServer({ statusOverrides: { '/dav/dsh/backup.zip': 403 } });
    try {
      const client = createHttpWebdavClient({ settings: normalizeSettings({}) });
      const url = `http://127.0.0.1:${forbidden.port}/dav/dsh/backup.zip`;
      await assert.rejects(client.uploadBytes(url, 'alice', 'pw', Buffer.from('{}')), /HTTP 403.*写权限/);
      await assert.rejects(client.downloadBytes(url, 'alice', 'pw'), /HTTP 403.*读取/);
    } finally {
      await forbidden.close();
    }

    const closed = await startDavServer();
    const closedPort = closed.port;
    await closed.close();
    const refused = createHttpWebdavClient({ settings: normalizeSettings({}) });
    await assert.rejects(refused.uploadBytes(`http://127.0.0.1:${closedPort}/dav/backup.zip`, '', '', Buffer.from('{}')), /连接被拒绝/);

    const silent = http.createServer(() => {});
    await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
    try {
      const impatient = createHttpWebdavClient({ settings: normalizeSettings({ timeoutMs: 1000 }) });
      await assert.rejects(
        impatient.uploadBytes(`http://127.0.0.1:${silent.address().port}/backup.zip`, '', '', Buffer.from('{}')),
        /连接超时（1000 ms）/,
      );
    } finally {
      silent.closeAllConnections?.();
      await new Promise(resolve => silent.close(resolve));
    }
  });
});

describe('POST /dsh-backup-transfer/api handler', () => {
  let server;
  let origin;
  let dav;
  let handler;
  const savedChanges = [];

  before(async () => {
    dav = await startDavServer({ username: 'alice', password: 's3cret' });
    const settings = normalizeSettings({ backupName: 'DSH', machineName: '14Air' });
    const client = createHttpWebdavClient({ settings });
    handler = createWebdavHandler({
      client,
      secret: secretStore,
      profile: () => ({ name: 'test', dir: fakeProfileDir }),
      settings,
      editSettings: async (change) => { savedChanges.push(change); },
    });
    server = http.createServer((request, response) => {
      const pathname = new URL(request.url, 'http://placeholder').pathname;
      if (pathname !== ROUTE_PATH) {
        response.writeHead(404);
        response.end('not found');
        return;
      }
      Promise.resolve(handler(request, response)).catch((error) => {
        response.writeHead(500);
        response.end(String(error));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    await dav.close();
  });

  const post = (body, headers = {}) => fetch(`${origin}${ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  test('info reports naming, profile and remembered secret', async () => {
    const info = await post({ action: 'info' });
    assert.equal(info.status, 200);
    const body = await info.json();
    assert.equal(body.ok, true);
    assert.equal(body.backupName, 'DSH');
    assert.equal(body.machineName, '14Air');
    assert.equal(body.profileName, 'test');
    assert.equal(body.secret, null);
  });

  test('backup uploads a timestamped zip; restore writes it back', async () => {
    const url = `http://127.0.0.1:${dav.port}/dav/dsh/`;
    const upload = await post({ action: 'backup', url, username: 'alice', password: 's3cret', remember: false });
    assert.equal(upload.status, 200);
    const uploadBody = await upload.json();
    assert.equal(uploadBody.ok, true);
    assert.match(uploadBody.file.name, /^DSH_14Air_\d{14}\.zip$/);
    assert.equal(uploadBody.file.url, `http://127.0.0.1:${dav.port}/dav/dsh/${uploadBody.file.name}`);
    assert.equal(uploadBody.archive.plugins, 1);
    assert.ok(uploadBody.archive.files >= 5);
    const put = dav.state.requests.find(entry => entry.method === 'PUT' && entry.path === `/dav/dsh/${uploadBody.file.name}`);
    assert.ok(put, 'the backup was uploaded under the timestamped name');
    const zipEntries = readZip(dav.state.files.get(`/dav/dsh/${uploadBody.file.name}`));
    assert.equal(JSON.parse(zipEntries.get('manifest.json').data.toString('utf8')).format, 'dsh-profile-backup');
    assert.equal(JSON.parse(zipEntries.get('backup-info.json').data.toString('utf8')).format, 'dsh-webdav-archive');
    assert.deepEqual(zipEntries.get('plugins/demo-plugin/index.js').data.toString('utf8'), 'module.exports = 1;\n');
    assert.equal(zipEntries.has('profile/.dsh-market/webdav.json'), false, 'the password file is never archived');

    // Two backups in a row write two distinct timestamped files.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const second = await post({ action: 'backup', url, username: 'alice', password: 's3cret', remember: false });
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.notEqual(secondBody.file.name, uploadBody.file.name);

    // Change a profile file locally, then restore the archive over it.
    writeFileSync(join(fakeProfileDir, 'settings.txt'), 'changed-locally\n');
    const restore = await post({ action: 'restore', url: uploadBody.file.url, username: 'alice', password: 's3cret', remember: false });
    assert.equal(restore.status, 200);
    const restoreBody = await restore.json();
    assert.equal(restoreBody.ok, true);
    assert.equal(restoreBody.restartRequired, true);
    assert.equal(restoreBody.scope, 'full');
    assert.deepEqual(restoreBody.restored.plugins, ['demo-plugin']);
    assert.deepEqual(restoreBody.restored.errors, []);
    assert.equal(readFileSync(join(fakeProfileDir, 'settings.txt'), 'utf8'), 'hello\nworld\n');
    assert.equal(readFileSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'index.js'), 'utf8'), 'module.exports = 1;\n');

    // Config-only restore leaves plugin files untouched.
    writeFileSync(join(fakeProfileDir, 'settings.txt'), 'changed-again\n');
    rmSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'index.js'), { force: true });
    const configRestore = await post({ action: 'restore', url: uploadBody.file.url, username: 'alice', password: 's3cret', remember: false, scope: 'config' });
    assert.equal(configRestore.status, 200);
    const configBody = await configRestore.json();
    assert.equal(configBody.scope, 'config');
    assert.deepEqual(configBody.restored.plugins, []);
    assert.equal(readFileSync(join(fakeProfileDir, 'settings.txt'), 'utf8'), 'hello\nworld\n');
    assert.equal(existsSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'index.js')), false);
    // Put the plugin file back for later tests.
    writeFileSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'index.js'), 'module.exports = 1;\n');
  });

  test('delete removes a listed backup and refuses targets outside the folder', async () => {
    const dir = `http://127.0.0.1:${dav.port}/dav/dsh/`;
    const upload = await post({ action: 'backup', url: dir, username: 'alice', password: 's3cret', remember: false });
    assert.equal(upload.status, 200);
    const { file } = await upload.json();
    assert.equal(dav.state.files.has(`/dav/dsh/${file.name}`), true);

    // A non-.zip target and a sibling folder are rejected before any request.
    const bad = await post({ action: 'delete', url: dir, username: 'alice', password: 's3cret', target: `${dir}notes.json` });
    assert.equal(bad.status, 400);
    const outside = await post({ action: 'delete', url: dir, username: 'alice', password: 's3cret', target: `http://127.0.0.1:${dav.port}/dav/other/${file.name}` });
    assert.equal(outside.status, 400);
    const missingTarget = await post({ action: 'delete', url: dir, username: 'alice', password: 's3cret' });
    assert.equal(missingTarget.status, 400);
    assert.equal(dav.state.files.has(`/dav/dsh/${file.name}`), true, 'no file was deleted by a refused request');

    const deleted = await post({ action: 'delete', url: dir, username: 'alice', password: 's3cret', target: file.url });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).ok, true);
    assert.equal(dav.state.files.has(`/dav/dsh/${file.name}`), false, 'the backup was removed from the server');
    const deleteRequest = dav.state.requests.findLast(entry => entry.method === 'DELETE' && entry.path === `/dav/dsh/${file.name}`);
    assert.ok(deleteRequest, 'a DELETE request reached the WebDAV server');
    assert.equal(deleteRequest.authorization, `Basic ${Buffer.from('alice:s3cret').toString('base64')}`);

    // Deleting the same file again reports the server's 404.
    const again = await post({ action: 'delete', url: dir, username: 'alice', password: 's3cret', target: file.url });
    assert.equal(again.status, 400);
    assert.match((await again.json()).error, /404|不存在/);

    // The file no longer appears in the listing.
    const listed = await post({ action: 'list', url: dir, username: 'alice', password: 's3cret' });
    assert.equal(listed.status, 200);
    assert.equal((await listed.json()).files.some(entry => entry.name === file.name), false);
  });

  test('picked-plugin backup actions list plugins, upload and export a subset', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'handler-picked-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'handler-picked', private: true, dependencies: { alpha: '1.0.0', beta: '1.0.0' } }));
    writeFileSync(join(dir, 'settings.txt'), 'picked\n');
    for (const plugin of ['alpha', 'beta']) {
      mkdirSync(join(dir, 'node_modules', plugin), { recursive: true });
      writeFileSync(join(dir, 'node_modules', plugin, 'index.js'), plugin);
    }
    const settings = normalizeSettings({ backupName: 'DSH', machineName: '14Air' });
    const client = createHttpWebdavClient({ settings });
    const localHandler = createWebdavHandler({
      client,
      secret: secretStore,
      profile: () => ({ name: 'picked', dir }),
      settings,
      editSettings: async () => {},
    });
    const localServer = http.createServer((request, response) => {
      Promise.resolve(localHandler(request, response)).catch((error) => { response.writeHead(500); response.end(String(error)); });
    });
    await new Promise(resolve => localServer.listen(0, '127.0.0.1', resolve));
    const localOrigin = `http://127.0.0.1:${localServer.address().port}`;
    const localPost = (body) => fetch(`${localOrigin}${ROUTE_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: localOrigin }, body: JSON.stringify(body),
    });
    try {
      const listed = await localPost({ action: 'pluginsLocal' });
      assert.equal(listed.status, 200);
      const listedBody = await listed.json();
      assert.deepEqual(listedBody.plugins.map((plugin) => plugin.name), ['alpha', 'beta']);
      assert.ok(listedBody.plugins.every((plugin) => plugin.files >= 1 && plugin.bytes > 0));

      const dirUrl = `http://127.0.0.1:${dav.port}/dav/picked/`;
      const upload = await localPost({ action: 'backup-plugin', url: dirUrl, username: 'alice', password: 's3cret', plugins: ['alpha', 'beta'] });
      assert.equal(upload.status, 200);
      const uploadBody = await upload.json();
      assert.deepEqual(uploadBody.plugins, ['alpha', 'beta']);
      assert.match(uploadBody.file.name, /^DSH-picked-2_14Air_\d{14}\.zip$/);
      const stored = dav.state.files.get(`/dav/picked/${uploadBody.file.name}`);
      assert.ok(stored, 'the picked archive was uploaded');
      const entries = readZip(stored);
      assert.equal(entries.has('plugins/alpha/index.js'), true);
      assert.equal(entries.has('plugins/beta/index.js'), true);

      // One plugin only.
      const single = await localPost({ action: 'backup-plugin', url: dirUrl, username: 'alice', password: 's3cret', plugins: ['alpha'] });
      assert.equal(single.status, 200);
      const singleBody = await single.json();
      assert.match(singleBody.file.name, /^DSH-alpha_14Air_\d{14}\.zip$/);
      const singleEntries = readZip(dav.state.files.get(`/dav/picked/${singleBody.file.name}`));
      assert.equal(singleEntries.has('plugins/alpha/index.js'), true);
      assert.equal(singleEntries.has('plugins/beta/index.js'), false);

      // Unknown plugin, empty selection and missing selection are refused.
      assert.equal((await localPost({ action: 'backup-plugin', url: dirUrl, username: 'alice', password: 's3cret', plugins: ['nope'] })).status, 400);
      assert.equal((await localPost({ action: 'backup-plugin', url: dirUrl, username: 'alice', password: 's3cret', plugins: [] })).status, 400);
      assert.equal((await localPost({ action: 'backup-plugin', url: dirUrl, username: 'alice', password: 's3cret' })).status, 400);

      // Local export of the picked subset returns a ZIP with only those plugins.
      const exported = await localPost({ action: 'export', plugins: ['beta'] });
      assert.equal(exported.status, 200);
      const exportedBytes = Buffer.from(await exported.arrayBuffer());
      const exportedEntries = readZip(exportedBytes);
      assert.equal(exportedEntries.has('plugins/beta/index.js'), true);
      assert.equal(exportedEntries.has('plugins/alpha/index.js'), false);
      assert.equal(exportedEntries.has('backup-info.json'), true);
      assert.match(exported.headers.get('content-disposition') ?? '', /DSH-beta_14Air_/);
      assert.equal((await localPost({ action: 'export', plugins: ['nope'] })).status, 400);
      // No plugins field still exports the whole profile.
      const whole = await localPost({ action: 'export' });
      const wholeEntries = readZip(Buffer.from(await whole.arrayBuffer()));
      assert.equal(wholeEntries.has('plugins/alpha/index.js'), true);
      assert.equal(wholeEntries.has('plugins/beta/index.js'), true);
    } finally {
      await new Promise(resolve => localServer.close(resolve));
    }
  });

  test('remember / forget use the plugin\'s own secret store; empty password falls back', async () => {
    const url = `http://127.0.0.1:${dav.port}/dav/dsh/`;
    const secretFile = join(process.env.DSH_HOME, 'webdav-backup', 'webdav.json');
    const remember = await post({ action: 'remember', url, username: 'alice', password: 's3cret' });
    assert.equal(remember.status, 200);
    assert.equal(JSON.parse(readFileSync(secretFile, 'utf8')).url, url);
    if (process.platform !== 'win32') {
      assert.equal(statSync(secretFile).mode & 0o777, 0o600);
    }
    const info = await post({ action: 'info' });
    const infoBody = await info.json();
    assert.deepEqual(infoBody.secret, { url, username: 'alice' });
    // Backup without a typed password still authenticates via the remembered one.
    const upload = await post({ action: 'backup', url, username: 'alice', password: '', remember: false });
    assert.equal(upload.status, 200);
    const uploadBody = await upload.json();
    assert.match(uploadBody.file.name, /^DSH_14Air_\d{14}\.zip$/);
    const listed = await post({ action: 'list', url: `http://127.0.0.1:${dav.port}/dav/dsh/`, username: 'alice', password: '' });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.ok(listedBody.files.some(file => file.name === uploadBody.file.name));

    // Restore / plugin listing address a backup by its file URL; the password
    // remembered for the directory must still be used when the box is empty.
    const pluginsWithRemembered = await post({ action: 'plugins', url: uploadBody.file.url, username: 'alice', password: '' });
    assert.equal(pluginsWithRemembered.status, 200, 'plugins action uses the remembered directory password for a file URL');
    const pluginsBody = await pluginsWithRemembered.json();
    assert.ok(pluginsBody.plugins.some(plugin => plugin.name === 'demo-plugin'));

    const restoredWithRemembered = await post({ action: 'restore', url: uploadBody.file.url, username: 'alice', password: '', remember: false, scope: 'config' });
    assert.equal(restoredWithRemembered.status, 200, 'restore uses the remembered directory password for a file URL');

    // Restoring with "remember" stores the directory URL, never the file URL.
    const restoredRemembering = await post({ action: 'restore', url: uploadBody.file.url, username: 'alice', password: 's3cret', remember: true, scope: 'config' });
    assert.equal(restoredRemembering.status, 200);
    const storedAfterRestore = JSON.parse(readFileSync(secretFile, 'utf8'));
    assert.equal(storedAfterRestore.url, url, 'remembered URL is the backup directory, not the file');
    const listedAgain = await post({ action: 'list', url, username: 'alice', password: '' });
    assert.equal(listedAgain.status, 200, 'the remembered directory password still works after a restore');

    // A secret stored as a file URL by an older version is still understood
    // as the directory that contains that file.
    secretStore.writeWebdavSecret({ url: uploadBody.file.url, username: 'alice', password: 's3cret' });
    const listedFromLegacy = await post({ action: 'list', url, username: 'alice', password: '' });
    assert.equal(listedFromLegacy.status, 200, 'a secret stored as a file URL is treated as its directory');
    const restoredFromLegacy = await post({ action: 'restore', url: uploadBody.file.url, username: 'alice', password: '', remember: false, scope: 'config' });
    assert.equal(restoredFromLegacy.status, 200);

    const forget = await post({ action: 'forget' });
    assert.equal(forget.status, 200);
    assert.equal(existsSync(secretFile), false);
  });

  test('legacy file-URL secrets are normalized; dotted directories stay directories', async () => {
    const secretFile = join(process.env.DSH_HOME, 'webdav-backup', 'webdav.json');
    const dir = `http://127.0.0.1:${dav.port}/dav/dsh/`;
    const fileUrl = `${dir}DSH_14Air_20261218000000.zip`;

    // info normalizes a legacy file-URL secret to the directory containing it,
    // so the settings page lists the right folder instead of `...zip/`.
    secretStore.writeWebdavSecret({ url: fileUrl, username: 'alice', password: 's3cret' });
    const info = await post({ action: 'info' });
    assert.equal(info.status, 200);
    const body = await info.json();
    assert.equal(body.secret.url, dir, 'info returns the containing directory, not the legacy file URL');
    const listed = await post({ action: 'list', url: body.secret.url, username: 'alice', password: '' });
    assert.equal(listed.status, 200, 'listing the normalized directory with the remembered password works');

    // A directory whose name contains a dot is not mistaken for a file: the
    // remembered password still matches its backup file URLs.
    const dottedDir = `http://127.0.0.1:${dav.port}/dav/backup.v1`;
    secretStore.writeWebdavSecret({ url: dottedDir, username: 'alice', password: 's3cret' });
    dav.state.files.set('/dav/backup.v1/DSH_14Air_20261218000000.zip', createZip([
      { name: 'backup-info.json', data: Buffer.from(JSON.stringify({ format: 'dsh-webdav-archive', version: 1 })) },
    ]));
    const plugins = await post({ action: 'plugins', url: `${dottedDir}/DSH_14Air_20261218000000.zip`, username: 'alice', password: '' });
    assert.equal(plugins.status, 200, 'a dotted directory matches its backup file URLs');
    assert.deepEqual((await plugins.json()).plugins, []);

    secretStore.clearWebdavSecret();
    assert.equal(existsSync(secretFile), false);
  });

  test('lists only zip backups; test and settings actions work', async () => {
    const listed = await post({ action: 'list', url: `http://127.0.0.1:${dav.port}/dav/dsh/`, username: 'alice', password: 's3cret' });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.equal(listedBody.ok, true);
    const names = listedBody.files.map(file => file.name);
    assert.ok(names.length > 0);
    assert.ok(names.every(name => /\.zip$/i.test(name)));
    assert.ok(!names.some(name => name.endsWith('.json')));

    const tested = await post({ action: 'test', url: `http://127.0.0.1:${dav.port}/dav/dsh/`, username: 'alice', password: 's3cret' });
    assert.equal(tested.status, 200);
    const testedBody = await tested.json();
    assert.equal(testedBody.ok, true);
    assert.ok(testedBody.count > 0);

    const settings = await post({ action: 'settings', backupName: 'NEW', machineName: 'Box' });
    assert.equal(settings.status, 200);
    assert.deepEqual(savedChanges.at(-1), { backupName: 'NEW', machineName: 'Box' });
    const nothing = await post({ action: 'settings' });
    assert.equal(nothing.status, 400);
  });

  test('same-origin gate, malformed bodies and non-POST', async () => {
    const cross = await post({ action: 'forget' }, { origin: 'http://evil.example' });
    assert.equal(cross.status, 403);
    assert.deepEqual(await cross.json(), { ok: false, error: 'untrusted origin' });
    const invalidJson = await post('{not json');
    assert.equal(invalidJson.status, 400);
    const notObject = await post('[]');
    assert.equal(notObject.status, 400);
    const badScope = await post({ action: 'restore', url: 'http://127.0.0.1:1/x.zip', scope: 'configs' });
    assert.equal(badScope.status, 400);
    assert.match((await badScope.json()).error, /scope/);
    const badRawScope = await fetch(`${origin}${ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'fuller', origin },
      body: Buffer.from('not a zip'),
    });
    assert.equal(badRawScope.status, 400);
    assert.match((await badRawScope.json()).error, /scope/);
    const badAction = await post({ action: 'explode' });
    assert.equal(badAction.status, 400);
    const tooLarge = await post(JSON.stringify({ action: 'forget', pad: 'x'.repeat(5000) }));
    assert.equal(tooLarge.status, 413);
    const get = await fetch(`${origin}${ROUTE_PATH}`, { headers: { origin } });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
  });

  test('policy errors and wrong credentials come back as 400 JSON', async () => {
    const blocked = await post({ action: 'backup', url: 'http://169.254.169.254/dav/backup.zip', username: '', password: '' });
    assert.equal(blocked.status, 400);
    const blockedBody = await blocked.json();
    assert.equal(blockedBody.code, 'webdav_private_resolution');
    assert.equal(blockedBody.address, '169.254.169.254');

    const wrongPassword = await post({
      action: 'backup', url: `http://127.0.0.1:${dav.port}/dav/dsh/backup.zip`,
      username: 'alice', password: 'nope', remember: false,
    });
    assert.equal(wrongPassword.status, 400);
    assert.match((await wrongPassword.json()).error, /HTTP 401/);

    // Non-zip content cannot be restored.
    dav.state.files.set('/dav/dsh/legacy.json', Buffer.from(JSON.stringify(makeBackup())));
    const legacy = await post({ action: 'restore', url: `http://127.0.0.1:${dav.port}/dav/dsh/legacy.json`, username: 'alice', password: 's3cret' });
    assert.equal(legacy.status, 400);
    assert.match((await legacy.json()).error, /\.zip/);
  });

  test('export returns the archive bytes; import writes a local zip back', async () => {
    // Export: the raw response body is a valid archive, same format as `backup`.
    const exported = await post({ action: 'export' });
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get('content-type') ?? '', /application\/zip/);
    assert.match(exported.headers.get('content-disposition') ?? '', /filename\*=UTF-8''DSH_14Air_\d{14}\.zip/);
    const bytes = Buffer.from(await exported.arrayBuffer());
    assert.equal(isZipBuffer(bytes), true);
    const entries = readZip(bytes);
    assert.equal(JSON.parse(entries.get('manifest.json').data.toString('utf8')).format, 'dsh-profile-backup');
    assert.equal(JSON.parse(entries.get('backup-info.json').data.toString('utf8')).format, 'dsh-webdav-archive');
    assert.deepEqual(entries.get('plugins/demo-plugin/index.js').data.toString('utf8'), 'module.exports = 1;\n');
    assert.equal(entries.has('profile/.dsh-market/webdav.json'), false, 'the password file is never archived');

    // Import: POST the same bytes as a raw zip body → full write-back.
    writeFileSync(join(fakeProfileDir, 'settings.txt'), 'changed-locally\n');
    const imported = await fetch(`${origin}${ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'full', origin },
      body: bytes,
    });
    assert.equal(imported.status, 200);
    const importedBody = await imported.json();
    assert.equal(importedBody.ok, true);
    assert.equal(importedBody.scope, 'full');
    assert.equal(importedBody.restartRequired, true);
    assert.deepEqual(importedBody.restored.plugins, ['demo-plugin']);
    assert.deepEqual(importedBody.restored.errors, []);
    assert.equal(readFileSync(join(fakeProfileDir, 'settings.txt'), 'utf8'), 'hello\nworld\n');

    // Config-only import leaves plugin files untouched.
    writeFileSync(join(fakeProfileDir, 'settings.txt'), 'changed-again\n');
    const configImport = await fetch(`${origin}${ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'config', origin },
      body: bytes,
    });
    assert.equal(configImport.status, 200);
    const configBody = await configImport.json();
    assert.equal(configBody.scope, 'config');
    assert.deepEqual(configBody.restored.plugins, []);
    assert.equal(readFileSync(join(fakeProfileDir, 'settings.txt'), 'utf8'), 'hello\nworld\n');

    // A non-zip body is rejected by the handler itself.
    const notZip = await fetch(`${origin}${ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip', origin },
      body: Buffer.from('this is not a zip'),
    });
    assert.equal(notZip.status, 400);
    assert.match((await notZip.json()).error, /\.zip/);
  });

  test('local import with an empty plugin selection writes configuration only', async () => {
    const exported = await post({ action: 'export' });
    const bytes = Buffer.from(await exported.arrayBuffer());
    writeFileSync(join(fakeProfileDir, 'settings.txt'), 'changed-locally\n');
    rmSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'index.js'), { force: true });
    // An empty x-dwb-plugins header means "none ticked": only configuration is written.
    const emptySelection = await fetch(`${origin}${ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'full', 'x-dwb-plugins': '', origin },
      body: bytes,
    });
    assert.equal(emptySelection.status, 200);
    const body = await emptySelection.json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.restored.plugins, []);
    assert.equal(readFileSync(join(fakeProfileDir, 'settings.txt'), 'utf8'), 'hello\nworld\n', 'configuration is written');
    assert.equal(existsSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'index.js')), false, 'no plugin file is written when nothing is ticked');
    // Without the header the whole archive is written.
    const whole = await fetch(`${origin}${ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'full', origin },
      body: bytes,
    });
    assert.equal(whole.status, 200);
    assert.deepEqual((await whole.json()).restored.plugins, ['demo-plugin']);
    assert.equal(readFileSync(join(fakeProfileDir, 'node_modules', 'demo-plugin', 'index.js'), 'utf8'), 'module.exports = 1;\n');
  });

  test('local import refuses archives whose uncompressed output exceeds the cap', async () => {
    const strict = createWebdavHandler({
      client: createHttpWebdavClient({ settings: normalizeSettings({ maxArchiveBytes: 1024 * 1024 }) }),
      secret: secretStore,
      profile: () => ({ name: 'test', dir: fakeProfileDir }),
      settings: normalizeSettings({ maxArchiveBytes: 1024 * 1024 }),
      editSettings: async () => {},
    });
    const strictServer = http.createServer((request, response) => {
      strict(request, response).catch((error) => {
        response.writeHead(500);
        response.end(String(error));
      });
    });
    await new Promise(resolve => strictServer.listen(0, '127.0.0.1', resolve));
    const strictOrigin = `http://127.0.0.1:${strictServer.address().port}`;
    try {
      const zip = createZip([
        { name: 'backup-info.json', data: Buffer.from(JSON.stringify({ format: 'dsh-webdav-archive', version: 1 })) },
        { name: 'profile/plugin-data/big.bin', data: Buffer.alloc(4 * 1024 * 1024, 0x41) },
      ]);
      assert.ok(zip.length < 1024 * 1024, 'the compressed archive fits the request cap');
      const response = await fetch(`${strictOrigin}${ROUTE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'config', origin: strictOrigin },
        body: zip,
      });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /uncompressed size limit/);
    } finally {
      await new Promise(resolve => strictServer.close(resolve));
    }
  });
});

describe('profile resolution', () => {
  test('falls back to environment variables', () => {
    const profile = resolveProfile({ get: () => undefined });
    assert.ok(typeof profile.name === 'string' && profile.name.length > 0);
  });
});

after(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousDshHome;
  rmSync(tmpRoot, { recursive: true, force: true });
});
