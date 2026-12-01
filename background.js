importScripts("rule-compiler.js");

const STORAGE_KEY = "headerProfilesState";
const { DEFAULT_STATE, compileRules, normalizeState } = HeaderRuleCompiler;

async function updateBadge(state, isError = false) {
  const hasRules = compileRules(state).length > 0;
  const text = isError ? "!" : hasRules ? "ON" : "OFF";
  const color = isError ? "#d32f2f" : hasRules ? "#1ba24a" : "#686b74";

  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setTitle({
    title: isError ? "Header Profiles: rule error" : `Header Profiles: ${text}`
  });
}

async function applyState(state) {
  const oldRules = await chrome.declarativeNetRequest.getDynamicRules();
  const newRules = compileRules(state);

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: oldRules.map((rule) => rule.id),
    addRules: newRules
  });

  await updateBadge(state);
  return { appliedRuleCount: newRules.length };
}

async function readOrCreateState() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  if (stored[STORAGE_KEY]) return normalizeState(stored[STORAGE_KEY]);

  const initial = normalizeState(DEFAULT_STATE);
  await chrome.storage.local.set({ [STORAGE_KEY]: initial });
  return initial;
}

chrome.runtime.onInstalled.addListener(async () => {
  const state = await readOrCreateState();
  try {
    await applyState(state);
  } catch (error) {
    console.error("Unable to initialize request header rules", error);
    await updateBadge(state, true);
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await readOrCreateState();
  try {
    await applyState(state);
  } catch (error) {
    console.error("Unable to restore request header rules", error);
    await updateBadge(state, true);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "GET_STATE") {
    readOrCreateState()
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "SAVE_AND_APPLY") {
    chrome.storage.local.set({ [STORAGE_KEY]: message.state })
      .then(() => applyState(message.state))
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch(async (error) => {
        console.error("Unable to apply request header rules", error);
        await updateBadge(message.state, true);
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }

  if (message?.type === "GET_APPLIED_RULES") {
    chrome.declarativeNetRequest.getDynamicRules()
      .then((rules) => sendResponse({ ok: true, rules }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "TOGGLE_GLOBAL") {
    readOrCreateState()
      .then(async (state) => {
        if (state.settings?.alwaysStayEnabled && state.globallyEnabled) {
          return { state, locked: true, appliedRuleCount: compileRules(state).length };
        }
        state.globallyEnabled = !state.globallyEnabled;
        await chrome.storage.local.set({ [STORAGE_KEY]: state });
        const result = await applyState(state);
        return { state, ...result };
      })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "OPEN_DASHBOARD") {
    chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html?view=full") })
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return false;
});
