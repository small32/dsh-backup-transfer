// Real Cordis + DSH WebServer integration check for dsh-backup-transfer.
// Run with the DSH Electron runtime (ELECTRON_RUN_AS_NODE=1):
//   $env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE test/integration-webserver.mjs
// It uses a temporary profile directory and DSH_HOME and never touches the
// real profile or the installed dshmarket (the plugin has no dshmarket
// dependency at all).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createZip, readZip } from '../lib/zip.js';

const pluginDir = fileURLToPath(new URL('..', import.meta.url));
const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-backup-transfer-integration-'));
const tmpProfile = join(tmpRoot, 'profile');
mkdirSync(tmpProfile, { recursive: true });
writeFileSync(join(tmpProfile, 'package.json'), JSON.stringify({
  name: 'dsh-profile-integration', private: true, dependencies: { demo: '1.0.0' },
}));
writeFileSync(join(tmpProfile, 'settings.txt'), 'integration\n');
mkdirSync(join(tmpProfile, 'node_modules', 'demo'), { recursive: true });
writeFileSync(join(tmpProfile, 'node_modules', 'demo', 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
writeFileSync(join(tmpProfile, 'node_modules', 'demo', 'index.js'), 'module.exports = "demo";\n');
process.env.DSH_HOME = join(tmpRoot, 'home');
process.env.DSH_PROFILE_DIR = tmpProfile;
process.env.DSH_PROFILE = 'desktop';

function startDavServer({ username, password } = {}) {
  const state = { files: new Map(), collections: new Set(), requests: [] };
  const expected = username === undefined ? null : `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const target = new URL(req.url, 'http://x');
      state.requests.push({ method: req.method, path: target.pathname, authorization: req.headers.authorization });
      if (expected !== null && req.headers.authorization !== expected) {
        res.writeHead(401); res.end('unauthorized'); return;
      }
      if (req.method === 'MKCOL') { state.collections.add(target.pathname); res.writeHead(201); res.end(); return; }
      if (req.method === 'PUT') { state.files.set(target.pathname, body); res.writeHead(201); res.end(); return; }
      if (req.method === 'PROPFIND') {
        const dirPath = target.pathname.endsWith('/') ? target.pathname : `${target.pathname}/`;
        const entries = [`<D:response><D:href>${dirPath}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>`];
        for (const [filePath, stored] of state.files) {
          if (!filePath.startsWith(dirPath)) continue;
          const rest = filePath.slice(dirPath.length);
          if (rest === '' || rest.includes('/')) continue;
          entries.push(`<D:response><D:href>${filePath}</D:href><D:propstat><D:prop><D:resourcetype/>`
            + `<D:getcontentlength>${stored.length}</D:getcontentlength>`
            + `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified></D:prop></D:propstat></D:response>`);
        }
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${entries.join('')}</D:multistatus>`);
        return;
      }
      if (req.method === 'GET') {
        const stored = state.files.get(target.pathname);
        if (stored === undefined) { res.writeHead(404); res.end('missing'); return; }
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': stored.length }); res.end(stored); return;
      }
      res.writeHead(405); res.end();
    });
  });
  return new Promise(done => server.listen(0, '127.0.0.1', () => done({
    state, port: server.address().port, close: () => new Promise(r => server.close(r)),
  })));
}

let root;
let dav;
try {
  const base = join(process.env.DSH_INSTALL_DIR, '..');
  const { Context } = await import(pathToFileURL(join(base, 'cordis', 'lib', 'index.js')).href);
  const { WebServer } = await import(pathToFileURL(join(base, 'dsh-host-webserver', 'lib', 'index.js')).href);
  const plugin = await import(pathToFileURL(join(pluginDir, 'index.js')).href);

  root = new Context();
  const peer = {
    id: 'integration-peer', ctx: root, principal: { kind: 'owner' },
    signal: new AbortController().signal, interactions: 'none', dispose: async () => {},
  };
  // Stand-in for the browser-login admission that DSH normally provides.
  root.on('webserver/authorize', () => ({ kind: 'allow', peer }));
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const webServer = root.get('webServer');
  const origin = webServer.getOrigin();
  console.log('WebServer listening at', origin);
  await root.plugin(plugin, { backupName: 'DSH', machineName: '14Air' });
  let routeReady = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = await fetch(`${origin}${plugin.ROUTE_PATH}`, { method: 'GET', headers: { origin } });
    if (probe.status !== 404) { routeReady = true; console.log('plugin route answered', probe.status, 'on GET'); break; }
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(routeReady, true, 'plugin route was never registered');

  dav = await startDavServer({ username: 'alice', password: 's3cret' });
  const url = `http://127.0.0.1:${dav.port}/dav/dsh/`;
  const post = (path, body) => fetch(`${origin}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body),
  });

  const info = await post(plugin.ROUTE_PATH, { action: 'info' });
  const infoBody = await info.json();
  console.log('POST info ->', info.status, infoBody.backupName, infoBody.machineName, infoBody.profileName);
  assert.equal(info.status, 200);
  assert.equal(infoBody.backupName, 'DSH');
  assert.equal(infoBody.machineName, '14Air');
  assert.equal(infoBody.profileName, 'desktop');

  const upload = await post(plugin.ROUTE_PATH, { action: 'backup', url, username: 'alice', password: 's3cret', remember: false });
  const uploadBody = await upload.json();
  console.log('POST backup ->', upload.status, JSON.stringify(uploadBody.file), JSON.stringify(uploadBody.archive));
  assert.equal(upload.status, 200);
  assert.match(uploadBody.file.name, /^DSH_14Air_\d{14}\.zip$/);
  assert.equal(uploadBody.archive.plugins, 1);
  const zipEntries = readZip(dav.state.files.get(`/dav/dsh/${uploadBody.file.name}`));
  assert.equal(JSON.parse(zipEntries.get('manifest.json').data.toString('utf8')).format, 'dsh-profile-backup');
  assert.equal(zipEntries.get('plugins/demo/index.js').data.toString('utf8'), 'module.exports = "demo";\n');
  assert.equal(dav.state.collections.has('/dav/'), true);
  assert.equal(dav.state.collections.has('/dav/dsh/'), true);

  const listed = await post(plugin.ROUTE_PATH, { action: 'list', url, username: 'alice', password: 's3cret' });
  const listedBody = await listed.json();
  console.log('POST list ->', listed.status, listedBody.files?.map(file => file.name).join(', '));
  assert.equal(listed.status, 200);
  assert.ok(listedBody.files.some(file => file.name === uploadBody.file.name));
  assert.ok(listedBody.files.every(file => file.name.endsWith('.zip')));

  const pluginsListed = await post(plugin.ROUTE_PATH, { action: 'plugins', url: uploadBody.file.url, username: 'alice', password: 's3cret' });
  const pluginsBody = await pluginsListed.json();
  console.log('POST plugins ->', pluginsListed.status, JSON.stringify(pluginsBody.plugins));
  assert.equal(pluginsListed.status, 200);
  assert.deepEqual(pluginsBody.plugins.map((plugin) => plugin.name), ['demo']);
  assert.ok(pluginsBody.plugins[0].files >= 1 && pluginsBody.plugins[0].bytes > 0);

  const tested = await post(plugin.ROUTE_PATH, { action: 'test', url, username: 'alice', password: 's3cret' });
  const testedBody = await tested.json();
  console.log('POST test ->', tested.status, testedBody.ok, testedBody.count);
  assert.equal(tested.status, 200);
  assert.equal(testedBody.ok, true);

  // Full write-back over a locally changed file.
  writeFileSync(join(tmpProfile, 'settings.txt'), 'changed-locally\n');
  const restore = await post(plugin.ROUTE_PATH, {
    action: 'restore', url: uploadBody.file.url, username: 'alice', password: 's3cret', remember: false,
  });
  const restoreBody = await restore.json();
  console.log('POST restore ->', restore.status, JSON.stringify(restoreBody.restored));
  assert.equal(restore.status, 200);
  assert.equal(restoreBody.ok, true);
  assert.equal(restoreBody.restartRequired, true);
  assert.deepEqual(restoreBody.restored.plugins, ['demo']);
  assert.deepEqual(restoreBody.restored.errors, []);
  assert.equal(readFileSync(join(tmpProfile, 'settings.txt'), 'utf8'), 'integration\n');
  assert.equal(readFileSync(join(tmpProfile, 'node_modules', 'demo', 'index.js'), 'utf8'), 'module.exports = "demo";\n');

  // remember / forget with the plugin's own secret store.
  const remember = await post(plugin.ROUTE_PATH, { action: 'remember', url, username: 'alice', password: 's3cret' });
  assert.equal(remember.status, 200);
  const secretFile = join(process.env.DSH_HOME, 'webdav-backup', 'webdav.json');
  assert.ok(readFileSync(secretFile, 'utf8').includes('alice'));
  const backupNoPassword = await post(plugin.ROUTE_PATH, { action: 'backup', url, username: 'alice', password: '', remember: false });
  assert.equal(backupNoPassword.status, 200, 'remembered password is reused');
  // A backup is addressed by its file URL on restore / plugin listing; the
  // password remembered for the directory must still apply.
  const pluginsRemembered = await post(plugin.ROUTE_PATH, { action: 'plugins', url: uploadBody.file.url, username: 'alice', password: '' });
  console.log('POST plugins (remembered password, file URL) ->', pluginsRemembered.status);
  assert.equal(pluginsRemembered.status, 200, 'plugins action uses the remembered directory password for a file URL');
  const restoreRemembered = await post(plugin.ROUTE_PATH, { action: 'restore', url: uploadBody.file.url, username: 'alice', password: '', remember: false, scope: 'config' });
  console.log('POST restore (remembered password, file URL) ->', restoreRemembered.status);
  assert.equal(restoreRemembered.status, 200, 'restore uses the remembered directory password for a file URL');
  const forget = await post(plugin.ROUTE_PATH, { action: 'forget' });
  assert.equal(forget.status, 200);

  // settings cannot be saved without a configEditor in this bare Context.
  const settings = await post(plugin.ROUTE_PATH, { action: 'settings', machineName: 'X' });
  console.log('POST settings (no configEditor) ->', settings.status);
  assert.equal(settings.status, 400);

  const blocked = await post(plugin.ROUTE_PATH, { action: 'backup', url: 'http://169.254.169.254/dav/x.zip', username: '', password: '' });
  const blockedBody = await blocked.json();
  console.log('POST blocked target ->', blocked.status, blockedBody.code, blockedBody.address);
  assert.equal(blocked.status, 400);
  assert.equal(blockedBody.code, 'webdav_private_resolution');

  const cross = await fetch(`${origin}${plugin.ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: JSON.stringify({ action: 'forget' }),
  });
  console.log('POST cross-origin ->', cross.status);
  assert.equal(cross.status, 403);

  // Local export/import: same archive format, through the real WebServer.
  const exported = await fetch(`${origin}${plugin.ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ action: 'export' }),
  });
  assert.equal(exported.status, 200);
  const exportedBytes = Buffer.from(await exported.arrayBuffer());
  const exportedEntries = readZip(exportedBytes);
  assert.equal(JSON.parse(exportedEntries.get('manifest.json').data.toString('utf8')).format, 'dsh-profile-backup');
  console.log('POST export ->', exported.status, exportedBytes.length, 'bytes');

  writeFileSync(join(tmpProfile, 'settings.txt'), 'changed-locally\n');
  const imported = await fetch(`${origin}${plugin.ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'full', origin }, body: exportedBytes,
  });
  const importedBody = await imported.json();
  console.log('POST import ->', imported.status, JSON.stringify(importedBody.restored));
  assert.equal(imported.status, 200);
  assert.equal(importedBody.ok, true);
  assert.deepEqual(importedBody.restored.plugins, ['demo']);
  assert.equal(readFileSync(join(tmpProfile, 'settings.txt'), 'utf8'), 'integration\n');

  // Large-body probe: production archives are tens of MB, so the real
  // WebServer must deliver a big raw zip body to the handler. A non-zip body
  // proves delivery by coming back as the handler's own 400, not a transport
  // error or a WebServer-level rejection.
  const bigBody = Buffer.alloc(30 * 1024 * 1024, 7);
  const big = await fetch(`${origin}${plugin.ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/zip', origin }, body: bigBody,
  });
  console.log('POST large import probe ->', big.status);
  assert.equal(big.status, 400, 'the 30 MB body reached the handler and was rejected as non-zip');

  // Read-only preview of an archive's plugins (the local import picker).
  const previewed = await fetch(`${origin}${plugin.ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/zip', 'x-dwb-preview': '1', origin }, body: exportedBytes,
  });
  const previewedBody = await previewed.json();
  console.log('POST import preview ->', previewed.status, JSON.stringify(previewedBody.plugins));
  assert.equal(previewed.status, 200);
  assert.deepEqual(previewedBody.plugins.map((plugin) => plugin.name), ['demo']);

  // Selective write-back: a two-plugin archive restored with only `alpha`.
  const twoPluginZip = createZip([
    { name: 'backup-info.json', data: Buffer.from(JSON.stringify({ format: 'dsh-webdav-archive', version: 1 })) },
    { name: 'profile/settings.txt', data: Buffer.from('two-plugin\n') },
    { name: 'plugins/alpha/index.js', data: Buffer.from('alpha') },
    { name: 'plugins/beta/index.js', data: Buffer.from('beta') },
  ]);
  writeFileSync(join(tmpProfile, 'settings.txt'), 'changed-locally\n');
  const selectedImport = await fetch(`${origin}${plugin.ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'full', 'x-dwb-plugins': 'alpha', origin }, body: twoPluginZip,
  });
  const selectedBody = await selectedImport.json();
  console.log('POST import selected ->', selectedImport.status, JSON.stringify(selectedBody.restored));
  assert.equal(selectedImport.status, 200);
  assert.deepEqual(selectedBody.restored.plugins, ['alpha']);
  assert.equal(readFileSync(join(tmpProfile, 'node_modules', 'alpha', 'index.js'), 'utf8'), 'alpha');
  assert.equal(existsSync(join(tmpProfile, 'node_modules', 'beta', 'index.js')), false, 'unselected plugin is not written');
  assert.equal(readFileSync(join(tmpProfile, 'settings.txt'), 'utf8'), 'two-plugin\n');

  console.log('INTEGRATION OK');
} finally {
  if (dav) await dav.close();
  if (root) await root.fiber.dispose();
  rmSync(tmpRoot, { recursive: true, force: true });
}
