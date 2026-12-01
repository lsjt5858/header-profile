importScripts("rule-compiler.js");

const STORAGE_KEY = "headerProfilesState";
const STATUS_KEY = "headerProfilesStatus";
const APPLY_DEBOUNCE_MS = 120;
const { DEFAULT_STATE, compile, normalizeState } = HeaderRuleCompiler;

let applyTimer = null;
let applyChain = Promise.resolve();

async function readState() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return stored[STORAGE_KEY] ? normalizeState(stored[STORAGE_KEY]) : null;
}

async function ensureState() {
  const existing = await readState();
  if (existing) return existing;

  const initial = normalizeState(DEFAULT_STATE);
  await chrome.storage.local.set({ [STORAGE_KEY]: initial });
  return initial;
}

async function replaceRules(rules) {
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  // Renumber on the way out so split rules always keep unique ids.
  const prepared = rules.map((rule, index) => ({ ...rule, id: 1000 + index }));
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.map((rule) => rule.id),
    addRules: prepared
  });
}

/**
 * Applies rules as a batch. If Chrome rejects the batch (one bad header is
 * enough) it bisects the list, keeps every rule that does work and reports the
 * ones that do not, instead of leaving the previous rule set in force.
 */
async function applyResilient(rules) {
  const accepted = [];
  const rejected = [];
  const MAX_ATTEMPTS = 64;
  let attempts = 0;

  const attempt = async (batch) => {
    attempts += 1;
    if (attempts > MAX_ATTEMPTS) {
      for (const rule of batch) rejected.push({ rule, error: "gave up after too many retries" });
      return;
    }

    try {
      await replaceRules(accepted.concat(batch));
      accepted.push(...batch);
    } catch (error) {
      if (batch.length <= 1) {
        const rule = batch[0];
        const headers = rule?.action?.requestHeaders || [];
        // Chrome rejects a whole rule, so a single unsupported header inside a
        // grouped rule used to hide every other header of the same profile.
        // Split the rule into one rule per header and retry.
        if (headers.length > 1) {
          const split = headers.map((header) => ({
            ...rule,
            action: { ...rule.action, requestHeaders: [header] }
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
    await replaceRules(accepted);
  } catch (error) {
    return { accepted: [], rejected, error: error?.message || String(error) };
  }

  return { accepted, rejected, error: null };
}

function describeRejected(entry) {
  const headers = entry.rule?.action?.requestHeaders || [];
  return {
    ruleId: entry.rule?.id ?? null,
    urlFilter: entry.rule?.condition?.urlFilter || "<all urls>",
    headers: headers.map((header) => `${header.header}: ${header.value}`),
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
      ? `Header Profiles: ${status.error || `${status.rejected.length} rule(s) rejected by Chrome`}`
      : active
        ? `Header Profiles: ${status.appliedRuleCount} active rule(s)`
        : "Header Profiles: paused"
  ];
  if (status.warningCount > 0) details.push(`${status.warningCount} configuration issue(s)`);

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
      error: `Unable to read configuration: ${error?.message || error}`
    };
    await writeStatus(status);
    await updateBadge(status);
    return status;
  }

  let warnings = [];
  let accepted = [];
  let rejected = [];
  let failure = null;

  try {
    const compiled = compile(state);
    warnings = compiled.warnings;
    const result = await applyResilient(compiled.rules);
    accepted = result.accepted;
    rejected = result.rejected;
    failure = result.error;
  } catch (error) {
    failure = error?.message || String(error);
  }

  const status = {
    at: startedAt,
    reason,
    ok: !failure && rejected.length === 0,
    appliedRuleCount: accepted.length,
    warningCount: warnings.filter((entry) => entry.level !== "info").length,
    warnings,
    rejected: rejected.map(describeRejected),
    error: failure
  };

  await writeStatus(status);
  await updateBadge(status);
  if (!status.ok) console.warn("Header rule application reported problems", status);
  return status;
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
  if (areaName === "local" && changes[STORAGE_KEY]) scheduleApply("storage");
});

chrome.runtime.onInstalled.addListener(() => {
  ensureState()
    .then(() => scheduleApply("installed"))
    .catch((error) => console.error("Unable to initialise request header rules", error));
});

chrome.runtime.onStartup.addListener(() => scheduleApply("startup"));

// Re-apply once per service worker boot so a previously failed apply recovers.
scheduleApply("boot");

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "TOGGLE_GLOBAL") {
    readState()
      .then(async (state) => {
        const current = state || normalizeState(DEFAULT_STATE);
        if (current.settings?.alwaysStayEnabled && current.globallyEnabled) {
          return { ok: true, state: current, locked: true, appliedRuleCount: compile(current).rules.length };
        }

        const next = {
          ...current,
          globallyEnabled: !current.globallyEnabled,
          revision: Math.max(Date.now(), (current.revision || 0) + 1)
        };
        await chrome.storage.local.set({ [STORAGE_KEY]: next });
        return { ok: true, state: next, locked: false, appliedRuleCount: compile(next).rules.length };
      })
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message?.type === "GET_APPLIED_RULES") {
    chrome.declarativeNetRequest.getDynamicRules()
      .then((rules) => sendResponse({ ok: true, rules }))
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
