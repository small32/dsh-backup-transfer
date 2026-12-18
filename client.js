/**
 * Client half of dsh-backup-transfer.
 *
 * Registers the「插件备份和迁移」entry in the Settings panel (the
 * `settings.section` slot, the same mechanism dshmarket uses for its own
 * settings entry) and renders a React panel that drives the host route
 * POST /dsh-backup-transfer/api: connection fields, remembered password,
 * backup naming, upload, backup list, and restore (full write-back or
 * configuration-only) with a two-step confirm.
 */
window.__ModuleLoader__.load({
  id: 'dsh-backup-transfer',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    const NS = 'dsh-backup-transfer';
    const API = '/dsh-backup-transfer/api';

    const DICT = {
      zh: {
        nav: '插件备份和迁移',
        title: '插件备份和迁移',
        subtitle: '把 profile 配置与全部第三方插件打包成带时间戳的 ZIP 压缩包，备份到任意 http:// 或 https:// WebDAV 服务器，或从服务器恢复。',
        connection: '连接 WebDAV',
        urlLabel: 'WebDAV 目录地址',
        urlHint: '填写 WebDAV 文件夹地址，备份文件会写入该文件夹内（文件夹不存在时自动创建），文件名自动生成。',
        usernameLabel: '用户名',
        passwordLabel: '密码',
        rememberLabel: '记住密码',
        saveConnection: '保存连接',
        testConnection: '测试连接',
        clearPassword: '清除密码',
        naming: '备份命名',
        backupNameLabel: '备份基础名',
        machineNameLabel: '机器名',
        namingHint: '备份文件名形如 <基础名>_<机器名>_<时间戳>.zip；保存后插件会自动重新加载。',
        saveNaming: '保存命名',
        backup: '备份',
        uploadBackup: '上传备份',
        restore: '恢复',
        refreshList: '刷新列表',
        listEmpty: '这个目录里还没有 .zip 备份文件。先上传一次备份，或检查地址是否指向正确的目录。',
        restoreFull: '完整写回所选',
        restoreConfig: '仅写回配置',
        confirmFull: '确认完整写回',
        confirmConfig: '确认仅写回配置',
        restoreFullHint: '完整写回会把压缩包里的插件文件与配置直接写回本机，覆盖现有内容。',
        restoreConfigHint: '仅写回配置只覆盖 profile 配置文件，不动插件文件。',
        cancel: '取消',
        backupDone: '备份已上传',
        restored: '写回完成',
        restartNote: '请重启 DSH 使其生效。',
        connectionSaved: '已记住密码',
        connectionCleared: '已清除记住的密码',
        namingSaved: '命名已保存',
        testOk: '连接正常',
        local: '本地 ZIP 导入导出',
        localHint: '导出的 ZIP 与 WebDAV 备份的压缩包格式完全一致，可以互相恢复；导入会把压缩包里的内容写回本机。',
        exportZip: '导出 ZIP（下载到本机）',
        exportDone: 'ZIP 已导出',
        chooseZip: '选择本机 .zip 文件',
        loading: '正在读取…',
        working: '正在处理…',
        files: '个文件',
        plugins: '个插件',
        pluginSelectHint: '勾选要写回的插件（仅「完整写回」生效）；profile 配置总会写回。',
        noPlugins: '这个压缩包里没有第三方插件。',
        selectAll: '全选',
        selectNone: '全不选',
        skippedPlugins: '个插件被跳过（符号链接，保留原样）',
        relinkedPlugins: '个插件已重建（跨系统链接已修复）',
        unrepairedLinks: '个断链保留（需完整写回才能修复）',
        symlinkedMarker: '符号链接，保留原样',
        deleteBackup: '删除',
        confirmDelete: '确认删除',
        deleteHint: '从 WebDAV 服务器永久删除这个备份文件（无法撤销）。',
        deleting: '删除中…',
        deleted: '已删除备份',
        singleBackup: '单独备份插件',
        singleHint: '勾选一个或几个插件，只把它们打包成 ZIP；profile 配置一并写入，恢复时与整包相同（只写回勾选的插件）。',
        noLocalPlugins: '当前 profile 没有检测到第三方插件。',
        selectPlugin: '选择插件',
        uploadPlugin: '上传所选插件',
        exportPlugin: '导出所选 ZIP',
        pluginDone: '所选插件备份已上传',
        pluginExportDone: '所选插件 ZIP 已导出',
      },
      en: {
        nav: 'Plugin Backup & Migration',
        title: 'Plugin Backup & Migration',
        subtitle: 'Pack the profile configuration and every third-party plugin into a timestamped ZIP archive, back it up to any http:// or https:// WebDAV server, and restore it from the server.',
        connection: 'WebDAV connection',
        urlLabel: 'WebDAV folder URL',
        urlHint: 'Enter the WebDAV folder address; backup files are written inside it (the folder is created if missing) and named automatically.',
        usernameLabel: 'Username',
        passwordLabel: 'Password',
        rememberLabel: 'Remember password',
        saveConnection: 'Save connection',
        testConnection: 'Test connection',
        clearPassword: 'Clear password',
        naming: 'Backup naming',
        backupNameLabel: 'Backup base name',
        machineNameLabel: 'Machine name',
        namingHint: 'Backup files are named <base>_<machine>_<timestamp>.zip; saving reloads the plugin.',
        saveNaming: 'Save naming',
        backup: 'Backup',
        uploadBackup: 'Upload backup',
        restore: 'Restore',
        refreshList: 'Refresh list',
        listEmpty: 'No .zip backups in this folder yet. Upload one first, or check that the URL points at the right folder.',
        restoreFull: 'Write back fully',
        restoreConfig: 'Write back config only',
        confirmFull: 'Confirm full write-back',
        confirmConfig: 'Confirm config write-back',
        restoreFullHint: 'Full write-back puts the archive\'s plugin files and configuration onto this machine, overwriting what is there.',
        restoreConfigHint: 'Config-only write-back overwrites profile configuration files only; plugin files stay untouched.',
        cancel: 'Cancel',
        backupDone: 'Backup uploaded',
        restored: 'Write-back complete',
        restartNote: 'Restart DSH for the changes to take effect.',
        connectionSaved: 'Password remembered',
        connectionCleared: 'Remembered password cleared',
        namingSaved: 'Naming saved',
        testOk: 'Connection works',
        local: 'Local ZIP export & import',
        localHint: 'The exported ZIP has exactly the same format as a WebDAV backup, so the two can restore each other; importing writes the archive back onto this machine.',
        exportZip: 'Export ZIP (download)',
        exportDone: 'ZIP exported',
        chooseZip: 'Choose a local .zip file',
        loading: 'Reading…',
        working: 'Working…',
        files: 'files',
        plugins: 'plugins',
        pluginSelectHint: 'Choose which plugins to write back (applies to "write back fully" only); the profile configuration is always written back.',
        noPlugins: 'This archive contains no third-party plugins.',
        selectAll: 'Select all',
        selectNone: 'Clear',
        skippedPlugins: 'plugins skipped (symlinked, kept as-is)',
        relinkedPlugins: 'plugins relinked (cross-system links repaired)',
        unrepairedLinks: 'broken links kept (full write-back needed)',
        symlinkedMarker: 'symlinked, kept as-is',
        deleteBackup: 'Delete',
        confirmDelete: 'Confirm delete',
        deleteHint: 'Permanently delete this backup from the WebDAV server (cannot be undone).',
        deleting: 'Deleting…',
        deleted: 'Backup deleted',
        singleBackup: 'Back up picked plugins',
        singleHint: 'Tick one or several plugins to pack only them into a ZIP; the profile configuration is included too, and restore works like a full archive (only the ticked plugins are written back).',
        noLocalPlugins: 'No third-party plugins were found in this profile.',
        selectPlugin: 'Select a plugin',
        uploadPlugin: 'Upload selected',
        exportPlugin: 'Export selected ZIP',
        pluginDone: 'Selected-plugin backup uploaded',
        pluginExportDone: 'Selected-plugin ZIP exported',
      },
      ja: {
        nav: 'プラグインのバックアップと移行',
        title: 'プラグインのバックアップと移行',
        subtitle: 'profile 設定とすべてのサードパーティプラグインをタイムスタンプ付き ZIP アーカイブに固め、http:// または https:// の WebDAV サーバーへバックアップし、サーバーから復元します。',
        connection: 'WebDAV 接続',
        urlLabel: 'WebDAV フォルダー URL',
        urlHint: 'WebDAV フォルダーのアドレスを入力してください。バックアップファイルはそのフォルダー内に書き込まれます（フォルダーが未作成なら自動作成され）、ファイル名は自動生成されます。',
        usernameLabel: 'ユーザー名',
        passwordLabel: 'パスワード',
        rememberLabel: 'パスワードを記憶する',
        saveConnection: '接続を保存',
        testConnection: '接続をテスト',
        clearPassword: 'パスワードを消去',
        naming: 'バックアップ命名',
        backupNameLabel: 'ベース名',
        machineNameLabel: 'マシン名',
        namingHint: 'バックアップファイル名は <ベース名>_<マシン名>_<タイムスタンプ>.zip。保存するとプラグインが再読み込みされます。',
        saveNaming: '命名を保存',
        backup: 'バックアップ',
        uploadBackup: 'アップロード',
        restore: '復元',
        refreshList: '一覧を更新',
        listEmpty: 'このフォルダーにはまだ .zip バックアップがありません。先にアップロードするか、アドレスが正しいフォルダーを指しているか確認してください。',
        restoreFull: '完全に書き戻す',
        restoreConfig: '設定のみ書き戻す',
        confirmFull: '完全な書き戻しを確認',
        confirmConfig: '設定の書き戻しを確認',
        restoreFullHint: '完全な書き戻しは、アーカイブ内のプラグインファイルと設定をこのマシンに直接書き込み、既存の内容を上書きします。',
        restoreConfigHint: '設定のみの書き戻しは profile 設定ファイルのみを上書きし、プラグインファイルには触れません。',
        cancel: 'キャンセル',
        backupDone: 'バックアップをアップロードしました',
        restored: '書き戻し完了',
        restartNote: 'DSH を再起動すると反映されます。',
        connectionSaved: 'パスワードを記憶しました',
        connectionCleared: '記憶したパスワードを消去しました',
        namingSaved: '命名を保存しました',
        testOk: '接続は正常です',
        local: 'ローカル ZIP 入出力',
        localHint: 'エクスポートされる ZIP は WebDAV バックアップと完全に同一の形式で、互いに復元できます。インポートはアーカイブの内容をこのマシンに書き戻します。',
        exportZip: 'ZIP をエクスポート（ダウンロード）',
        exportDone: 'ZIP をエクスポートしました',
        chooseZip: 'ローカルの .zip ファイルを選択',
        loading: '読み込み中…',
        working: '処理中…',
        files: 'ファイル',
        plugins: 'プラグイン',
        pluginSelectHint: '書き戻すプラグインを選択（「完全に書き戻す」のみ有効）；profile 設定は常に書き戻されます。',
        noPlugins: 'このアーカイブにはサードパーティプラグインがありません。',
        selectAll: 'すべて選択',
        selectNone: 'すべて解除',
        skippedPlugins: 'プラグインをスキップ（シンボリックリンクを維持）',
        relinkedPlugins: 'プラグインを再接続（クロスシステムのリンクを修復）',
        unrepairedLinks: '切れたリンクを維持（完全な書き戻しが必要）',
        symlinkedMarker: 'シンボリックリンク（維持）',
        deleteBackup: '削除',
        confirmDelete: '削除を確認',
        deleteHint: 'WebDAV サーバーからこのバックアップを完全に削除します（取り消せません）。',
        deleting: '削除中…',
        deleted: 'バックアップを削除しました',
        singleBackup: 'プラグインを個別バックアップ',
        singleHint: '1 つまたは複数のプラグインを選んで ZIP に固めます。profile 設定も含まれ、復元は全体バックアップと同じです（選んだプラグインのみ書き戻されます）。',
        noLocalPlugins: 'この profile にサードパーティプラグインはありません。',
        selectPlugin: 'プラグインを選択',
        uploadPlugin: '選択をアップロード',
        exportPlugin: '選択 ZIP をエクスポート',
        pluginDone: '選択プラグインのバックアップをアップロードしました',
        pluginExportDone: '選択プラグインの ZIP をエクスポートしました',
      },
    };

    const STYLE = `
.dwb-section{display:flex;flex-direction:column;gap:20px;padding:4px 2px;max-width:720px}
.dwb-group{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.25));border-radius:12px;padding:16px 18px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dwb-group-title{margin:0 0 4px;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#1f2328)}
.dwb-group-hint{margin:0 0 12px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dwb-field{display:flex;flex-direction:column;gap:4px;margin:10px 0}
.dwb-field label{font-size:12.5px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dwb-field input[type="text"],.dwb-field input[type="url"],.dwb-field input[type="password"]{height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));border-radius:8px;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2,#fff));color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:13px}
.dwb-field input[type="file"]{font:inherit;font-size:13px;color:var(--dsw-alias-label-primary,#1f2328)}
.dwb-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-alias-label-primary,#1f2328);margin:10px 0}
.dwb-plugin-list{display:flex;flex-direction:column;gap:2px;max-height:230px;overflow:auto;padding:2px 0;margin:6px 0}
.dwb-plugin-list .dwb-check{margin:4px 0}
.dwb-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.dwb-btn{font:inherit;font-size:13px;height:32px;padding:0 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));background:transparent;color:var(--dsw-alias-label-primary,inherit);cursor:pointer;white-space:nowrap}
.dwb-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))}
.dwb-btn:disabled{opacity:.5;cursor:default}
.dwb-btn[data-primary]{background:var(--dsw-alias-brand-primary,#3f8aa6);border-color:transparent;color:#fff}
.dwb-btn[data-danger]{background:var(--dsw-alias-state-error-primary,#c0392b);border-color:transparent;color:#fff}
.dwb-msg{margin:10px 0 0;font-size:12.5px;color:var(--dsw-alias-label-secondary,#6b7280);word-break:break-word}
.dwb-msg[data-error]{color:var(--dsw-alias-state-error-primary,#c0392b)}
.dwb-list{list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:6px}
.dwb-item{display:block;width:100%;text-align:left;padding:9px 12px;border:1px solid transparent;border-radius:10px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.dwb-item:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dwb-item[aria-selected="true"]{border-color:var(--dsw-alias-brand-primary,#3f8aa6);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dwb-item-name{display:block;font-size:13px;font-weight:500;word-break:break-all}
.dwb-item-meta{display:block;margin-top:2px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dwb-entry{display:flex;align-items:center;gap:6px}
.dwb-entry .dwb-item{flex:1;min-width:0}
.dwb-delete{font:inherit;font-size:12px;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));background:transparent;color:var(--dsw-alias-state-error-primary,#c0392b);cursor:pointer;white-space:nowrap}
.dwb-delete[data-confirm]{background:var(--dsw-alias-state-error-primary,#c0392b);border-color:transparent;color:#fff}
.dwb-delete:disabled{opacity:.5;cursor:default}
`;

    function post(body) {
      return fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then(async (response) => {
        const data = await response.json().catch(() => null);
        if (!response.ok || data === null || data.ok !== true) {
          throw new Error(data !== null && typeof data.error === 'string' && data.error !== ''
            ? data.error
            : `HTTP ${response.status}`);
        }
        return data;
      });
    }

    function formatBytes(size) {
      if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '';
      if (size < 1024) return `${size} B`;
      if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
      return `${(size / (1024 * 1024)).toFixed(2)} MB`;
    }

    function formatWhen(iso) {
      if (typeof iso !== 'string') return '';
      const time = Date.parse(iso);
      if (!Number.isFinite(time)) return '';
      try {
        return new Date(time).toLocaleString(undefined, {
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        });
      } catch {
        return new Date(time).toLocaleString();
      }
    }

    function Icon({ size = 16 }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true,
        style: { display: 'block', pointerEvents: 'none' },
      },
      h('path', {
        d: 'M12 3a4.5 4.5 0 0 1 4.42 3.6A4 4 0 0 1 16 14.5H7a4 4 0 0 1-.42-7.98A4.5 4.5 0 0 1 12 3Z',
        fill: 'none', stroke: 'currentColor', strokeWidth: '1.6',
      }),
      h('path', {
        d: 'M12 10v8m0 0-3-3m3 3 3-3', fill: 'none', stroke: 'currentColor',
        strokeWidth: '1.6', strokeLinecap: 'round', strokeLinejoin: 'round',
      }));
    }

    function Field({ label, children }) {
      return h('div', { className: 'dwb-field' }, h('label', null, label), children);
    }

    function WebdavBackupSection({ t }) {
      const [url, setUrl] = useState('');
      const [username, setUsername] = useState('');
      const [password, setPassword] = useState('');
      const [remember, setRemember] = useState(true);
      const [backupName, setBackupName] = useState('');
      const [machineName, setMachineName] = useState('');
      const [files, setFiles] = useState(null);
      const [directory, setDirectory] = useState('');
      const [selected, setSelected] = useState(-1);
      const [busy, setBusy] = useState('');
      // Per-group feedback so a result appears right under the buttons that
      // produced it (the panel is tall; a single bottom message is off-screen).
      const [connMsg, setConnMsg] = useState(null);
      const [nameMsg, setNameMsg] = useState(null);
      const [backupMsg, setBackupMsg] = useState(null);
      const [restoreMsg, setRestoreMsg] = useState(null);
      const [armed, setArmed] = useState(null); // 'full' | 'config' | null
      const armTimer = useRef(0);
      const [importFile, setImportFile] = useState(null);
      const [localMsg, setLocalMsg] = useState(null);
      const [armedLocal, setArmedLocal] = useState(null); // 'full' | 'config' | null
      const importTimer = useRef(0);
      // Plugin picker for restore/import: the chosen archive's plugin list plus
      // the user's checkbox selection. `key` marks which backup/file the list
      // belongs to, so re-selecting the same one does not refetch it.
      const [webdavPicker, setWebdavPicker] = useState(null); // { key, list, checked:Set } | null
      const webdavKey = useRef('');
      const [localPicker, setLocalPicker] = useState(null);
      const localKey = useRef('');
      // Delete confirmation is per list row; a second click within five
      // seconds commits the deletion.
      const [armedDelete, setArmedDelete] = useState(-1);
      const deleteTimer = useRef(0);
      // Third-party plugins found in the current profile, for the picked-plugin
      // backup (one or several). Loaded once on mount; `null` means loading.
      const [localPlugins, setLocalPlugins] = useState(null);
      const [selectedPlugins, setSelectedPlugins] = useState([]);

      const disarm = () => {
        setArmed(null);
        window.clearTimeout(armTimer.current);
      };
      const disarmLocal = () => {
        setArmedLocal(null);
        window.clearTimeout(importTimer.current);
      };
      const disarmDelete = () => {
        setArmedDelete(-1);
        window.clearTimeout(deleteTimer.current);
      };
      // Changing connection details invalidates the loaded list so a stale
      // selected URL can never be restored with the new credentials.
      const invalidateConnection = () => {
        setFiles(null);
        setDirectory('');
        setSelected(-1);
        disarm();
        disarmDelete();
        setRestoreMsg(null);
      };

      useEffect(() => {
        let cancelled = false;
        post({ action: 'info' }).then((data) => {
          if (cancelled) return;
          setBackupName(typeof data.backupName === 'string' ? data.backupName : '');
          setMachineName(typeof data.machineName === 'string' ? data.machineName : '');
          if (data.secret !== null && typeof data.secret === 'object') {
            setUrl(typeof data.secret.url === 'string' ? data.secret.url : '');
            setUsername(typeof data.secret.username === 'string' ? data.secret.username : '');
          }
          const target = data.secret !== null && typeof data.secret === 'object' && typeof data.secret.url === 'string'
            ? data.secret.url
            : '';
          // Pass the remembered username explicitly: this runs before React
          // commits setUsername, so loadList's own closure would still see ''.
          const secretUsername = data.secret !== null && typeof data.secret === 'object' && typeof data.secret.username === 'string'
            ? data.secret.username
            : '';
          if (target !== '') void loadList(target, secretUsername, '');
        }).catch((error) => {
          if (!cancelled) setConnMsg({ text: error.message, error: true });
        });
        post({ action: 'pluginsLocal' }).then((data) => {
          if (cancelled) return;
          const list = Array.isArray(data.plugins) ? data.plugins : [];
          setLocalPlugins(list);
        }).catch(() => {
          if (!cancelled) setLocalPlugins([]);
        });
        return () => {
          cancelled = true;
          window.clearTimeout(armTimer.current);
          window.clearTimeout(importTimer.current);
          window.clearTimeout(deleteTimer.current);
        };
      }, []);

      /**
       * List the backup directory. `overrideUsername` / `overridePassword` let
       * callers use values not yet committed to state (e.g. the remembered
       * username read from `info` during mount).
       */
      function loadList(target, overrideUsername, overridePassword) {
        const value = target !== undefined ? target : url;
        const user = overrideUsername !== undefined ? overrideUsername : username;
        const pass = overridePassword !== undefined ? overridePassword : password;
        if (value.trim() === '') return;
        setBusy('list');
        post({ action: 'list', url: value.trim(), username: user, password: pass })
          .then((data) => {
            setFiles(Array.isArray(data.files) ? data.files : []);
            setDirectory(typeof data.directory === 'string' ? data.directory : '');
            setSelected(-1);
            disarm();
            disarmDelete();
            setRestoreMsg(null);
          })
          .catch((error) => {
            setFiles(null);
            setRestoreMsg({ text: error.message, error: true });
          })
          .finally(() => setBusy(''));
      }

      /** Run an action with immediate "working" feedback in its own group. */
      function run(action, body, onDone, setMsg) {
        setBusy(action);
        setMsg({ text: t('working'), error: false });
        post(body)
          .then(onDone)
          .catch((error) => setMsg({ text: error instanceof Error && error.message !== '' ? error.message : String(error), error: true }))
          .finally(() => setBusy(''));
      }

      const saveConnection = () => run('remember', {
        action: 'remember', url: url.trim(), username, password,
      }, () => setConnMsg({ text: t('connectionSaved'), error: false }), setConnMsg);

      const clearPassword = () => run('forget', { action: 'forget' }, () => {
        setPassword('');
        setConnMsg({ text: t('connectionCleared'), error: false });
      }, setConnMsg);

      const testConnection = () => run('test', {
        action: 'test', url: url.trim(), username, password,
      }, (data) => setConnMsg({
        text: `${t('testOk')}: ${data.directory} (${data.count} ${t('files')})`,
        error: false,
      }), setConnMsg);

      const saveNaming = () => run('settings', {
        action: 'settings', backupName: backupName.trim(), machineName: machineName.trim(),
      }, () => setNameMsg({ text: t('namingSaved'), error: false }), setNameMsg);

      const uploadBackup = () => run('backup', {
        action: 'backup', url: url.trim(), username, password, remember,
      }, (data) => {
        const archive = data.archive !== null && typeof data.archive === 'object' ? data.archive : {};
        const skipped = Number(archive.skippedCount) || 0;
        setBackupMsg({
          text: `${t('backupDone')}: ${data.file.name} (${archive.plugins} ${t('plugins')} · ${archive.files} ${t('files')}${skipped > 0 ? ` · ${skipped} skipped` : ''})`,
          error: skipped > 0,
        });
        // Deferred so this run's busy flag clears before the list load starts.
        window.setTimeout(() => loadList(url.trim()), 0);
      }, setBackupMsg);

      /** Toggle one plugin in the picked-plugin backup selection. */
      const togglePlugin = (name, checked) => setSelectedPlugins((prev) => {
        const next = new Set(prev);
        if (checked) next.add(name); else next.delete(name);
        return [...next];
      });
      const selectAllPlugins = (all) => setSelectedPlugins(all && localPlugins !== null ? localPlugins.map((plugin) => plugin.name) : []);

      /** Upload a ZIP containing only the picked plugin(s). */
      const uploadPlugin = () => run('backup-plugin', {
        action: 'backup-plugin', url: url.trim(), username, password, remember, plugins: selectedPlugins,
      }, (data) => {
        const archive = data.archive !== null && typeof data.archive === 'object' ? data.archive : {};
        const skipped = Number(archive.skippedCount) || 0;
        setBackupMsg({
          text: `${t('pluginDone')}: ${selectedPlugins.join(', ')} → ${data.file.name} (${archive.files} ${t('files')}${skipped > 0 ? ` · ${skipped} skipped` : ''})`,
          error: skipped > 0,
        });
        window.setTimeout(() => loadList(url.trim()), 0);
      }, setBackupMsg);

      /** Download a ZIP containing only the picked plugin(s) (same archive format). */
      function exportPlugin() {
        if (selectedPlugins.length === 0) return;
        setBusy('export-plugin');
        setBackupMsg({ text: t('working'), error: false });
        fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'export', plugins: selectedPlugins }),
        })
          .then(async (response) => {
            if (!response.ok) {
              const data = await response.json().catch(() => null);
              throw new Error(data !== null && typeof data.error === 'string' && data.error !== ''
                ? data.error : `HTTP ${response.status}`);
            }
            const blob = await response.blob();
            const disposition = response.headers.get('content-disposition') ?? '';
            const starred = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
            const plain = /filename="([^"]+)"/i.exec(disposition);
            let name = `${selectedPlugins.join('_')}.zip`;
            try {
              if (starred !== null) name = decodeURIComponent(starred[1]);
              else if (plain !== null) name = plain[1];
            } catch { /* keep the default name */ }
            const objectUrl = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = objectUrl;
            anchor.download = name;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
            setBackupMsg({ text: `${t('pluginExportDone')}: ${selectedPlugins.join(', ')} → ${name} (${formatBytes(blob.size)})`, error: false });
          })
          .catch((error) => setBackupMsg({
            text: error instanceof Error && error.message !== '' ? error.message : String(error),
            error: true,
          }))
          .finally(() => setBusy(''));
      }

      const chosenFile = selected >= 0 && files !== null && selected < files.length ? files[selected] : null;
      const chosenUrl = chosenFile !== null && typeof chosenFile.url === 'string' ? chosenFile.url : null;

      // Fetch the chosen WebDAV backup's plugin list when a different file is
      // selected, so the user can tick which plugins to write back. Cached by
      // URL, so re-selecting the same backup does not download it again.
      useEffect(() => {
        if (chosenUrl === null) {
          setWebdavPicker(null);
          webdavKey.current = '';
          return;
        }
        if (webdavKey.current === chosenUrl) return;
        webdavKey.current = chosenUrl;
        let cancelled = false;
        setWebdavPicker({ key: chosenUrl, list: null, checked: null });
        post({ action: 'plugins', url: chosenUrl, username, password })
          .then((data) => {
            if (cancelled) return;
            const list = Array.isArray(data.plugins) ? data.plugins : [];
            setWebdavPicker({ key: chosenUrl, list, checked: new Set(list.filter((plugin) => !plugin.symlinked).map((plugin) => plugin.name)) });
          })
          .catch((error) => {
            if (cancelled) return;
            webdavKey.current = '';
            setWebdavPicker(null);
            setRestoreMsg({ text: error instanceof Error ? error.message : String(error), error: true });
          });
        return () => { cancelled = true; };
      }, [chosenUrl]);

      // Same for a locally chosen file: POST it once as a read-only preview to
      // list its plugins; the real import re-sends the bytes with the ticks.
      useEffect(() => {
        if (importFile === null) {
          setLocalPicker(null);
          localKey.current = '';
          return;
        }
        const key = `${importFile.name}:${importFile.size}:${importFile.lastModified}`;
        if (localKey.current === key) return;
        localKey.current = key;
        let cancelled = false;
        setLocalPicker({ key, list: null, checked: null });
        fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/zip', 'x-dwb-preview': '1' },
          body: importFile,
        })
          .then(async (response) => {
            const data = await response.json().catch(() => null);
            if (!response.ok || data === null || data.ok !== true) {
              throw new Error(data !== null && typeof data.error === 'string' && data.error !== '' ? data.error : `HTTP ${response.status}`);
            }
            if (cancelled) return;
            const list = Array.isArray(data.plugins) ? data.plugins : [];
            setLocalPicker({ key, list, checked: new Set(list.filter((plugin) => !plugin.symlinked).map((plugin) => plugin.name)) });
          })
          .catch((error) => {
            if (cancelled) return;
            localKey.current = '';
            setLocalPicker(null);
            setLocalMsg({ text: error instanceof Error ? error.message : String(error), error: true });
          });
        return () => { cancelled = true; };
      }, [importFile]);

      const toggleWebdavPlugin = (name, checked) => setWebdavPicker((prev) => {
        if (prev === null || prev.checked === null) return prev;
        const next = new Set(prev.checked);
        if (checked) next.add(name); else next.delete(name);
        return { ...prev, checked: next };
      });
      const setAllWebdavPlugins = (value) => setWebdavPicker((prev) => {
        if (prev === null || prev.list === null) return prev;
        const writable = prev.list.filter((plugin) => !plugin.symlinked).map((plugin) => plugin.name);
        return { ...prev, checked: value ? new Set(writable) : new Set() };
      });
      const toggleLocalPlugin = (name, checked) => setLocalPicker((prev) => {
        if (prev === null || prev.checked === null) return prev;
        const next = new Set(prev.checked);
        if (checked) next.add(name); else next.delete(name);
        return { ...prev, checked: next };
      });
      const setAllLocalPlugins = (value) => setLocalPicker((prev) => {
        if (prev === null || prev.list === null) return prev;
        const writable = prev.list.filter((plugin) => !plugin.symlinked).map((plugin) => plugin.name);
        return { ...prev, checked: value ? new Set(writable) : new Set() };
      });

      /** The plugin checkbox list rendered under a restore/import button group. */
      const pickerNode = (picker, onToggle, onAll) => {
        if (picker === null) return null;
        if (picker.list === null) return h('p', { className: 'dwb-msg' }, t('loading'));
        if (picker.list.length === 0) return h('p', { className: 'dwb-msg' }, t('noPlugins'));
        return h('div', null,
          h('p', { className: 'dwb-group-hint' }, t('pluginSelectHint')),
          h('div', { className: 'dwb-plugin-list' },
            picker.list.map((plugin) => h('label', { className: 'dwb-check', key: plugin.name },
              h('input', {
                type: 'checkbox',
                checked: plugin.symlinked ? false : picker.checked.has(plugin.name),
                disabled: plugin.symlinked ? true : undefined,
                onChange: plugin.symlinked ? undefined : (event) => onToggle(plugin.name, event.target.checked),
              }),
              h('span', null, plugin.symlinked
                ? `${plugin.name} · ${t('symlinkedMarker')}`
                : `${plugin.name} · ${plugin.files} ${t('files')} · ${formatBytes(plugin.bytes)}`),
            )),
          ),
          h('div', { className: 'dwb-row' },
            h('button', { type: 'button', className: 'dwb-btn', onClick: () => onAll(true) }, t('selectAll')),
            h('button', { type: 'button', className: 'dwb-btn', onClick: () => onAll(false) }, t('selectNone')),
          ),
        );
      };

      /**
       * Two-step delete of one listed backup. The host re-checks that the
       * target is a `.zip` directly inside the current backup folder, so a
       * crafted request cannot delete arbitrary resources on the server.
       */
      function deleteBackup(index) {
        const file = files !== null && index >= 0 && index < files.length ? files[index] : null;
        if (file === null || typeof file.url !== 'string' || busyNow) return;
        if (armedDelete !== index) {
          disarm(); // never leave a restore confirmation armed at the same time
          setArmedDelete(index);
          window.clearTimeout(deleteTimer.current);
          deleteTimer.current = window.setTimeout(disarmDelete, 5000);
          setRestoreMsg({ text: `${t('deleteHint')} ${t('confirmDelete')}?`, error: false });
          return;
        }
        setBusy('delete');
        setRestoreMsg({ text: t('working'), error: false });
        post({ action: 'delete', url: url.trim(), directory, username, password, target: file.url })
          .then(() => {
            setRestoreMsg({ text: `${t('deleted')}: ${file.name}`, error: false });
            setSelected(-1);
            disarm();
            disarmDelete();
            window.setTimeout(() => loadList(url.trim()), 0);
          })
          .catch((error) => {
            disarmDelete();
            setRestoreMsg({
              text: error instanceof Error && error.message !== '' ? error.message : String(error),
              error: true,
            });
          })
          .finally(() => setBusy(''));
      }

      function restore(scope) {
        if (chosenUrl === null) return;
        if (armed !== scope) {
          setArmed(scope);
          window.clearTimeout(armTimer.current);
          armTimer.current = window.setTimeout(disarm, 5000);
          return;
        }
        disarm();
        run('restore', {
          action: 'restore', url: chosenUrl, username, password, remember, scope,
          plugins: scope === 'full' && webdavPicker !== null && webdavPicker.checked !== null
            ? [...webdavPicker.checked]
            : undefined,
        }, (data) => {
          const report = data.restored !== null && typeof data.restored === 'object' ? data.restored : {};
          const parts = [`${t('restored')}: ${typeof report.files === 'number' ? report.files : 0} ${t('files')}`];
          if (scope === 'full' && Array.isArray(report.plugins) && report.plugins.length > 0) {
            parts.push(`${report.plugins.length} ${t('plugins')}`);
          }
          const skippedCount = Array.isArray(report.skippedPlugins) ? report.skippedPlugins.length : 0;
          if (skippedCount > 0) parts.push(`${skippedCount} ${t('skippedPlugins')}`);
          const relinkedCount = Array.isArray(report.relinkedPlugins) ? report.relinkedPlugins.length : 0;
          if (relinkedCount > 0) parts.push(`${relinkedCount} ${t('relinkedPlugins')}`);
          const unrepairedCount = Array.isArray(report.unrepairedLinks) ? report.unrepairedLinks.length : 0;
          if (unrepairedCount > 0) parts.push(`${unrepairedCount} ${t('unrepairedLinks')}`);
          const failureCount = Array.isArray(report.errors) ? report.errors.length : 0;
          if (failureCount > 0) parts.push(`${failureCount} failed`);
          setRestoreMsg({ text: `${parts.join(' · ')}. ${t('restartNote')}`, error: failureCount > 0 });
        }, setRestoreMsg);
      }

      /** Build the archive on the host and save it through the browser. */
      function downloadZip() {
        setBusy('export');
        setLocalMsg({ text: t('working'), error: false });
        fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'export' }),
        })
          .then(async (response) => {
            if (!response.ok) {
              const data = await response.json().catch(() => null);
              throw new Error(data !== null && typeof data.error === 'string' && data.error !== ''
                ? data.error
                : `HTTP ${response.status}`);
            }
            const blob = await response.blob();
            const disposition = response.headers.get('content-disposition') ?? '';
            const skipped = Number(response.headers.get('x-dsh-backup-transfer-skipped') ?? '0') || 0;
            const starred = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
            const plain = /filename="([^"]+)"/i.exec(disposition);
            let name = 'backup.zip';
            try {
              if (starred !== null) name = decodeURIComponent(starred[1]);
              else if (plain !== null) name = plain[1];
            } catch { /* keep the default name */ }
            const objectUrl = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = objectUrl;
            anchor.download = name;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
            setLocalMsg({
              text: `${t('exportDone')}: ${name} (${formatBytes(blob.size)}${skipped > 0 ? ` · ${skipped} skipped` : ''})`,
              error: skipped > 0,
            });
          })
          .catch((error) => setLocalMsg({
            text: error instanceof Error && error.message !== '' ? error.message : String(error),
            error: true,
          }))
          .finally(() => setBusy(''));
      }

      /**
       * Import a locally chosen ZIP. The file bytes are POSTed as the raw
       * request body (content type `application/zip`); the host writes them
       * back exactly like a WebDAV restore. Two-step confirm, like restore.
       */
      function importLocal(scope) {
        if (importFile === null) return;
        if (armedLocal !== scope) {
          setArmedLocal(scope);
          window.clearTimeout(importTimer.current);
          importTimer.current = window.setTimeout(disarmLocal, 5000);
          return;
        }
        disarmLocal();
        setBusy('import');
        setLocalMsg({ text: t('working'), error: false });
        fetch(API, {
          method: 'POST',
          headers: {
            'content-type': 'application/zip',
            'x-dwb-scope': scope,
            ...(scope === 'full' && localPicker !== null && localPicker.checked !== null
              ? { 'x-dwb-plugins': [...localPicker.checked].join(',') }
              : {}),
          },
          body: importFile,
        })
          .then(async (response) => {
            const data = await response.json().catch(() => null);
            if (!response.ok || data === null || data.ok !== true) {
              throw new Error(data !== null && typeof data.error === 'string' && data.error !== ''
                ? data.error
                : `HTTP ${response.status}`);
            }
            const report = data.restored !== null && typeof data.restored === 'object' ? data.restored : {};
            const parts = [`${t('restored')}: ${typeof report.files === 'number' ? report.files : 0} ${t('files')}`];
            if (scope === 'full' && Array.isArray(report.plugins) && report.plugins.length > 0) {
              parts.push(`${report.plugins.length} ${t('plugins')}`);
            }
            const skippedCount = Array.isArray(report.skippedPlugins) ? report.skippedPlugins.length : 0;
            if (skippedCount > 0) parts.push(`${skippedCount} ${t('skippedPlugins')}`);
            const relinkedCount = Array.isArray(report.relinkedPlugins) ? report.relinkedPlugins.length : 0;
            if (relinkedCount > 0) parts.push(`${relinkedCount} ${t('relinkedPlugins')}`);
            const unrepairedCount = Array.isArray(report.unrepairedLinks) ? report.unrepairedLinks.length : 0;
            if (unrepairedCount > 0) parts.push(`${unrepairedCount} ${t('unrepairedLinks')}`);
            const failureCount = Array.isArray(report.errors) ? report.errors.length : 0;
            if (failureCount > 0) parts.push(`${failureCount} failed`);
            setLocalMsg({ text: `${parts.join(' · ')}. ${t('restartNote')}`, error: failureCount > 0 });
            setImportFile(null);
          })
          .catch((error) => setLocalMsg({
            text: error instanceof Error && error.message !== '' ? error.message : String(error),
            error: true,
          }))
          .finally(() => setBusy(''));
      }

      const busyNow = busy !== '';
      const armLabel = armed === 'full' ? t('confirmFull') : t('confirmConfig');
      const statusNode = (msg) => (msg !== null
        ? h('p', { className: 'dwb-msg', 'data-error': msg.error ? '' : undefined }, msg.text)
        : null);

      return h('div', { className: 'dwb-section' },
      h('style', null, STYLE),
      h('div', null,
        h('h2', { className: 'dwb-group-title' }, t('title')),
        h('p', { className: 'dwb-group-hint' }, t('subtitle')),
      ),
      h('section', { className: 'dwb-group' },
        h('h3', { className: 'dwb-group-title' }, t('connection')),
        Field({ label: t('urlLabel'), children: h('input', {
          type: 'url', value: url, placeholder: 'http://192.168.1.10:5005/dav/',
          onChange: (event) => { setUrl(event.target.value); invalidateConnection(); }, disabled: busyNow,
        }) }),
        h('p', { className: 'dwb-group-hint' }, t('urlHint')),
        Field({ label: t('usernameLabel'), children: h('input', {
          type: 'text', value: username, autoComplete: 'username',
          onChange: (event) => { setUsername(event.target.value); invalidateConnection(); }, disabled: busyNow,
        }) }),
        Field({ label: t('passwordLabel'), children: h('input', {
          type: 'password', value: password, autoComplete: 'current-password',
          onChange: (event) => { setPassword(event.target.value); invalidateConnection(); }, disabled: busyNow,
        }) }),
        h('label', { className: 'dwb-check' },
          h('input', { type: 'checkbox', checked: remember, onChange: (event) => setRemember(event.target.checked) }),
          t('rememberLabel')),
        h('div', { className: 'dwb-row' },
          h('button', { type: 'button', className: 'dwb-btn', onClick: saveConnection, disabled: busyNow || url.trim() === '' || username === '' || password === '' }, t('saveConnection')),
          h('button', { type: 'button', className: 'dwb-btn', onClick: testConnection, disabled: busyNow || url.trim() === '' }, t('testConnection')),
          h('button', { type: 'button', className: 'dwb-btn', onClick: clearPassword, disabled: busyNow }, t('clearPassword')),
        ),
        statusNode(connMsg),
      ),
      h('section', { className: 'dwb-group' },
        h('h3', { className: 'dwb-group-title' }, t('naming')),
        h('p', { className: 'dwb-group-hint' }, t('namingHint')),
        h('div', { className: 'dwb-row' },
          Field({ label: t('backupNameLabel'), children: h('input', {
            type: 'text', value: backupName, onChange: (event) => setBackupName(event.target.value), disabled: busyNow,
          }) }),
          Field({ label: t('machineNameLabel'), children: h('input', {
            type: 'text', value: machineName, onChange: (event) => setMachineName(event.target.value), disabled: busyNow,
          }) }),
        ),
        h('div', { className: 'dwb-row' },
          h('button', { type: 'button', className: 'dwb-btn', onClick: saveNaming, disabled: busyNow }, t('saveNaming')),
        ),
        statusNode(nameMsg),
      ),
      h('section', { className: 'dwb-group' },
        h('h3', { className: 'dwb-group-title' }, t('backup')),
        h('div', { className: 'dwb-row' },
          h('button', {
            type: 'button', className: 'dwb-btn', 'data-primary': busyNow ? undefined : '',
            onClick: uploadBackup, disabled: busyNow || url.trim() === '',
          }, busy === 'backup' ? t('working') : t('uploadBackup')),
        ),
        h('h3', { className: 'dwb-group-title', style: { marginTop: '18px' } }, t('singleBackup')),
        h('p', { className: 'dwb-group-hint' }, t('singleHint')),
        localPlugins === null
          ? h('p', { className: 'dwb-msg' }, t('loading'))
          : localPlugins.length === 0
            ? h('p', { className: 'dwb-msg' }, t('noLocalPlugins'))
            : h('div', null,
              h('div', { className: 'dwb-plugin-list' },
                localPlugins.map((plugin) => h('label', { className: 'dwb-check', key: plugin.name },
                  h('input', {
                    type: 'checkbox',
                    checked: selectedPlugins.includes(plugin.name),
                    onChange: (event) => togglePlugin(plugin.name, event.target.checked),
                    disabled: busyNow,
                  }),
                  h('span', null, plugin.symlinked ? `${plugin.name} · ${t('symlinkedMarker')}` : plugin.name),
                )),
              ),
              h('div', { className: 'dwb-row' },
                h('button', { type: 'button', className: 'dwb-btn', onClick: () => selectAllPlugins(true), disabled: busyNow }, t('selectAll')),
                h('button', { type: 'button', className: 'dwb-btn', onClick: () => selectAllPlugins(false), disabled: busyNow }, t('selectNone')),
              ),
              h('div', { className: 'dwb-row' },
                h('button', {
                  type: 'button', className: 'dwb-btn',
                  onClick: uploadPlugin,
                  disabled: busyNow || url.trim() === '' || selectedPlugins.length === 0,
                }, busy === 'backup-plugin' ? t('working') : t('uploadPlugin')),
                h('button', {
                  type: 'button', className: 'dwb-btn',
                  onClick: exportPlugin,
                  disabled: busyNow || selectedPlugins.length === 0,
                }, busy === 'export-plugin' ? t('working') : t('exportPlugin')),
              ),
            ),
        statusNode(backupMsg),
      ),
      h('section', { className: 'dwb-group' },
        h('h3', { className: 'dwb-group-title' }, t('restore')),
        h('div', { className: 'dwb-row' },
          h('button', { type: 'button', className: 'dwb-btn', onClick: () => loadList(), disabled: busyNow || url.trim() === '' }, busy === 'list' ? t('loading') : t('refreshList')),
        ),
        files === null
          ? (busy === 'list' ? h('p', { className: 'dwb-msg' }, t('loading')) : null)
          : files.length === 0
            ? h('p', { className: 'dwb-msg' }, t('listEmpty'))
            : h('ul', { className: 'dwb-list' },
              files.map((file, index) => h('li', { key: `${file.name}-${index}` },
                h('div', { className: 'dwb-entry' },
                  h('button', {
                    type: 'button', className: 'dwb-item',
                    'aria-selected': index === selected ? 'true' : 'false',
                    onClick: () => { setSelected(index); disarm(); disarmDelete(); },
                  },
                  h('span', { className: 'dwb-item-name' }, file.name),
                  h('span', { className: 'dwb-item-meta' },
                    [formatBytes(file.size), formatWhen(file.lastModified)].filter(part => part !== '').join(' · '),
                  )),
                  h('button', {
                    type: 'button', className: 'dwb-delete',
                    'data-confirm': armedDelete === index ? '' : undefined,
                    title: t('deleteHint'),
                    onClick: () => deleteBackup(index),
                    disabled: busyNow,
                  }, busy === 'delete' && armedDelete === index ? t('deleting') : armedDelete === index ? t('confirmDelete') : t('deleteBackup')),
                ))),
        ),
        pickerNode(webdavPicker, toggleWebdavPlugin, setAllWebdavPlugins),
        chosenUrl !== null
          ? h('div', { className: 'dwb-row' },
            h('button', {
              type: 'button',
              className: 'dwb-btn',
              'data-danger': armed === 'full' ? '' : undefined,
              onClick: () => restore('full'),
              disabled: busyNow,
              title: t('restoreFullHint'),
            }, armed === 'full' ? armLabel : t('restoreFull')),
            h('button', {
              type: 'button',
              className: 'dwb-btn',
              'data-danger': armed === 'config' ? '' : undefined,
              onClick: () => restore('config'),
              disabled: busyNow,
              title: t('restoreConfigHint'),
            }, armed === 'config' ? armLabel : t('restoreConfig')),
            armed !== null
              ? h('button', { type: 'button', className: 'dwb-btn', onClick: disarm }, t('cancel'))
              : null,
          )
          : null,
        statusNode(restoreMsg),
      ),
      h('section', { className: 'dwb-group' },
        h('h3', { className: 'dwb-group-title' }, t('local')),
        h('p', { className: 'dwb-group-hint' }, t('localHint')),
        h('div', { className: 'dwb-row' },
          h('button', { type: 'button', className: 'dwb-btn', onClick: downloadZip, disabled: busyNow },
            busy === 'export' ? t('working') : t('exportZip')),
        ),
        Field({ label: t('chooseZip'), children: h('input', {
          type: 'file', accept: '.zip', disabled: busyNow,
          onChange: (event) => {
            setImportFile(event.target.files !== null && event.target.files.length > 0 ? event.target.files[0] : null);
            event.target.value = ''; // allow re-selecting the same file after a successful import
            disarmLocal();
            setLocalMsg(null);
          },
        }) }),
        importFile !== null
          ? h('div', null,
            h('p', { className: 'dwb-msg' }, importFile.name),
            pickerNode(localPicker, toggleLocalPlugin, setAllLocalPlugins),
            h('div', { className: 'dwb-row' },
              h('button', {
                type: 'button',
                className: 'dwb-btn',
                'data-danger': armedLocal === 'full' ? '' : undefined,
                onClick: () => importLocal('full'),
                disabled: busyNow,
                title: t('restoreFullHint'),
              }, armedLocal === 'full' ? t('confirmFull') : t('restoreFull')),
              h('button', {
                type: 'button',
                className: 'dwb-btn',
                'data-danger': armedLocal === 'config' ? '' : undefined,
                onClick: () => importLocal('config'),
                disabled: busyNow,
                title: t('restoreConfigHint'),
              }, armedLocal === 'config' ? t('confirmConfig') : t('restoreConfig')),
              armedLocal !== null
                ? h('button', { type: 'button', className: 'dwb-btn', onClick: disarmLocal }, t('cancel'))
                : null,
            ))
          : null,
        statusNode(localMsg),
      ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), 'dsh-backup-transfer: dictionaries');
        const t = ctx.locale.bind(NS);
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
          { name: 'settings.section.icon', id: 'dsh-backup-transfer' },
          (owner = {}) => h(Icon, { size: owner.size ?? 16 }),
        ));
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-backup-transfer',
          order: 45,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({ t }),
        }, () => h(WebdavBackupSection, { t })));
      },
    };
  },
});
