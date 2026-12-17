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
  name: 'dsh-profile-integration', private: true,
  dependencies: { demo: '1.0.0', extra: '1.0.0' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'demo', 'extra'] } },
}));
writeFileSync(join(tmpProfile, 'settings.txt'), 'integration\n');
mkdirSync(join(tmpProfile, 'node_modules', 'demo'), { recursive: true });
writeFileSync(join(tmpProfile, 'node_modules', 'demo', 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
writeFileSync(join(tmpProfile, 'node_modules', 'demo', 'index.js'), 'module.exports = "demo";\n');
mkdirSync(join(tmpProfile, 'node_modules', 'extra'), { recursive: true });
writeFileSync(join(tmpProfile, 'node_modules', 'extra', 'index.js'), 'module.exports = "extra";\n');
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
      if (req.method === 'DELETE') {
        if (!state.files.has(target.pathname)) { res.writeHead(404); res.end('missing'); return; }
        state.files.delete(target.pathname); res.writeHead(204); res.end(); return;
      }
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
  assert.equal(uploadBody.archive.plugins, 2);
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
  assert.deepEqual(pluginsBody.plugins.map((plugin) => plugin.name), ['demo', 'extra']);
  assert.ok(pluginsBody.plugins[0].files >= 1 && pluginsBody.plugins[0].bytes > 0);

  // Delete one backup, through the real WebServer, then verify it is gone.
  // Use a separate folder so the main backup stays available to later checks.
  const trashDir = `http://127.0.0.1:${dav.port}/dav/dsh-trash/`;
  const disposable = await post(plugin.ROUTE_PATH, { action: 'backup', url: trashDir, username: 'alice', password: 's3cret', remember: false });
  assert.equal(disposable.status, 200);
  const disposableBody = await disposable.json();
  const outside = await post(plugin.ROUTE_PATH, { action: 'delete', url: trashDir, username: 'alice', password: 's3cret', target: uploadBody.file.url });
  console.log('POST delete (outside folder) ->', outside.status);
  assert.equal(outside.status, 400, 'a backup outside the listed folder cannot be deleted');
  assert.equal(dav.state.files.has(`/dav/dsh-trash/${disposableBody.file.name}`), true, 'refused delete left the backup alone');
  const removed = await post(plugin.ROUTE_PATH, { action: 'delete', url: trashDir, username: 'alice', password: 's3cret', target: disposableBody.file.url });
  console.log('POST delete ->', removed.status);
  assert.equal(removed.status, 200);
  assert.equal(dav.state.files.has(`/dav/dsh-trash/${disposableBody.file.name}`), false, 'the DELETE request removed the file');
  assert.ok(dav.state.requests.some(entry => entry.method === 'DELETE' && entry.path === `/dav/dsh-trash/${disposableBody.file.name}`), 'a real DELETE reached the WebDAV server');

  // Picked-plugin backup: list local plugins, upload only the chosen subset.
  const localPlugins = await post(plugin.ROUTE_PATH, { action: 'pluginsLocal' });
  const localPluginsBody = await localPlugins.json();
  console.log('POST pluginsLocal ->', localPlugins.status, localPluginsBody.plugins?.map(entry => entry.name).join(', '));
  assert.equal(localPlugins.status, 200);
  assert.deepEqual(localPluginsBody.plugins.map(entry => entry.name), ['demo', 'extra']);

  const pickedUpload = await post(plugin.ROUTE_PATH, { action: 'backup-plugin', url, username: 'alice', password: 's3cret', remember: false, plugins: ['demo', 'extra'] });
  const pickedUploadBody = await pickedUpload.json();
  console.log('POST backup-plugin (2 plugins) ->', pickedUpload.status, JSON.stringify(pickedUploadBody.file));
  assert.equal(pickedUpload.status, 200);
  assert.deepEqual(pickedUploadBody.plugins, ['demo', 'extra']);
  assert.match(pickedUploadBody.file.name, /^DSH-picked-2_14Air_\d{14}\.zip$/);
  const pickedEntries = readZip(dav.state.files.get(`/dav/dsh/${pickedUploadBody.file.name}`));
  assert.equal(pickedEntries.has('plugins/demo/index.js'), true);
  assert.equal(pickedEntries.has('plugins/extra/index.js'), true);
  assert.ok(pickedEntries.has('profile/package.json'));
  assert.ok(pickedEntries.has('backup-info.json'));
  assert.ok(pickedEntries.has('manifest.json'));

  const oneUpload = await post(plugin.ROUTE_PATH, { action: 'backup-plugin', url, username: 'alice', password: 's3cret', remember: false, plugins: ['extra'] });
  const oneUploadBody = await oneUpload.json();
  console.log('POST backup-plugin (1 plugin) ->', oneUpload.status, JSON.stringify(oneUploadBody.file));
  assert.equal(oneUpload.status, 200);
  assert.match(oneUploadBody.file.name, /^DSH-extra_14Air_\d{14}\.zip$/);
  const oneEntries = readZip(dav.state.files.get(`/dav/dsh/${oneUploadBody.file.name}`));
  assert.equal(oneEntries.has('plugins/extra/index.js'), true);
  assert.equal(oneEntries.has('plugins/demo/index.js'), false, 'unpicked plugin is left out');
  // Its archive lists just that plugin for restore.
  const oneListed = await post(plugin.ROUTE_PATH, { action: 'plugins', url: oneUploadBody.file.url, username: 'alice', password: 's3cret' });
  assert.deepEqual((await oneListed.json()).plugins.map(entry => entry.name), ['extra']);

  // The picked archive is self-consistent: manifest, profile/package.json,
  // plugins/ and backup-info.json all name only the picked plugin.
  const oneManifest = JSON.parse(oneEntries.get('manifest.json').data.toString('utf8'));
  const oneManifestPkg = oneManifest.files.find(file => file.path === 'package.json').json;
  assert.deepEqual(Object.keys(oneManifestPkg.dependencies), ['extra']);
  assert.deepEqual(oneManifestPkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'extra']);
  const oneInfo = JSON.parse(oneEntries.get('backup-info.json').data.toString('utf8'));
  assert.equal(oneInfo.pluginCount, 1);
  assert.deepEqual(oneInfo.pickedPlugins, ['extra']);
  const oneProfilePkg = JSON.parse(oneEntries.get('profile/package.json').data.toString('utf8'));
  assert.deepEqual(Object.keys(oneProfilePkg.dependencies), ['extra']);
  assert.deepEqual(oneProfilePkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'extra']);

  // Restoring the one-plugin archive writes only that plugin and merges its
  // dependency into the existing profile package.json (other deps stay).
  writeFileSync(join(tmpProfile, 'node_modules', 'extra', 'index.js'), 'locally-changed');
  const oneRestore = await post(plugin.ROUTE_PATH, { action: 'restore', url: oneUploadBody.file.url, username: 'alice', password: 's3cret', remember: false });
  const oneRestoreBody = await oneRestore.json();
  console.log('POST restore (picked archive) ->', oneRestore.status, JSON.stringify(oneRestoreBody.restored));
  assert.equal(oneRestore.status, 200);
  assert.deepEqual(oneRestoreBody.restored.plugins, ['extra']);
  assert.equal(readFileSync(join(tmpProfile, 'node_modules', 'extra', 'index.js'), 'utf8'), 'module.exports = "extra";\n');
  const mergedPkg = JSON.parse(readFileSync(join(tmpProfile, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(mergedPkg.dependencies).sort(), ['demo', 'extra'], 'existing dependencies survive a picked-archive restore');
  assert.deepEqual(mergedPkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'demo', 'extra']);

  assert.equal((await post(plugin.ROUTE_PATH, { action: 'backup-plugin', url, username: 'alice', password: 's3cret', plugins: ['nope'] })).status, 400);
  assert.equal((await post(plugin.ROUTE_PATH, { action: 'backup-plugin', url, username: 'alice', password: 's3cret', plugins: [] })).status, 400);

  // Local export of a picked subset.
  const pickedExport = await post(plugin.ROUTE_PATH, { action: 'export', plugins: ['extra'] });
  assert.equal(pickedExport.status, 200);
  const pickedExportBytes = Buffer.from(await pickedExport.arrayBuffer());
  const pickedExportEntries = readZip(pickedExportBytes);
  assert.equal(pickedExportEntries.has('plugins/extra/index.js'), true);
  assert.equal(pickedExportEntries.has('plugins/demo/index.js'), false);
  console.log('POST export (picked) ->', pickedExport.status, pickedExportBytes.length, 'bytes');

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
  assert.deepEqual(restoreBody.restored.plugins, ['demo', 'extra']);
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

  // A legacy secret stored as a backup file URL: info must normalize it so the
  // settings page lists the containing directory instead of `...zip/`.
  writeFileSync(secretFile, JSON.stringify({ url: uploadBody.file.url, username: 'alice', password: 's3cret' }));
  const legacyInfo = await post(plugin.ROUTE_PATH, { action: 'info' });
  const legacyInfoBody = await legacyInfo.json();
  console.log('POST info (legacy file-URL secret) ->', legacyInfoBody.secret?.url);
  assert.equal(legacyInfoBody.secret.url, url, 'info normalizes a legacy file URL to its directory');
  const legacyList = await post(plugin.ROUTE_PATH, { action: 'list', url: legacyInfoBody.secret.url, username: 'alice', password: '' });
  console.log('POST list (legacy secret, normalized directory) ->', legacyList.status);
  assert.equal(legacyList.status, 200, 'listing with the normalized directory and remembered password works');

  // A directory whose name contains a dot is not mistaken for a file: the
  // remembered password still matches its backup file URLs.
  const dottedDirUrl = `http://127.0.0.1:${dav.port}/dav/backup.v1`;
  const dottedRemember = await post(plugin.ROUTE_PATH, { action: 'remember', url: dottedDirUrl, username: 'alice', password: 's3cret' });
  assert.equal(dottedRemember.status, 200);
  dav.state.files.set('/dav/backup.v1/DSH_14Air_20261218000000.zip', dav.state.files.get(`/dav/dsh/${uploadBody.file.name}`));
  const dottedPlugins = await post(plugin.ROUTE_PATH, { action: 'plugins', url: `${dottedDirUrl}/DSH_14Air_20261218000000.zip`, username: 'alice', password: '' });
  console.log('POST plugins (dotted directory, file URL, empty password) ->', dottedPlugins.status);
  assert.equal(dottedPlugins.status, 200, 'a dotted directory matches its backup file URLs');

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
  assert.deepEqual(importedBody.restored.plugins, ['demo', 'extra']);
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
  assert.deepEqual(previewedBody.plugins.map((plugin) => plugin.name), ['demo', 'extra']);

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

  // Local import with none ticked (empty x-dwb-plugins header) writes
  // configuration only, even for a one-plugin archive.
  writeFileSync(join(tmpProfile, 'settings.txt'), 'changed-locally\n');
  writeFileSync(join(tmpProfile, 'node_modules', 'extra', 'index.js'), 'locally-changed');
  const oneZipBytes = dav.state.files.get(`/dav/dsh/${oneUploadBody.file.name}`);
  const emptySelection = await fetch(`${origin}${plugin.ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/zip', 'x-dwb-scope': 'full', 'x-dwb-plugins': '', origin }, body: oneZipBytes,
  });
  const emptySelectionBody = await emptySelection.json();
  console.log('POST import (none ticked) ->', emptySelection.status, JSON.stringify(emptySelectionBody.restored));
  assert.equal(emptySelection.status, 200);
  assert.deepEqual(emptySelectionBody.restored.plugins, [], 'nothing ticked writes no plugin');
  assert.equal(readFileSync(join(tmpProfile, 'settings.txt'), 'utf8'), 'integration\n', 'configuration is still written');
  assert.equal(readFileSync(join(tmpProfile, 'node_modules', 'extra', 'index.js'), 'utf8'), 'locally-changed', 'the plugin file is left untouched');

  console.log('INTEGRATION OK');
} finally {
  if (dav) await dav.close();
  if (root) await root.fiber.dispose();
  rmSync(tmpRoot, { recursive: true, force: true });
}
