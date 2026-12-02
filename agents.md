# luckylew23.github-sync — 项目记忆

给后来接手的人（或 agent）：这个文件记录这个插件的设计、规则和踩过的坑。改动前先读完。

## 这是什么

Textus 插件：把 Textus 里打开的文件夹和 GitHub 上一个普通仓库保持同步。
**一次同步一个 commit、真实文件落在真实路径**，github.com 上可以直接读、可以搜。
只支持 GitHub（S3/WebDAV/坚果云那套在官方 cloud-sync 插件里）。

- 仓库：`https://github.com/luckylew23/textus-plugins.github-sync`
- 插件 id：`luckylew23.github-sync`，publisher/author `luckylew23`
- 上架：textus-plugins 仓库的 PR（`community/luckylew23.github-sync.json`）
- 本地开发目录：`~/Work/textus-plugins.github-sync`

## 架构

**无构建步骤**（上架硬性要求：zip 必须逐字节等于 tag 的文件）：

| 文件 | 作用 |
|---|---|
| `host.js` | 全部逻辑，单文件 CommonJS。CommonJS 导出 `activate(ctx)`，测试也 require 它 |
| `panel.html/js/css` | 一份文档两个页面：侧栏标签（状态/按钮）与设置页（四步配置）。`host.js` 给设置页注入 `<body data-place="settings">`，面板按 `data-place` 分支渲染 |
| `test/` | `node --test`：50 个单测 + `e2e.test.js`（真实 GitHub API，需 `GITHUB_E2E_TOKEN`，无 token 自动跳过） |

图标按官方惯例分两个文件：**`tab.svg` 给侧栏标签**（`contributes.sidebarTabs[].icon`，指南说"用文字颜色画的 SVG"，所以 `stroke="currentColor"`），**`icon.svg` 给市场列表**（顶层 `icon`）。两个都用 24×24、`stroke-width` 1.7~2、圆头圆角。

关键约束（package 规则的全部来源：plugin guide `https://textus.md/developers/` + LISTING.md）：

- `ctx.secrets.get/set` 存 token（永不进仓库、不进配置文件）
- `ctx.storage.project` 存 config / base / cache（落在文件夹的 `.textus/plugins/<id>/kv/`）
- 网络只能走 `textus.net.fetch`，manifest 声明 `network:api.github.com`
- 面板侧用 `acquireTextusApi()`，宿主侧用全局 `textus`

## 配置设计（为什么是四步）

**设置页四步**，按 UI 顺序就是用户的心智顺序：

1. **GitHub 用户名** — 只用于预填步骤 3 的 owner；最终以 token 所属账号为准（`whoAmI` 确认，名字不符会提示但不当错误）
2. **令牌** — 细粒度 token（Contents: read+write）或经典 token（`repo`）。提示文案里写了获取路径（GitHub → Settings → Developer settings → …），README 有完整图文步骤。粘贴即验证，连不上立刻报错
3. **选仓库 / 新建仓库** — 用 token 拉仓库列表（拿不到列表时允许手填）；新建带私有开关。产出 `owner/repo`
4. **排除规则** — 「遵循 .gitignore」开关（默认开）+ 自定义规则框

**配置文件（ctx.storage.project 的 kv/config.json）**：`owner/repo/branch/mode/onRemoteDelete/conflictPolicy/maxFileSize/customRules/gitignore/obsidian/commitMessage/autoPush/autoPull/pullMinutes/settleSeconds/syncOnOpen/login/last`。
**base.json**：上次同步两边都同意的 `{ commit, files: {path: sha} }`——所有"谁改了"的判断都靠它。
**cache.json**：每文件的 sha+size+修改时间，避免每次全量重读重算。

## 同步规则（十行表，代码在 `plan()`）

| 本地 | GitHub | 做什么 |
|---|---|---|
| 没变 | 没变 | 什么也不做 |
| 新增 / 改了 | 没变 | 上传 |
| 没变 | 新增 / 改了 | 下载 |
| 没变 | 删了 | 找回（`onRemoteDelete=delete` 时改为本地也删） |
| 改了 | 删了 / 改了 | 冲突 |
| 删了 | 没变 | 在 GitHub 上删掉 |
| 删了 | 改了 | 冲突 |
| 新增 | 新增（同路径内容不同） | 冲突（仅首连） |

四条定死的原则：

1. **删除只从本地往外走**——GitHub 上删的文件会回来。反向做就是"镜像插件一次清空工作区"的事故
2. **冲突不猜**——面板逐文件三选一（保留本地 / 采用 GitHub 的 / 两边都留）；设置里也能固定策略
3. **输的版本进自己那一侧的 `.trash`**：
   - 本机丢了 → 本机 `.trash/<时间>/<原路径>`
   - GitHub 丢了 → **仓库里**的 `.trash/<时间>/<原路径>`，**和这次改动同一个 commit**，**直接复用已有 blob sha**（只多一个 tree 条目，0 字节上传）
   - "两边都留" = GitHub 那份进仓库 `.trash`，本地那份照常推
   - 时间戳精确到秒（`YYYYMMDD-HHMMSS`），一次同步一个目录，保留原目录结构
4. **首连两边都有内容先问**（以哪边为准 / 只发 / 只收），不悄悄覆盖
5. **仓库 `.trash` 有保留策略**：`keepDays` 默认 90（0=永久）；`planTrashCleanup()` 按"一天内每小时留一个、之后每天留一个、每文件最多 200 个"算出该删的，删的时候作为 tree 条目（sha: null）**搭在本次同步的同一个 commit 里**，没有其他改动时也会单独提交一次（0.4.17）

同步引擎：对每个文件本地算 git blob sha（`sha1("blob " + len + "\0" + content)`），与远端 tree、base 三方比对；只传变化的。上传顺序：先下载后上传，删除先于 commit，一次同步一个 commit。

## 排除规则

三套机制，按优先级：

1. **硬排除（代码里，规则改不掉）**：`.trash/`、`.git/`、`.textus/`。理由分别是回收站自己、仓库本体、插件自己的状态
2. **规则引擎**（gitignore 子集：路径、`dir/`、`*`/`?`/`[...]`、行首 `/` 锚定、`!` 反选、`#` 注释）：
   - `gitignore: true`（默认）→ 先读文件夹自己的 `.gitignore`（**只读**，见上面的平台限制），再叠加自定义规则
   - 自定义规则存在插件 config 里（`.textus/plugins/<id>/kv/config.json`），`.trash/` 恒在规则第一行（`withTrashRule`）
   - 规则排除对**远端一侧同样生效**：远端 map 里被规则命中的条目直接剔除，永不下发也不删
3. **大小上限**：默认 32 MB 可调可关；关掉后仍有 32 MB 硬顶（Textus 插件桥单响应上限）。超限文件留在本机并在面板列出

`.obsidian/`：永远不参与同步（平台读不到，插件也不碰远端的那堆文件）。

## 与官方 cloud-sync 的对齐（有意共享的部分）

- **规则语法**：gitignore 子集（`*`/`?`/`[...]`、`dir/`、行首 `/`、`!` 反选、`#` 注释），和 cloud-sync 一致，用户从一个插件换到另一个不用重学
- **作用域模型**：规则引擎 + 硬排除（`.trash/`、`.git/`、`.textus/`）+ 大小上限，cloud-sync 也是"自己的规则 + 用户规则"两层
- **`.gitignore` 只读**：cloud-sync 同样只读（插件写不了点文件），规则永远由用户维护
- **删除标记（pending）**：cloud-sync 用 `pending` 记录"已存但未发布"的块，重启后接着做；我们用同名的 `kv/pending` 记录"本地已删、GitHub 未删"的路径，直到仓库里也没了才清除——base 重建、提交失败、离线中断都不会丢
- **回收站带时间**：cloud-sync 的历史/回收站条目带 `deletedAt`；我们的 `.trash/<YYYYMMDD-HHMMSS>/` 结构同源，保留策略也照它的口径（一天内每小时、之后每天、每文件上限）

## 发布流程

1. 改 `textus-plugin.json` 的 `version` + `host.js` 的 `VERSION`（两处必须一致）
2. `node --test`（单测）+ `GITHUB_E2E_TOKEN=$(gh auth token) node --test test/e2e.test.js`（真实 API）
3. commit → `git push origin main` → `git tag v<version>` → `git push origin v<version>`
4. release workflow 自动打 zip：`<id>-<version>.zip`（`git archive` 去掉 .github/.gitignore）
5. 更新上架 PR：`community/luckylew23.github-sync.json` 的 `version` + `sha256`（sha 必须是 release 里那个 zip 的，下载校验）
6. PR 的 review workflow 会核对 zip↔tag 逐字节、权限、代码。上架后新版本不用 PR——每日 updates 流程自动跟进

## 教训（都是真金白银踩出来的）

### 平台 API 的形状不是"以为"的形状

- **`textus.net.fetch` 返回的不是浏览器 Response**：`headers` 是 `Record<string, string>`，**没有 `.get()`**。用 `.get()` 会让每次状态检查炸掉（0.4.3 修复）。读之前看 `textus.d.ts`，别凭浏览器经验写
- **GitHub API 强制 `User-Agent`**，缺了直接 403 "Request blocked"。每个请求显式带（0.4.0）
- `ctx.secrets`、`ctx.storage.project`、`acquireTextusApi()` 都以 d.ts 为准
- **`textus.files.list` 不返回点开头目录的内容**：插件永远看不到 `.obsidian/`、`.git/`、`.textus/` 里的东西（读不到就写不了，写也会被拒）。所以"同步 Obsidian 设置文件"这个功能在 Textus 里本质不可用——早期版本留了这开关，导致远端 `.obsidian` 白名单文件被反复"下载"（本地写不进，永远收敛不了），0.4.16 整个删掉，远端 `.obsidian/` 一律忽略不碰
- **`textus.files.write` 拒绝一切点开头的路径**（`plugin_fs_write: Files and folders whose names start with "." aren't open to plugins`）。`.gitignore` 只能读不能写——最初"规则写进 .gitignore 托管块"的设计在真机直接失败（日志里有警告、规则不生效）。现在自定义规则存在 `ctx.storage.project` 的 config 里（在文件夹 `.textus/` 下，跟着项目走），`.gitignore` 只读、开关打开时叠加生效（0.4.13）

### 静默失败是最大的敌人

- **请求没有超时** → 一次挂起的请求让 `busy` 永远为 true，之后每次点同步被 `if (this.busy) return;` 静默吞掉，用户看到的就是"没反应"。所有请求必须有 30 秒天花板（0.4.4）
- **面板与宿主字段名不一致**（面板发 `rules`、宿主读 `message.exclude`）→ 配置静默丢失，输入框永远空的。消息字段两边必须逐字对齐
- **base 必须镜像"两边一致的全部文件"，不是"这次动过的文件"**：第一版只在传输时写 base，两边本来相同的文件从未入账 → 这些文件永远被当成"远端新增"，本地一删就被下载回来，"删了×没变→从 GitHub 删除并进 .trash"这条规则永远不触发（用户实测中招，base 43 条 vs 本地 465/GitHub 408）。修法：`plan()` 把双方同哈希的路径记进 `result.agreed`，`apply()` 把它们全部写进新的 base（0.4.20）
- **别用"另一个字段有值"当发送条件**：仓库列表原来只在 `state.login` 有值时才请求，而旧版本存下的 token 不带 login → 下拉框永远空。改成宿主启动时检查 token 是否存在（`state.hasToken`），面板有 token 就请求，宿主在 `repos` 处理里补 `whoAmI` 把 login 填上（0.4.10）
- 面板渲染必须 try/catch 兜底并把错误显示出来——UI 无声死掉比报错更难修

### 数字口径要一致

- 首次连接问"以哪边为准"时数的是**原始 tree**（含 `.trash` 575 个副本 + `.obsidian`），报出"1017 个文件"，用户吓一跳。统计必须和同步用同一套过滤（0.4.5）
- 用户自己的库 400+ 文件，本地/GitHub 两边一致时真实差异只有 2 个——**差异清单要用插件自己的规则引擎算**（复用 `parseRules/isExcluded/hardExcluded`），不要另写一套

### 测试要打在真实形状上

- 单测只测纯函数（plan/applyPolicy/规则/托管块），端到端必须打**真实 GitHub API**：`test/e2e.test.js` 用内存文件系统 + 直连 fetch 驱动真插件，连到私有 scratch 仓库 `luckylew23/textus-plugin-e2e` 的时间戳分支，跑完删分支
- **e2e 的 mock 必须模拟平台真实响应形状**——最初 mock 直接透传原生 `Response`，所以 0.4.3 的 `headers.get` 爆炸在测试里完全看不见。mock 改成 `Record` 之后这类 bug 才拦得住
- e2e 抓到的真 bug："两边都留"把 GitHub 版本下载进了本机 `.trash`（违背"输的进自己那一侧"，还白花流量）；正确做法是留在仓库 `.trash`（0.4.2）
- 空仓库建 ref 会 409：`createRef` 要求默认分支至少有一个提交。e2e 里先 `PUT contents/README.md` 初始化 main

### Git/发布操作

- 重新打同一个 tag 会让 release workflow 失败（`a release with the same tag name already exists`）；zip 的 sha256 会因 commit 时间不同而不同，**内容等价看 tree diff，别拿 zip sha 比**
- 在已经被 push 的提交上 amend/rebase 很容易造出"丢祖先"的历史；小仓库直接 `git checkout <good> -- files` 重建提交更稳
- release workflow 里的版本检查要求 `v<version>` tag 与 manifest 的 version 严格一致

### 上架 review 的两个固定 ⚠️

- `files.write`/`background` 这类宽权限会在 review 里常驻 ⚠️（要求描述能解释用途）→ manifest 描述里明确写用途
- `atob/btoa` 会被标 "decoded strings"（启发式）→ 注释说明是 GitHub contents API 的 base64 线格式即可

## 常用命令

```sh
node --test                                            # 50 个单测
GITHUB_E2E_TOKEN=$(gh auth token) node --test test/e2e.test.js   # 真实 API 全链路
git tag v0.x.y && git push origin v0.x.y                # 发布
```
