/**
 * dsh-backup-transfer — host plugin.
 *
 * Standalone WebDAV plugin backup for DSH: backs up the profile configuration
 * and every third-party plugin package as a timestamped ZIP archive to any
 * http:// or https:// WebDAV server (LAN/NAS/self-hosted included), and
 * restores it from the plugin's own Settings panel. No dependency on
 * dshmarket: its own WebDAV client (lib/client.js), its own address policy
 * (lib/policy.js), its own ZIP archive (lib/zip.js + lib/archive.js), its own
 * remembered-password storage (lib/secret.js), and its own Settings entry
 * registered by client.js.
 *
 * How it plugs in:
 *  - registers one exact route, POST /dsh-backup-transfer/api, which WebServer
 *    authorizes (browser login) and dispatches like any other route;
 *  - the client half renders the「插件备份和迁移」Settings section and calls
 *    that route for every action.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHttpWebdavClient } from './lib/client.js';
import { normalizeSettings } from './lib/policy.js';
import { createWebdavHandler } from './lib/routes.js';
import * as secretStore from './lib/secret.js';

export const name = 'dsh-backup-transfer';

/** The exact route this plugin registers for its own handler. */
export const ROUTE_PATH = '/dsh-backup-transfer/api';

function dshHome() {
  const configured = process.env.DSH_HOME;
  return typeof configured === 'string' && configured.trim() !== ''
    ? configured.trim()
    : join(homedir(), '.dsh');
}

/** The profile name and directory DSH itself would use, read at request time. */
export function resolveProfile(ctx) {
  const desktop = ctx.get('desktopProfiles')?.current;
  if (desktop !== undefined && typeof desktop?.name === 'string' && desktop.name !== ''
    && typeof desktop?.dir === 'string' && desktop.dir !== '') {
    return { name: desktop.name, dir: desktop.dir };
  }
  const launched = ctx.get('profileContext');
  if (launched !== undefined && typeof launched?.name === 'string' && launched.name !== ''
    && typeof launched?.dir === 'string' && launched.dir !== '') {
    return { name: launched.name, dir: launched.dir };
  }
  const envName = process.env.DSH_PROFILE;
  const envDir = process.env.DSH_PROFILE_DIR;
  return {
    name: typeof envName === 'string' && envName !== '' ? envName : 'web',
    dir: typeof envDir === 'string' && envDir !== '' ? envDir : undefined,
  };
}

async function start(ctx, settings) {
  const client = createHttpWebdavClient({ settings });
  const editSettings = async (change) => {
    const entry = ctx.fiber.entry;
    const editor = ctx.get('configEditor');
    if (editor === undefined || entry === undefined) {
      throw new Error('当前 profile 无法保存插件配置 / this profile cannot save plugin configuration');
    }
    await editor.edit(entry, (current) => {
      const next = { ...current, ...change };
      normalizeSettings(next); // reject invalid values before persisting
      return next;
    });
  };
  const handle = createWebdavHandler({
    client,
    secret: secretStore,
    profile: () => resolveProfile(ctx),
    settings,
    editSettings,
  });
  const unregister = ctx.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler: handle });
  ctx.logger?.info?.(`[dsh-backup-transfer] WebDAV backup route ready at ${ROUTE_PATH}`);
  return () => unregister();
}

export function apply(ctx, config) {
  const settings = normalizeSettings(config);
  ctx.inject(['webServer'], (hostCtx) => {
    let disposed = false;
    let teardown = () => {};
    hostCtx.effect(() => () => {
      disposed = true;
      teardown();
      teardown = () => {};
    }, 'dsh-backup-transfer: teardown');
    void start(hostCtx, settings).then((cleanup) => {
      if (disposed) cleanup();
      else teardown = cleanup;
    }).catch((error) => {
      ctx.logger?.warn?.(`[dsh-backup-transfer] ${error instanceof Error ? error.message : String(error)}`);
    });
  });
}
