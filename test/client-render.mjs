// Render tests for client.js (the Settings panel component).
// react, react-dom and jsdom are NOT plugin dependencies; install them in a
// temporary folder and run this file from there with the plugin's client.js:
//   npm install --prefix %TEMP%\dwb-render-test react react-dom jsdom
//   set DSHM_WEBDAV_CLIENT=<absolute path to the plugin's client.js>
//   copy test\client-render.mjs %TEMP%\dwb-render-test\ && node %TEMP%\dwb-render-test\client-render.mjs
//
// Two layers: react-dom/server for the static markup, and a real jsdom mount
// with a stubbed fetch for the interactive settings panel (effects run, the
// plugin checkboxes render, ticking and the picked-plugin buttons work).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import React, { act } from 'react';
import { renderToString } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';

const clientPath = process.env.DSHM_WEBDAV_CLIENT || fileURLToPath(new URL('../client.js', import.meta.url));
const clientCode = readFileSync(clientPath, 'utf8');

// --- DOM for the interactive render -----------------------------------------
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.HTMLAnchorElement.prototype.click = function () {}; // downloads are stubbed

const apiCalls = [];
function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
async function mockFetch(url, init = {}) {
  let body = null;
  if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = null; } }
  apiCalls.push({ url: String(url), body });
  const action = body !== null ? body.action : '';
  if (action === 'info') {
    return jsonResponse({ ok: true, backupName: 'DSH', machineName: '14Air', profileName: 'desktop', secret: { url: 'http://dav.example/backup/', username: 'alice' } });
  }
  if (action === 'pluginsLocal') {
    return jsonResponse({ ok: true, plugins: [
      { name: 'alpha', files: 3, bytes: 1024, symlinked: false },
      { name: 'beta', files: 2, bytes: 512, symlinked: true },
    ] });
  }
  if (action === 'backup-plugin') {
    return jsonResponse({ ok: true, file: { name: 'DSH-alpha_14Air_20261218000000.zip', url: 'http://dav.example/backup/DSH-alpha_14Air_20261218000000.zip' }, plugins: body.plugins ?? [], archive: { plugins: 1, files: 4, skipped: [], skippedCount: 0 } });
  }
  if (action === 'list') {
    return jsonResponse({ ok: true, directory: 'http://dav.example/backup/', files: [
      { name: 'DSH_14Air_20261218000000.zip', url: 'http://dav.example/backup/DSH_14Air_20261218000000.zip', size: 1234, lastModified: Date.now() },
    ] });
  }
  if (action === 'plugins') {
    return jsonResponse({ ok: true, plugins: [{ name: 'alpha', files: 2, bytes: 512, symlinked: false }] });
  }
  if (action === 'restore') {
    return jsonResponse({ ok: true, restartRequired: true, scope: 'full', restored: {
      files: 3, plugins: ['alpha'], skippedPlugins: [], relinkedPlugins: ['alpha'], unrepairedLinks: [], errors: [],
    } });
  }
  if (action === 'export') {
    return {
      ok: true, status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-disposition' ? 'attachment; filename="DSH-alpha_14Air_20261218000000.zip"' : null) },
      blob: async () => ({ size: 1234 }),
    };
  }
  return jsonResponse({ ok: false, error: `unexpected action ${action}` }, 400);
}

let registered = null;
const loaderScope = {
  window: dom.window,
  document: dom.window.document,
  fetch: mockFetch,
  URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
};
loaderScope.window.__ModuleLoader__ = { load(definition) { registered = definition; } };
// client.js reads the global `window.__ModuleLoader__`; run it with a DOM-backed global.
runInNewContext(clientCode, loaderScope);
assert.ok(registered !== null, 'client.js registered a module factory');

const plugin = registered.factory((id) => {
  if (id === 'react') return React;
  throw new Error(`unexpected require('${id}')`);
});
assert.equal(typeof plugin.apply, 'function');

const dictionaries = {};
const components = {};
const ctxStub = {
  effect(fn) { const result = fn(); return typeof result === 'function' ? result : () => {}; },
  locale: {
    register(ns, dicts) { dictionaries[ns] = dicts; return () => {}; },
    bind(ns) { return (key) => dictionaries[ns]?.zh?.[key] ?? key; },
  },
  slots: {
    inject(_name, fn) { return fn(); },
    register(spec, component) {
      components[`${spec.name}:${spec.id}`] = { spec, component };
      return () => {};
    },
  },
};
plugin.apply(ctxStub);

// Dictionaries registered for all three locales, with the nav label.
assert.ok(dictionaries['dsh-backup-transfer'] !== undefined, 'locale dictionaries registered');
for (const lang of ['zh', 'en', 'ja']) {
  assert.ok(typeof dictionaries['dsh-backup-transfer'][lang].nav === 'string', `${lang} nav label`);
}
assert.equal(dictionaries['dsh-backup-transfer'].zh.nav, '插件备份和迁移');
for (const lang of ['zh', 'en', 'ja']) {
  assert.ok(typeof dictionaries['dsh-backup-transfer'][lang].deleteBackup === 'string', `${lang} delete label`);
  assert.ok(typeof dictionaries['dsh-backup-transfer'][lang].confirmDelete === 'string', `${lang} delete confirmation`);
  assert.ok(typeof dictionaries['dsh-backup-transfer'][lang].singleBackup === 'string', `${lang} picked-plugin backup label`);
  assert.ok(typeof dictionaries['dsh-backup-transfer'][lang].uploadPlugin === 'string', `${lang} upload picked label`);
  assert.ok(typeof dictionaries['dsh-backup-transfer'][lang].exportPlugin === 'string', `${lang} export picked label`);
  assert.ok(typeof dictionaries['dsh-backup-transfer'][lang].relinkedPlugins === 'string', `${lang} relinked report label`);
  assert.ok(typeof dictionaries['dsh-backup-transfer'][lang].unrepairedLinks === 'string', `${lang} unrepaired report label`);
}

// The settings section and its icon are registered.
const section = components['settings.section:dsh-backup-transfer'];
const icon = components['settings.section.icon:dsh-backup-transfer'];
assert.ok(section !== undefined, 'settings.section entry registered');
assert.equal(section.spec.order, 45);
assert.ok(icon !== undefined, 'settings.section.icon entry registered');

// The icon renders an SVG.
const iconHtml = renderToString(icon.component({ size: 16 }));
assert.match(iconHtml, /<svg/);

// The panel renders its sections and controls (SSR: effects do not run, so no
// fetch; the plugin list is filled in the interactive mount below).
const t = (key) => dictionaries['dsh-backup-transfer'].zh[key] ?? key;
const html = renderToString(section.component({ t }));
assert.match(html, /插件备份和迁移/);
assert.match(html, /连接 WebDAV/);
assert.match(html, /备份命名/);
assert.match(html, /上传备份/);
assert.match(html, /刷新列表/);
assert.match(html, /记住密码/);
assert.match(html, /本地 ZIP 导入导出/);
assert.match(html, /导出 ZIP（下载到本机）/);
assert.match(html, /type="file"/);
assert.match(html, /type="password"/);
assert.match(html, /type="url"/);
assert.match(html, /dwb-section/);
assert.match(html, /单独备份插件/, 'the picked-plugin backup group is rendered');
assert.ok(!/完整写回所选/.test(html), 'write-back buttons wait for a selection');

// --- interactive mount: effects run against the stubbed API -----------------
const container = dom.window.document.getElementById('root');
const root = createRoot(container);
const settle = async (ms = 30) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };
await act(async () => { root.render(React.createElement(section.component, { t })); });
await settle();

const bodyText = () => container.textContent;
const buttonByText = (label) => [...container.querySelectorAll('button')].find(button => button.textContent === label);
const pluginChecks = () => [...container.querySelectorAll('.dwb-plugin-list input[type="checkbox"]')];

assert.match(bodyText(), /单独备份插件/);
let checks = pluginChecks();
assert.equal(checks.length, 2, 'the profile plugins are rendered as checkboxes');
assert.match(bodyText(), /alpha/);
assert.match(bodyText(), /beta/);
assert.match(bodyText(), /beta · 本地\/链接插件（恢复方式见备份）/, 'a local/linked plugin is marked');
assert.ok(buttonByText('上传所选插件'), 'the upload-picked button is rendered');
assert.ok(buttonByText('导出所选 ZIP'), 'the export-picked button is rendered');
assert.equal(buttonByText('上传所选插件').disabled, true, 'upload stays disabled until a plugin is ticked');
assert.equal(buttonByText('导出所选 ZIP').disabled, true, 'export stays disabled until a plugin is ticked');
assert.equal(checks.every(check => check.checked === false), true, 'nothing is ticked by default');

// Tick alpha → the buttons enable; uploading sends the ticked plugin.
await act(async () => { checks[0].click(); });
assert.equal(pluginChecks()[0].checked, true);
assert.equal(buttonByText('上传所选插件').disabled, false);
assert.equal(buttonByText('导出所选 ZIP').disabled, false);
await act(async () => { buttonByText('上传所选插件').click(); });
await settle();
let uploadCalls = apiCalls.filter(call => call.body !== null && call.body.action === 'backup-plugin');
assert.equal(uploadCalls.length, 1, 'clicking upload called the backup-plugin action');
assert.deepEqual(uploadCalls[0].body.plugins, ['alpha']);
assert.match(bodyText(), /所选插件备份已上传/);

// Tick beta too → both names are sent (multi-select).
checks = pluginChecks();
await act(async () => { checks[1].click(); });
await act(async () => { buttonByText('上传所选插件').click(); });
await settle();
uploadCalls = apiCalls.filter(call => call.body !== null && call.body.action === 'backup-plugin');
assert.deepEqual(uploadCalls.at(-1).body.plugins, ['alpha', 'beta'], 'multi-select sends every ticked plugin');

// Clear all → the buttons disable again.
await act(async () => { buttonByText('全不选').click(); });
assert.equal(buttonByText('上传所选插件').disabled, true);
assert.equal(buttonByText('导出所选 ZIP').disabled, true);
assert.equal(pluginChecks().every(check => check.checked === false), true);

// Tick alpha again → export sends the ticked list.
await act(async () => { pluginChecks()[0].click(); });
await act(async () => { buttonByText('导出所选 ZIP').click(); });
await settle();
const exportCalls = apiCalls.filter(call => call.body !== null && call.body.action === 'export');
assert.equal(exportCalls.length, 1, 'clicking export called the export action');
assert.deepEqual(exportCalls[0].body.plugins, ['alpha']);
assert.match(bodyText(), /所选插件 ZIP 已导出/);

// A restore report with repaired cross-system links must render its count.
await act(async () => { buttonByText('刷新列表').click(); });
await settle();
const backupItem = container.querySelector('.dwb-item');
assert.ok(backupItem, 'the backup list renders an item');
await act(async () => { backupItem.click(); });
await settle();
await act(async () => { buttonByText('完整写回所选').click(); });
await act(async () => { buttonByText('确认完整写回').click(); });
await settle();
assert.match(bodyText(), /1 个插件已重建（跨系统链接已修复）/, 'relinked count is rendered in the restore report');

await act(async () => { root.unmount(); });
console.log('CLIENT RENDER TESTS OK');
