const STORAGE_KEY = "headerProfilesState";
const BACKUP_KEY = "headerProfilesBackups";
const STATUS_KEY = "headerProfilesStatus";
const TAB_SCOPE_KEY = "headerProfilesTabScope";
const HISTORY_KEY = "headerProfilesHistory";

const {
  DEFAULT_STATE,
  HEADER_NAME_PATTERN,
  LIMITS,
  PROFILE_COLORS,
  canAppendHeader,
  compile,
  getRuleActivity,
  emptyScope,
  isValidDomain,
  normalizeScope,
  normalizeState,
  parseImport,
  previewForUrl,
  resolveTemplates,
  REQUEST_METHODS,
  SCOPE_RESOURCE_TYPES,
  uid,
  validateFilter
} = HeaderRuleCompiler;

const VIEW = new URLSearchParams(location.search).get("view");
const PARENT_ORIGIN = location.protocol === "file:" ? "*" : location.origin;

const elements = {
  topbar: document.querySelector(".topbar"),
  profileRail: document.querySelector("#profileRail"),
  activeProfileNumber: document.querySelector("#activeProfileNumber"),
  profileName: document.querySelector("#profileName"),
  headersCard: document.querySelector(".headers-card"),
  headersList: document.querySelector("#headersList"),
  filtersList: document.querySelector("#filtersList"),
  filterDialog: document.querySelector("#filterDialog"),
  helpDialog: document.querySelector("#helpDialog"),
  scopeCopy: document.querySelector("#scopeCopy"),
  globalToggleButton: document.querySelector("#globalToggleButton"),
  undoButton: document.querySelector("#undoButton"),
  redoButton: document.querySelector("#redoButton"),
  moreMenu: document.querySelector("#moreMenu"),
  menuButton: document.querySelector("#menuButton"),
  drawer: document.querySelector("#profileDrawer"),
  drawerBackdrop: document.querySelector("#drawerBackdrop"),
  drawerProfileList: document.querySelector("#drawerProfileList"),
  profileSearchInput: document.querySelector("#profileSearchInput"),
  profileContextMenu: document.querySelector("#profileContextMenu"),
  headerContextMenu: document.querySelector("#headerContextMenu"),
  headerEditorDialog: document.querySelector("#headerEditorDialog"),
  featureDialog: document.querySelector("#featureDialog"),
  confirmDialog: document.querySelector("#confirmDialog"),
  confirmTitle: document.querySelector("#confirmTitle"),
  confirmBody: document.querySelector("#confirmBody"),
  confirmAccept: document.querySelector("#confirmAcceptButton"),
  featureDialogTitle: document.querySelector("#featureDialogTitle"),
  featureDialogContent: document.querySelector("#featureDialogContent"),
  importInput: document.querySelector("#importInput"),
  toast: document.querySelector("#toast"),
  noticeBar: document.querySelector("#noticeBar"),
  noticeText: document.querySelector("#noticeText"),
  noticeAction: document.querySelector("#noticeAction"),
  scopeDialog: document.querySelector("#scopeDialog"),
  excludedDomainsInput: document.querySelector("#excludedDomainsInput"),
  methodsList: document.querySelector("#methodsList"),
  resourceTypesList: document.querySelector("#resourceTypesList"),
  scopeButton: document.querySelector("#scopeButton"),
  tabScopeButton: document.querySelector("#tabScopeButton"),
  headerSearchInput: document.querySelector("#headerSearchInput"),
  renameDialog: document.querySelector("#renameDialog"),
  renameInput: document.querySelector("#renameInput"),
  headerRowTemplate: document.querySelector("#headerRowTemplate"),
  filterRowTemplate: document.querySelector("#filterRowTemplate")
};

let state = normalizeState(DEFAULT_STATE);
let undoStack = [];
let redoStack = [];
let toastTimer;
let draggedHeaderId = null;
let dragCommitted = false;
let targetTabId = null;
let tabScope = null;
let scopeDraft = null;
let headerQuery = "";
let renameProfileId = null;
let filterDraft = [];
let contextProfileId = null;
let contextHeaderId = null;
let editingHeaderId = null;
let serverStatus = null;
let currentIssues = { warnings: [], byHeader: new Map() };

function clone(value) {
  return structuredClone(value);
}

function getActiveProfile() {
  return state.profiles.find((profile) => profile.id === state.activeProfileId) || state.profiles[0];
}

function getProfile(profileId) {
  return state.profiles.find((profile) => profile.id === profileId);
}

function getHeader(headerId) {
  return getActiveProfile().headers.find((header) => header.id === headerId);
}

function isExtensionPage() {
  return typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
}

async function loadState() {
  if (isExtensionPage()) {
    const response = await chrome.runtime.sendMessage({ type: "GET_STATE" });
    if (!response?.ok) throw new Error(response?.error || "无法读取配置");
    return normalizeState(response.state);
  }

  const stored = localStorage.getItem(STORAGE_KEY);
  return normalizeState(stored ? JSON.parse(stored) : DEFAULT_STATE);
}

/**
 * Writes the whole configuration on every change. There is deliberately no
 * debounce: the popup document can be destroyed at any moment, and a pending
 * timer used to swallow the last edit.
 */
async function persistState() {
  const payload = clone(state);

  if (isExtensionPage()) {
    const response = await chrome.runtime.sendMessage({
      type: "SAVE_STATE",
      state: payload,
      baseRevision: persistedRevision ?? payload.revision
    });
    if (!response?.ok) throw new Error(response?.error || "无法保存配置");
    persistedRevision = response.state.revision;
    if (response.conflict || response.reconciled) {
      adoptRemoteState(response.state);
      showToast(response.conflict
        ? "配置已在其他窗口或设备更新，已加载最新版本，请重新编辑"
        : "已开启同步并加载较新的云端配置");
    } else {
      state.revision = response.state.revision;
    }
  } else {
    payload.revision = Math.max(Date.now(), (state.revision || 0) + 1);
    state.revision = payload.revision;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  }

  return { appliedRuleCount: compile(payload).rules.length, preview: !isExtensionPage() };
}

let persistedRevision = null;
let pendingSaveCount = 0;
let deferredIncoming = null;
let saveChain = Promise.resolve();

function saveNow() {
  pendingSaveCount += 1;
  saveChain = saveChain
    .then(() => persistState())
    .catch((error) => {
      showToast(`保存失败：${error.message}`, true);
      return null;
    })
    .finally(() => {
      pendingSaveCount -= 1;
      if (pendingSaveCount === 0 && deferredIncoming) {
        const incoming = deferredIncoming;
        deferredIncoming = null;
        if (incoming.revision > (persistedRevision ?? state.revision)) adoptRemoteState(incoming);
      }
    });
  return saveChain;
}

/** One undo entry per field editing session instead of one per focus. */
let editingKey = null;

function beginEdit(key) {
  if (editingKey === key) return;
  editingKey = key;
  snapshotForHistory();
}

function endEdit() {
  editingKey = null;
}

function snapshotForHistory() {
  undoStack.push(clone(state));
  if (undoStack.length > 60) undoStack.shift();
  redoStack = [];
  updateHistoryButtons();
  scheduleHistorySave();
}

let historyTimer;

function scheduleHistorySave() {
  if (!isExtensionPage()) return;
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => {
    let undo = undoStack.slice(-20);
    let redo = redoStack.slice(-20);
    let payload = { undo, redo };

    // Chrome's session quota is small on older builds; keep the newest entries
    // that still fit instead of failing silently.
    while (JSON.stringify(payload).length > 200000 && undo.length > 1) {
      undo = undo.slice(1);
      redo = redo.slice(-5);
      payload = { undo, redo };
    }

    chrome.storage.session.set({ [HISTORY_KEY]: payload }).catch((error) => {
      console.warn("撤销历史保存失败", error);
    });
  }, 300);
}

async function loadHistory() {
  if (!isExtensionPage()) return;
  try {
    const stored = await chrome.storage.session.get(HISTORY_KEY);
    const history = stored[HISTORY_KEY];
    if (Array.isArray(history?.undo)) undoStack = history.undo.map((entry) => normalizeState(entry));
    if (Array.isArray(history?.redo)) redoStack = history.redo.map((entry) => normalizeState(entry));
  } catch (error) {
    // History is a convenience; ignore unreadable values.
  }
  updateHistoryButtons();
}

function updateHistoryButtons() {
  elements.undoButton.disabled = undoStack.length === 0;
  elements.redoButton.disabled = redoStack.length === 0;
}

/**
 * Keeps every open surface (popup iframe, options tab, floating button) in
 * sync. Each write bumps `revision`; a state with a newer revision wins and is
 * adopted, with focus restored so the caret does not jump.
 */
function rememberFocus() {
  const active = document.activeElement;
  if (!active) return null;
  if (active === elements.profileName) {
    return { kind: "profile-name", start: active.selectionStart, end: active.selectionEnd };
  }
  const row = active.closest?.(".header-row");
  if (!row || !elements.headersList.contains(active)) return null;
  const field = [".header-name", ".header-value", ".header-comment"].find((selector) => active.matches(selector));
  if (!field) return null;
  return {
    kind: "header",
    headerId: row.dataset.headerId,
    field,
    start: active.selectionStart,
    end: active.selectionEnd
  };
}

function restoreFocus(memory) {
  if (!memory) return;
  let target = null;
  if (memory.kind === "profile-name") {
    target = elements.profileName;
  } else if (memory.kind === "header") {
    const row = memory.headerId
      ? elements.headersList.querySelector(`[data-header-id="${CSS.escape(memory.headerId)}"]`)
      : null;
    target = row?.querySelector(memory.field) || null;
  }
  if (!target) return;

  target.focus();
  if (typeof memory.start === "number" && typeof target.setSelectionRange === "function") {
    try {
      target.setSelectionRange(memory.start, Math.min(memory.end ?? memory.start, target.value.length));
    } catch (error) {
      // Non-text inputs do not expose a selection; focusing is enough.
    }
  }
}

function adoptRemoteState(incoming) {
  const focus = rememberFocus();
  state = normalizeState(incoming);
  persistedRevision = state.revision;
  renderAll();
  restoreFocus(focus);
  showToast("已同步另一个窗口的修改");
}

function watchStorage() {
  if (!isExtensionPage()) return;
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "session" && changes[STATUS_KEY]) {
      serverStatus = changes[STATUS_KEY].newValue || null;
      renderNotice();
      return;
    }
    if (areaName === "session" && changes[TAB_SCOPE_KEY]) {
      tabScope = changes[TAB_SCOPE_KEY].newValue || null;
      renderTabScope();
      return;
    }
    if (areaName !== "local" || !changes[STORAGE_KEY]) return;
    const incoming = changes[STORAGE_KEY].newValue;
    if (incoming && pendingSaveCount > 0) {
      if (!deferredIncoming || incoming.revision > deferredIncoming.revision) deferredIncoming = incoming;
      return;
    }
    if (!incoming || (incoming.revision || 0) <= (state.revision || 0)) return;
    adoptRemoteState(incoming);
  });
}

/**
 * Compiles the current state locally so problems can be shown next to the row
 * that causes them. The service worker compiles independently for the actual
 * rule set; this copy only drives the UI.
 */
function refreshIssues() {
  const { warnings } = compile(state);
  const byHeader = new Map();

  for (const entry of warnings) {
    if (!entry || entry.level === "info" || !entry.headerId) continue;
    if (!byHeader.has(entry.headerId)) byHeader.set(entry.headerId, []);
    byHeader.get(entry.headerId).push(entry);
  }

  currentIssues = {
    warnings: warnings.filter((entry) => entry.level !== "info"),
    byHeader
  };
  return currentIssues;
}

function applyRowIssues() {
  for (const row of elements.headersList.querySelectorAll(".header-row")) {
    const issues = currentIssues.byHeader.get(row.dataset.headerId) || [];
    const name = row.querySelector(".header-name");
    name.classList.toggle("warn", issues.length > 0);
    name.title = issues.map((entry) => entry.message).join("\n");
    row.classList.toggle("shadowed", issues.some((entry) => entry.code === "shadowed"));
  }
}

function renderNotice() {
  const failure = serverStatus?.error || null;
  const rejected = serverStatus?.rejected || [];
  const problems = currentIssues.warnings;
  const notices = [];
  const activity = getRuleActivity(state);

  if (failure) notices.push({ level: "error", text: `Chrome 拒绝了最近一次更新：${failure}` });
  if (rejected.length) notices.push({ level: "error", text: `${rejected.length} 条规则被 Chrome 拒绝并跳过。` });
  if (!state.globallyEnabled) notices.push({ level: "warn", text: "所有请求头规则已暂停。" });
  else if (!activity.enabled) {
    notices.push({ level: "warn", text: "没有勾选可生效的规则，当前已关闭。勾选有效请求头或响应头后自动恢复。" });
  } else if (!activity.profileIds.includes(getActiveProfile().id)) {
    notices.push({ level: "warn", text: "当前配置未启用规则，其他配置仍在生效。" });
  }
  if (problems.length) notices.push({ level: "warn", text: `${problems.length} 个配置问题需要处理。` });

  if (notices.length === 0) {
    elements.noticeBar.hidden = true;
    return;
  }

  const level = notices.some((entry) => entry.level === "error") ? "error" : "warn";
  const canEnable = !state.globallyEnabled && activity.hasRules && !failure && rejected.length === 0 && problems.length === 0;

  elements.noticeBar.hidden = false;
  elements.noticeBar.classList.toggle("error", level === "error");
  elements.noticeText.textContent = notices.map((entry) => entry.text).join("  ·  ");
  elements.noticeAction.textContent = canEnable ? "启用" : "查看";
  elements.noticeAction.dataset.action = canEnable ? "enable" : "review";
  elements.noticeAction.hidden = !activity.hasRules && !failure && rejected.length === 0 && problems.length === 0;
}

function showIssues() {
  const box = document.createElement("div");
  const intro = document.createElement("p");
  intro.className = "feature-intro";

  const statusBits = [];
  if (serverStatus) {
    statusBits.push(`已应用 ${serverStatus.appliedRuleCount} 条规则`);
    if (serverStatus.at) statusBits.push(new Date(serverStatus.at).toLocaleTimeString());
    if (serverStatus.warningCount) statusBits.push(`${serverStatus.warningCount} 个编译告警`);
  } else {
    statusBits.push("规则状态不可用");
  }
  intro.textContent = statusBits.join(" · ");
  box.append(intro);

  if (currentIssues.warnings.length > 0) {
    const list = document.createElement("ul");
    list.className = "issue-list";
    for (const entry of currentIssues.warnings) {
      const profile = state.profiles.find((item) => item.id === entry.profileId);
      const li = document.createElement("li");
      li.dataset.level = entry.level;
      li.textContent = `${profile ? `${profile.name}: ` : ""}${entry.message}`;
      list.append(li);
    }
    box.append(list);
  }

  if (serverStatus?.rejected?.length) {
    const title = document.createElement("p");
    title.className = "feature-intro";
    title.textContent = "被 Chrome 拒绝的规则：";
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(serverStatus.rejected, null, 2);
    box.append(title, pre);
  }

  showFeatureDialog("配置问题", box);
}

async function loadStatus() {
  if (!isExtensionPage()) return null;
  const stored = await chrome.storage.session.get(STATUS_KEY);
  return stored[STATUS_KEY] || null;
}

function renderAll() {
  refreshIssues();
  renderProfileRail();
  renderDrawerProfileList();
  renderHeaderSection();
  applyRowIssues();
  renderGlobalState();
  renderMenuChecks();
  renderTabScope();
  updateHistoryButtons();
  renderNotice();
}

function renderProfileRail() {
  const activeProfile = getActiveProfile();
  const activity = getRuleActivity(state);
  elements.profileRail.replaceChildren();

  state.profiles.forEach((profile, index) => {
    const selected = profile.id === state.activeProfileId;
    const button = document.createElement("button");
    button.type = "button";
    button.className = `rail-profile${selected ? " selected" : ""}`;
    button.dataset.profileId = profile.id;
    button.setAttribute("aria-label", profile.name);
    button.classList.toggle("auto", profile.autoActivate);
    button.title = profile.autoActivate ? `${profile.name} · 按 URL 过滤自动生效` : profile.name;

    const circle = document.createElement("span");
    circle.className = "profile-circle";
    circle.style.setProperty("--profile-color", profile.color);
    circle.textContent = String(profile.number);

    const status = document.createElement("span");
    const profileOn = activity.profileIds.includes(profile.id);
    const autoOn = profile.autoActivate && !selected && !profile.alwaysOn && profileOn;
    const rulesOn = profileOn && !autoOn;
    status.className = `profile-status${rulesOn || autoOn ? " rules-on" : ""}${autoOn && !rulesOn ? " auto-on" : ""}`;
    status.textContent = rulesOn ? "✓" : autoOn ? "A" : "";

    button.append(circle, status);
    elements.profileRail.append(button);
  });

  elements.activeProfileNumber.textContent = String(activeProfile.number);
  if (elements.profileName.value !== activeProfile.name) elements.profileName.value = activeProfile.name;
}

function renderDrawerProfileList(query = elements.profileSearchInput.value.trim().toLowerCase()) {
  const activity = getRuleActivity(state);
  elements.drawerProfileList.replaceChildren();

  state.profiles.forEach((profile, index) => {
    const selected = profile.id === state.activeProfileId;
    const button = document.createElement("button");
    button.type = "button";
    button.className = `drawer-profile-item${selected ? " selected" : ""}`;
    button.dataset.profileId = profile.id;
    button.hidden = Boolean(query) && !profile.name.toLowerCase().includes(query);

    const circle = document.createElement("span");
    circle.className = "profile-circle";
    circle.style.setProperty("--profile-color", profile.color);
    circle.textContent = String(profile.number);
    const name = document.createElement("span");
    name.className = "drawer-profile-name";
    name.textContent = profile.name;
    const profileOn = activity.profileIds.includes(profile.id);
    const autoOn = profile.autoActivate && !selected && !profile.alwaysOn && profileOn;
    const label = document.createElement("span");
    label.className = "drawer-profile-label";
    label.append(name);
    if (profile.autoActivate) {
      const badge = document.createElement("span");
      badge.className = "drawer-profile-auto";
      badge.textContent = "自动";
      label.append(badge);
    }

    const status = document.createElement("span");
    const on = profileOn && !autoOn;
    status.className = `drawer-profile-status${on || autoOn ? " on" : ""}`;
    status.textContent = on ? "✓" : autoOn ? "A" : "";
    button.append(circle, label, status);
    elements.drawerProfileList.append(button);
  });
}

function renderHeaderSection() {
  const profile = getActiveProfile();
  elements.headersList.replaceChildren();

  const query = headerQuery.trim().toLowerCase();
  const visible = query
    ? profile.headers.filter((header) => (
      header.name.toLowerCase().includes(query)
      || header.value.toLowerCase().includes(query)
      || header.comment.toLowerCase().includes(query)
    ))
    : profile.headers;

  if (query && visible.length === 0) {
    const empty = document.createElement("p");
    empty.className = "header-empty";
    empty.textContent = "没有匹配的请求头";
    elements.headersList.append(empty);
  }

  visible.forEach((header) => {
    const row = elements.headerRowTemplate.content.firstElementChild.cloneNode(true);
    row.dataset.headerId = header.id;
    row.draggable = !query;

    const enabled = row.querySelector(".header-enabled");
    const name = row.querySelector(".header-name");
    const value = row.querySelector(".header-value");
    const comment = row.querySelector(".header-comment");
    const removing = header.operation === "remove";

    enabled.checked = header.enabled;
    name.value = header.name;
    name.maxLength = LIMITS.nameLength;
    value.value = removing ? "" : header.value;
    value.maxLength = LIMITS.valueLength;
    value.disabled = removing;
    value.type = state.settings.maskValues ? "password" : "text";
    if (state.settings.maskValues) {
      value.addEventListener("focus", () => {
        value.type = "text";
      });
      value.addEventListener("blur", () => {
        value.type = "password";
      });
    }
    value.placeholder = removing ? "该请求头将被删除" : "请求头值";
    comment.value = header.comment;
    comment.maxLength = LIMITS.commentLength;
    row.classList.toggle("has-comment", state.settings.showComments || header.showComment);
    row.classList.toggle("append-operation", header.operation === "append");
    row.classList.toggle("remove-operation", removing);
    row.classList.toggle("response-header", header.target === "response");
    row.dataset.target = header.target === "response" ? "response" : "request";
    value.title = removing
      ? "删除操作：Chrome 会移除该请求头"
      : header.operation === "append" ? "追加操作" : "覆盖操作";
    name.classList.toggle("invalid", Boolean(header.name) && !HEADER_NAME_PATTERN.test(header.name));

    elements.headersList.append(row);
  });

  const activeFilters = profile.filters.filter((filter) => filter.enabled && validateFilter(filter.pattern).ok);
  const scope = profile.scope || emptyScope();
  const scopeParts = [activeFilters.length ? `${activeFilters.length} 个 URL 过滤` : "所有 URL"];
  if (scope.excludedDomains.length) scopeParts.push(`排除 ${scope.excludedDomains.length} 个域名`);
  if (scope.methods.length) scopeParts.push(scope.methods.map((method) => method.toUpperCase()).join("/"));
  if (scope.resourceTypes.length) scopeParts.push(`${scope.resourceTypes.length} 种资源类型`);
  elements.scopeCopy.textContent = `修改作用于 ${scopeParts.join(" · ")}，只有匹配的请求会被改动。`;
}

function renderMenuChecks() {
  const commentsButton = elements.moreMenu.querySelector('[data-menu-action="show-comments"]');
  const enabledButton = elements.moreMenu.querySelector('[data-menu-action="always-enabled"]');
  if (commentsButton) commentsButton.textContent = `${state.settings.showComments ? "☑" : "□"} 显示备注`;
  if (enabledButton) enabledButton.textContent = `${state.settings.alwaysStayEnabled ? "☑" : "□"} 始终保持启用`;
  const maskButton = elements.moreMenu.querySelector('[data-menu-action="mask-values"]');
  if (maskButton) maskButton.textContent = `${state.settings.maskValues ? "☑" : "□"} 隐藏请求头值`;
  const syncButton = elements.moreMenu.querySelector('[data-menu-action="sync"]');
  if (syncButton) syncButton.textContent = `${state.settings.syncEnabled ? "☑" : "□"} 同步到其他设备`;

  const floatingStatus = document.querySelector('[data-drawer-action="floating"] em');
  if (floatingStatus) floatingStatus.textContent = state.settings.floatingTools ? "开" : "关";
}

function renderGlobalState() {
  const activity = getRuleActivity(state);
  const label = !activity.hasRules
    ? "当前已关闭：勾选有效规则后自动恢复"
    : activity.enabled ? "暂停全部修改" : "恢复全部修改";
  elements.topbar.classList.toggle("is-paused", !activity.enabled);
  elements.globalToggleButton.disabled = !activity.hasRules;
  elements.globalToggleButton.setAttribute("aria-label", label);
  elements.globalToggleButton.title = label;
  const visibilityButton = document.querySelector(".visibility-icon");
  const visibilityLabel = !activity.hasRules ? label : activity.enabled ? "停用所有规则" : "启用所有规则";
  visibilityButton.disabled = !activity.hasRules;
  visibilityButton.setAttribute("aria-label", visibilityLabel);
  visibilityButton.title = visibilityLabel;
}

function renderFilterDraft() {
  elements.filtersList.replaceChildren();

  filterDraft.forEach((filter) => {
    const row = elements.filterRowTemplate.content.firstElementChild.cloneNode(true);
    const pattern = row.querySelector(".filter-pattern");
    row.dataset.filterId = filter.id;
    row.querySelector(".filter-enabled").checked = filter.enabled;
    pattern.value = filter.pattern;
    pattern.maxLength = LIMITS.filterLength;

    const check = validateFilter(filter.pattern);
    pattern.classList.toggle("invalid", check.issues.some((entry) => entry.level === "error"));
    pattern.title = check.issues.map((entry) => entry.message).join("\n");

    elements.filtersList.append(row);
  });
}

function showToast(message, error = false) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.toggle("error", error);
  elements.toast.classList.add("visible");
  toastTimer = setTimeout(() => elements.toast.classList.remove("visible"), 2200);
}

function askConfirm({ title, body, accept = "删除", danger = true }) {
  return new Promise((resolve) => {
    elements.confirmTitle.textContent = title;
    elements.confirmBody.textContent = body;
    elements.confirmAccept.textContent = accept;
    elements.confirmAccept.classList.toggle("danger-button", danger);
    elements.confirmAccept.classList.toggle("primary-button", !danger);

    const onClose = () => {
      elements.confirmDialog.removeEventListener("close", onClose);
      resolve(elements.confirmDialog.returnValue === "accept");
    };
    elements.confirmDialog.addEventListener("close", onClose);
    if (elements.confirmDialog.open) elements.confirmDialog.close();
    elements.confirmDialog.showModal();
  });
}

async function readBackups() {
  if (!isExtensionPage()) return [];
  const stored = await chrome.storage.local.get(BACKUP_KEY);
  return Array.isArray(stored[BACKUP_KEY]) ? stored[BACKUP_KEY] : [];
}

/** Keeps the last 5 snapshots so a delete/reset/import is always recoverable. */
async function backupState(reason) {
  if (!isExtensionPage()) return;
  try {
    const list = await readBackups();
    list.unshift({ at: Date.now(), reason, state: clone(state) });
    await chrome.storage.local.set({ [BACKUP_KEY]: list.slice(0, 5) });
  } catch (error) {
    console.warn("无法保存配置备份", error);
  }
}

async function restoreLatestBackup() {
  const list = await readBackups();
  if (list.length === 0) {
    showToast("还没有可用的备份", true);
    return;
  }

  const latest = list[0];
  const when = new Date(latest.at).toLocaleString();
  const reasonLabel = (() => {
    const reason = String(latest.reason || "");
    if (reason === "reset") return "重置前";
    if (reason === "import") return "导入前";
    if (reason === "before-restore") return "恢复前";
    if (reason.startsWith("delete:")) return `删除“${reason.slice(7)}”前`;
    if (reason.startsWith("clear:")) return `清空“${reason.slice(6)}”前`;
    return reason;
  })();
  const confirmed = await askConfirm({
    title: "恢复上次备份？",
    body: `备份时间 ${when}（${reasonLabel}）。恢复前会先备份当前配置，可再次回滚。`,
    accept: "恢复",
    danger: false
  });
  if (!confirmed) return;

  await backupState("before-restore");
  state = normalizeState(latest.state);
  renderAll();
  saveNow();
  showToast("备份已恢复");
}

function openRenameProfile(profileId) {
  const profile = getProfile(profileId);
  if (!profile) return;
  renameProfileId = profileId;
  elements.renameInput.value = profile.name;
  if (elements.renameDialog.open) elements.renameDialog.close();
  elements.renameDialog.showModal();
  elements.renameInput.select();
}

function saveRenameProfile() {
  const profile = getProfile(renameProfileId);
  if (!profile) return;
  const name = elements.renameInput.value.trim();
  if (!name) {
    showToast("配置名称不能为空", true);
    return;
  }

  snapshotForHistory();
  profile.name = name.slice(0, LIMITS.profileNameLength);
  elements.renameDialog.close();
  renderAll();
  saveNow();
}

async function clearActiveHeaders() {
  const profile = getActiveProfile();
  if (profile.headers.length === 0) {
    showToast("当前配置没有请求头", true);
    return;
  }

  const confirmed = await askConfirm({
    title: `清空“${profile.name}”的请求头？`,
    body: `将删除 ${profile.headers.length} 行请求头。会先自动备份，可恢复。`,
    accept: "清空"
  });
  if (!confirmed) return;

  await backupState(`clear:${profile.name}`);
  snapshotForHistory();
  profile.headers = [];
  renderAll();
  saveNow();
  showToast("已清空当前配置的请求头");
}

function resetHeaderSearch() {
  headerQuery = "";
  if (elements.headerSearchInput) elements.headerSearchInput.value = "";
}

function addHeader() {
  resetHeaderSearch();
  if (getActiveProfile().headers.length >= LIMITS.headers) {
    showToast(`一个配置最多 ${LIMITS.headers} 行请求头`, true);
    return;
  }

  snapshotForHistory();
  const header = { id: uid("header"), name: "", value: "", enabled: true, operation: "set", target: "request", comment: "", showComment: false };
  getActiveProfile().headers.push(header);
  renderHeaderSection();
  const input = elements.headersList.querySelector(`[data-header-id="${CSS.escape(header.id)}"] .header-name`);
  input?.focus();
  saveNow();
}

function addProfile(sourceProfile = null) {
  resetHeaderSearch();
  if (state.profiles.length >= LIMITS.profiles) {
    showToast(`最多支持 ${LIMITS.profiles} 个配置`, true);
    return;
  }

  snapshotForHistory();
  const profileNumber = Math.max(0, ...state.profiles.map((profile) => profile.number)) + 1;
  const newProfile = sourceProfile ? {
    ...clone(sourceProfile),
    id: uid("profile"),
    number: Math.max(0, ...state.profiles.map((profile) => profile.number)) + 1,
    name: `${sourceProfile.name} 副本`.slice(0, LIMITS.profileNameLength),
    alwaysOn: false,
    headers: sourceProfile.headers.map((header) => ({ ...clone(header), id: uid("header") })),
    filters: sourceProfile.filters.map((filter) => ({ ...clone(filter), id: uid("filter") }))
  } : {
    id: uid("profile"),
    number: profileNumber,
    name: `配置 ${profileNumber}`,
    color: PROFILE_COLORS[(profileNumber - 1) % PROFILE_COLORS.length],
    alwaysOn: false,
    headers: [],
    filters: []
  };

  state.profiles.push(newProfile);
  state.activeProfileId = newProfile.id;
  renderAll();
  elements.profileName.select();
  saveNow();
}

function deleteActiveProfile() {
  return deleteProfile(state.activeProfileId);
}

async function deleteProfile(profileId) {
  if (state.profiles.length === 1) {
    showToast("至少需要保留一个配置", true);
    return false;
  }

  const profile = getProfile(profileId);
  if (!profile) return false;

  const confirmed = await askConfirm({
    title: `删除“${profile.name}”？`,
    body: `将删除 ${profile.headers.length} 行请求头、${profile.filters.length} 个 URL 过滤。会先自动备份，可恢复。`,
    accept: "删除配置"
  });
  if (!confirmed) return false;

  await backupState(`delete:${profile.name}`);
  snapshotForHistory();

  const profileIndex = state.profiles.findIndex((item) => item.id === profileId);
  if (profileIndex < 0) return false;
  const deletingActive = state.activeProfileId === profileId;
  state.profiles.splice(profileIndex, 1);
  if (deletingActive) state.activeProfileId = state.profiles[Math.min(profileIndex, state.profiles.length - 1)].id;
  renderAll();
  saveNow();
  return true;
}

async function resetEverything() {
  const confirmed = await askConfirm({
    title: "全部重置？",
    body: "所有配置、请求头与过滤都会替换为默认值，会先自动备份。",
    accept: "重置"
  });
  if (!confirmed) return;

  await backupState("reset");
  resetHeaderSearch();
  snapshotForHistory();
  state = normalizeState(DEFAULT_STATE);
  renderAll();
  saveNow();
  showToast("配置已重置，已保存备份");
}

function moveProfile(profileId, direction) {
  const index = state.profiles.findIndex((profile) => profile.id === profileId);
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= state.profiles.length) return false;
  snapshotForHistory();
  [state.profiles[index], state.profiles[nextIndex]] = [state.profiles[nextIndex], state.profiles[index]];
  renderAll();
  saveNow();
  return true;
}

function moveHeader(headerId, direction) {
  const headers = getActiveProfile().headers;
  const index = headers.findIndex((header) => header.id === headerId);
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= headers.length) return false;
  snapshotForHistory();
  [headers[index], headers[nextIndex]] = [headers[nextIndex], headers[index]];
  renderHeaderSection();
  saveNow();
  return true;
}

function sortProfiles() {
  snapshotForHistory();
  state.profiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  renderAll();
  saveNow();
  showToast("已按名称排序");
}

function toggleGlobalState() {
  if (state.globallyEnabled && state.settings.alwaysStayEnabled) {
    showToast("已开启“始终保持启用”");
    return;
  }
  snapshotForHistory();
  state.globallyEnabled = !state.globallyEnabled;
  renderGlobalState();
  renderProfileRail();
  applyRowIssues();
  renderNotice();
  saveNow();
}

function exportConfiguration({ redact = false } = {}) {
  const payload = clone(state);
  if (redact) {
    payload.redacted = true;
    for (const profile of payload.profiles) {
      for (const header of profile.headers) {
        if (header.value) header.value = "***";
        if (header.comment) header.comment = "***";
      }
    }
  }

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = redact ? "header-profiles-redacted.json" : "header-profiles.json";
  anchor.click();
  URL.revokeObjectURL(url);
  showToast(redact ? "配置已导出（值已脱敏）" : "配置已导出");
}

function undo() {
  if (undoStack.length === 0) return;
  redoStack.push(clone(state));
  state = undoStack.pop();
  renderAll();
  saveNow();
  scheduleHistorySave();
}

function redo() {
  if (redoStack.length === 0) return;
  undoStack.push(clone(state));
  state = redoStack.pop();
  renderAll();
  saveNow();
  scheduleHistorySave();
}

function openDrawer() {
  document.body.classList.add("drawer-open");
  if (VIEW === "popup" && window.parent !== window) {
    window.parent.postMessage(
      { type: "profile-drawer", open: true },
      PARENT_ORIGIN
    );
  }
  elements.drawer.classList.add("open");
  elements.drawerBackdrop.classList.add("open");
  elements.drawer.setAttribute("aria-hidden", "false");
  elements.drawerBackdrop.setAttribute("aria-hidden", "false");
  renderDrawerProfileList();
  setTimeout(() => elements.profileSearchInput.focus(), 120);
}

function closeDrawer() {
  document.body.classList.remove("drawer-open");
  if (VIEW === "popup" && window.parent !== window) {
    window.parent.postMessage(
      { type: "profile-drawer", open: false },
      PARENT_ORIGIN
    );
  }
  elements.drawer.classList.remove("open");
  elements.drawerBackdrop.classList.remove("open");
  elements.drawer.setAttribute("aria-hidden", "true");
  elements.drawerBackdrop.setAttribute("aria-hidden", "true");
  elements.profileSearchInput.value = "";
}

function positionContextMenu(menu, x, y) {
  menu.hidden = false;
  const left = Math.max(5, Math.min(x, window.innerWidth - menu.offsetWidth - 5));
  const top = Math.max(5, Math.min(y, window.innerHeight - menu.offsetHeight - 5));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function closeContextMenus() {
  elements.profileContextMenu.hidden = true;
  elements.headerContextMenu.hidden = true;
}

function openProfileContextMenu(profileId, x, y) {
  const profile = getProfile(profileId);
  if (!profile) return;
  contextProfileId = profileId;
  const index = state.profiles.findIndex((item) => item.id === profileId);
  const alwaysButton = elements.profileContextMenu.querySelector('[data-profile-action="always-on"]');
  alwaysButton.textContent = `${profile.alwaysOn ? "☑" : "□"} 始终生效`;
  alwaysButton.setAttribute("aria-checked", String(profile.alwaysOn));

  const autoButton = elements.profileContextMenu.querySelector('[data-profile-action="auto"]');
  autoButton.textContent = `${profile.autoActivate ? "☑" : "□"} 按 URL 过滤自动生效`;
  autoButton.setAttribute("aria-checked", String(profile.autoActivate));
  autoButton.disabled = profile.alwaysOn;
  autoButton.title = profile.alwaysOn ? "请先关闭“始终生效”" : "只作用于匹配该配置 URL 过滤的请求";
  elements.profileContextMenu.querySelector('[data-profile-action="delete"]').disabled = state.profiles.length === 1;
  elements.profileContextMenu.querySelector('[data-profile-action="up"]').disabled = index === 0;
  elements.profileContextMenu.querySelector('[data-profile-action="down"]').disabled = index === state.profiles.length - 1;
  elements.headerContextMenu.hidden = true;
  positionContextMenu(elements.profileContextMenu, x, y);
}

function openHeaderContextMenu(headerId, x, y) {
  const header = getHeader(headerId);
  if (!header) return;
  contextHeaderId = headerId;
  const index = getActiveProfile().headers.findIndex((item) => item.id === headerId);
  const commentButton = elements.headerContextMenu.querySelector('[data-header-action="comment"]');
  const appendButton = elements.headerContextMenu.querySelector('[data-header-action="append"]');
  const removeButton = elements.headerContextMenu.querySelector('[data-header-action="remove"]');
  const onlyButton = elements.headerContextMenu.querySelector('[data-header-action="only"]');
  const responseButton = elements.headerContextMenu.querySelector('[data-header-action="response"]');
  removeButton.textContent = `${header.operation === "remove" ? "☑" : "□"} 删除而不是覆盖`;
  const isResponse = header.target === "response";
  responseButton.textContent = `${isResponse ? "☑" : "□"} 这是响应头`;
  const name = header.name.trim().toLowerCase();
  const sameName = name
    ? getActiveProfile().headers.filter((item) => item.id !== header.id && item.name.trim().toLowerCase() === name)
    : [];
  onlyButton.disabled = sameName.length === 0;
  onlyButton.title = onlyButton.disabled ? "没有其它行使用该请求头名称" : "";
  commentButton.textContent = `${header.showComment ? "☑" : "□"} 显示备注`;
  appendButton.textContent = `${header.operation === "append" ? "☑" : "□"} 追加而不是覆盖`;
  appendButton.disabled = isResponse || !canAppendHeader(header.name);
  appendButton.title = appendButton.disabled
    ? isResponse ? "响应头不支持追加" : "Chrome 不允许对该请求头使用追加"
    : "";
  elements.headerContextMenu.querySelector('[data-header-action="up"]').disabled = index === 0;
  elements.headerContextMenu.querySelector('[data-header-action="down"]').disabled = index === getActiveProfile().headers.length - 1;
  elements.profileContextMenu.hidden = true;
  positionContextMenu(elements.headerContextMenu, x, y);
}

function showFeatureDialog(title, content) {
  elements.featureDialogTitle.textContent = title;
  elements.featureDialogContent.replaceChildren();
  if (content instanceof Node) elements.featureDialogContent.append(content);
  else elements.featureDialogContent.textContent = content;
  if (elements.featureDialog.open) elements.featureDialog.close();
  elements.featureDialog.showModal();
}

function isReloadableTab(tab) {
  return Boolean(tab?.id) && /^https?:/i.test(tab.url || "");
}

/** The popup knows which tab it was opened from; remember it for later reloads. */
async function rememberTargetTab() {
  if (!isExtensionPage() || VIEW !== "popup") return;
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!isReloadableTab(active)) return;
    targetTabId = active.id;
    await chrome.storage.session.set({ headerProfilesTargetTab: active.id });
  } catch (error) {
    // Tabs API unavailable (preview mode or restricted window); ignore.
  }
}

async function resolveTargetTab() {
  if (!isExtensionPage()) return null;

  // The active tab is the tab the popup belongs to; in the options page it is
  // the options tab itself, which is not reloadable and falls through.
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (isReloadableTab(active)) return active;
  } catch (error) {
    // Tabs API unavailable; try the remembered tab below.
  }

  const candidates = [];
  if (Number.isFinite(targetTabId)) candidates.push(targetTabId);
  try {
    const stored = await chrome.storage.session.get("headerProfilesTargetTab");
    if (Number.isFinite(stored.headerProfilesTargetTab)) candidates.push(stored.headerProfilesTargetTab);
  } catch (error) {
    // Session storage may be unavailable on very old builds.
  }

  for (const id of candidates) {
    try {
      const tab = await chrome.tabs.get(id);
      if (isReloadableTab(tab)) return tab;
    } catch (error) {
      // The tab was closed; keep looking.
    }
  }

  try {
    const tabs = (await chrome.tabs.query({ currentWindow: true })).filter(isReloadableTab);
    tabs.sort((left, right) => (right.lastAccessed || 0) - (left.lastAccessed || 0));
    return tabs[0] || null;
  } catch (error) {
    return null;
  }
}

async function reloadTargetTab() {
  const tab = await resolveTargetTab();
  if (!tab) {
    showToast("没有可刷新的 http(s) 页面，请先打开一个", true);
    return;
  }

  try {
    await chrome.tabs.reload(tab.id);
    let host = tab.url;
    try {
      host = new URL(tab.url).host;
    } catch (error) {
      // Keep the raw URL when it cannot be parsed.
    }
    showToast(`已刷新 ${host}`);
  } catch (error) {
    showToast(`刷新失败：${error.message}`, true);
  }
}

function renderScopeChips() {
  const typeLabels = {
    main_frame: "文档",
    sub_frame: "框架",
    xmlhttprequest: "XHR",
    script: "脚本",
    stylesheet: "CSS",
    image: "图片",
    font: "字体",
    media: "媒体",
    websocket: "WebSocket",
    object: "对象",
    ping: "PING",
    csp_report: "CSP",
    other: "其他"
  };

  elements.methodsList.replaceChildren();
  for (const method of REQUEST_METHODS) {
    const label = document.createElement("label");
    label.className = "chip";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = method;
    input.checked = scopeDraft.methods.includes(method);
    input.addEventListener("change", () => {
      scopeDraft.methods = input.checked
        ? [...new Set([...scopeDraft.methods, method])]
        : scopeDraft.methods.filter((item) => item !== method);
      label.classList.toggle("checked", input.checked);
    });
    label.classList.toggle("checked", input.checked);
    const text = document.createElement("span");
    text.textContent = method.toUpperCase();
    label.append(input, text);
    elements.methodsList.append(label);
  }

  elements.resourceTypesList.replaceChildren();
  // Keep imported/hand-edited values selectable even when they are outside the
  // curated list, otherwise they can never be removed again.
  const availableTypes = [...new Set([...SCOPE_RESOURCE_TYPES, ...scopeDraft.resourceTypes])];
  for (const type of availableTypes) {
    const label = document.createElement("label");
    label.className = "chip";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = type;
    input.checked = scopeDraft.resourceTypes.includes(type);
    input.addEventListener("change", () => {
      scopeDraft.resourceTypes = input.checked
        ? [...new Set([...scopeDraft.resourceTypes, type])]
        : scopeDraft.resourceTypes.filter((item) => item !== type);
      label.classList.toggle("checked", input.checked);
    });
    label.classList.toggle("checked", input.checked);
    const text = document.createElement("span");
    text.textContent = typeLabels[type] || type.toUpperCase();
    label.append(input, text);
    elements.resourceTypesList.append(label);
  }
}

function openScope() {
  const scope = getActiveProfile().scope || emptyScope();
  scopeDraft = {
    excludedDomains: [...scope.excludedDomains],
    methods: [...scope.methods],
    resourceTypes: [...scope.resourceTypes]
  };
  elements.excludedDomainsInput.value = scopeDraft.excludedDomains.join("\n");
  renderScopeChips();
  if (elements.scopeDialog.open) elements.scopeDialog.close();
  elements.scopeDialog.showModal();
}

function saveScope() {
  const lines = elements.excludedDomainsInput.value
    .split(/[\n,]/)
    .map((line) => line.trim())
    .filter(Boolean);

  const normalized = normalizeScope({
    excludedDomains: lines,
    methods: [...scopeDraft.methods],
    resourceTypes: [...scopeDraft.resourceTypes]
  });

  const ignoredDomains = lines.length - normalized.excludedDomains.length;
  const ignoredTypes = scopeDraft.resourceTypes.length - normalized.resourceTypes.length;

  snapshotForHistory();
  const profile = getActiveProfile();
  profile.scope = normalized;
  elements.scopeDialog.close();
  renderAll();
  saveNow();

  const ignored = ignoredDomains + ignoredTypes;
  showToast(
    ignored > 0
      ? `范围已保存 · 忽略 ${ignored} 条非法/重复/超限项`
      : "范围已保存",
    ignored > 0
  );
}

async function readTabScope() {
  if (!isExtensionPage()) return null;
  try {
    const stored = await chrome.storage.session.get(TAB_SCOPE_KEY);
    return stored[TAB_SCOPE_KEY] || null;
  } catch (error) {
    return null;
  }
}

function renderTabScope() {
  const active = Number.isFinite(tabScope?.tabId);
  elements.tabScopeButton.setAttribute("aria-pressed", String(active));
  elements.tabScopeButton.textContent = active ? "所有标签页" : "仅此标签页";
  elements.tabScopeButton.title = active
    ? "取消标签页限制"
    : "只修改来自此标签页的请求";
}

async function resolveScopeTab() {
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    return isReloadableTab(active) ? active : null;
  } catch (error) {
    return null;
  }
}

async function toggleTabScope() {
  if (!isExtensionPage()) {
    showToast("仅在扩展环境下可用", true);
    return;
  }

  if (Number.isFinite(tabScope?.tabId)) {
    try {
      await chrome.storage.session.remove(TAB_SCOPE_KEY);
    } catch (error) {
      showToast(`无法取消标签页限制：${error.message}`, true);
      return;
    }
    tabScope = null;
    renderTabScope();
    showToast("已取消标签页限制");
    return;
  }

  if (VIEW !== "popup") {
    showToast("“仅此标签页”请在扩展弹窗里使用", true);
    return;
  }

  const tab = await resolveScopeTab();
  if (!tab) {
    showToast("请先打开一个 http(s) 页面", true);
    return;
  }

  let host = "此标签页";
  try {
    host = new URL(tab.url).host;
  } catch (error) {
    // Keep the fallback label when the URL cannot be parsed.
  }

  const next = { tabId: tab.id, at: Date.now() };
  try {
    await chrome.storage.session.set({ [TAB_SCOPE_KEY]: next });
  } catch (error) {
    showToast(`无法限制到该标签页：${error.message}`, true);
    return;
  }
  tabScope = next;
  renderTabScope();
  showToast(`请求头现在只作用于 ${host}`);
}

function renderUrlPreview(url, output) {
  output.replaceChildren();

  if (!url) {
    output.textContent = "输入一个 URL，查看最终会发送哪些请求头。";
    return;
  }

  const preview = previewForUrl(resolveTemplates(state), url, {
    tabIds: Number.isFinite(tabScope?.tabId) ? [tabScope.tabId] : []
  });
  const summary = document.createElement("p");
  summary.className = "feature-intro";
  summary.textContent = preview.globallyEnabled
    ? `该 URL 命中 ${preview.rules.length}/${preview.totalRules} 条规则。`
    : "所有规则已暂停，该请求不会被修改。";
  output.append(summary);

  if (preview.hasMethodScope) {
    const hint = document.createElement("p");
    hint.className = "scope-hint";
    hint.textContent = "提示：请求方法与资源类型无法从 URL 推断，预览只按 URL 和排除域名判断。";
    output.append(hint);
  }

  if (preview.headers.length === 0) {
    const empty = document.createElement("p");
    empty.className = "feature-intro";
    empty.textContent = preview.globallyEnabled
      ? "该 URL 不会发送任何启用的请求头。"
      : "启用扩展后才会应用请求头。";
    output.append(empty);
    return;
  }

  const table = document.createElement("table");
  table.className = "preview-table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["类型", "请求头", "操作", "值"]) {
    const cell = document.createElement("th");
    cell.textContent = label;
    headRow.append(cell);
  }
  head.append(headRow);

  const body = document.createElement("tbody");
  for (const header of preview.headers) {
    const row = document.createElement("tr");
    const target = document.createElement("td");
    target.textContent = header.target === "response" ? "响应" : "请求";
    const name = document.createElement("td");
    name.textContent = header.header;
    const operation = document.createElement("td");
    operation.textContent = header.operation;
    const value = document.createElement("td");
    value.textContent = header.operation === "remove"
      ? "—"
      : state.settings.maskValues ? "••••••" : header.value;
    row.append(target, name, operation, value);
    body.append(row);
  }
  table.append(head, body);
  output.append(table);

  const details = document.createElement("details");
  const label = document.createElement("summary");
  label.textContent = `命中的规则（${preview.rules.length}）`;
  const redact = (rule) => {
    if (!state.settings.maskValues) return rule;
    const action = { ...rule.action };
    for (const key of ["requestHeaders", "responseHeaders"]) {
      if (Array.isArray(action[key])) {
        action[key] = action[key].map((header) => ({ ...header, value: header.value ? "***" : header.value }));
      }
    }
    return { ...rule, action };
  };

  const raw = document.createElement("pre");
  raw.textContent = JSON.stringify(preview.rules.map(redact), null, 2);
  details.append(label, raw);
  output.append(details);

  if (preview.warnings.length > 0) {
    const note = document.createElement("p");
    note.className = "feature-intro";
    note.textContent = `还有 ${preview.warnings.length} 个配置问题，详见顶部提示。`;
    output.append(note);
  }
}

async function showRuleTest() {
  const container = document.createElement("div");
  container.className = "test-panel";

  const field = document.createElement("label");
  field.className = "test-url-label";
  field.textContent = "要检查的 URL";
  const input = document.createElement("input");
  input.type = "url";
  input.className = "test-url-input";
  input.placeholder = "https://bytehouse.bytedance.net/console";
  input.spellcheck = false;

  const target = await resolveTargetTab();
  input.value = target?.url || "https://bytehouse.bytedance.net/";
  field.append(input);

  const actions = document.createElement("div");
  actions.className = "test-actions";
  const check = document.createElement("button");
  check.type = "button";
  check.className = "primary-button";
  check.textContent = "检查";
  actions.append(check);

  const output = document.createElement("div");
  output.className = "test-output";

  const run = () => renderUrlPreview(input.value.trim(), output);
  check.addEventListener("click", run);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    run();
  });

  container.append(field, actions, output);
  showFeatureDialog("测试我的请求头", container);
  run();
  setTimeout(() => input.focus(), 50);
}

async function showShortcuts() {
  const box = document.createElement("div");
  const rows = [
    ["⌘/Ctrl Z", "撤销"],
    ["⌘/Ctrl ⇧ Z", "重做"],
    ["Esc", "关闭菜单或对话框"],
    ["右键", "配置 / 请求头操作"]
  ];

  if (isExtensionPage() && chrome.commands?.getAll) {
    try {
      const commands = await chrome.commands.getAll();
      for (const command of commands) {
        if (command.shortcut) rows.push([command.shortcut, command.description || command.name]);
      }
    } catch (error) {
      // Fall back to the default bindings below.
    }
  }

  if (rows.every(([key]) => !key.includes("Alt"))) {
    rows.push(["Alt+Shift+P", "切换到下一个配置（全局）"]);
    rows.push(["Alt+Shift+O", "暂停 / 恢复全部修改（全局）"]);
  }

  for (const [key, label] of rows) {
    const line = document.createElement("p");
    const kbd = document.createElement("kbd");
    kbd.textContent = key;
    line.append(kbd, document.createTextNode(` ${label}`));
    box.append(line);
  }

  showFeatureDialog("键盘快捷键", box);
}

function updateEditorOperationHelp() {
  const name = document.querySelector("#editorHeaderName").value;
  const select = document.querySelector("#editorHeaderOperation");
  const target = document.querySelector("#editorHeaderTarget").value;
  const appendOption = select.querySelector('option[value="append"]');
  const allowed = target === "request" && canAppendHeader(name);
  appendOption.disabled = !allowed;

  let help;
  if (select.value === "remove") {
    help = target === "response"
      ? "Chrome 会从匹配的响应中移除该响应头，值会被忽略。"
      : "Chrome 会从匹配的请求中删除该请求头，值会被忽略。";
  } else if (select.value === "append") {
    help = "Chrome 会把该值追加到现有请求头后面。";
  } else if (allowed) {
    help = "覆盖会替换原值；该请求头也支持追加。";
  } else if (target === "response") {
    help = "响应头只支持覆盖或删除，不支持追加。";
  } else {
    help = "该请求头不支持追加，Chrome 只允许对少量请求头追加。";
  }
  document.querySelector("#editorOperationHelp").textContent = help;
  document.querySelector("#editorHeaderValue").disabled = select.value === "remove";

  if (!allowed && select.value === "append") select.value = "set";
}

function openHeaderEditor(headerId) {
  const header = getHeader(headerId);
  if (!header) return;
  editingHeaderId = headerId;
  document.querySelector("#editorHeaderName").value = header.name;
  document.querySelector("#editorHeaderValue").value = header.value;
  document.querySelector("#editorHeaderComment").value = header.comment;
  document.querySelector("#editorHeaderOperation").value = header.operation;
  document.querySelector("#editorHeaderTarget").value = header.target === "response" ? "response" : "request";
  updateEditorOperationHelp();
  elements.headerEditorDialog.showModal();
}

elements.profileRail.addEventListener("click", (event) => {
  const button = event.target.closest(".rail-profile");
  if (!button || button.dataset.profileId === state.activeProfileId) return;
  resetHeaderSearch();
  snapshotForHistory();
  state.activeProfileId = button.dataset.profileId;
  renderAll();
  saveNow();
});

elements.profileRail.addEventListener("contextmenu", (event) => {
  const button = event.target.closest(".rail-profile");
  if (!button) return;
  event.preventDefault();
  openProfileContextMenu(button.dataset.profileId, event.clientX, event.clientY);
});

elements.profileName.addEventListener("input", () => {
  beginEdit("profile-name");
  getActiveProfile().name = elements.profileName.value;
  renderProfileRail();
  saveNow();
});

elements.profileName.addEventListener("focusout", endEdit);

elements.headersList.addEventListener("focusout", endEdit);

elements.headersList.addEventListener("input", (event) => {
  const row = event.target.closest(".header-row");
  const header = getActiveProfile().headers.find((item) => item.id === row?.dataset.headerId);
  if (!header) return;

  const field = ["header-name", "header-value", "header-comment"].find((name) =>
    event.target.classList.contains(name)
  );
  beginEdit(`header:${header.id}:${field || "value"}`);

  if (event.target.matches(".header-name")) {
    header.name = event.target.value;
    event.target.classList.toggle("invalid", Boolean(header.name) && !HEADER_NAME_PATTERN.test(header.name));
  }
  if (event.target.matches(".header-value")) header.value = event.target.value;
  if (event.target.matches(".header-comment")) header.comment = event.target.value;

  refreshIssues();
  applyRowIssues();
  renderProfileRail();
  renderDrawerProfileList();
  renderGlobalState();
  renderNotice();
  saveNow();
});

elements.headersList.addEventListener("change", (event) => {
  if (!event.target.matches(".header-enabled")) return;
  endEdit();
  snapshotForHistory();
  const row = event.target.closest(".header-row");
  const header = getActiveProfile().headers.find((item) => item.id === row.dataset.headerId);
  if (!header) return;
  header.enabled = event.target.checked;
  refreshIssues();
  renderProfileRail();
  renderDrawerProfileList();
  renderGlobalState();
  applyRowIssues();
  renderNotice();
  saveNow();
});

elements.headersList.addEventListener("click", (event) => {
  const optionsButton = event.target.closest(".drag-handle");
  if (optionsButton) {
    const row = optionsButton.closest(".header-row");
    const rect = optionsButton.getBoundingClientRect();
    openHeaderContextMenu(row.dataset.headerId, rect.right - 220, rect.bottom + 2);
    return;
  }
  const deleteButton = event.target.closest(".delete-header");
  if (!deleteButton) return;
  snapshotForHistory();
  const row = deleteButton.closest(".header-row");
  const profile = getActiveProfile();
  profile.headers = profile.headers.filter((header) => header.id !== row.dataset.headerId);
  renderHeaderSection();
  renderProfileRail();
  renderDrawerProfileList();
  renderGlobalState();
  renderNotice();
  saveNow();
});

elements.headersList.addEventListener("contextmenu", (event) => {
  const row = event.target.closest(".header-row");
  if (!row) return;
  event.preventDefault();
  openHeaderContextMenu(row.dataset.headerId, event.clientX, event.clientY);
});

elements.headersList.addEventListener("pointerdown", (event) => {
  const row = event.target.closest(".header-row");
  if (!row) return;
  // Dragging from an input must select text, not move the row.
  row.draggable = !event.target.closest("input, textarea");
});

elements.headersList.addEventListener("dragstart", (event) => {
  if (headerQuery.trim()) {
    event.preventDefault();
    return;
  }
  const row = event.target.closest(".header-row");
  if (!row) return;
  draggedHeaderId = row.dataset.headerId;
  dragCommitted = false;
  row.classList.add("dragging");
  event.dataTransfer.effectAllowed = "move";
});

elements.headersList.addEventListener("drop", () => {
  dragCommitted = true;
});

elements.headersList.addEventListener("dragover", (event) => {
  if (!draggedHeaderId) return;
  event.preventDefault();
  const targetRow = event.target.closest(".header-row");
  if (!targetRow || targetRow.dataset.headerId === draggedHeaderId) return;
  const box = targetRow.getBoundingClientRect();
  const after = event.clientY > box.top + box.height / 2;
  const draggedRow = elements.headersList.querySelector(`[data-header-id="${CSS.escape(draggedHeaderId)}"]`);
  elements.headersList.insertBefore(draggedRow, after ? targetRow.nextSibling : targetRow);
});

elements.headersList.addEventListener("dragend", () => {
  if (!draggedHeaderId) return;

  draggedHeaderId = null;
  elements.headersList.querySelector(".dragging")?.classList.remove("dragging");

  // An aborted drag (Esc, drop outside) must not commit the preview order.
  if (!dragCommitted) {
    dragCommitted = false;
    renderHeaderSection();
    applyRowIssues();
    return;
  }
  dragCommitted = false;

  const order = [...elements.headersList.querySelectorAll(".header-row")].map((row) => row.dataset.headerId);
  const profile = getActiveProfile();
  const sorted = [...profile.headers].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  if (sorted.every((header, index) => header.id === profile.headers[index]?.id)) return;

  snapshotForHistory();
  profile.headers = sorted;
  saveNow();
});

document.querySelector("#addHeaderButton").addEventListener("click", addHeader);
document.querySelector("#addModButton").addEventListener("click", addHeader);
document.querySelector("#addProfileButton").addEventListener("click", () => addProfile());
document.querySelector("#mainMenuButton").addEventListener("click", openDrawer);
document.querySelector(".search-icon").addEventListener("click", openDrawer);
document.querySelector("#closeDrawerButton").addEventListener("click", closeDrawer);
elements.drawerBackdrop.addEventListener("click", closeDrawer);
document.querySelector(".rail-sort").addEventListener("click", sortProfiles);
elements.globalToggleButton.addEventListener("click", toggleGlobalState);
document.querySelector(".visibility-icon").addEventListener("click", toggleGlobalState);
elements.undoButton.addEventListener("click", undo);
elements.redoButton.addEventListener("click", redo);

elements.profileSearchInput.addEventListener("input", () => renderDrawerProfileList());

elements.headerSearchInput.addEventListener("input", () => {
  headerQuery = elements.headerSearchInput.value;
  renderHeaderSection();
  applyRowIssues();
});

elements.drawerProfileList.addEventListener("click", (event) => {
  const button = event.target.closest(".drawer-profile-item");
  if (!button) return;
  if (button.dataset.profileId !== state.activeProfileId) {
    resetHeaderSearch();
    snapshotForHistory();
    state.activeProfileId = button.dataset.profileId;
    renderAll();
    saveNow();
  }
  closeDrawer();
});

elements.drawerProfileList.addEventListener("contextmenu", (event) => {
  const button = event.target.closest(".drawer-profile-item");
  if (!button) return;
  event.preventDefault();
  openProfileContextMenu(button.dataset.profileId, event.clientX, event.clientY);
});

document.querySelector(".drawer-actions").addEventListener("click", (event) => {
  const action = event.target.closest("[data-drawer-action]")?.dataset.drawerAction;
  if (action === "add") {
    closeDrawer();
    addProfile();
  }
  if (action === "sort") sortProfiles();
});

document.querySelector(".drawer-tools").addEventListener("click", (event) => {
  const action = event.target.closest("[data-drawer-action]")?.dataset.drawerAction;
  if (!action) return;
  if (action === "floating") {
    snapshotForHistory();
    state.settings.floatingTools = !state.settings.floatingTools;
    event.target.closest("button").querySelector("em").textContent = state.settings.floatingTools ? "开" : "关";
    saveNow();
    showToast(`悬浮工具${state.settings.floatingTools ? "已开启" : "已关闭"}`);
  }
  if (action === "help") {
    closeDrawer();
    elements.helpDialog.showModal();
  }
});

elements.profileContextMenu.addEventListener("click", (event) => {
  const action = event.target.closest("[data-profile-action]")?.dataset.profileAction;
  const profile = getProfile(contextProfileId);
  if (!action || !profile || event.target.closest("button")?.disabled) return;
  elements.profileContextMenu.hidden = true;
  if (action === "always-on") {
    snapshotForHistory();
    profile.alwaysOn = !profile.alwaysOn;
    if (profile.alwaysOn) profile.autoActivate = false;
    renderAll();
    saveNow();
  }
  if (action === "auto") {
    snapshotForHistory();
    profile.autoActivate = !profile.autoActivate;
    if (profile.autoActivate) profile.alwaysOn = false;
    renderAll();
    saveNow();

    if (profile.autoActivate) {
      const hasFilters = profile.filters.some((filter) => filter.enabled && validateFilter(filter.pattern).ok);
      if (!hasFilters) {
        showToast("请添加 URL 过滤，否则不会生效", true);
        if (profile.id === state.activeProfileId) openFilters();
      }
    }
  }
  if (action === "add") addProfile();
  if (action === "clone") addProfile(profile);
  if (action === "rename") openRenameProfile(profile.id);
  if (action === "delete") void deleteProfile(profile.id);
  if (action === "up") moveProfile(profile.id, -1);
  if (action === "down") moveProfile(profile.id, 1);
});

elements.headerContextMenu.addEventListener("click", (event) => {
  const button = event.target.closest("[data-header-action]");
  const action = button?.dataset.headerAction;
  const header = getHeader(contextHeaderId);
  if (!action || !header || button.disabled) return;
  elements.headerContextMenu.hidden = true;
  if (action === "expand") openHeaderEditor(header.id);
  if (action === "duplicate") {
    snapshotForHistory();
    const index = getActiveProfile().headers.findIndex((item) => item.id === header.id);
    getActiveProfile().headers.splice(index + 1, 0, { ...clone(header), id: uid("header") });
    renderHeaderSection();
    saveNow();
  }
  if (action === "clear") {
    snapshotForHistory();
    header.value = "";
    renderHeaderSection();
    saveNow();
  }
  if (action === "comment") {
    snapshotForHistory();
    header.showComment = !header.showComment;
    renderHeaderSection();
    saveNow();
  }
  if (action === "only") {
    snapshotForHistory();
    const name = header.name.trim().toLowerCase();
    for (const sibling of getActiveProfile().headers) {
      if (sibling.id !== header.id && sibling.name.trim().toLowerCase() === name) sibling.enabled = false;
    }
    header.enabled = true;
    renderAll();
    saveNow();
    showToast(`只会发送 ${header.name.trim()} = "${header.value}"`);
  }
  if (action === "up") moveHeader(header.id, -1);
  if (action === "down") moveHeader(header.id, 1);
  if (action === "append") {
    snapshotForHistory();
    header.operation = header.operation === "append" ? "set" : "append";
    renderAll();
    saveNow();
  }
  if (action === "remove") {
    snapshotForHistory();
    header.operation = header.operation === "remove" ? "set" : "remove";
    renderAll();
    saveNow();
  }
  if (action === "response") {
    snapshotForHistory();
    header.target = header.target === "response" ? "request" : "response";
    if (header.target === "response" && header.operation === "append") header.operation = "set";
    renderAll();
    saveNow();
  }
});

document.querySelector("#collapseButton").addEventListener("click", (event) => {
  const collapsed = elements.headersCard.classList.toggle("collapsed");
  event.currentTarget.textContent = collapsed ? "+" : "−";
  event.currentTarget.setAttribute("aria-expanded", String(!collapsed));
});

document.querySelector("#fullscreenButton").addEventListener("click", async () => {
  if (isExtensionPage() && window.innerWidth <= 760) {
    await chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html?view=full") });
    return;
  }

  if (document.fullscreenElement) await document.exitFullscreen();
  else await document.documentElement.requestFullscreen();
});

function openFilters() {
  filterDraft = clone(getActiveProfile().filters);
  renderFilterDraft();
  elements.filterDialog.showModal();
}

document.querySelector("#filterButton").addEventListener("click", openFilters);
elements.scopeButton.addEventListener("click", openScope);
elements.tabScopeButton.addEventListener("click", () => void toggleTabScope());

document.querySelector("#saveScopeButton").addEventListener("click", (event) => {
  event.preventDefault();
  saveScope();
});

document.querySelector("#saveRenameButton").addEventListener("click", (event) => {
  event.preventDefault();
  saveRenameProfile();
});

elements.renameInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  saveRenameProfile();
});

document.querySelector("#addFilterButton").addEventListener("click", () => {
  if (filterDraft.length >= LIMITS.filters) {
    showToast(`一个配置最多 ${LIMITS.filters} 个 URL 过滤`, true);
    return;
  }

  const filter = { id: uid("filter"), pattern: "", enabled: true };
  filterDraft.push(filter);
  renderFilterDraft();
  elements.filtersList.querySelector(`[data-filter-id="${CSS.escape(filter.id)}"] .filter-pattern`)?.focus();
});

elements.filtersList.addEventListener("input", (event) => {
  if (!event.target.matches(".filter-pattern")) return;
  const row = event.target.closest(".filter-row");
  const filter = filterDraft.find((item) => item.id === row.dataset.filterId);
  if (!filter) return;

  filter.pattern = event.target.value;
  const check = validateFilter(filter.pattern);
  event.target.classList.toggle("invalid", check.issues.some((entry) => entry.level === "error"));
  event.target.title = check.issues.map((entry) => entry.message).join("\n");
});

elements.filtersList.addEventListener("change", (event) => {
  if (!event.target.matches(".filter-enabled")) return;
  const row = event.target.closest(".filter-row");
  const filter = filterDraft.find((item) => item.id === row.dataset.filterId);
  if (filter) filter.enabled = event.target.checked;
});

elements.filtersList.addEventListener("click", (event) => {
  const button = event.target.closest(".delete-filter");
  if (!button) return;
  const row = button.closest(".filter-row");
  filterDraft = filterDraft.filter((filter) => filter.id !== row.dataset.filterId);
  renderFilterDraft();
});

document.querySelector("#saveFiltersButton").addEventListener("click", (event) => {
  event.preventDefault();

  const filled = filterDraft
    .map((filter) => ({ ...filter, pattern: filter.pattern.trim() }))
    .filter((filter) => filter.pattern);
  const valid = filled.filter((filter) => validateFilter(filter.pattern).ok);
  const skipped = filled.length - valid.length;

  snapshotForHistory();
  getActiveProfile().filters = valid;
  elements.filterDialog.close();
  refreshIssues();
  renderHeaderSection();
  applyRowIssues();
  renderNotice();
  saveNow();
  if (skipped > 0) showToast(`${skipped} 个非法 URL 过滤已跳过`, true);
});

elements.noticeAction.addEventListener("click", () => {
  if (elements.noticeAction.dataset.action === "enable") {
    toggleGlobalState();
    return;
  }
  showIssues();
});

elements.menuButton.addEventListener("click", () => {
  const isOpen = !elements.moreMenu.hidden;
  elements.moreMenu.hidden = isOpen;
  elements.menuButton.setAttribute("aria-expanded", String(!isOpen));
});

document.addEventListener("click", (event) => {
  if (!event.target.closest(".menu-wrap")) {
    elements.moreMenu.hidden = true;
    elements.menuButton.setAttribute("aria-expanded", "false");
  }
  if (!event.target.closest(".context-menu") && !event.target.closest(".rail-profile") && !event.target.closest(".drag-handle")) {
    closeContextMenus();
  }
});

elements.moreMenu.addEventListener("click", (event) => {
  const action = event.target.closest("[data-menu-action]")?.dataset.menuAction;
  if (!action) return;
  elements.moreMenu.hidden = true;
  elements.menuButton.setAttribute("aria-expanded", "false");

  if (action === "show-comments") {
    snapshotForHistory();
    state.settings.showComments = !state.settings.showComments;
    renderHeaderSection();
    renderMenuChecks();
    saveNow();
  }
  if (action === "test") void showRuleTest();
  if (action === "reload") void reloadTargetTab();
  if (action === "shortcuts") showShortcuts();
  if (action === "always-enabled") {
    snapshotForHistory();
    state.settings.alwaysStayEnabled = !state.settings.alwaysStayEnabled;
    if (state.settings.alwaysStayEnabled) state.globallyEnabled = true;
    renderAll();
    saveNow();
  }
  if (action === "mask-values") {
    snapshotForHistory();
    state.settings.maskValues = !state.settings.maskValues;
    renderAll();
    saveNow();
  }
  if (action === "sync") {
    if (!state.settings.syncEnabled) {
      const size = new TextEncoder().encode(JSON.stringify(state)).length;
      if (size > 7500) {
        showToast(`配置过大（约 ${size} 字节），超过跨设备同步上限 7.5 KB`, true);
        return;
      }
    }
    snapshotForHistory();
    state.settings.syncEnabled = !state.settings.syncEnabled;
    renderAll();
    void saveNow().then((result) => {
      if (!result) return;
      showToast(state.settings.syncEnabled ? "已开启跨设备同步（修改后自动上传）" : "已关闭跨设备同步");
    });
  }
  if (action === "enable-all" || action === "disable-all") {
    snapshotForHistory();
    const profile = getActiveProfile();
    for (const header of profile.headers) header.enabled = action === "enable-all";
    renderAll();
    saveNow();
    showToast(action === "enable-all" ? "已启用全部请求头" : "已停用全部请求头");
  }
  if (action === "clear-headers") void clearActiveHeaders();
  if (action === "export") exportConfiguration();
  if (action === "export-redacted") exportConfiguration({ redact: true });
  if (action === "import") elements.importInput.click();
  if (action === "duplicate") addProfile(getActiveProfile());
  if (action === "delete") void deleteActiveProfile();
  if (action === "reset") void resetEverything();
  if (action === "restore") void restoreLatestBackup();
});

document.querySelector("#editorHeaderName").addEventListener("input", updateEditorOperationHelp);
document.querySelector("#editorHeaderOperation").addEventListener("change", updateEditorOperationHelp);
document.querySelector("#editorHeaderTarget").addEventListener("change", updateEditorOperationHelp);

document.querySelector("#saveHeaderEditorButton").addEventListener("click", (event) => {
  event.preventDefault();
  const header = getHeader(editingHeaderId);
  if (!header) return;
  const name = document.querySelector("#editorHeaderName").value.trim();
  if (!name) {
    showToast("请求头名称不能为空", true);
    return;
  }
  if (!HEADER_NAME_PATTERN.test(name)) {
    showToast("请求头名称不合法", true);
    return;
  }
  snapshotForHistory();
  header.name = name;
  header.value = document.querySelector("#editorHeaderValue").value;
  header.comment = document.querySelector("#editorHeaderComment").value;
  const operation = document.querySelector("#editorHeaderOperation").value;
  const target = document.querySelector("#editorHeaderTarget").value === "response" ? "response" : "request";
  header.target = target;
  header.operation = operation === "remove"
    ? "remove"
    : operation === "append" && target === "request" && canAppendHeader(name) ? "append" : "set";
  header.showComment = header.showComment || Boolean(header.comment);
  elements.headerEditorDialog.close();
  renderHeaderSection();
  saveNow();
});

document.querySelector(".rail-file").addEventListener("click", () => elements.importInput.click());
document.querySelector(".help-icon").addEventListener("click", () => elements.helpDialog.showModal());

elements.importInput.addEventListener("change", async () => {
  const [file] = elements.importInput.files;
  elements.importInput.value = "";
  if (!file) return;

  try {
    const { state: imported, source, skippedFilters, redacted } = parseImport(await file.text());
    const sourceLabel = source === "modheader"
      ? "ModHeader 导出"
      : source === "curl"
        ? "curl 命令"
        : "Header Profiles 导出";

    const notes = [`检测到${sourceLabel}，将替换当前 ${state.profiles.length} 个配置。`];
    if (!imported.globallyEnabled) notes.push("导入后会保持暂停状态。");
    if (skippedFilters > 0) notes.push(`${skippedFilters} 个正则过滤无法转换为 Chrome URL 过滤，已跳过。`);
    if (redacted) notes.push("该文件是脱敏导出，值需要在导入后重新填写。");
    notes.push("会先自动备份。");

    const confirmed = await askConfirm({
      title: `导入 ${imported.profiles.length} 个配置？`,
      body: notes.join(" "),
      accept: "导入",
      danger: false
    });
    if (!confirmed) return;

    await backupState("import");
    resetHeaderSearch();
    snapshotForHistory();
    state = imported;
    renderAll();
    saveNow();
    showToast(`已从${sourceLabel}导入 ${imported.profiles.length} 个配置`);
  } catch (error) {
    showToast(`导入失败：${error.message}`, true);
  }
});


window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeContextMenus();
    elements.moreMenu.hidden = true;
    if (elements.drawer.classList.contains("open")) closeDrawer();
  }
  const modifier = event.metaKey || event.ctrlKey;
  if (!modifier) return;
  if (event.key.toLowerCase() === "z" && !event.shiftKey) {
    event.preventDefault();
    undo();
  }
  if ((event.key.toLowerCase() === "z" && event.shiftKey) || event.key.toLowerCase() === "y") {
    event.preventDefault();
    redo();
  }
});

loadState()
  .then((loadedState) => {
    state = loadedState;
    persistedRevision = state.revision;
    watchStorage();
    void rememberTargetTab();
    void loadHistory().then(() => renderAll());
    readTabScope().then((scope) => {
      tabScope = scope;
      renderTabScope();
    });
    if (!isExtensionPage()) {
      showToast("预览模式：加载为 Chrome 扩展后才会真正生效");
    } else {
      loadStatus()
        .then((status) => {
          serverStatus = status;
          renderNotice();
        })
        .catch(() => {});
    }
  })
  .catch((error) => {
    state = normalizeState(DEFAULT_STATE);
    renderAll();
    showToast(`已回退到默认配置：${error.message}`, true);
  });
