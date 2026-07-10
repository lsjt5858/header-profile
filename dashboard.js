const STORAGE_KEY = "headerProfilesState";
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const APPENDABLE_REQUEST_HEADERS = new Set([
  "accept", "accept-encoding", "accept-language", "access-control-request-headers",
  "cache-control", "connection", "content-language", "cookie", "forwarded",
  "if-match", "if-none-match", "keep-alive", "range", "te", "trailer",
  "transfer-encoding", "upgrade", "user-agent", "via", "want-digest", "x-forwarded-for"
]);

const DEFAULT_STATE = {
  version: 2,
  activeProfileId: "profile-2",
  globallyEnabled: true,
  settings: { showComments: false, alwaysStayEnabled: false, floatingTools: false },
  profiles: [
    { id: "profile-1", name: "Profile 1", color: "#c86400", alwaysOn: false, headers: [], filters: [] },
    {
      id: "profile-2",
      name: "Profile 2",
      color: "#4b4e60",
      alwaysOn: false,
      headers: [
        { id: "header-1", name: "x-tt-env", value: "ppe_bytehouse", enabled: true, operation: "set", comment: "", showComment: false },
        { id: "header-2", name: "x-tt-env", value: "qa_bytehouse", enabled: false, operation: "set", comment: "", showComment: false }
      ],
      filters: []
    },
    { id: "profile-3", name: "Profile 3", color: "#62dc00", alwaysOn: false, headers: [], filters: [] }
  ]
};

const PROFILE_COLORS = ["#c86400", "#4b4e60", "#62dc00", "#086fd3", "#a340bb", "#008f82", "#d13c3c"];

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
  featureDialogTitle: document.querySelector("#featureDialogTitle"),
  featureDialogContent: document.querySelector("#featureDialogContent"),
  importInput: document.querySelector("#importInput"),
  toast: document.querySelector("#toast"),
  headerRowTemplate: document.querySelector("#headerRowTemplate"),
  filterRowTemplate: document.querySelector("#filterRowTemplate")
};

let state = structuredClone(DEFAULT_STATE);
let undoStack = [];
let redoStack = [];
let saveTimer;
let toastTimer;
let draggedHeaderId = null;
let filterDraft = [];
let contextProfileId = null;
let contextHeaderId = null;
let editingHeaderId = null;

function uid(prefix) {
  if (globalThis.crypto?.randomUUID) return `${prefix}-${crypto.randomUUID()}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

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

function canAppendHeader(name) {
  return APPENDABLE_REQUEST_HEADERS.has(String(name || "").trim().toLowerCase());
}

function getActiveIndex() {
  return Math.max(0, state.profiles.findIndex((profile) => profile.id === state.activeProfileId));
}

function normalizeState(value) {
  if (!value || !Array.isArray(value.profiles) || value.profiles.length === 0) return clone(DEFAULT_STATE);

  const normalized = {
    version: 2,
    globallyEnabled: value.globallyEnabled !== false,
    activeProfileId: String(value.activeProfileId || value.profiles[0].id),
    settings: {
      showComments: value.settings?.showComments === true,
      alwaysStayEnabled: value.settings?.alwaysStayEnabled === true,
      floatingTools: value.settings?.floatingTools === true
    },
    profiles: value.profiles.slice(0, 20).map((profile, profileIndex) => ({
      id: String(profile.id || uid("profile")),
      name: String(profile.name || `Profile ${profileIndex + 1}`).slice(0, 48),
      color: String(profile.color || PROFILE_COLORS[profileIndex % PROFILE_COLORS.length]),
      alwaysOn: profile.alwaysOn === true,
      headers: Array.isArray(profile.headers) ? profile.headers.slice(0, 200).map((header) => ({
        id: String(header.id || uid("header")),
        name: String(header.name || ""),
        value: String(header.value ?? ""),
        enabled: header.enabled !== false,
        operation: header.operation === "append" ? "append" : "set",
        comment: String(header.comment || "").slice(0, 500),
        showComment: header.showComment === true
      })) : [],
      filters: Array.isArray(profile.filters) ? profile.filters.slice(0, 100).map((filter) => ({
        id: String(filter.id || uid("filter")),
        pattern: String(filter.pattern || ""),
        enabled: filter.enabled !== false
      })) : []
    }))
  };

  if (!normalized.profiles.some((profile) => profile.id === normalized.activeProfileId)) {
    normalized.activeProfileId = normalized.profiles[0].id;
  }

  return normalized;
}

function isExtensionPage() {
  return typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
}

async function loadState() {
  if (isExtensionPage()) {
    const response = await chrome.runtime.sendMessage({ type: "GET_STATE" });
    if (!response?.ok) throw new Error(response?.error || "Could not read extension state");
    return normalizeState(response.state);
  }

  const stored = localStorage.getItem(STORAGE_KEY);
  return normalizeState(stored ? JSON.parse(stored) : DEFAULT_STATE);
}

async function persistState() {
  const payload = clone(state);

  if (isExtensionPage()) {
    const response = await chrome.runtime.sendMessage({ type: "SAVE_AND_APPLY", state: payload });
    if (!response?.ok) throw new Error(response?.error || "Chrome rejected the request rules");
    return response;
  }

  localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  return { appliedRuleCount: payload.globallyEnabled ? 1 : 0, preview: true };
}

function scheduleSave({ immediate = false } = {}) {
  clearTimeout(saveTimer);
  const save = async () => {
    try {
      const result = await persistState();
      const suffix = result.preview ? " (preview mode)" : "";
      showToast(`Saved · ${result.appliedRuleCount} active rule${result.appliedRuleCount === 1 ? "" : "s"}${suffix}`);
    } catch (error) {
      showToast(`Rule error: ${error.message}`, true);
    }
  };

  if (immediate) void save();
  else saveTimer = setTimeout(save, 450);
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

function renderAll() {
  renderProfileRail();
  renderDrawerProfileList();
  renderHeaderSection();
  renderGlobalState();
  renderMenuChecks();
  updateHistoryButtons();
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
    button.title = profile.name;

    const circle = document.createElement("span");
    circle.className = "profile-circle";
    circle.style.setProperty("--profile-color", profile.color);
    circle.textContent = String(index + 1);

    const status = document.createElement("span");
    const rulesOn = (selected || profile.alwaysOn) && state.globallyEnabled && hasActiveHeaders;
    status.className = `profile-status${rulesOn ? " rules-on" : ""}`;
    status.textContent = rulesOn ? "✓" : "";

    button.append(circle, status);
    elements.profileRail.append(button);
  });

  elements.activeProfileNumber.textContent = String(activeIndex + 1);
  elements.profileName.value = activeProfile.name;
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
    const status = document.createElement("span");
    const on = state.globallyEnabled && hasRules && (selected || profile.alwaysOn);
    status.className = `drawer-profile-status${on ? " on" : ""}`;
    status.textContent = on ? "✓" : "";
    button.append(circle, name, status);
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
    enabled.checked = header.enabled;
    name.value = header.name;
    value.value = header.value;
    comment.value = header.comment;
    row.classList.toggle("has-comment", state.settings.showComments || header.showComment);
    row.classList.toggle("append-operation", header.operation === "append");
    row.title = header.operation === "append" ? "Append operation" : "Override operation";
    name.classList.toggle("invalid", Boolean(header.name) && !HEADER_NAME_PATTERN.test(header.name));

    elements.headersList.append(row);
  });

  const activeFilters = profile.filters.filter((filter) => filter.enabled && filter.pattern.trim());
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
    row.dataset.filterId = filter.id;
    row.querySelector(".filter-enabled").checked = filter.enabled;
    row.querySelector(".filter-pattern").value = filter.pattern;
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

function addHeader() {
  snapshotForHistory();
  const header = { id: uid("header"), name: "", value: "", enabled: true, operation: "set", comment: "", showComment: false };
  getActiveProfile().headers.push(header);
  renderHeaderSection();
  const input = elements.headersList.querySelector(`[data-header-id="${CSS.escape(header.id)}"] .header-name`);
  input?.focus();
  scheduleSave();
}

function addProfile(sourceProfile = null) {
  snapshotForHistory();
  const profileNumber = state.profiles.length + 1;
  const newProfile = sourceProfile ? {
    ...clone(sourceProfile),
    id: uid("profile"),
    name: `${sourceProfile.name} copy`,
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
  scheduleSave();
}

function deleteActiveProfile() {
  deleteProfile(state.activeProfileId);
}

function deleteProfile(profileId) {
  if (state.profiles.length === 1) {
    showToast("At least one profile is required", true);
    return;
  }

  snapshotForHistory();
  const profileIndex = state.profiles.findIndex((profile) => profile.id === profileId);
  if (profileIndex < 0) return;
  const deletingActive = state.activeProfileId === profileId;
  state.profiles.splice(profileIndex, 1);
  if (deletingActive) state.activeProfileId = state.profiles[Math.min(profileIndex, state.profiles.length - 1)].id;
  renderAll();
  scheduleSave({ immediate: true });
}

function moveProfile(profileId, direction) {
  const index = state.profiles.findIndex((profile) => profile.id === profileId);
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= state.profiles.length) return false;
  snapshotForHistory();
  [state.profiles[index], state.profiles[nextIndex]] = [state.profiles[nextIndex], state.profiles[index]];
  renderAll();
  scheduleSave();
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
  scheduleSave();
  return true;
}

function sortProfiles() {
  snapshotForHistory();
  state.profiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  renderAll();
  scheduleSave();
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
  scheduleSave({ immediate: true });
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
  scheduleSave({ immediate: true });
}

function redo() {
  if (redoStack.length === 0) return;
  undoStack.push(clone(state));
  state = redoStack.pop();
  renderAll();
  scheduleSave({ immediate: true });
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
  elements.featureDialog.showModal();
}

async function showRuleTest() {
  const pre = document.createElement("pre");
  if (isExtensionPage()) {
    const response = await chrome.runtime.sendMessage({ type: "GET_APPLIED_RULES" });
    pre.textContent = response?.ok
      ? JSON.stringify(response.rules, null, 2)
      : `Unable to read applied rules: ${response?.error || "Unknown error"}`;
  } else {
    const appliedProfiles = state.profiles.filter((profile) => profile.id === state.activeProfileId || profile.alwaysOn);
    pre.textContent = JSON.stringify({
      preview: true,
      globallyEnabled: state.globallyEnabled,
      profiles: appliedProfiles.map((profile) => ({
        name: profile.name,
        filters: profile.filters.filter((filter) => filter.enabled),
        headers: profile.headers.filter((header) => header.enabled && header.name)
      }))
    }, null, 2);
  }
  showFeatureDialog("Test my headers", pre);
}

function showShortcuts() {
  const box = document.createElement("div");
  box.innerHTML = "<p><kbd>⌘/Ctrl Z</kbd> Undo</p><p><kbd>⌘/Ctrl ⇧ Z</kbd> Redo</p><p><kbd>Esc</kbd> Close menu or dialog</p><p><kbd>Right-click</kbd> Profile actions</p>";
  showFeatureDialog("Keyboard shortcuts", box);
}

function updateEditorOperationHelp() {
  const name = document.querySelector("#editorHeaderName").value;
  const appendOption = document.querySelector('#editorHeaderOperation option[value="append"]');
  const allowed = canAppendHeader(name);
  appendOption.disabled = !allowed;
  document.querySelector("#editorOperationHelp").textContent = allowed
    ? "Chrome supports append for this header."
    : "Append is unavailable for this header; Chrome only permits it for a limited allowlist.";
  if (!allowed && document.querySelector("#editorHeaderOperation").value === "append") {
    document.querySelector("#editorHeaderOperation").value = "set";
  }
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
  scheduleSave({ immediate: true });
});

elements.profileRail.addEventListener("contextmenu", (event) => {
  const button = event.target.closest(".rail-profile");
  if (!button) return;
  event.preventDefault();
  openProfileContextMenu(button.dataset.profileId, event.clientX, event.clientY);
});

elements.profileName.addEventListener("focus", snapshotForHistory);
elements.profileName.addEventListener("input", () => {
  getActiveProfile().name = elements.profileName.value;
  renderProfileRail();
  scheduleSave();
});

elements.headersList.addEventListener("focusin", (event) => {
  if (event.target.matches(".header-name, .header-value, .header-comment")) snapshotForHistory();
});

elements.headersList.addEventListener("input", (event) => {
  const row = event.target.closest(".header-row");
  const header = getActiveProfile().headers.find((item) => item.id === row?.dataset.headerId);
  if (!header) return;

  if (event.target.matches(".header-name")) {
    header.name = event.target.value;
    event.target.classList.toggle("invalid", Boolean(header.name) && !HEADER_NAME_PATTERN.test(header.name));
  }
  if (event.target.matches(".header-value")) header.value = event.target.value;
  if (event.target.matches(".header-comment")) header.comment = event.target.value;
  scheduleSave();
});

elements.headersList.addEventListener("change", (event) => {
  if (!event.target.matches(".header-enabled")) return;
  snapshotForHistory();
  const row = event.target.closest(".header-row");
  const header = getActiveProfile().headers.find((item) => item.id === row.dataset.headerId);
  if (!header) return;
  header.enabled = event.target.checked;
  renderProfileRail();
  scheduleSave({ immediate: true });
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
  scheduleSave();
});

elements.headersList.addEventListener("contextmenu", (event) => {
  const row = event.target.closest(".header-row");
  if (!row) return;
  event.preventDefault();
  openHeaderContextMenu(row.dataset.headerId, event.clientX, event.clientY);
});

elements.headersList.addEventListener("dragstart", (event) => {
  const row = event.target.closest(".header-row");
  if (!row) return;
  draggedHeaderId = row.dataset.headerId;
  row.classList.add("dragging");
  event.dataTransfer.effectAllowed = "move";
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
  snapshotForHistory();
  const order = [...elements.headersList.querySelectorAll(".header-row")].map((row) => row.dataset.headerId);
  const profile = getActiveProfile();
  profile.headers.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  elements.headersList.querySelector(".dragging")?.classList.remove("dragging");
  draggedHeaderId = null;
  scheduleSave();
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
    scheduleSave({ immediate: true });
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
    scheduleSave();
    showToast(`Floating tools ${state.settings.floatingTools ? "enabled" : "disabled"}`);
  }
  if (action === "javascript") showToast("JavaScript blocking is not enabled because it requires a broad browser permission", true);
  if (action === "rate") showToast("Thanks for using Header Profiles ♥");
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
    renderAll();
    scheduleSave({ immediate: true });
  }
  if (action === "add") addProfile();
  if (action === "clone") addProfile(profile);
  if (action === "delete") deleteProfile(profile.id);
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
    scheduleSave();
  }
  if (action === "clear") {
    snapshotForHistory();
    header.value = "";
    renderHeaderSection();
    scheduleSave();
  }
  if (action === "comment") {
    snapshotForHistory();
    header.showComment = !header.showComment;
    renderHeaderSection();
    scheduleSave();
  }
  if (action === "up") moveHeader(header.id, -1);
  if (action === "down") moveHeader(header.id, 1);
  if (action === "append") {
    snapshotForHistory();
    header.operation = header.operation === "append" ? "set" : "append";
    renderHeaderSection();
    scheduleSave({ immediate: true });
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
  const filter = { id: uid("filter"), pattern: "", enabled: true };
  filterDraft.push(filter);
  renderFilterDraft();
  elements.filtersList.querySelector(`[data-filter-id="${CSS.escape(filter.id)}"] .filter-pattern`)?.focus();
});

elements.filtersList.addEventListener("input", (event) => {
  if (!event.target.matches(".filter-pattern")) return;
  const row = event.target.closest(".filter-row");
  const filter = filterDraft.find((item) => item.id === row.dataset.filterId);
  if (filter) filter.pattern = event.target.value;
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
  snapshotForHistory();
  getActiveProfile().filters = filterDraft.filter((filter) => filter.pattern.trim());
  elements.filterDialog.close();
  renderHeaderSection();
  scheduleSave({ immediate: true });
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
    scheduleSave();
  }
  if (action === "theme") showToast("Dark mode is active");
  if (action === "test") void showRuleTest();
  if (action === "shortcuts") showShortcuts();
  if (action === "wizard") elements.helpDialog.showModal();
  if (action === "ads") showToast("This extension contains no ads");
  if (action === "always-enabled") {
    snapshotForHistory();
    state.settings.alwaysStayEnabled = !state.settings.alwaysStayEnabled;
    if (state.settings.alwaysStayEnabled) state.globallyEnabled = true;
    renderAll();
    scheduleSave({ immediate: true });
  }
  if (action === "export") exportConfiguration();
  if (action === "import") elements.importInput.click();
  if (action === "duplicate") addProfile(getActiveProfile());
  if (action === "delete") deleteActiveProfile();
  if (action === "reset") {
    snapshotForHistory();
    state = clone(DEFAULT_STATE);
    renderAll();
    scheduleSave({ immediate: true });
    showToast("Configuration reset");
  }
});

document.querySelector("#editorHeaderName").addEventListener("input", updateEditorOperationHelp);

document.querySelector("#saveHeaderEditorButton").addEventListener("click", (event) => {
  event.preventDefault();
  const header = getHeader(editingHeaderId);
  if (!header) return;
  const name = document.querySelector("#editorHeaderName").value.trim();
  if (name && !HEADER_NAME_PATTERN.test(name)) {
    showToast("Invalid header name", true);
    return;
  }
  snapshotForHistory();
  header.name = name;
  header.value = document.querySelector("#editorHeaderValue").value;
  header.comment = document.querySelector("#editorHeaderComment").value;
  const operation = document.querySelector("#editorHeaderOperation").value;
  header.operation = operation === "append" && canAppendHeader(name) ? "append" : "set";
  header.showComment = header.showComment || Boolean(header.comment);
  elements.headerEditorDialog.close();
  renderHeaderSection();
  scheduleSave({ immediate: true });
});

document.querySelector(".rail-file").addEventListener("click", () => elements.importInput.click());
document.querySelector(".help-icon").addEventListener("click", () => elements.helpDialog.showModal());
document.querySelector(".thumb-icon").addEventListener("click", () => showToast("Thanks for using Header Profiles"));

elements.importInput.addEventListener("change", async () => {
  const [file] = elements.importInput.files;
  elements.importInput.value = "";
  if (!file) return;

  try {
    const imported = normalizeState(JSON.parse(await file.text()));
    snapshotForHistory();
    state = imported;
    renderAll();
    scheduleSave({ immediate: true });
    showToast("Configuration imported");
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
    renderAll();
    if (!isExtensionPage()) showToast("Preview mode · load as a Chrome extension to apply headers");
  })
  .catch((error) => {
    state = clone(DEFAULT_STATE);
    renderAll();
    showToast(`Using default configuration: ${error.message}`, true);
  });
