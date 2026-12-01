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
