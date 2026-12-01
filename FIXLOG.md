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
- `dashboard.html` 在 `dashboard.js` 之前加载 `rule-compiler.js`；`dashboard.js` 删除全部重复实现。
- `background.js` 改为通过 `normalizeState` 读取存储，不再直接返回 `DEFAULT_STATE` 引用。

**验证**
- `node --test tests/rule-compiler.test.js` → 12 passed（新增 normalizeState / 校验用例）。
- `node --check` 三个脚本均通过。

**已知后续**：`compile()` 现在会返回 `warnings`，界面消费放到第 2 条。
