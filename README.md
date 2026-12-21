# dsh-backup-transfer（插件备份和迁移）

> **协议说明：** 本项目协议包含附加限制条款，禁止 Anthropic（Claude）及其关联公司、子公司使用本项目代码，详见 [NO-CLAUDE.md](NO-CLAUDE.md)。
> **License note:** The license of this project includes an additional restriction prohibiting use by Anthropic (Claude), its affiliates and subsidiaries. See [NO-CLAUDE.md](NO-CLAUDE.md).


DSH 的独立备份插件：在 **设置 → 插件备份和迁移** 里，把 profile 配置与**全部第三方插件**打包成带时间戳的 ZIP 压缩包，备份到任意 `http://` 或 `https://` WebDAV 服务器（局域网 NAS、路由器、自建服务器均可），并可从服务器任选一个备份**完整写回**本机或**仅写回配置**。

**不依赖 dshmarket**：自带 WebDAV 客户端（http 与 https 同策略）、自带 ZIP 编解码、自带密码存储、自带设置页入口。原先挂在 dshmarket 备份页里的 `dshmarket-http-webdav` 已被本插件取代。

**English:** A standalone DSH plugin. In **Settings → Plugin Backup & Migration** it packs the profile configuration and every third-party plugin into a timestamped ZIP archive (`<backupName>_<machineName>_<YYYYMMDDHHMMSS>.zip`) and uploads it to any `http://` or `https://` WebDAV server (LAN NAS and self-hosted included). Restore lists the folder's `.zip` backups (newest first) and either writes the whole archive back onto this machine (plugin files + configuration, restart DSH afterwards) or restores configuration only. It has no dependency on dshmarket: its own WebDAV client (one address policy for http and https), its own ZIP codec, its own password store, and its own Settings panel entry. HTTP Basic auth only; plain HTTP sends backup contents and the password unencrypted.

## 功能

- **设置里的单独入口**：注册 `settings.section`（与 dshmarket 注册其设置项相同的机制），设置面板里出现「插件备份和迁移」一项，含连接、命名、备份、恢复、本地导入导出五个分组。
- **自动命名的 ZIP 压缩包**：每次上传备份写入 `<backupName>_<machineName>_<YYYYMMDDHHMMSS>.zip`（本地时间、24 小时制），例如 `DSH_14Air_20261217111455.zip`。同一秒内连续备份两次会同名覆盖。
- **单独备份某个（或某几个）插件**：备份分组里列出当前 profile 的第三方插件（带复选框，可全选/全不选，指向 profile 之外的本地/链接插件标为「本地/链接插件（恢复方式见备份）」）。勾选一个或几个后「上传所选插件」/「导出所选 ZIP」：压缩包只含所选插件的 `plugins/<名字>/…`（本地包另把源码写入 `profile/local-plugins/<名字>/…`，profile 配置照常写入，格式与整包相同），文件名为 `DSH-<插件名>_<机器名>_<时间戳>.zip`（选多个时为 `DSH-picked-<N>_…`）；恢复/导入时只列出并写回这些插件。`pluginsLocal` 动作负责列出本机插件。
  - **单插件包自洽**：所选插件包的 `manifest.json`、`profile/package.json`、`backup-info.json` 与 `plugins/` 描述同一组插件——`package.json` 的 `dependencies` 只留所选插件，`dsh.profile.bundles` 去掉未选中的第三方插件（内置 `@deepseek-ai/*` 保留）；`backup-info.json` 的 `pluginCount`/`pickedPlugins` 与之一致。
  - **恢复到已有 profile 不会丢依赖**：picked 包写回 `profile/package.json` 时把所选依赖**合并**进现有 `package.json`（同名覆盖、其余依赖与 bundles 保留），而不是整份覆盖；恢复到空目录时才直接写入裁剪版。完整包的恢复行为不变。
  - **本地导入的插件勾选**：与 WebDAV 路径相同——取消全部勾选后「完整写回所选」只写回配置、不写任何插件（`x-dwb-plugins` 为空头即空选择）；未发送该头时才写回包内全部插件。
- **压缩包内容**：
  - `manifest.json` —— dshmarket 格式的 `dsh-profile-backup` 文档（仅配置、≤2 MB），保留互操作性；
  - `backup-info.json` —— 压缩包元数据；
   - `profile/…` —— profile 配置原样副本（**所有根目录文件**，含 `.npmrc`/`.env` 等隐藏文件，以及 `plugin-data/`、`.plugin-manager/`、`.dsh-market/`；**排除** `webdav.json` 密码文件、`*.bak` 旧副本、`*.log`/`*.ndjson`/`*.journal` 日志与 `logs/` 目录）；
   - `plugins/<插件名>/…` —— profile `package.json` 依赖里**每个第三方插件的包目录**（本地 `link:`/`file:`/`workspace:` 包解引用为真实文件，scoped 包名如 `@scope/pkg` 完整保留）。插件依赖（zod、原生二进制等）不打包。
   - `profile/local-plugins/<插件名>/…` —— 仅本地包：同一份源码再嵌入 profile，配合改写后的 `link:./local-plugins/<插件名>` 相对依赖，使备份迁移到新机器后不再包含旧机器的绝对路径。非本地包不写入这里。
- **恢复**：列出目录下所有 `.zip` 备份（从新到旧，显示大小与修改时间）。选中一个后会自动读取该压缩包的插件清单并显示复选框（默认勾选所有插件，可逐个勾选，也可全选/全不选）：
  - **完整写回所选**（两步确认）：把 `profile/` 配置与**勾选的插件**写回本机 profile，**需重启 DSH**；未勾选的插件不写回。
   - **仅写回配置**（两步确认）：只覆盖 `profile/` 配置文件，不动插件文件；显式拒绝归档里的 `profile/node_modules/`、`profile/.pnpm/` 与 `webdav.json` 密码文件。归档里的本地 link（稳定的 `link:./local-plugins/…` 或旧的绝对 `link:`）都指向本范围不会写入的源码，因此保留目标当前依赖规格，并把该插件计入 `configLocalLinks` 与未修复提示；需改用完整写回才能落地本地源码。
  - **本地包稳定迁移**：新备份里的本地包（`link:`/`file:`/`workspace:`，或指向 profile 外的有效符号链接）会把源码写入 `profile/local-plugins/<插件名>/…`，并把 `package.json` / `pnpm-lock.yaml` 改成 `link:./local-plugins/<插件名>`。写回时，若本机仍指向旧外部路径，会先移除该链接，再把插件与 profile 内源码写回真实目录；`pnpm install` 随后会按相对路径重建链接。旧备份中的绝对 `link:` 依赖仍按原逻辑处理：有效外链跳过并保留，断链或全新 profile 物化插件并把依赖改写成归档版本号。**只写回部分插件时，未勾选的本地包不会被改成 `link:./local-plugins/…`**——保留目标当前依赖规格并计入未修复提示，避免依赖指向未写入的目录。本地导入同理。
  - **删除备份**：列表每条备份右侧有「删除」按钮，**点两次确认**后通过 WebDAV `DELETE` 从服务器永久删除该 `.zip`，列表自动刷新；五秒内再点第二次才生效，点备份本体可取消。服务端只接受**当前备份目录内的 `.zip`**（同源、非子目录），拒绝删除其他路径或非 zip 文件；删除同样遵循地址策略、跟随重定向且跨源不转发凭据。
- **连接管理**：填写 WebDAV 目录地址、用户名、密码；「保存连接」把密码存入本插件自己的 `~/.dsh/webdav-backup/webdav.json`（Unix 下目录 `0700`、文件 `0600`；不读也不写 dshmarket 的密码文件）；「测试连接」用 PROPFIND 验证；「清除密码」删除。目录 URL 的查询串（如 `?token=…`）会保留到上传/下载/列表请求。备份/列表/恢复/列插件时若密码留空，自动使用同一目录 + 同一用户名记住的密码；恢复与列插件用的是备份文件的完整 URL，会按其所在目录匹配（恢复时勾选「记住」写入的也是目录 URL，不是文件 URL）；只有 `.zip` 结尾的 URL 才当作文件，带点号的目录名（如 `/dav/backup.v1`）不会被误判；旧版存成文件 URL 的密码记录在读取时自动归一化为所在目录。
- **本地 ZIP 导出/导入**：「导出 ZIP（下载到本机）」把当前配置与插件打包成与 WebDAV 备份**完全相同格式**的 ZIP，经浏览器下载保存；「选择本机 .zip 文件」后同样列出该压缩包的插件复选框（默认勾选所有插件），再「完整写回所选」（写回配置 + 勾选的插件）或「仅写回配置」（两步确认）写回本机。导出与 WebDAV 备份、导入与 WebDAV 恢复可互相替代——同一压缩包两种通道通用。
- **命名管理**：`backupName`、`machineName` 在设置页里填写并「保存命名」——通过 DSH 的 `configEditor` 写进本插件在 `cordis.patch.yml` 里的配置行，插件自动重新加载。
- http 与 https 目标共用同一套可配置地址策略（见「配置」）；https 仍用 Node 默认证书校验。
- 支持 HTTP Basic 认证（不支持 Digest）、自动 `MKCOL` 创建父目录、`PUT` 上传、`GET` 下载、`PROPFIND` 列表、`DELETE` 删除备份；MKCOL/PUT/GET/PROPFIND/DELETE 都跟随 301/302/303/307/308 重定向并在每一跳重新执行地址策略，跨源重定向不转发凭据。列表按重定向后的最终目录解析。

## 使用

1. 安装并启用本插件（见「安装」）。
2. 打开 **设置 → 插件备份和迁移**。
3. 在「连接 WebDAV」里填写**备份文件夹地址**（如 `http://192.168.1.10:5005/dav/DSH`）、用户名、密码，点「保存连接」（可点「测试连接」验证）。

   > 所填地址就是**备份文件夹**：备份文件以自动生成的名字写入该文件夹内（文件夹不存在时自动创建）。无需填写具体文件名，也不要指望它指向上一级目录。
4. 在「备份命名」里确认/修改备份基础名与机器名，点「保存命名」。
5. 点「上传备份」：生成新的时间戳 ZIP 并上传，消息里显示文件名与插件/文件数。只备份部分插件：在「单独备份插件」里勾选一个或几个插件（可「全选/全不选」），点「上传所选插件」上传，或点「导出所选 ZIP」下载到本机。
6. 点「刷新列表」列出已有备份；选中一个后会列出该压缩包的插件复选框（默认勾选非链接插件，可勾选要写回的插件），再点「完整写回所选」（写回配置 + 勾选的插件）或「仅写回配置」（各需再点一次确认），完成后**重启 DSH**。要删掉某个备份，点该行右侧「删除」，再点一次「确认删除」（五秒内），列表会自动刷新；删除不可撤销。
7. （可选，无需 WebDAV）在「本地 ZIP 导入导出」里：点「导出 ZIP（下载到本机）」保存当前备份压缩包；或选择本机 `.zip` 文件后同样列出插件复选框，再「完整写回所选」（配置 + 勾选的插件）/「仅写回配置」（两步确认）导入写回。压缩包格式与 WebDAV 备份完全一致。

> 完整写回是离线恢复：插件文件原样放回 `node_modules`，但插件的**依赖**仍需 pnpm 安装（完整写回后若依赖缺失，请重装一次插件或运行 `pnpm install`）。新备份中的本地包会同时写入 `profile/local-plugins/` 并使用相对 `link:`，迁移后不再依赖旧机器的绝对路径；旧备份中的跨系统断链和 `link:/Users/...` 绝对路径仍会被物化并改写为归档版本号，重启后不再显示“未安装”或旧机器路径。

> **隐藏根文件会被备份**：`.npmrc` 可能含 registry token，`.env` 可能含密钥。它们会同时出现在 `profile/` 原始副本与 `manifest.json` 中；上传明文 HTTP 或不可信 WebDAV 前请自行确认。若不需要，可在上传前从 profile 删除这些文件。

## 配置

所有配置项都有默认值。`backupName` / `machineName` 现在可以直接在设置页里改（写入 `cordis.patch.yml` 并自动重载）；其余策略项编辑当前 profile 的 `cordis.patch.yml` 中 `id: dsh-backup-transfer` 那一行的 `config`，然后重启或在插件页把本插件关闭再启用：

```yaml
- id: dsh-backup-transfer
  name: 'dsh-backup-transfer'
  config:
    backupName: DSH
    machineName: 14Air
    maxArchiveBytes: 536870912
    allowHttp: true
    allowPrivateNetwork: true
    allowLinkLocal: false
    allowedHosts: []
    timeoutMs: 30000
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `backupName` | `DSH` | 备份文件基础名。1–64 字符，不含路径分隔符/控制字符/`: * ? " < > \|`，不能是 `.`/`..` 或以点/空格结尾。设置页可改。 |
| `machineName` | 本机主机名 | 机器名（如 `14Air`）。校验同上。设置页可改。 |
| `maxArchiveBytes` | `536870912`（512 MB） | 最终 ZIP 大小与解压后总大小上限（1 MB–2 GB）：收集、上传、下载、本地导入都按此上限拒绝。 |
| `allowHttp` | `true` | 是否允许 `http://`。`false` 时只允许 `https://`。 |
| `allowPrivateNetwork` | `true` | 是否允许内网/本机地址（RFC1918、loopback、CGNAT、ULA 等）。对 http 与 https 都生效。 |
| `allowLinkLocal` | `false` | 是否允许链路本地地址（含云元数据 `169.254.169.254`）。**除非确需，不要打开**。 |
| `allowedHosts` | `[]` | 非空时只允许列表中的主机名/IP；支持 `*.example.com` 通配。对起始地址与每次重定向生效。 |
| `timeoutMs` | `30000` | 单次请求超时（毫秒，1000–600000）。 |

配置写错会让插件激活失败并在 DSH 日志留下 `dsh-backup-transfer: config.…` 警告；改正后重载即可。

## 安全说明

- **明文传输**：`http://` 不加密。备份含 profile 配置、全部第三方插件代码及可能带密钥的文件；WebDAV 密码经 Basic 认证明文发送。只在可信网络、对可信服务器使用；优先 https。
- **完整写回等于安装备份里的插件代码**：写回的 `plugins/` 会在 DSH 重启后被加载。只恢复你完全信任来源的备份。压缩包条目经路径安全检查（拒绝绝对路径、`..`、盘符、逃逸符号链接），写回限定在 profile 目录内；所有条目在写盘前统一预校验，避免中途失败留下半成品。被占用的文件跳过并计入错误，不会整体失败。
- **密码不进压缩包**：`.dsh-market/webdav.json` 被排除；本插件的密码文件（`~/.dsh/webdav-backup/webdav.json`）在 DSH_HOME 下，本来就不在备份范围。该文件为明文存储（与 dshmarket 的做法一致）。
- **仅 Basic 认证**：只开启 Digest 的服务器会返回 401。
- **默认放行内网**：便于连接 NAS/本机，但也意味着被同源脚本攻击时可能借它访问内网服务；可用 `allowedHosts` 或 `allowPrivateNetwork: false` 收紧。
- 路由受 WebServer 登录认证保护（默认 `required`），仅接受同源 `POST`，请求体上限 4 KiB；GET 下载上限 `maxArchiveBytes`、PROPFIND 1 MiB；解析出的每个地址都经策略校验后直连已检查的 IP（防 DNS rebinding）；始终拒绝 `metadata.google.internal`。
- 解压炸弹防护：`readZip` 在解压前检查声明大小、解压时使用 `maxOutputLength`，总解压字节数不得超过 `maxArchiveBytes`；ZIP 头声明小于实际时会直接报错，不会写出大文件。
- **URL 查询串是凭据**：如果 WebDAV 地址带 `?token=…`，它会随每个请求发送，并可能出现在服务端访问日志中。请优先使用 Basic 认证 + HTTPS。
- 列表只返回同源同目录下的非目录 `.zip` 资源；设置页用 React 渲染、文案走 Client locale 服务，不拼接 HTML。

## 兼容性

- 运行环境：`engines.dsh: >=0.3.0-rc.3`（DSH 0.3.0-rc.3 及更高版本均可安装）。在 `0.3.0-rc.3` 与 `0.3.0-rc.4` 上验证通过（61 项单元测试 + 真实 Cordis/WebServer 集成测试）；更高版本未验证——若目标 DSH 改了相关 API，插件可能运行时出错。
- **不依赖 dshmarket**：不再改写 dshmarket 路由、不读取 dshmarket 的备份/密码模块、不拦截 dshmarket 界面。
- 客户端依赖设置面板的 `settings.section` / `settings.section.icon` 插槽与 `dsh-client-locale` 语言服务（DSH 0.3.0 自带）。
- 备份压缩包格式 `dsh-webdav-archive` v2（兼容读取 v1），与旧插件 `dshmarket-http-webdav` 生成的 `.zip` 相同——**旧的 ZIP 备份仍可用本插件完整写回或仅写回配置**；`backup-info.json` 版本号大于 2 的未来格式会被拒绝；旧版单文件 `.json` 备份本插件不恢复（只认 `.zip`）。
- 验证情况：单元测试（61 项）、真实 `@deepseek-ai/cordis` + `@deepseek-ai/dsh-host-webserver` 集成测试、以及设置页渲染测试（react-dom/server 静态渲染 + jsdom 真实挂载交互，桩掉 fetch）均通过。安装后在运行中的 DSH 里确认路由已注册并受登录认证保护；**未**在真实设置页里用鼠标点击验证完整流程，也未用真实第三方 WebDAV 服务测试。

## 安装

**npm 包（推荐）**——发布后直接按包名安装：

```powershell
dsh plugin --profile <profile 名> add dsh-backup-transfer
```

或在会话里用插件管理器：`plugin_manager install_bundle target=dsh-backup-transfer`；也可以在 **插件 → 发现** 页（DSH 0.2.1+，添加社区索引源后）搜索「Plugin Backup & Migration」安装。

**GitHub 源码**——下载或克隆本仓库后，在 DSH 的 **插件 → 添加插件** 中选择本地目录：

```text
plugin_manager install_bundle target=<仓库本地目录>
```

安装后在 **设置** 里出现「插件备份和迁移」。旧的 `dshmarket-http-webdav` 插件可以停用/移除（本插件不依赖它；移除后 dshmarket 回到原生行为）。

## 测试

```powershell
cd D:\Documents\deepseek-harness\default-workspace\dsh-backup-transfer
node --test test/webdav.test.mjs
```

覆盖：地址分类与白名单、时间戳/机器名命名与查询串保留、`webdavParentCollections`、profile 备份文档与截断降级、ZIP 编解码（往返/CRC/条目名安全/解压上限）、压缩包收集与密钥/日志排除、跳过项报告、完整/仅配置写回与 scope 绕过防护、压缩包插件清单与按插件选择写回（完整写回只写勾选的插件）、本地包 `link:` 源码内嵌到 `profile/local-plugins/` 并改写为稳定相对 link、本地源码仅在完整且勾选时写回、过滤式与空选择写回不落地悬空本地 link 且保留目标当前规格并上报、仅写回配置时对稳定相对 link 与旧绝对 link 均保留目标当前规格并上报、旧绝对 link 的有效开发链接保留与断链/全新 profile 重写逻辑、预校验与版本校验、scoped 插件命名、对本地模拟 WebDAV 服务器的上传/下载/列表/重定向/401/403/404/超时、`remember`/`forget` 密码存储与文件权限、记住的目录密码对备份文件 URL 的回退（含旧版存成文件 URL 的兼容）、同源校验、`info`/`test`/`settings`/`export`/`import`/`plugins`/`delete`/`pluginsLocal`/`backup-plugin` 动作与导入 preview、单插件或多选插件备份（只打包所选、恢复只写所选、未知/空选择被拒、manifest 与 profile/package.json 只列所选依赖且 bundles 裁剪一致、picked 包恢复合并依赖不丢现有依赖）、本地导入空勾选（空 `x-dwb-plugins` 头）只写配置、删除目标必须在当前目录内（非 zip/跨目录被拒）、策略拒绝与解压炸弹拒绝。测试用临时 `DSH_HOME`，不触碰真实密码文件与 profile。

真实 Cordis + WebServer 集成测试（Electron 运行时，临时 profile 与 `DSH_HOME`）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE test/integration-webserver.mjs
```

可选的设置页渲染测试（需要临时安装 `react`、`react-dom`、`jsdom`，它们不是插件依赖）：

```powershell
$env:DSHM_WEBDAV_CLIENT = (Resolve-Path .\client.js).Path
npm install --prefix "$env:TEMP\dwb-render-test" react react-dom jsdom
Copy-Item test\client-render.mjs "$env:TEMP\dwb-render-test\"
node "$env:TEMP\dwb-render-test\client-render.mjs"
Remove-Item Env:\DSHM_WEBDAV_CLIENT
```

渲染测试两层：`react-dom/server` 的静态标记断言，以及 jsdom 真实挂载（桩掉 `fetch`）的交互测试——effects 跑完后渲染出插件复选框，验证默认未勾选时按钮禁用、勾选后启用、上传/导出发送所选的 `plugins` 列表、多选、全不选后再次禁用。

## 文件

- `index.js`：Host 插件入口，注册路由、解析 profile、接线 `configEditor`。
- `client.js`：Client 插件入口，注册设置项并渲染 React 设置面板。
- `lib/policy.js`：地址策略、`WebdavUrlError`、设置校验、时间戳与文件命名、删除目标目录内校验。
- `lib/backup.js`：profile 配置快照（`dsh-profile-backup` 文档）与父集合计算。
- `lib/client.js`：WebDAV 上传/下载/PROPFIND 列表与 DELETE 删除，multistatus 解析。
- `lib/zip.js`：无依赖 ZIP 写入/读取（CRC 校验、条目名安全）。
- `lib/archive.js`：压缩包收集（整包或所选插件）与写回解包（完整/仅配置、按插件选择写回）、压缩包内插件清单、本机 profile 插件清单。
- `lib/secret.js`：本插件自己的记住密码存储。
- `lib/routes.js`：`POST /dsh-backup-transfer/api` 处理器（info/remember/forget/settings/test/backup/list/plugins/restore/export 与本地导入）。
- `locale/zh.json`、`locale/en.json`、`locale/ja.json`：插件详情页元数据。
- `test/webdav.test.mjs`、`test/integration-webserver.mjs`、`test/client-render.mjs`：自动化测试。
