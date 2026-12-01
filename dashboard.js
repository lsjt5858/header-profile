const STORAGE_KEY = "headerProfilesState";
const BACKUP_KEY = "headerProfilesBackups";
const STATUS_KEY = "headerProfilesStatus";

const {
  DEFAULT_STATE,
  HEADER_NAME_PATTERN,
  LIMITS,
  PROFILE_COLORS,
  canAppendHeader,
  compile,
  normalizeState,
  parseImport,
  previewForUrl,
  uid,
  validateFilter
} = HeaderRuleCompiler;

const VIEW = new URLSearchParams(location.search).get("view");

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

function getActiveIndex() {
  return Math.max(0, state.profiles.findIndex((profile) => profile.id === state.activeProfileId));
}

function isExtensionPage() {
  return typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
}

async function loadState() {
  if (isExtensionPage()) {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    if (!stored[STORAGE_KEY]) {
      const initial = normalizeState(DEFAULT_STATE);
      await chrome.storage.local.set({ [STORAGE_KEY]: initial });
      return initial;
    }
    return normalizeState(stored[STORAGE_KEY]);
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
  payload.revision = Math.max(Date.now(), (state.revision || 0) + 1);
  state.revision = payload.revision;

  if (isExtensionPage()) {
    await chrome.storage.local.set({ [STORAGE_KEY]: payload });
  } else {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  }

  return { appliedRuleCount: compile(payload).rules.length, preview: !isExtensionPage() };
}

let saveChain = Promise.resolve();

function saveNow() {
  saveChain = saveChain
    .then(() => persistState())
    .catch((error) => showToast(`Save failed: ${error.message}`, true));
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
  renderAll();
  restoreFocus(focus);
  showToast("Updated from another window");
}

function watchStorage() {
  if (!isExtensionPage()) return;
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "session" && changes[STATUS_KEY]) {
      serverStatus = changes[STATUS_KEY].newValue || null;
      renderNotice();
      return;
    }
    if (areaName !== "local" || !changes[STORAGE_KEY]) return;
    const incoming = changes[STORAGE_KEY].newValue;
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

  if (failure) notices.push({ level: "error", text: `Chrome rejected the last update: ${failure}` });
  if (rejected.length) notices.push({ level: "error", text: `${rejected.length} rule(s) were rejected by Chrome and skipped.` });
  if (!state.globallyEnabled) notices.push({ level: "warn", text: "All header rules are paused." });
  if (problems.length) notices.push({ level: "warn", text: `${problems.length} configuration issue(s) need attention.` });

  if (notices.length === 0) {
    elements.noticeBar.hidden = true;
    return;
  }

  const level = notices.some((entry) => entry.level === "error") ? "error" : "warn";
  const canEnable = !state.globallyEnabled && !failure && rejected.length === 0 && problems.length === 0;

  elements.noticeBar.hidden = false;
  elements.noticeBar.classList.toggle("error", level === "error");
  elements.noticeText.textContent = notices.map((entry) => entry.text).join("  ·  ");
  elements.noticeAction.textContent = canEnable ? "Enable" : "Review";
  elements.noticeAction.dataset.action = canEnable ? "enable" : "review";
}

function showIssues() {
  const box = document.createElement("div");
  const intro = document.createElement("p");
  intro.className = "feature-intro";

  const statusBits = [];
  if (serverStatus) {
    statusBits.push(`${serverStatus.appliedRuleCount} rule(s) applied`);
    if (serverStatus.at) statusBits.push(new Date(serverStatus.at).toLocaleTimeString());
    if (serverStatus.warningCount) statusBits.push(`${serverStatus.warningCount} compiler warning(s)`);
  } else {
    statusBits.push("Rule status unavailable");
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
    title.textContent = "Rules Chrome refused:";
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(serverStatus.rejected, null, 2);
    box.append(title, pre);
  }

  showFeatureDialog("Configuration issues", box);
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
  updateHistoryButtons();
  renderNotice();
}

function renderProfileRail() {
  const activeIndex = getActiveIndex();
  const activeProfile = getActiveProfile();
  elements.profileRail.replaceChildren();

  state.profiles.forEach((profile, index) => {
    const selected = profile.id === state.activeProfileId;
    const hasActiveHeaders = profile.headers.some((header) => header.enabled && header.name.trim());
    const button = document.createElement("button");
    button.type = "button";
    button.className = `rail-profile${selected ? " selected" : ""}`;
    button.dataset.profileId = profile.id;
    button.setAttribute("aria-label", profile.name);
    button.classList.toggle("auto", profile.autoActivate);
    button.title = profile.autoActivate ? `${profile.name} · auto on URL filters` : profile.name;

    const circle = document.createElement("span");
    circle.className = "profile-circle";
    circle.style.setProperty("--profile-color", profile.color);
    circle.textContent = String(index + 1);

    const status = document.createElement("span");
    const autoOn = profile.autoActivate
      && state.globallyEnabled
      && hasActiveHeaders
      && profile.filters.some((filter) => filter.enabled && validateFilter(filter.pattern).ok);
    const rulesOn = (selected || profile.alwaysOn) && state.globallyEnabled && hasActiveHeaders;
    status.className = `profile-status${rulesOn || autoOn ? " rules-on" : ""}${autoOn && !rulesOn ? " auto-on" : ""}`;
    status.textContent = rulesOn ? "✓" : autoOn ? "A" : "";

    button.append(circle, status);
    elements.profileRail.append(button);
  });

  elements.activeProfileNumber.textContent = String(activeIndex + 1);
  if (elements.profileName.value !== activeProfile.name) elements.profileName.value = activeProfile.name;
}

function renderDrawerProfileList(query = elements.profileSearchInput.value.trim().toLowerCase()) {
  elements.drawerProfileList.replaceChildren();

  state.profiles.forEach((profile, index) => {
    const selected = profile.id === state.activeProfileId;
    const hasRules = profile.headers.some((header) => header.enabled && header.name.trim());
    const button = document.createElement("button");
    button.type = "button";
    button.className = `drawer-profile-item${selected ? " selected" : ""}`;
    button.dataset.profileId = profile.id;
    button.hidden = Boolean(query) && !profile.name.toLowerCase().includes(query);

    const circle = document.createElement("span");
    circle.className = "profile-circle";
    circle.style.setProperty("--profile-color", profile.color);
    circle.textContent = String(index + 1);
    const name = document.createElement("span");
    name.className = "drawer-profile-name";
    name.textContent = profile.name;
    const autoOn = profile.autoActivate
      && state.globallyEnabled
      && hasRules
      && profile.filters.some((filter) => filter.enabled && validateFilter(filter.pattern).ok);
    const label = document.createElement("span");
    label.className = "drawer-profile-label";
    label.append(name);
    if (profile.autoActivate) {
      const badge = document.createElement("span");
      badge.className = "drawer-profile-auto";
      badge.textContent = "AUTO";
      label.append(badge);
    }

    const status = document.createElement("span");
    const on = state.globallyEnabled && hasRules && (selected || profile.alwaysOn);
    status.className = `drawer-profile-status${on || autoOn ? " on" : ""}`;
    status.textContent = on ? "✓" : autoOn ? "A" : "";
    button.append(circle, label, status);
    elements.drawerProfileList.append(button);
  });
}

function renderHeaderSection() {
  const profile = getActiveProfile();
  elements.headersList.replaceChildren();

  profile.headers.forEach((header) => {
    const row = elements.headerRowTemplate.content.firstElementChild.cloneNode(true);
    row.dataset.headerId = header.id;
    row.draggable = true;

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
    value.placeholder = removing ? "Header will be removed" : "Header value";
    comment.value = header.comment;
    comment.maxLength = LIMITS.commentLength;
    row.classList.toggle("has-comment", state.settings.showComments || header.showComment);
    row.classList.toggle("append-operation", header.operation === "append");
    row.classList.toggle("remove-operation", removing);
    value.title = removing
      ? "Remove operation: Chrome deletes this header"
      : header.operation === "append" ? "Append operation" : "Override operation";
    name.classList.toggle("invalid", Boolean(header.name) && !HEADER_NAME_PATTERN.test(header.name));

    elements.headersList.append(row);
  });

  const activeFilters = profile.filters.filter((filter) => filter.enabled && validateFilter(filter.pattern).ok);
  if (activeFilters.length === 0) {
    elements.scopeCopy.textContent = "Your modifications are being applied to all requests. Add a filter to limit the modification to certain URLs or tabs.";
  } else {
    elements.scopeCopy.textContent = `Your modifications are limited by ${activeFilters.length} URL filter${activeFilters.length === 1 ? "" : "s"}. Only matching requests will be changed.`;
  }
}

function renderMenuChecks() {
  const commentsButton = elements.moreMenu.querySelector('[data-menu-action="show-comments"]');
  const enabledButton = elements.moreMenu.querySelector('[data-menu-action="always-enabled"]');
  if (commentsButton) commentsButton.textContent = `${state.settings.showComments ? "☑" : "□"} Show comments`;
  if (enabledButton) enabledButton.textContent = `${state.settings.alwaysStayEnabled ? "☑" : "□"} Always stay enabled`;
  const floatingStatus = document.querySelector('[data-drawer-action="floating"] em');
  if (floatingStatus) floatingStatus.textContent = state.settings.floatingTools ? "On" : "Off";
}

function renderGlobalState() {
  elements.topbar.classList.toggle("is-paused", !state.globallyEnabled);
  elements.globalToggleButton.setAttribute("aria-label", state.globallyEnabled ? "Pause all modifications" : "Resume all modifications");
  elements.globalToggleButton.title = state.globallyEnabled ? "Pause all modifications" : "Resume all modifications";
  const visibilityButton = document.querySelector(".visibility-icon");
  visibilityButton.setAttribute("aria-label", state.globallyEnabled ? "Disable all rules" : "Enable all rules");
  visibilityButton.title = state.globallyEnabled ? "Disable all rules" : "Enable all rules";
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

function askConfirm({ title, body, accept = "Delete", danger = true }) {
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
    console.warn("Unable to store configuration backup", error);
  }
}

async function restoreLatestBackup() {
  const list = await readBackups();
  if (list.length === 0) {
    showToast("No backup available yet", true);
    return;
  }

  const latest = list[0];
  const when = new Date(latest.at).toLocaleString();
  const confirmed = await askConfirm({
    title: "Restore the last backup?",
    body: `Backup from ${when} (${latest.reason}). The current configuration is backed up first, so this is reversible.`,
    accept: "Restore",
    danger: false
  });
  if (!confirmed) return;

  await backupState("before-restore");
  state = normalizeState(latest.state);
  renderAll();
  saveNow();
  showToast("Backup restored");
}

function addHeader() {
  if (getActiveProfile().headers.length >= LIMITS.headers) {
    showToast(`A profile can hold at most ${LIMITS.headers} header rows`, true);
    return;
  }

  snapshotForHistory();
  const header = { id: uid("header"), name: "", value: "", enabled: true, operation: "set", comment: "", showComment: false };
  getActiveProfile().headers.push(header);
  renderHeaderSection();
  const input = elements.headersList.querySelector(`[data-header-id="${CSS.escape(header.id)}"] .header-name`);
  input?.focus();
  saveNow();
}

function addProfile(sourceProfile = null) {
  if (state.profiles.length >= LIMITS.profiles) {
    showToast(`At most ${LIMITS.profiles} profiles are supported`, true);
    return;
  }

  snapshotForHistory();
  const profileNumber = state.profiles.length + 1;
  const newProfile = sourceProfile ? {
    ...clone(sourceProfile),
    id: uid("profile"),
    name: `${sourceProfile.name} copy`.slice(0, LIMITS.profileNameLength),
    alwaysOn: false,
    headers: sourceProfile.headers.map((header) => ({ ...clone(header), id: uid("header") })),
    filters: sourceProfile.filters.map((filter) => ({ ...clone(filter), id: uid("filter") }))
  } : {
    id: uid("profile"),
    name: `Profile ${profileNumber}`,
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
    showToast("At least one profile is required", true);
    return false;
  }

  const profile = getProfile(profileId);
  if (!profile) return false;

  const confirmed = await askConfirm({
    title: `Delete "${profile.name}"?`,
    body: `Removes ${profile.headers.length} header row(s) and ${profile.filters.length} URL filter(s). A backup is saved first, so it stays recoverable.`,
    accept: "Delete profile"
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
    title: "Reset everything?",
    body: "All profiles, headers and filters are replaced with the shipped defaults. A backup is saved first.",
    accept: "Reset"
  });
  if (!confirmed) return;

  await backupState("reset");
  snapshotForHistory();
  state = normalizeState(DEFAULT_STATE);
  renderAll();
  saveNow();
  showToast("Configuration reset · backup saved");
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
  showToast("Profiles sorted by name");
}

function toggleGlobalState() {
  if (state.globallyEnabled && state.settings.alwaysStayEnabled) {
    showToast("Always stay enabled is on");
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

function exportConfiguration() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "header-profiles.json";
  anchor.click();
  URL.revokeObjectURL(url);
  showToast("Configuration exported");
}

function undo() {
  if (undoStack.length === 0) return;
  redoStack.push(clone(state));
  state = undoStack.pop();
  renderAll();
  saveNow();
}

function redo() {
  if (redoStack.length === 0) return;
  undoStack.push(clone(state));
  state = redoStack.pop();
  renderAll();
  saveNow();
}

function openDrawer() {
  elements.drawer.classList.add("open");
  elements.drawerBackdrop.classList.add("open");
  elements.drawer.setAttribute("aria-hidden", "false");
  elements.drawerBackdrop.setAttribute("aria-hidden", "false");
  renderDrawerProfileList();
  setTimeout(() => elements.profileSearchInput.focus(), 120);
}

function closeDrawer() {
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
  alwaysButton.textContent = `${profile.alwaysOn ? "☑" : "□"} Always stay on`;
  alwaysButton.setAttribute("aria-checked", String(profile.alwaysOn));

  const autoButton = elements.profileContextMenu.querySelector('[data-profile-action="auto"]');
  autoButton.textContent = `${profile.autoActivate ? "☑" : "□"} Auto-activate on URL filters`;
  autoButton.setAttribute("aria-checked", String(profile.autoActivate));
  autoButton.disabled = profile.alwaysOn;
  autoButton.title = profile.alwaysOn ? "Turn off “Always stay on” first" : "Applies only to requests matching this profile's URL filters";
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
  removeButton.textContent = `${header.operation === "remove" ? "☑" : "□"} Remove instead of override`;
  const name = header.name.trim().toLowerCase();
  const sameName = name
    ? getActiveProfile().headers.filter((item) => item.id !== header.id && item.name.trim().toLowerCase() === name)
    : [];
  onlyButton.disabled = sameName.length === 0;
  onlyButton.title = onlyButton.disabled ? "No other row uses this header name" : "";
  commentButton.textContent = `${header.showComment ? "☑" : "□"} Show comment`;
  appendButton.textContent = `${header.operation === "append" ? "☑" : "□"} Append instead of override`;
  appendButton.disabled = !canAppendHeader(header.name);
  appendButton.title = appendButton.disabled ? "Chrome does not allow append for this request header" : "";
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
      // The tab was closed; fall through to the active tab.
    }
  }

  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (isReloadableTab(active)) return active;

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
    showToast("No http(s) page to reload — open one first", true);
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
    showToast(`Reloaded ${host}`);
  } catch (error) {
    showToast(`Reload failed: ${error.message}`, true);
  }
}

function renderUrlPreview(url, output) {
  output.replaceChildren();

  if (!url) {
    output.textContent = "Enter a URL to see which headers would be sent.";
    return;
  }

  const preview = previewForUrl(state, url);
  const summary = document.createElement("p");
  summary.className = "feature-intro";
  summary.textContent = preview.globallyEnabled
    ? `${preview.rules.length} of ${preview.totalRules} compiled rule(s) match this URL.`
    : "All rules are paused, so this request would not be modified.";
  output.append(summary);

  if (preview.headers.length === 0) {
    const empty = document.createElement("p");
    empty.className = "feature-intro";
    empty.textContent = preview.globallyEnabled
      ? "No enabled header row would be sent for this URL."
      : "Enable the extension to apply headers.";
    output.append(empty);
    return;
  }

  const table = document.createElement("table");
  table.className = "preview-table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Header", "Operation", "Value"]) {
    const cell = document.createElement("th");
    cell.textContent = label;
    headRow.append(cell);
  }
  head.append(headRow);

  const body = document.createElement("tbody");
  for (const header of preview.headers) {
    const row = document.createElement("tr");
    const name = document.createElement("td");
    name.textContent = header.header;
    const operation = document.createElement("td");
    operation.textContent = header.operation;
    const value = document.createElement("td");
    value.textContent = header.operation === "remove" ? "—" : header.value;
    row.append(name, operation, value);
    body.append(row);
  }
  table.append(head, body);
  output.append(table);

  const details = document.createElement("details");
  const label = document.createElement("summary");
  label.textContent = `Matched rules (${preview.rules.length})`;
  const raw = document.createElement("pre");
  raw.textContent = JSON.stringify(preview.rules, null, 2);
  details.append(label, raw);
  output.append(details);

  if (preview.warnings.length > 0) {
    const note = document.createElement("p");
    note.className = "feature-intro";
    note.textContent = `${preview.warnings.length} configuration issue(s) still apply — see the banner for details.`;
    output.append(note);
  }
}

async function showRuleTest() {
  const container = document.createElement("div");
  container.className = "test-panel";

  const field = document.createElement("label");
  field.className = "test-url-label";
  field.textContent = "URL to check";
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
  check.textContent = "Check";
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
  showFeatureDialog("Test my headers", container);
  run();
  setTimeout(() => input.focus(), 50);
}

function showShortcuts() {
  const box = document.createElement("div");
  box.innerHTML = "<p><kbd>⌘/Ctrl Z</kbd> Undo</p><p><kbd>⌘/Ctrl ⇧ Z</kbd> Redo</p><p><kbd>Esc</kbd> Close menu or dialog</p><p><kbd>Right-click</kbd> Profile actions</p>";
  showFeatureDialog("Keyboard shortcuts", box);
}

function updateEditorOperationHelp() {
  const name = document.querySelector("#editorHeaderName").value;
  const select = document.querySelector("#editorHeaderOperation");
  const appendOption = select.querySelector('option[value="append"]');
  const allowed = canAppendHeader(name);
  appendOption.disabled = !allowed;

  let help;
  if (select.value === "remove") {
    help = "Chrome deletes this header from matching requests; the value is ignored.";
  } else if (select.value === "append") {
    help = "Chrome appends this value to the existing header.";
  } else if (allowed) {
    help = "Override replaces the value. Append is also available for this header.";
  } else {
    help = "Append is unavailable for this header; Chrome only permits it for a limited allowlist.";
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
  updateEditorOperationHelp();
  elements.headerEditorDialog.showModal();
}

elements.profileRail.addEventListener("click", (event) => {
  const button = event.target.closest(".rail-profile");
  if (!button || button.dataset.profileId === state.activeProfileId) return;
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

elements.drawerProfileList.addEventListener("click", (event) => {
  const button = event.target.closest(".drawer-profile-item");
  if (!button) return;
  if (button.dataset.profileId !== state.activeProfileId) {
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
    event.target.closest("button").querySelector("em").textContent = state.settings.floatingTools ? "On" : "Off";
    saveNow();
    showToast(`Floating tools ${state.settings.floatingTools ? "enabled" : "disabled"}`);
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
        showToast("Add a URL filter so this profile only applies there", true);
        if (profile.id === state.activeProfileId) openFilters();
      }
    }
  }
  if (action === "add") addProfile();
  if (action === "clone") addProfile(profile);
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
    showToast(`Only "${header.value}" will be sent for ${header.name.trim()}`);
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

document.querySelector("#addFilterButton").addEventListener("click", () => {
  if (filterDraft.length >= LIMITS.filters) {
    showToast(`A profile can hold at most ${LIMITS.filters} URL filters`, true);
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
  if (skipped > 0) showToast(`${skipped} invalid URL filter(s) were skipped`, true);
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
  if (action === "export") exportConfiguration();
  if (action === "import") elements.importInput.click();
  if (action === "duplicate") addProfile(getActiveProfile());
  if (action === "delete") void deleteActiveProfile();
  if (action === "reset") void resetEverything();
  if (action === "restore") void restoreLatestBackup();
});

document.querySelector("#editorHeaderName").addEventListener("input", updateEditorOperationHelp);
document.querySelector("#editorHeaderOperation").addEventListener("change", updateEditorOperationHelp);

document.querySelector("#saveHeaderEditorButton").addEventListener("click", (event) => {
  event.preventDefault();
  const header = getHeader(editingHeaderId);
  if (!header) return;
  const name = document.querySelector("#editorHeaderName").value.trim();
  if (!name) {
    showToast("Header name is required", true);
    return;
  }
  if (!HEADER_NAME_PATTERN.test(name)) {
    showToast("Invalid header name", true);
    return;
  }
  snapshotForHistory();
  header.name = name;
  header.value = document.querySelector("#editorHeaderValue").value;
  header.comment = document.querySelector("#editorHeaderComment").value;
  const operation = document.querySelector("#editorHeaderOperation").value;
  header.operation = operation === "remove"
    ? "remove"
    : operation === "append" && canAppendHeader(name) ? "append" : "set";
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
    const { state: imported, source, skippedFilters } = parseImport(await file.text());
    const sourceLabel = source === "modheader"
      ? "a ModHeader export"
      : source === "curl"
        ? "a curl command"
        : "a Header Profiles export";

    const notes = [`Detected ${sourceLabel}. This replaces the current ${state.profiles.length} profile(s).`];
    if (!imported.globallyEnabled) notes.push("The import starts paused.");
    if (skippedFilters > 0) notes.push(`${skippedFilters} regex filter(s) cannot be expressed as Chrome URL filters and were skipped.`);
    notes.push("A backup is saved first.");

    const confirmed = await askConfirm({
      title: `Import ${imported.profiles.length} profile(s)?`,
      body: notes.join(" "),
      accept: "Import",
      danger: false
    });
    if (!confirmed) return;

    await backupState("import");
    snapshotForHistory();
    state = imported;
    renderAll();
    saveNow();
    showToast(`Imported ${imported.profiles.length} profile(s) from ${sourceLabel}`);
  } catch (error) {
    showToast(`Import failed: ${error.message}`, true);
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
    watchStorage();
    void rememberTargetTab();
    renderAll();
    if (!isExtensionPage()) {
      showToast("Preview mode · load as a Chrome extension to apply headers");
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
    showToast(`Using default configuration: ${error.message}`, true);
  });
