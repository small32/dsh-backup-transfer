/**
 * The POST /dsh-backup-transfer/api handler.
 *
 * Standalone: no dshmarket route rewriting, no dshmarket DOM. The client
 * Settings panel calls this one endpoint for every action:
 *
 *   info      → current backupName / machineName / profile / remembered secret
 *   remember  → store the WebDAV password for this directory + user
 *   forget    → delete the stored password
 *   settings  → save backupName / machineName into the plugin's own config
 *   test      → PROPFIND the directory to verify the connection
 *   backup    → build the ZIP archive and PUT it under a timestamped name
 *   list      → PROPFIND the backup directory → { directory, files }
 *   plugins   → GET the chosen ZIP and list the plugin packages inside it
 *               ({ name, files, bytes }[]) for the restore plugin picker
 *   restore   → GET the chosen ZIP and write it back onto the profile
 *               (`scope: 'full'` plugin files + config, `'config'` config only;
 *               an optional `plugins: string[]` restricts which plugins `full`
 *               writes back)
 *   export    → build the ZIP archive and return it as the raw response body
 *               (the browser saves it as a local file; same format as `backup`)
 *
 * A request whose content type is `application/zip` is the **local import**:
 * the raw body is the ZIP archive itself, the scope comes from the
 * `x-dwb-scope` header (`full` or `config`), and the response is the same
 * write-back report `restore` returns. `x-dwb-preview: 1` turns it into a
 * read-only listing of the archive's plugins; `x-dwb-plugins: a,b,c` restricts
 * which plugins a `full` write-back restores. The archive format is identical
 * to the WebDAV backup, so an exported ZIP can be imported and vice versa.
 *
 * The route inherits WebServer's login requirement; same-origin requests only.
 */
import { collectArchive, extractForRestore, listArchivePlugins, listProfilePlugins } from './archive.js';
import { backupFileName, containingDirectoryUrlOf, directoryUrlOf, isBackupFileInDirectory, sameDirectory } from './policy.js';
import { isZipBuffer } from './zip.js';

const MAX_BODY_BYTES = 4096;

function sendJson(response, status, body, extraHeaders) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  response.end(JSON.stringify(body));
}

/** Browser fetch sends `Origin`; non-browser clients (curl) send none and rely on login auth. */
function sameOrigin(request) {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  await new Promise((resolveBody, reject) => {
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error('request body is too large');
        error.statusCode = 413;
        // Pause instead of destroying so the 413 response can still reach the
        // client; the handler answers with `connection: close`.
        request.pause();
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    request.once('end', resolveBody);
    request.once('error', reject);
  });
  const raw = Buffer.concat(chunks);
  if (raw.length === 0) return null;
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('invalid JSON request body');
  }
}

/** Read a raw (non-JSON) request body up to `maxBytes`; same 413 behaviour. */
async function readRawBody(request, maxBytes) {
  const chunks = [];
  let size = 0;
  await new Promise((resolveBody, reject) => {
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const error = new Error('导入的压缩包过大 / the imported archive is too large');
        error.statusCode = 413;
        request.pause();
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    request.once('end', resolveBody);
    request.once('error', reject);
  });
  return Buffer.concat(chunks);
}

/** RFC 6266 content-disposition with an ASCII fallback and a UTF-8 name. */
function attachmentDisposition(fileName) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * @param options.client - `createHttpWebdavClient()` result.
 * @param options.secret - `{ readWebdavSecret, writeWebdavSecret, clearWebdavSecret }`.
 * @param options.profile - returns `{ name, dir }` for the active profile.
 * @param options.settings - normalized plugin settings.
 * @param options.editSettings - `(change) => Promise<void>` persisting plugin config.
 */
export function createWebdavHandler({ client, secret, profile, settings, editSettings }) {
  const { readWebdavSecret, writeWebdavSecret, clearWebdavSecret } = secret;

  /**
   * The remembered password for this user. A password remembered for the same
   * WebDAV directory and user is used when the typed password is empty, because
   * a backup URL changes every run (timestamps). `url` may be the directory
   * itself (test/list/backup) or a backup file inside it (restore/plugins), so
   * both are matched against the remembered directory.
   */
  function rememberedPassword(url, username) {
    if (username === '') return '';
    const stored = readWebdavSecret();
    if (stored === null || stored.username !== username) return '';
    // Older versions could store a backup file URL when "remember" was used
    // during a restore; treat that as the directory that contains it.
    const storedDirectory = containingDirectoryUrlOf(stored.url) ?? stored.url;
    if (sameDirectory(storedDirectory, url)) return stored.password;
    // `url` may be a backup file inside the remembered directory (restore/plugins).
    const containingDirectory = containingDirectoryUrlOf(url);
    if (containingDirectory !== null && sameDirectory(storedDirectory, containingDirectory)) return stored.password;
    return '';
  }

  return async function handleWebdav(request, response) {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' });
      response.end();
      return;
    }
    if (!sameOrigin(request)) return sendJson(response, 403, { ok: false, error: 'untrusted origin' });

    // Local import: the request body **is** the ZIP archive.
    const contentType = typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : '';
    if (contentType.startsWith('application/zip') || contentType.startsWith('application/octet-stream')) {
      const requestedScope = request.headers['x-dwb-scope'];
      if (requestedScope !== undefined && requestedScope !== 'full' && requestedScope !== 'config') {
        request.resume();
        return sendJson(response, 400, { ok: false, error: 'invalid restore scope' });
      }
      const scope = requestedScope === undefined ? 'full' : requestedScope;
      let bytes;
      try {
        bytes = await readRawBody(request, settings.maxArchiveBytes);
      } catch (error) {
        const status = error.statusCode === 413 ? 413 : 400;
        return sendJson(response, status, { ok: false, error: error instanceof Error ? error.message : String(error) },
          status === 413 ? { connection: 'close' } : undefined);
      }
      try {
        if (!isZipBuffer(bytes)) {
          throw new Error('导入的文件不是本插件生成的 .zip 压缩包。 / the selected file is not a .zip archive produced by this plugin.');
        }
        const active = profile();
        if (request.headers['x-dwb-preview'] === '1') {
          return sendJson(response, 200, { ok: true, plugins: listArchivePlugins(bytes, { profileDir: active.dir }) });
        }
        // The header is present whenever the settings page has a loaded plugin
        // picker: an empty value means "none ticked" (write configuration only),
        // while an absent header means "no selection sent" (write everything).
        const pluginsHeader = request.headers['x-dwb-plugins'];
        const pluginSelection = typeof pluginsHeader === 'string'
          ? pluginsHeader.split(',').map((part) => part.trim()).filter((part) => part !== '')
          : null;
        const report = extractForRestore(bytes, active.dir, {
          scope, maxBytes: settings.maxArchiveBytes, plugins: pluginSelection,
        });
        return sendJson(response, 200, { ok: true, restored: report, restartRequired: true, scope });
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }

    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      const status = error.statusCode === 413 ? 413 : 400;
      return sendJson(response, status, { ok: false, error: error instanceof Error ? error.message : String(error) },
        status === 413 ? { connection: 'close' } : undefined);
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(response, 400, { ok: false, error: 'invalid WebDAV request body' });
    }

    const url = typeof body.url === 'string' ? body.url : '';
    const username = typeof body.username === 'string' ? body.username : '';
    const typed = typeof body.password === 'string' ? body.password : '';

    try {
      if (body.action === 'info') {
        const active = profile();
        const stored = readWebdavSecret();
        return sendJson(response, 200, {
          ok: true,
          backupName: settings.backupName,
          machineName: settings.machineName,
          profileName: typeof active.name === 'string' ? active.name : null,
          // Older versions could store a backup file URL; report the directory
          // that contains it so the settings page lists the right folder.
          secret: stored === null ? null : { url: containingDirectoryUrlOf(stored.url) ?? stored.url, username: stored.username },
        });
      }
      if (body.action === 'remember') {
        if (typed === '' || url === '') return sendJson(response, 400, { ok: false, error: 'nothing to remember' });
        // Always store the directory URL (a typed backup file URL is demoted),
        // so the secret store's invariant is "url names a directory".
        writeWebdavSecret({ url: containingDirectoryUrlOf(url) ?? url, username, password: typed });
        return sendJson(response, 200, { ok: true });
      }
      if (body.action === 'forget') {
        clearWebdavSecret();
        return sendJson(response, 200, { ok: true });
      }
      if (body.action === 'settings') {
        const change = {};
        if (body.backupName !== undefined) change.backupName = body.backupName;
        if (body.machineName !== undefined) change.machineName = body.machineName;
        if (Object.keys(change).length === 0) return sendJson(response, 400, { ok: false, error: 'nothing to save' });
        await editSettings(change);
        return sendJson(response, 200, { ok: true });
      }
      if (body.action === 'pluginsLocal') {
        const active = profile();
        return sendJson(response, 200, { ok: true, plugins: listProfilePlugins(active.dir) });
      }

      /**
       * A `plugins` array (one or several names) narrows an export/backup to
       * those plugins. Absent or empty means the whole profile.
       */
      function pickedPlugins(body, active) {
        if (!Array.isArray(body.plugins)) return { names: null, error: null };
        const names = [...new Set(body.plugins.filter(name => typeof name === 'string' && name !== ''))];
        if (names.length === 0) return { names: null, error: 'no plugin selected / 没有选中插件' };
        const available = new Set(listProfilePlugins(active.dir).map(entry => entry.name));
        const unknown = names.filter(name => !available.has(name));
        if (unknown.length > 0) return { names: null, error: `unknown plugin: ${unknown.join(', ')} / 找不到这个插件` };
        return { names, error: null };
      }

      if (body.action === 'export') {
        const active = profile();
        const picked = pickedPlugins(body, active);
        if (picked.error !== null) return sendJson(response, 400, { ok: false, error: picked.error });
        const one = picked.names;
        const archive = collectArchive({ profile: active, settings, now: new Date(), plugins: one });
        const nameSettings = one === null ? settings : {
          ...settings,
          backupName: one.length === 1
            ? `${settings.backupName}-${one[0].replace(/[^A-Za-z0-9_.-]/g, '_')}`
            : `${settings.backupName}-picked-${one.length}`,
        };
        response.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': attachmentDisposition(backupFileName(nameSettings)),
          'content-length': String(archive.bytes.length),
          'x-dsh-backup-transfer-skipped': String((archive.info.skipped ?? []).length),
          'cache-control': 'no-store',
        });
        response.end(archive.bytes);
        return;
      }

      const password = typed !== '' ? typed : rememberedPassword(url, username);
      if (body.action === 'test') {
        const listing = await client.listBackups(url, username, password);
        return sendJson(response, 200, { ok: true, directory: listing.directoryUrl, count: listing.files.length });
      }
      if (body.action === 'list') {
        const listing = await client.listBackups(url, username, password);
        return sendJson(response, 200, { ok: true, directory: listing.directoryUrl, files: listing.files });
      }
      if (body.action === 'delete') {
        const target = typeof body.target === 'string' ? body.target : '';
        // Validate against the directory the list was built from (which may be
        // a redirect target); credentials still come from the typed URL.
        const listDirectory = typeof body.directory === 'string' && body.directory !== '' ? body.directory : url;
        const directory = directoryUrlOf(listDirectory);
        if (directory === null || !isBackupFileInDirectory(target, directory)) {
          return sendJson(response, 400, {
            ok: false,
            error: '只能删除当前备份目录里的 .zip 备份文件。 / only a .zip backup directly inside the current backup folder can be deleted.',
          });
        }
        await client.deleteBackup(target, username, password);
        return sendJson(response, 200, { ok: true, deleted: target });
      }
      if (body.action === 'plugins') {
        const active = profile();
        const bytes = await client.downloadBytes(url, username, password);
        if (!isZipBuffer(bytes)) {
          throw new Error('只能读取本插件生成的 .zip 压缩包备份。 / only .zip backups produced by this plugin can be read.');
        }
        return sendJson(response, 200, { ok: true, plugins: listArchivePlugins(bytes, { profileDir: active.dir }) });
      }
      if (body.action === 'backup-plugin') {
        const active = profile();
        const picked = pickedPlugins(body, active);
        if (picked.error !== null || picked.names === null) {
          return sendJson(response, 400, { ok: false, error: picked.error ?? 'no plugin selected / 没有选中插件' });
        }
        const names = picked.names;
        const archive = collectArchive({ profile: active, settings, now: new Date(), plugins: names });
        const settingsForName = {
          ...settings,
          backupName: names.length === 1
            ? `${settings.backupName}-${names[0].replace(/[^A-Za-z0-9_.-]/g, '_')}`
            : `${settings.backupName}-picked-${names.length}`,
        };
        const target = client.backupTarget(url, new Date(), settingsForName);
        await client.uploadBytes(target.url, username, password, archive.bytes);
        if (body.remember === true && typed !== '') writeWebdavSecret({ url, username, password: typed });
        return sendJson(response, 200, {
          ok: true,
          file: { name: target.fileName, url: target.url },
          plugins: names,
          archive: {
            plugins: archive.info.pluginCount,
            files: archive.info.fileCount,
            skipped: archive.info.skipped ?? [],
            skippedCount: (archive.info.skipped ?? []).length,
          },
        });
      }
      if (body.action === 'backup') {
        const active = profile();
        const archive = collectArchive({ profile: active, settings, now: new Date() });
        const target = client.backupTarget(url);
        await client.uploadBytes(target.url, username, password, archive.bytes);
        if (body.remember === true && typed !== '') writeWebdavSecret({ url, username, password: typed });
        return sendJson(response, 200, {
          ok: true,
          file: { name: target.fileName, url: target.url },
          archive: {
            plugins: archive.info.pluginCount,
            files: archive.info.fileCount,
            skipped: archive.info.skipped ?? [],
            skippedCount: (archive.info.skipped ?? []).length,
          },
        });
      }
      if (body.action === 'restore') {
        if (body.scope !== undefined && body.scope !== 'full' && body.scope !== 'config') {
          return sendJson(response, 400, { ok: false, error: 'invalid restore scope' });
        }
        const scope = body.scope === undefined ? 'full' : body.scope;
        const active = profile();
        const bytes = await client.downloadBytes(url, username, password);
        if (!isZipBuffer(bytes)) {
          throw new Error('只能恢复本插件生成的 .zip 压缩包备份。 / only .zip backups produced by this plugin can be restored.');
        }
        const pluginSelection = Array.isArray(body.plugins) ? body.plugins : null;
        const report = extractForRestore(bytes, active.dir, {
          scope, maxBytes: settings.maxArchiveBytes, plugins: pluginSelection,
        });
        // `url` here is the backup file URL; remember the directory so a later
        // restore/plugin listing of a backup file still finds the password.
        if (body.remember === true && typed !== '') writeWebdavSecret({ url: containingDirectoryUrlOf(url) ?? url, username, password: typed });
        return sendJson(response, 200, { ok: true, restored: report, restartRequired: true, scope });
      }
      return sendJson(response, 400, { ok: false, error: 'invalid WebDAV action' });
    } catch (error) {
      const details = error !== null && typeof error === 'object' && typeof error.code === 'string'
        ? { code: error.code, ...(error.address === undefined ? {} : { address: error.address }) }
        : {};
      return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error), ...details });
    }
  };
}
