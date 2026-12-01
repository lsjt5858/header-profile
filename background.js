importScripts("rule-compiler.js");

const STORAGE_KEY = "headerProfilesState";
const STATUS_KEY = "headerProfilesStatus";
const TAB_SCOPE_KEY = "headerProfilesTabScope";
const SYNC_KEY = "headerProfilesSync";
const APPLY_DEBOUNCE_MS = 120;
const { DEFAULT_STATE, compile, normalizeState, resolveTemplates } = HeaderRuleCompiler;

let applyTimer = null;
let applyChain = Promise.resolve();
let stateWriteChain = Promise.resolve();
let stateGeneration = 0;
let syncTimer = null;

function serializeStateOperation(operation) {
  const result = stateWriteChain.then(operation);
  stateWriteChain = result.catch(() => {});
  return result;
}

function invalidateSyncWork() {
  stateGeneration += 1;
  clearTimeout(syncTimer);
  syncTimer = null;
}

function changeState(operation) {
  // Invalidate reads immediately, even when this write is queued behind them.
  invalidateSyncWork();
  return serializeStateOperation(operation);
}

async function readState() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return stored[STORAGE_KEY] ? normalizeState(stored[STORAGE_KEY]) : null;
}

async function ensureState() {
  return serializeStateOperation(async () => {
    const existing = await readState();
    if (existing) return existing;

    const initial = normalizeState(DEFAULT_STATE);
    invalidateSyncWork();
    await chrome.storage.local.set({ [STORAGE_KEY]: initial });
    return initial;
  });
}

async function listRules(ruleset) {
  return ruleset === "session"
    ? chrome.declarativeNetRequest.getSessionRules()
    : chrome.declarativeNetRequest.getDynamicRules();
}

async function updateRules(ruleset, options) {
  return ruleset === "session"
    ? chrome.declarativeNetRequest.updateSessionRules(options)
    : chrome.declarativeNetRequest.updateDynamicRules(options);
}

/**
 * tabIds is only valid on session-scoped rules, so a per-tab scope publishes
 * the whole set as session rules. Dynamic and session rules must never both be
 * live: an unscoped dynamic rule would silently apply on every tab.
 */
async function replaceRules(rules, ruleset = "dynamic") {
  const existing = await listRules(ruleset);
  // Renumber on the way out so split rules always keep unique ids.
  const prepared = rules.map((rule, index) => ({ ...rule, id: 1000 + index }));
  await updateRules(ruleset, {
    removeRuleIds: existing.map((rule) => rule.id),
    addRules: prepared
  });

  const other = ruleset === "session" ? "dynamic" : "session";
  const otherRules = await listRules(other);
  if (otherRules.length > 0) {
    await updateRules(other, { removeRuleIds: otherRules.map((rule) => rule.id), addRules: [] });
  }
}

/**
 * Applies rules as a batch. If Chrome rejects the batch (one bad header is
 * enough) it bisects the list, keeps every rule that does work and reports the
 * ones that do not, instead of leaving the previous rule set in force.
 */
async function applyResilient(rules, ruleset = "dynamic") {
  const accepted = [];
  const rejected = [];
  const MAX_ATTEMPTS = 64;
  let attempts = 0;

  const attempt = async (batch) => {
    attempts += 1;
    if (attempts > MAX_ATTEMPTS) {
      for (const rule of batch) rejected.push({ rule, error: "重试次数过多，已放弃" });
      return;
    }

    try {
      await replaceRules(accepted.concat(batch), ruleset);
      accepted.push(...batch);
    } catch (error) {
      if (batch.length <= 1) {
        const rule = batch[0];
        const entries = [
          ...(rule?.action?.requestHeaders || []).map((header) => ({ target: "request", header })),
          ...(rule?.action?.responseHeaders || []).map((header) => ({ target: "response", header }))
        ];
        // Chrome rejects a whole rule, so a single unsupported header inside a
        // grouped rule used to hide every other header of the same profile.
        // Split the rule into one rule per header (request and response) and
        // retry, carrying only that header's own array.
        if (entries.length > 1) {
          const split = entries.map(({ target, header }) => ({
            ...rule,
            action: target === "response"
              ? { type: "modifyHeaders", responseHeaders: [header] }
              : { type: "modifyHeaders", requestHeaders: [header] }
          }));
          await attempt(split);
          return;
        }
        rejected.push({ rule, error: error?.message || String(error) });
        return;
      }
      const mid = Math.ceil(batch.length / 2);
      await attempt(batch.slice(0, mid));
      await attempt(batch.slice(mid));
    }
  };

  await attempt(rules);

  try {
    await replaceRules(accepted, ruleset);
  } catch (error) {
    return { accepted: [], rejected, error: error?.message || String(error) };
  }

  return { accepted, rejected, error: null };
}

function describeRejected(entry) {
  const requestHeaders = entry.rule?.action?.requestHeaders || [];
  const responseHeaders = entry.rule?.action?.responseHeaders || [];
  return {
    ruleId: entry.rule?.id ?? null,
    urlFilter: entry.rule?.condition?.urlFilter || "<所有 URL>",
    headers: [
      ...requestHeaders.map((header) => `请求 ${header.header}: ${header.value ?? ""}`),
      ...responseHeaders.map((header) => `响应 ${header.header}: ${header.value ?? ""}`)
    ],
    error: entry.error
  };
}

async function updateBadge(status) {
  const failed = Boolean(status.error) || status.rejected.length > 0;
  const active = status.appliedRuleCount > 0;

  const text = failed ? "!" : active ? "ON" : "OFF";
  const color = failed ? "#d32f2f" : active ? "#1ba24a" : "#686b74";
  const details = [
    failed
      ? `Header Profiles：${status.error || `${status.rejected.length} 条规则被 Chrome 拒绝`}`
      : active
        ? `Header Profiles：已生效 ${status.appliedRuleCount} 条规则`
        : status.globallyEnabled
          ? "Header Profiles：没有可生效的规则，已关闭"
          : "Header Profiles：已暂停"
  ];
  if (status.warningCount > 0) details.push(`${status.warningCount} 个配置问题`);

  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  if (chrome.action.setBadgeTextColor) {
    await chrome.action.setBadgeTextColor({ color: "#ffffff" }).catch(() => {});
  }
  await chrome.action.setTitle({ title: details.join(" · ") });
}

async function writeStatus(status) {
  try {
    await chrome.storage.session.set({ [STATUS_KEY]: status });
  } catch (error) {
    console.warn("Unable to persist rule status", error);
  }
}

async function readTabScope() {
  try {
    const stored = await chrome.storage.session.get(TAB_SCOPE_KEY);
    const tabId = stored?.[TAB_SCOPE_KEY]?.tabId;
    if (Number.isFinite(tabId) && tabId > 0) return { status: "ok", tabId };
    return { status: "none", tabId: null };
  } catch (error) {
    // Fail closed: applying unscoped rules would silently touch every tab.
    return { status: "error", tabId: null, error: error?.message || String(error) };
  }
}

async function runApply(reason) {
  const startedAt = Date.now();
  let state;
  try {
    state = await ensureState();
  } catch (error) {
    const status = {
      at: startedAt,
      reason,
      ok: false,
      appliedRuleCount: 0,
      warningCount: 0,
      warnings: [],
      rejected: [],
      error: `无法读取配置：${error?.message || error}`
    };
    await writeStatus(status);
    await updateBadge(status);
    return status;
  }

  let warnings = [];
  let accepted = [];
  let rejected = [];
  let failure = null;
  let ruleset = "dynamic";

  try {
    const scope = await readTabScope();
    if (scope.status === "error") {
      failure = `无法读取标签页限制：${scope.error}`;
    } else {
      ruleset = scope.status === "ok" ? "session" : "dynamic";
      const compiled = compile(resolveTemplates(state), { tabIds: scope.status === "ok" ? [scope.tabId] : [] });
      warnings = compiled.warnings;
      const result = await applyResilient(compiled.rules, ruleset);
      accepted = result.accepted;
      rejected = result.rejected;
      failure = result.error;
    }
  } catch (error) {
    failure = error?.message || String(error);
  }

  const status = {
    at: startedAt,
    reason,
    ruleset,
    globallyEnabled: state.globallyEnabled,
    ok: !failure && rejected.length === 0,
    appliedRuleCount: accepted.length,
    warningCount: warnings.filter((entry) => entry.level !== "info").length,
    warnings,
    rejected: rejected.map(describeRejected),
    error: failure
  };

  lastStatus = status;
  await writeStatus(status);
  await updateBadge(status);
  if (!status.ok) console.warn("Header rule application reported problems", status);
  return status;
}

async function toggleGlobalState() {
  return changeState(async () => {
    const state = (await readState()) || normalizeState(DEFAULT_STATE);
    if (state.settings?.alwaysStayEnabled && state.globallyEnabled) {
      scheduleSyncPush(state);
      return { state, locked: true };
    }

    const next = {
      ...state,
      globallyEnabled: !state.globallyEnabled,
      revision: Math.max(Date.now(), (state.revision || 0) + 1)
    };
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
    return { state: next, locked: false };
  });
}

async function cycleProfile(direction = 1) {
  return changeState(async () => {
    const state = (await readState()) || normalizeState(DEFAULT_STATE);
    if (state.profiles.length < 2) {
      scheduleSyncPush(state);
      return { state, unchanged: true };
    }

    const index = state.profiles.findIndex((profile) => profile.id === state.activeProfileId);
    const nextIndex = ((index < 0 ? 0 : index) + direction + state.profiles.length) % state.profiles.length;
    const next = {
      ...state,
      activeProfileId: state.profiles[nextIndex].id,
      revision: Math.max(Date.now(), (state.revision || 0) + 1)
    };
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
    return { state: next, unchanged: false };
  });
}

async function saveConfiguration(value, baseRevision) {
  return changeState(async () => {
    const current = (await readState()) || normalizeState(DEFAULT_STATE);
    if (baseRevision !== current.revision) {
      scheduleSyncPush(current);
      return { state: current, conflict: true };
    }

    const next = normalizeState(value);
    if (!current.settings.syncEnabled && next.settings.syncEnabled) {
      const stored = await chrome.storage.sync.get(SYNC_KEY);
      const remote = stored[SYNC_KEY];
      // Compare content versions BEFORE minting a revision for the switch.
      if (remote?.state && Number.isFinite(remote.revision) && remote.revision > current.revision) {
        const pulled = await applyRemoteConfiguration(remote);
        return { state: pulled, reconciled: true };
      }
    }

    next.revision = Math.max(Date.now(), current.revision + 1);
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
    return { state: next };
  });
}

const SYNC_MAX_BYTES = 7500;
let lastSyncedPayload = "";

function syncFingerprint(state) {
  return JSON.stringify({ revision: state.revision || 0, state });
}

async function applyRemoteConfiguration(remote) {
  const next = normalizeState(remote.state);
  next.revision = Math.max(Math.floor(remote.revision), 0);
  next.settings.syncEnabled = true;
  // A local storage event follows this write; it must not echo the pull.
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  lastSyncedPayload = syncFingerprint(next);
  return next;
}

async function syncFromLocal() {
  return serializeStateOperation(async () => {
    const generation = stateGeneration;
    try {
      const state = await readState();
      if (generation !== stateGeneration || !state?.settings.syncEnabled) return;
      const stored = await chrome.storage.sync.get(SYNC_KEY);
      if (generation !== stateGeneration) return;
      const remote = stored[SYNC_KEY];
      if (remote?.state && Number.isFinite(remote.revision) && remote.revision > state.revision) {
        await applyRemoteConfiguration(remote);
      } else {
        await pushToSync(state, generation);
      }
    } catch (error) {
      console.warn("Unable to reconcile the configuration with sync storage", error);
    }
  });
}

async function pushToSync(state, generation) {
  if (generation !== stateGeneration || !state?.settings?.syncEnabled) return;

  const payload = { revision: state.revision || 0, at: Date.now(), state };
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).length + SYNC_KEY.length;
  const fingerprint = syncFingerprint(state);

  // Chrome allows 8 KB per sync item; stay below it and skip no-op writes.
  if (fingerprint === lastSyncedPayload) return;
  if (bytes > SYNC_MAX_BYTES) {
    console.warn(`配置过大（${bytes} 字节），已跳过跨设备同步（上限 ${SYNC_MAX_BYTES}）`);
    return;
  }

  try {
    await chrome.storage.sync.set({ [SYNC_KEY]: payload });
    lastSyncedPayload = fingerprint;
  } catch (error) {
    console.warn("Unable to push the configuration to sync storage", error);
  }
}

function scheduleSyncPush(state) {
  clearTimeout(syncTimer);
  syncTimer = null;
  if (!state?.settings?.syncEnabled) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncFromLocal();
  }, 1500);
}

async function pullFromSync() {
  return serializeStateOperation(async () => {
    const generation = stateGeneration;
    try {
      const local = await readState();
      if (generation !== stateGeneration || !local?.settings.syncEnabled) return;
      const stored = await chrome.storage.sync.get(SYNC_KEY);
      if (generation !== stateGeneration) return;
      const remote = stored[SYNC_KEY];
      if (!remote?.state || !Number.isFinite(remote.revision) || remote.revision < local.revision) {
        scheduleSyncPush(local);
        return;
      }
      if (remote.revision === local.revision) return;
      await applyRemoteConfiguration(remote);
    } catch (error) {
      console.warn("Unable to read the configuration from sync storage", error);
    }
  });
}

/** Debounced + serialised so rapid edits never interleave two rule updates. */
function scheduleApply(reason) {
  clearTimeout(applyTimer);
  applyTimer = setTimeout(() => {
    applyChain = applyChain
      .then(() => runApply(reason))
      .catch((error) => console.error("Unable to apply request header rules", error));
  }, APPLY_DEBOUNCE_MS);
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[STORAGE_KEY]) {
    invalidateSyncWork();
    scheduleApply("storage");
    const next = changes[STORAGE_KEY].newValue;
    scheduleSyncPush(next);
  }
  if (areaName === "session" && changes[TAB_SCOPE_KEY]) scheduleApply("tab-scope");
  if (areaName === "sync" && changes[SYNC_KEY]) {
    invalidateSyncWork();
    void pullFromSync();
  }
});

// Drop the tab restriction when its tab goes away.
chrome.tabs.onRemoved.addListener((tabId) => {
  readTabScope()
    .then(async (scope) => {
      if (scope.status !== "ok" || scope.tabId !== tabId) return;
      // Re-read so a scope written for another tab in the meantime survives.
      const stored = await chrome.storage.session.get(TAB_SCOPE_KEY);
      if (stored?.[TAB_SCOPE_KEY]?.tabId === tabId) {
        await chrome.storage.session.remove(TAB_SCOPE_KEY);
      }
    })
    .catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  ensureState()
    .then(() => scheduleApply("installed"))
    .catch((error) => console.error("Unable to initialise request header rules", error));
});

chrome.runtime.onStartup.addListener(() => {
  scheduleApply("startup");
  void pullFromSync();
});

let lastStatus = null;

async function flashLocked() {
  await chrome.action.setBadgeText({ text: "!" });
  await chrome.action.setTitle({ title: "已开启“始终保持启用”，无法暂停" });
  setTimeout(() => {
    if (lastStatus) void updateBadge(lastStatus);
  }, 1600);
}

chrome.commands.onCommand.addListener((command) => {
  if (command === "cycle-profile") void cycleProfile(1);
  if (command === "toggle-pause") {
    void toggleGlobalState().then((result) => {
      if (result?.locked) void flashLocked();
    });
  }
});

// Re-apply once per service worker boot so a previously failed apply recovers.
scheduleApply("boot");
void pullFromSync();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "GET_STATE") {
    ensureState()
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message?.type === "SAVE_STATE") {
    if (!Array.isArray(message.state?.profiles) || !Number.isSafeInteger(message.baseRevision)) {
      sendResponse({ ok: false, error: "配置格式或版本无效" });
      return true;
    }
    saveConfiguration(message.state, message.baseRevision)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message?.type === "TOGGLE_GLOBAL") {
    toggleGlobalState()
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message?.type === "CYCLE_PROFILE") {
    const direction = message.direction === -1 ? -1 : 1;
    cycleProfile(direction)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message?.type === "GET_APPLIED_RULES") {
    Promise.all([
      chrome.declarativeNetRequest.getDynamicRules(),
      chrome.declarativeNetRequest.getSessionRules()
    ])
      .then(([dynamicRules, sessionRules]) => sendResponse({ ok: true, rules: [...dynamicRules, ...sessionRules] }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message?.type === "GET_STATUS") {
    chrome.storage.session.get(STATUS_KEY)
      .then((stored) => sendResponse({ ok: true, status: stored[STATUS_KEY] || null }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message?.type === "OPEN_DASHBOARD") {
    chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html?view=full") })
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  return false;
});
