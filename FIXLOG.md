# FIXLOG — P0 修复记录

本文件按提交顺序记录每一轮修复：**问题 → 做法 → 影响文件 → 验证方式**。
每个条目对应一个独立 commit，可用 `git log --oneline` 对照查看。

## 基线

- 起始提交：`fce7742 first commit`
- 重构前测试：`node --test tests/rule-compiler.test.js` → 6 passed
- 已确认的问题清单见对话中的评审（P0 共 7 项 + 工程化 2 项）

---

## 1. 统一状态源（P0 #22）

**问题**：`DEFAULT_STATE`、append 白名单、`normalizeState`、`uid` 在 `dashboard.js` 与 `rule-compiler.js` 各存一份，且已经漂移（dashboard 版本多了 `operation/comment/showComment`）。`version: 2` 写死，没有迁移入口。

**做法**
- `rule-compiler.js` 升级为唯一的“状态 + 校验 + 编译”模块，导出 `DEFAULT_STATE / LIMITS / PROFILE_COLORS / HEADER_NAME_PATTERN / uid / normalizeState / validateHeader / validateFilter / compile / compileRules`。
- `normalizeState` 统一处理：缺 id 补 id、重复 id 换 id、数组上限、`revision` 保留、旧版本（无 version）自动升级到 `version: 3`、垃圾输入回退默认值。
- `DEFAULT_STATE` 深度冻结，杜绝 service worker 里被原地改写。
- 默认状态同时改为**安全默认**：`globallyEnabled: false`（首次安装不往任何站点注入），演示行 `x-tt-env` 预置 `||bytehouse` 过滤（P0 #1 的一部分）。
- `dashboard.html` 在 `dashboard.js` 之前加载 `rule-compiler.js`；`dashboard.js` 删除全部重复实现。
- `background.js` 改为通过 `normalizeState` 读取存储，不再直接返回 `DEFAULT_STATE` 引用。

**验证**
- `node --test tests/rule-compiler.test.js` → 12 passed（新增 normalizeState / 校验用例）。
- `node --check` 三个脚本均通过。

**已知后续**：`compile()` 现在会返回 `warnings`，界面消费放到第 2 条。

---

## 2. 保存与并发：即时落盘 + 跨视图同步 + 规则不再“全灭”（P0 #3 / #4 / #5）

**问题**
- 输入框 450ms 防抖后才保存；popup 一关，定时器被销毁 → 最后一次编辑丢失。
- popup 与 options 页各自持有 state、各自整份回写，后写的覆盖先写的，且界面永不刷新。
- `updateDynamicRules` 是原子的：一条非法规则会让整次更新失败，旧规则继续在跑，用户只看到一个 toast。

**做法**
- 保存改成立即写 `chrome.storage.local`（去掉 debounce），并把 `revision` 单调递增写入；连续写入严格递增（`max(now, revision+1)`）。
- `chrome.storage.onChanged` 监听：收到更高 `revision` 就 `adoptRemoteState()` 重渲染，并**恢复焦点/光标位置**，避免同步打断输入。
- 撤销粒度改为“一次字段编辑会话一条记录”（`beginEdit/endEdit`），不再点一下输入框就产生一条空撤销。
- service worker 改为**存储驱动**：监听 storage 变化 → 120ms 防抖 + 串行执行编译与下发；启动/安装时自动重试。
- 规则应用改为 `applyResilient()`：批量失败时二分定位，剔除被 Chrome 拒绝的规则、保留其余规则，并把 `{accepted, rejected, error}` 写入 `chrome.storage.session` 的 `headerProfilesStatus`，同时更新 badge（`ON` / `OFF` / `!`）。
- `GET_STATE` / `SAVE_AND_APPLY` 消息删除：页面直接读写 storage，少一条会丢的异步链路。
- `minimum_chrome_version` 提升到 102（`chrome.storage.session`）。

**影响文件**：`background.js`（重写）、`dashboard.js`、`manifest.json`

**验证**
- `node --check` 全部脚本通过；`node --test` 12 passed。
- 规则应用失败路径由二分逻辑兜底（最多 32 次尝试），失败信息会进 status 供下一步的 UI 展示。

**已知后续**：status/warnings 的界面展示在第 3 条完成。

---

## 3. 问题可见化：同名冲突、坏规则、过滤条件（P0 #2 / #3 的 UI 部分）

**问题**
- 同名 header 两条都勾选时，后一条静默覆盖前一条，界面毫无提示。
- 坏规则/坏过滤只在 toast 里一闪而过，用户不知道是哪一行、哪一条。
- 过滤条件写错时没有任何即时反馈，只在保存后整条失败。

**做法**
- `compile()` 产出的 `warnings` 由 dashboard 本地再算一遍，按 `headerId` / `filterId` 建索引：
  - 冲突（`shadowed`）行加琥珀色下划线 + 行内 tooltip，说明“被后面的同名条目覆盖、实际生效的是哪条值”。
  - 非法 header 名 / 受保护头 / 值含控制字符 → 红色下划线 + tooltip；其余仍照常编译，不再一坏全灭。
- 顶部新增 `#noticeBar`：按优先级汇总“Chrome 拒绝的规则 / 规则被跳过 / 全局暂停 / 配置问题”，主按钮在高优先级时是 `Review`（打开详情对话框）、仅“暂停”时是 `Enable`。
- “Test my headers” 同源的详情对话框补上 issue 列表与被 Chrome 拒绝的规则原文。
- header 右键菜单新增 **“Keep only this value”**：一键把同名其它行取消勾选，冲突可一键收敛。
- URL 过滤对话框：输入即时校验（非法字符/空白/非 ASCII/纯 `*` 通配），非法项标红；保存时自动跳过非法项并提示跳过数量；`scopeCopy` 的计数只统计合法过滤。

**影响文件**：`dashboard.html`、`dashboard.js`、`styles.css`

**验证**
- `node --check dashboard.js` 通过；单测 12 passed。
- 无头 Chrome 渲染校验（preview 模式）：
  - 默认状态 → 顶部提示 `All header rules are paused.`，主按钮为 `Enable`。
  - 注入“非法名 + 同名冲突 + 非法过滤”的状态 → 提示 `2 configuration issue(s) need attention.`，对应行出现 `header-name invalid warn` / `header-name warn`，冲突行带 `header-row shadowed`，tooltip 文案正确。

---

## 4. 破坏性操作可恢复：二次确认 + 自动备份（P0 #6）

**问题**
- “Delete profile”和“Reset everything”点了就执行，只靠事后撤销兜底；撤销栈本身又容易被 focus 污染。
- 导入会整体替换现有配置，没有任何确认或回滚点。

**做法**
- 新增通用确认对话框 `#confirmDialog` + `askConfirm()`（Promise 化，Esc/取消返回 false，双击不会重复打开）。
- 删除 profile：确认框列出将被删除的 header/filter 数量；执行前 `backupState()` 写入备份。
- Reset everything：确认后先备份再恢复默认状态。
- Import：解析完成后先确认“将替换 N 个 profile”，并备份当前配置。
- 备份存 `chrome.storage.local` 的 `headerProfilesBackups`（保留最近 5 份，含时间戳/原因），菜单新增 **“Restore last backup”**；恢复前会把当前配置再备份一次，因此恢复本身也可回滚。

**影响文件**：`dashboard.html`、`dashboard.js`、`styles.css`（`.danger-button`）

**验证**：`node --check` 通过；无头渲染确认新增对话框与菜单项存在、页面无异常。

---

## 5. 移除“假功能”（P0 #7）

**问题**：菜单/侧栏里有一批点了只弹 toast 或不存在的功能：`Dark mode`、`Opt out of ads`、`Launch setup wizard`、`Rate us`、`Disable JavaScript (Unavailable)`、右上角 `👑 x` Pro 徽章、反馈大拇指；`Request headers` 右侧的 kebab 按钮根本没绑事件。这些是照参考图搬过来的装饰，对信任和上架审核都是负分。

**做法**
- 删除上述菜单项、抽屉项、侧栏按钮、Pro 徽章、死 kebab 按钮及对应 JS 分支与 `.pro-badge` 样式。
- header 行的 `title` 从整行移到值输入框，避免悬浮提示遮住名字输入。
- 保留并只保留真实能力：Show comments / Test my headers / Keyboard shortcuts / Always stay enabled / Delete·Clone·Import·Export·Restore backup / Reset。

**影响文件**：`dashboard.html`、`dashboard.js`、`styles.css`

**验证**：无头渲染后 DOM 中 `pro-badge` / `thumb-icon` / `section-kebab` 计数为 0；CSS 花括号平衡（256/256）；header 行仍正常渲染。

---

## 6. 工程化：可复跑的校验、测试、打包（P0 #23）+ 悬浮球加固

**问题**
- 没有 `package.json`：`npm test` 不存在，单测只能手敲路径；`node --test tests/` 还会直接报错。
- 没有 lint/静态检查、没有 CI、没有发布打包脚本；README 的安装路径已过期。
- 悬浮球在扩展重载后 `sendMessage` 抛 “Extension context invalidated”，点击无反应；被 SPA 移除后不会重建。

**做法**
- 新增 `package.json`（无依赖，`private`），脚本：
  - `npm run check` → `scripts/check.mjs`：manifest/package 版本一致、manifest 必需字段与权限、所有被引用的本地文件存在、全部 JS `node --check`、CSS 花括号平衡、compiler 可加载并编译、测试文件存在。
  - `npm test` → `scripts/test.mjs`：自动收集 `tests/*.test.js` 交给 `node --test`。
  - `npm run smoke` → `scripts/smoke.mjs`：无头 Chrome 渲染 `dashboard.html`，断言 header 行、notice 条、无页面级 JS 异常；找不到浏览器时明确 SKIP。
  - `npm run package` → `scripts/package.mjs`：产出 `dist/header-profiles-<version>.zip`（仅运行期文件）。
- 新增 `.github/workflows/ci.yml`：push/PR 上跑 `npm run check` + `npm test`（无需 install）。
- `manifest.json` / `package.json` 版本统一为 `1.1.0`；`.gitignore` 增加 `dist/`、`.memsearch/`。
- README 重写：安全默认、同名冲突语义、备份/恢复、架构图（storage → SW → DNR）、命令、排障、限额。
- 悬浮球：所有 `sendMessage` 包 try/catch（上下文失效时自动移除按钮而不是抛错）；`alwaysStayEnabled` 锁定时按钮抖动并给出说明；`MutationObserver` 在按钮被页面移除后自动重建。
- 输入框 `maxlength` 改用共享的 `LIMITS`，避免前端能造出必被截断的值。

**影响文件**：`package.json`、`scripts/*.mjs`、`.github/workflows/ci.yml`、`manifest.json`、`README.md`、`.gitignore`、`floating-tools.js`、`dashboard.js`

**验证**
```
npm run check   → check passed · 4 scripts · 1 test file(s) · manifest 1.1.0
npm test        → 12 passed
npm run smoke   → smoke passed · 3 rendered row marker(s)
npm run package → dist/header-profiles-1.1.0.zip · 32.3 KiB
```

---

## 7. 集成测试发现并修掉的真问题：一条坏 header 会连累同 profile 的其它 header

**背景**：第 6 条跑通 `npm test` 后补了一个 service worker 集成测试（`tests/background.test.js`，用假的 `chrome` 对象驱动真实 `background.js`）。它立刻暴露了一个第 3 条没覆盖到的场景。

**问题**
- `compile()` 把一个 profile 的所有 header 打包进**同一条** DNR 规则的 `requestHeaders` 数组（这是减少规则数的常见做法）。
- 但 Chrome 的拒绝粒度是“规则”，不是“header 条目”：只要一条规则里混进一个它不允许改的 header，**整条规则**被拒 → 同 profile 的其它合法 header 一起失效；之前的二分只能按“规则”剔除，无法救回同规则内的邻居。
- 已有的编译期校验只覆盖已知非法（名字非法、`content-length`、CR/LF），对 Chrome 侧才判定的“不可修改 header”无能为力。

**做法**
- `applyResilient()` 增加一层回退：当失败单元是**单条多 header 规则**时，把它拆成“一 header 一条规则”再递归二分；这样非法条目被单独剔除，合法条目全部保留。
- `replaceRules()` 下发前统一重排规则 id，保证拆分后的 id 唯一（原来固定从 1000 递增，拆分复用会撞 id）。
- 尝试上限 32 → 64，异常时把剩余规则标记为 rejected 而不是无限重试。
- 新增 `tests/background.test.js`（4 条）：
  1. 被拒规则单独剔除、合法规则保留、status/badge 变为 `!`；
  2. status 携带 compiler warnings 与时间戳；
  3. `TOGGLE_GLOBAL` 暂停/恢复会真实清空或重建规则，`alwaysStayEnabled` 时返回 `locked`；
  4. 未知消息返回 false 不抛错。

**影响文件**：`background.js`、`tests/background.test.js`

**验证**
```
npm test → 16 passed（12 compiler + 4 service worker 集成）
npm run check → check passed · 2 test file(s) · manifest 1.1.0
npm run smoke → smoke passed
```

---

## 8. P1 第一批（工作区改动，未提交，等待点头）

> 按新约定：本轮改动只留在工作区，我没有 commit/push。
> 后续：你已手动提交为 `38466d6 feat: 新增 header 移除功能、URL 测试面板与导入支持` 并推送（本人未参与该次提交）。

**8.1 `remove` 操作（P1 #9）**
- 规则：`operation: "remove"` 直接下发 `{header, operation:"remove"}`（不带 value）；对该行不再校验 value，换行/控制字符也不会污染规则。
- 交互：行内 value 置灰并删除线、编辑器下拉新增 “Remove the header”、右键菜单新增 `⊖ Remove instead of override` 开关；`remove` 与同名的 set 行并存时仍是“后者生效”，并给出 shadowed 警告。
- 改动：`rule-compiler.js`、`dashboard.js`、`dashboard.html`、`styles.css`。

**8.2 一键刷新目标标签页（P1 #8）**
- popup 打开时记住来源 tab（`?view=popup` + `chrome.storage.session`），options 页也能复用；关闭后自动回退到当前窗口最近访问的 http(s) 标签页。
- 菜单新增 `⟳ Reload page`，成功后 toast 出域名。
- 改动：`dashboard.js`、`dashboard.html`。

**8.3 Test 面板：输入 URL → 命中结果（P1 #14）**
- 新增 `urlFilterToRegExp` / `matchesUrl` / `previewForUrl`：按 Chrome urlFilter 语义做近似匹配（`||` 域名锚、`|` 首尾锚、`*`、`^`），按优先级算出“最终会发出的 header 列表”。
- 面板显示：命中规则数 / 最终 header 表（含 remove）/ 原始命中规则 JSON / 仍存在的配置问题数；暂停时明确提示不会修改。
- 改动：`rule-compiler.js`、`dashboard.js`、`styles.css`。

**8.4 导入 ModHeader / curl（P1 #13）**
- 新增 `parseImport()`：自动识别本扩展导出、ModHeader 导出、curl 命令；ModHeader 的 `urlRegex` 无法映射为 DNR urlFilter，会统计并跳过并提示数量。
- 导入一律以暂停状态落地，且先备份当前配置。
- 改动：`rule-compiler.js`、`dashboard.js`、`dashboard.html`。

**8.5 顺手修的交互 bug**
- 拖拽：从输入框按下不再触发整行拖拽（保住划词）；拖拽被取消（Esc/拖到空白）时回滚 DOM 顺序，不再“取消也算排序”。
- 编辑器：空 header 名不再能保存（之前能存进去但编译时被跳过）。
- 测试：`tests/rule-compiler.test.js` 增加 8 条（remove、优先级预览、urlFilter 匹配、三种导入格式）。

**验证**
```
npm run check → check passed · 4 scripts · 2 test file(s)
npm test      → 24 passed（20 compiler + 4 service worker）
npm run smoke → smoke passed
```
另用无头 Chrome 注入“同名 set + remove”状态确认：`header-row remove-operation`、`shadowed` 行、编辑器 `remove` 选项、`Reload page` 菜单项均正确渲染。

**仍未做（下一批）**：按 tab 生效、排除域名/方法/资源类型、Playwright E2E、i18n、权限最小化（自动切换与迁移注册表已在 §9 完成）。

---

## 9. P1 第二批：按域名自动切换 profile + 状态迁移注册表（#10 / #24）

> 同样只改工作区，**未提交**。

**9.1 自动生效（auto-activate）**
- 数据模型：profile 新增 `autoActivate`。语义 = “只在匹配自己 URL 过滤的请求上生效”，与 `alwaysOn`（全局生效）互斥（同时为 true 时规范化保留 `alwaysOn` 并清掉 `autoActivate`）。
- 编译：先对每个 profile 做一次校验（header + filter），再按 **always-on → auto（按列表顺序）→ 当前 profile** 排序下发，`priority = 100 + index`，因此优先级为“当前 profile > auto > always-on”。
- 安全阀：`autoActivate` 但没有任何合法 URL 过滤时**不生效**，并产生 `auto-without-filters` 警告，避免“以为限定了域名，其实全站生效”。
- 提示：`alwaysOn` 且无过滤产生 `global-scope`（info）警告，说明它作用于所有请求。
- 交互：profile 右键菜单新增 `◎ Auto-activate on URL filters`（与 Always stay on 联动禁用）；rail 状态点显示 `A`（琥珀色）；抽屉里给该 profile 加 `AUTO` 徽章；打开 auto 但没有过滤时直接弹出过滤对话框（当前 profile）或提示补过滤。
- 帮助对话框补了一条说明。

**9.2 迁移注册表**
- `STATE_VERSION` 3 → 4，新增 `MIGRATIONS`（v1/v2 为显式空迁移，v3→v4 补 `autoActivate`）与 `migrate()`；`normalizeState` 先迁移再规范化，未知版本按当前版本处理。
- 导出 `migrate` / `MIGRATIONS` 以便测试与后续排障。

**9.3 测试**
- 新增 4 条：auto 只在过滤内生效、auto 无过滤被忽略且告警、优先级 active > auto > always-on、旧版本 payload 迁移；并更新两处 `version` 断言（3 → 4）。

**验证**
```
npm run check → check passed
npm test      → 29 passed（25 compiler + 4 service worker）
npm run smoke → smoke passed
```
无头 Chrome 注入“profile 1 auto + `||ppe.test`”状态：rail 出现 `rail-profile auto`、状态点为 `A`（`auto-on`），且无告警；注入“auto 无过滤”状态：顶部出现 1 条配置问题，符合预期。

**下一批剩余**：按 tab 生效、排除域名/方法/资源类型、i18n、权限最小化、Playwright E2E。

---

## 10. P1 第三批（全量收尾）：请求范围、按标签页生效、中文化

> 同样只改工作区，**未提交**。

**10.1 请求范围：排除域名 / 方法 / 资源类型（P1 #12）**
- 数据模型：`profile.scope = { excludedDomains, methods, resourceTypes }`，`normalizeScope()` 负责去重、大小写、白名单与上限（域名 50 条），`isValidDomain()` 拒绝带协议/路径/空格/通配符的输入。
- 编译：`buildCondition()` 输出 `excludedRequestDomains`、`requestMethods`（DNR 要求小写）、`resourceTypes`（空 = 全部）。
- 交互：scope 面板新增 `范围` 按钮与对话框（排除域名 textarea + 方法 chips + 资源类型 chips）；`scopeCopy` 汇总为“URL 过滤 · 排除域名 · 方法 · 资源类型”。
- 迁移：`STATE_VERSION` 4 → 5，`MIGRATIONS[4]` 为旧 profile 补 `scope`。

**10.2 按标签页生效（P1 #11）**
- `compile(state, { tabIds })` 给每条规则加 `condition.tabIds`；service worker 从 `chrome.storage.session` 的 `headerProfilesTabScope` 读取当前限制的 tabId 并传入。
- popup 打开时记录来源 tab（`headerProfilesTargetTab`），`仅此标签页` 开关写入/清除限制；SW 监听 session 变化即时重下发，并在 `tabs.onRemoved` 时自动清理。
- 预览面板与规则应用都带上同一 tab 限制，避免“看到的不等于生效的”。

**10.3 中文化（P1 #26，按“个人使用”取舍为中文单语言）**
- `dashboard.html`、`dashboard.js`、`rule-compiler.js` 告警、`floating-tools.js`、`background.js` 徽标标题、`manifest.json` 描述全部改为中文；`lang="zh-CN"`。
- 不引入双语框架：单人维护、单人使用，双语切换的收益低于维护成本；将来要上架或共享时再抽字典。
- **事故记录**：第一轮用“整串替换”做翻译时，短词（`Filter`/`Profile`/`Scope`/`Comment`/`Mod` 等）命中了驼峰标识符，产生 `active过滤s`、`show修改al`、`validate过滤` 等 35 个损坏标识符。已通过“受损 token → 原 token”的定向回滚全部修复，并用脚本扫描确认无残留中文标识符；`node --check`、单测与无头渲染均通过。教训：翻译必须按“文本节点/属性/字符串字面量”精确定位，不能全文替换。

**10.4 独立代码审核（只读 subagent）与修复**
- **BLOCKER**：`condition.tabIds` 只允许出现在 **session 规则**里，之前全部发成 dynamic 规则。Chrome 会整批拒绝 → 二分后所有规则被剔除 → 反而把原本生效的规则清空。已改为：有 tab 限制时整包走 `updateSessionRules` / `getSessionRules`，并清空 dynamic；取消时反向切回；两套规则永不同时生效。假 chrome 现在会**主动拒绝** dynamic 规则里的 `tabIds`，防止回归。
- **MAJOR**：`normalizeScope` 先截断 50 再 dedupe，重复行会吃掉配额、悄悄丢掉合法域名 → 改为先 dedupe 再截断。
- **MAJOR**：scope 对话框直接写 `profile.scope`，绕过校验/上限，导致“界面显示 60 个、实际只下发 50 个” → 改为走 `normalizeScope`，并在提示里报告被忽略的条数。
- **MINOR**：tab 限制写入失败时仍把 `tabScope` 置位（界面说开着、实际没生效）→ 改为写成功后再更新状态；“仅此标签页”限定在 popup 中使用；读取 session 失败时**fail closed**（不降级成全站规则）；标签页关闭清理时二次读取避免误删新限制；预览面板按排除域名过滤命中结果并提示“方法/资源类型无法从 URL 推断”；`connect` 方法补进枚举；芯片渲染接受已存在的非白名单资源类型（否则导入后无法取消）；`:has` 之外补 `.chip.checked` 兜底（Chrome 102–104）；导入错误测试恢复消息断言；备份原因、确认按钮、徽标提示等中文残留一并补齐。

**验证**
```
npm run check → check passed
npm test      → 37 passed（33 compiler + 4 service worker）
npm run smoke → smoke passed
```
无头 Chrome 注入“auto + scope（排除域名/GET/XHR）”状态：页面中文渲染正常、`范围`/`仅此标签页` 按钮存在、无 JS 异常；无过滤的 auto profile 正确产生 2 条“已忽略”告警。

**仍未做（P2，自主取舍）**：响应头、值遮罩、值模板、header 搜索/批量操作、稳定编号、非激活 profile 改名、悬浮球切 profile、`chrome.commands`、`storage.sync`、跨 profile 冲突提示、撤销持久化、popup 窄窗自适应。

---

## 11. P2 全量：能力补齐与体验打磨

> 仍然只改工作区，**未提交**。

**11.1 响应头**
- `header.target = request | response`；编译时拆成 `action.requestHeaders` / `action.responseHeaders`，一条规则可同时携带两者。
- 响应头只支持 set/remove，append 自动降级为 set 并告警；行内用紫色左边条标识，编辑器新增“作用对象”，右键菜单新增“这是响应头”。
- 测试面板新增“类型”列；被拒绝规则的状态描述区分请求/响应。

**11.2 值模板**
- `{{uuid}}` / `{{timestamp}}` / `{{date}}` / `{{random}}`；`resolveTemplates()` 在 service worker **每次下发前**解析，源配置保留模板原文。
- 预览面板同样解析后再展示；编辑器里给了模板提示。

**11.3 值遮罩与脱敏导出**
- `settings.maskValues`：行内值变为 password 输入（聚焦时临时可见），测试面板同样掩码；新增“导出配置（值脱敏）”输出 `***`。

**11.4 搜索与批量操作**
- 请求头搜索框（名称/值/备注），无结果有提示；菜单新增启用全部、停用全部、清空当前配置（确认 + 自动备份）。

**11.5 稳定编号与重命名**
- `profile.number` 持久化，排序/删除不再导致编号漂移；迁移 v5→v6，重复编号自动修复。
- 非激活配置可直接“重命名配置”，不必先切换。

**11.6 悬浮球与全局快捷键**
- 悬浮球：点击切换配置、Shift+点击暂停/恢复、右键打开设置。
- `chrome.commands`：`Alt+Shift+P` 切下一个配置、`Alt+Shift+O` 暂停/恢复；SW 统一走 `cycleProfile()` / `toggleGlobalState()`。

**11.7 跨设备同步**
- `settings.syncEnabled` 开关；本地变更推送到 `chrome.storage.sync`，启动/收到远端变更时按 `revision` 拉取较新版本；关闭同步的设备不读取也不写入。
- 已知限制：Chrome 单条 8 KB 上限，超大会失败（仅控制台告警）。

**11.8 跨配置冲突提示**
- 两个生效中的配置写同一个 header 时，低优先级那条标记 `cross-profile-conflict` 并说明被哪个配置覆盖（区分请求/响应、取真实行 id）。

**11.9 撤销历史持久化**
- 撤销/重做栈写入 `chrome.storage.session`（各保留最近 20 条），重开弹窗后仍可撤销；状态读取时统一 `normalizeState`。

**11.10 窄窗口自适应**
- 移除 ≤800px 媒体查询里的 `min-width: 600px` 锁定；≤520px 下顶栏按钮收窄、操作区可横向滚动，`工作区` 自行滚动。

**11.11 独立审核（只读 subagent）与修复**
- **BLOCKER** 同步回环：拉取远端后曾把 `revision` 提升为 `Date.now()`，本机写回又被当成“更新”推送，两台设备互相追写。改为**原样保留远端 revision**，并用“state+revision 指纹”去重，避免 pull→push 的二次写入。
- **BLOCKER** 新设备开启同步会覆盖云端：开启时先读远端，远端更新则**先拉取**，只有远端缺失/更旧才推送。
- **MAJOR** 同步写放大：每次按键都写 `storage.sync`（120 次/分上限）→ 改为 1.5s 尾随防抖；payload 过大时跳过并在控制台告警。
- **MAJOR** 8 KB 单条上限：界面会在开启前检查大小并阻止（提示约多少字节），文档同步说明。
- **MAJOR** 响应头拆分漏洞：二分兜底只统计 `requestHeaders`，拆出的每条规则仍携带全部 `responseHeaders`，一个坏响应头会拖垮整个 profile。改为把请求/响应条目**一起展开**、每条只带自己的数组，并新增“坏响应头不拖垮请求头”的回归测试。
- **MAJOR** 搜索 + 拖拽：过滤状态下拖拽会把隐藏行排到最前 → 过滤时禁止拖拽。
- **MAJOR** 搜索 + 新增/导入/重置：新行被过滤条件隐藏、导入后整个列表不可见 → 这些动作以及切换配置时清空搜索框；新建行补 `target: "request"`。
- **MINOR**：`{{date}}` 改为本地时区；跨配置冲突只在实际可能同时匹配（过滤重叠）且非双 append 时告警并弱化措辞；撤销历史按字节裁剪并等待加载完成；遮罩时原始规则 JSON 一并脱敏；脱敏导出同时清空备注并写入 `redacted: true`，导入时提示重新填值；`Alt+Shift+O` 被“始终保持启用”拦截时徽标闪 `!`；快捷键面板改为读取真实绑定；备份原因补 `clear:`。

**验证**
```
npm run check → check passed（含 manifest 1.2.0）
npm test      → 47 passed（42 compiler + 5 service worker）
npm run smoke → smoke passed
```
无头 Chrome 注入“响应头 + 模板值 + 遮罩”状态：`header-row response-header`、`type="password"`、搜索框、编辑器“作用对象”、同步菜单项均正确渲染，无 JS 异常。

**已知取舍**
- 模板每次下发都会重新生成（`{{uuid}}` 每次变化），这是“动态头”的预期行为。
- 同步受 8 KB/条限制；撤销历史仅在当前浏览器会话内。
- 窄窗口布局未做像素级视觉验证（无法在本环境截图审阅），逻辑上不再强制 600px。
- 跨配置冲突只提示、不自动合并。

---

## 12. 同步覆盖与脱敏导出修复

本轮在既有 1.2.0 暂存改动之上修改工作区，未提交。

**问题**
- 新设备开启同步产生当前时间的 revision，将旧本地内容误判为较新版本并覆盖云端。
- 关闭同步后旧上传定时器继续运行；异步拉取按旧本地快照回写，可能覆盖新编辑或恢复已暂停规则。
- `remove` 行保留的旧 value 被脱敏导出跳过，分享文件仍含旧凭证。

**做法**
- 编辑器通过 `GET_STATE` / `SAVE_STATE` 读写配置；保存、快捷键和同步拉取共用后台串行入口。保存携带已读 revision，过期保存拒绝覆盖并返回当前配置。
- 同步开启前按原内容 revision 对账；较新云端内容先落本地并保留云端 revision，不回推同一版本。
- 本地新操作和存储变更立即作废旧同步读操作，关闭时取消待上传任务。定时器不再捕获配置快照，执行时读取当前配置；无效旧操作不会取消最新内容的上传。
- 上传大小按 UTF-8 字节与存储键计算。脱敏所有非空 value 与备注，覆盖停用行、响应行及 remove 行，不修改运行配置。
- 编辑器等待后台保存结果；自身存储通知在保存队列结束前延后处理，避免覆盖仍在编辑的字段。

**验证范围**
- 回归测试先复现原覆盖/泄漏行为，再验证修复；新增 `tests/sync.test.js` 与 `tests/dashboard.test.js`。
- `node scripts/check.mjs` 与 `git diff --check` 通过；`node scripts/test.mjs` → 58 passed（含本轮新增 11 项回归检查）。
- 本地浏览器运行实际 dashboard 与 background 脚本、使用模拟 Chrome 存储：开启同步保留较新云端、编辑/撤销保存、关闭同步、remove 行脱敏均通过。
- 尚未验证两个已登录 Chrome 设备之间的真实同步；当前安装的扩展尚未重载验证。跨设备同时编辑仍采用最新 revision，不做字段合并。
- 展开编辑器的值遮罩问题未包含在本轮修复范围内。

---

## 13. 全部取消勾选后的关闭状态

**问题**：请求头行已全部取消，规则编译结果为空，但顶部与悬浮按钮仅按 `globallyEnabled` 展示，仍显示开启。行勾选变化也未立即刷新顶部状态。

**做法**
- 共享 `getRuleActivity()` 按实际编译结果判断有效规则及生效配置，覆盖请求头、响应头、始终生效和自动配置。顶部、侧栏、抽屉与悬浮按钮复用同一状态。
- 全部规则无效或未勾选时显示关闭及原因；关闭空规则的总开关按钮，重新勾选有效规则后恢复。手动暂停保持不变；其他配置有规则时明确提示。
- 勾选、字段编辑和删除后立即刷新状态。徽标保持按已下发规则数显示，零规则的 tooltip 明确显示已关闭。

**验证**
- 原页面复现：0 个勾选、0 条编译规则，顶部仍提示“暂停全部修改”；回归用例先失败、修复后通过。
- `node scripts/test.mjs` → 62 passed；`node scripts/check.mjs` 与 `git diff --check` 通过。
- 本地浏览器使用实际 dashboard/background/floating 脚本与模拟 Chrome 存储验证：取消最后一项 → 顶部关闭、悬浮关闭、徽标 OFF、动态/会话规则均为 0；重新勾选 → ON 并下发对应值；手动暂停后勾选仍为 OFF。
- 已查看 600×500 与普通窗口渲染。当前安装的扩展尚未重载验证；未做真实网络请求拦截验证。

---

## P0 对照表与最终验证

| P0 | 状态 | 落地位置 |
| --- | --- | --- |
| 1. 默认全站注入 `x-tt-env` | 已修 | `DEFAULT_STATE`: `globallyEnabled:false` + `||bytehouse` 过滤 |
| 2. 同名 header 静默丢弃 | 已修 | `profileRequestHeaders()` 产出 `shadowed` 警告 + 行内标记 + “Keep only this value” |
| 3. 一条坏规则导致整批失败 | 已修 | 编译期逐条校验 + SW 二分剔除 + 规则内按 header 拆分（见 §7） |
| 4. 防抖保存丢改动 | 已修 | 每次修改立即写 storage，删除 debounce |
| 5. 两个界面互相覆盖 | 已修 | `revision` + `storage.onChanged` 采纳（含焦点/光标恢复） |
| 6. 删除/重置无确认、不可恢复 | 已修 | 确认对话框 + 最近 5 份备份 + 菜单恢复 |
| 7. 假菜单/Pro 徽章/死按钮 | 已修 | 删除 6 处占位 UI 及对应 JS/CSS |
| 22. 状态源重复 | 已修 | `rule-compiler.js` 唯一来源，dashboard/SW/tests 共用 |
| 23. 无构建/测试/CI | 已修 | `package.json` + check/test/smoke/package + GitHub Actions |

**最终验证（全部重跑于最后一次提交）**
- `npm run check` → check passed · 4 scripts · 2 test file(s) · manifest 1.1.0
- `npm test` → 16/16 通过（12 compiler + 4 service worker 集成）
- `npm run smoke` → smoke passed（无头 Chrome 渲染 dashboard.html）
- `npm run package` → `dist/header-profiles-1.1.0.zip`（33.0 KiB）

**P1/P2 均已开发完成**；§11 记录了 P2 的实现与已知取舍。

**提交记录（`git log --oneline`）**

```
3f1586b fix(ui): keep one undo entry per field while validation classes change
eaeb06b fix(rules): isolate a rejected header instead of dropping its rule
70a7041 chore(tooling): offline check/test/package scripts, CI and docs
1390532 fix(safety): confirm destructive actions, keep backups, drop fake UI
3fb2b82 feat(ui): surface conflicts, invalid rows and rule failures
b65aafb fix(state): persist immediately, sync surfaces, apply rules resiliently
3bb847c refactor(core): single source of truth for state, validation and rule compilation
fce7742 first commit
```
