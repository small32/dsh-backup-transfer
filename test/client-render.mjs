// Optional render test for client.js (the Settings panel component).
// react + react-dom are NOT plugin dependencies; install them in a temporary
// folder and run this file from there with the plugin's client.js path:
//   npm install --prefix %TEMP%\dwb-render-test react react-dom
//   set DSHM_WEBDAV_CLIENT=<absolute path to the plugin's client.js>
//   copy test\client-render.mjs %TEMP%\dwb-render-test\ && node %TEMP%\dwb-render-test\client-render.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import React from 'react';
import { renderToString } from 'react-dom/server';

const clientPath = process.env.DSHM_WEBDAV_CLIENT || fileURLToPath(new URL('../client.js', import.meta.url));
const clientCode = readFileSync(clientPath, 'utf8');

let registered = null;
const loaderScope = { window: { __ModuleLoader__: { load(definition) { registered = definition; } } } };
// client.js reads the global `window.__ModuleLoader__`; run it with a stub global.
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

// The panel renders its sections and controls (effects do not run, so no fetch;
// the write-back buttons appear only after a file is selected, so they are not
// asserted here — the list/selection logic is covered by the unit tests).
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

console.log('CLIENT RENDER TESTS OK');
