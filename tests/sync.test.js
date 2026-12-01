const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

require("../rule-compiler.js");
const compiler = globalThis.HeaderRuleCompiler;
const workerSource = fs.readFileSync(require.resolve("../background.js"), "utf8");
const dashboardSource = fs.readFileSync(require.resolve("../dashboard.js"), "utf8");
const persistenceSource = dashboardSource.slice(
  dashboardSource.indexOf("async function persistState("),
  dashboardSource.indexOf("/** One undo entry")
);
const storageListenerSource = dashboardSource.slice(
  dashboardSource.indexOf("function adoptRemoteState("),
  dashboardSource.indexOf("/**\n * Compiles the current state")
);
const flush = () => new Promise((resolve) => setImmediate(resolve));

function configuration(revision, name, syncEnabled = true) {
  return compiler.normalizeState({
    revision,
    globallyEnabled: true,
    activeProfileId: "p",
    settings: { syncEnabled },
    profiles: [{
      id: "p", name,
      headers: [{ id: "h", name: "x-test", value: name, enabled: true }],
      filters: []
    }]
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function worker(initial) {
  const local = { headerProfilesState: structuredClone(initial) };
  const sync = {};
  const writes = [];
  const listeners = [];
  const handlers = [];
  const timers = new Map();
  let timerId = 0;
  const event = { addListener() {} };
  const emit = (changes, area) => listeners.forEach((listener) => listener(changes, area));
  const chrome = {
    runtime: {
      id: "test",
      onInstalled: event, onStartup: event,
      onMessage: { addListener(handler) { handlers.push(handler); } }
    },
    commands: { onCommand: event },
    tabs: { onRemoved: event },
    action: {
      async setBadgeText() {}, async setBadgeBackgroundColor() {},
      async setTitle() {}
    },
    declarativeNetRequest: {
      async getDynamicRules() { return []; }, async getSessionRules() { return []; },
      async updateDynamicRules() {}, async updateSessionRules() {}
    },
    storage: {
      local: {
        async get(key) { return { [key]: structuredClone(local[key]) }; },
        async set(values) {
          const changes = {};
          for (const [key, value] of Object.entries(values)) {
            changes[key] = { oldValue: structuredClone(local[key]), newValue: structuredClone(value) };
            local[key] = structuredClone(value);
          }
          emit(changes, "local");
        }
      },
      sync: {
        async get(key) { return { [key]: structuredClone(sync[key]) }; },
        async set(values) {
          writes.push(structuredClone(values));
          Object.assign(sync, structuredClone(values));
          emit(Object.fromEntries(Object.entries(values).map(([key, value]) => [
            key, { newValue: value }
          ])), "sync");
        }
      },
      session: { async get() { return {}; }, async set() {} },
      onChanged: { addListener(listener) { listeners.push(listener); } }
    }
  };
  const context = vm.createContext({
    chrome, HeaderRuleCompiler: compiler, importScripts() {},
    console, structuredClone, TextEncoder,
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  });
  vm.runInContext(workerSource, context);
  await flush();

  const message = (value) => new Promise((resolve, reject) => {
    if (handlers[0](structuredClone(value), {}, resolve) !== true) {
      reject(new Error(`Unhandled message: ${value.type}`));
    }
  });
  return {
    local, sync, writes, chrome, context, message, emit,
    async tick(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms === ms && timers.has(id)) {
          timers.delete(id);
          timer.fn();
        }
      }
      await flush();
    }
  };
}

function dashboard(instance) {
  const context = vm.createContext({
    state: structuredClone(instance.local.headerProfilesState),
    chrome: {
      ...instance.chrome,
      runtime: { ...instance.chrome.runtime, sendMessage: instance.message }
    },
    clone: structuredClone, Date, isExtensionPage: () => true,
    compile: compiler.compile,
    normalizeState: compiler.normalizeState,
    showToast() {},
    rememberFocus: () => null, restoreFocus() {}, renderAll() {}
  });
  vm.runInContext('const STORAGE_KEY = "headerProfilesState";', context);
  vm.runInContext(persistenceSource, context);
  vm.runInContext(storageListenerSource, context);
  return context;
}

test("enabling sync through the dashboard preserves newer cloud content", async () => {
  const instance = await worker(configuration(100, "old-local", false));
  instance.sync.headerProfilesSync = { revision: 200, state: configuration(200, "new-cloud") };
  const ui = dashboard(instance);
  ui.state.settings.syncEnabled = true;
  await ui.persistState();
  await instance.tick(1500);

  assert.equal(instance.sync.headerProfilesSync.state.profiles[0].name, "new-cloud");
  assert.equal(instance.local.headerProfilesState.profiles[0].name, "new-cloud");
  assert.equal(instance.local.headerProfilesState.revision, 200, "pulling must preserve the content revision");
  assert.equal(instance.writes.length, 0, "a pull must not echo the same cloud payload");
});

test("enabling sync without a cloud configuration uploads the local content", async () => {
  const instance = await worker(configuration(100, "local", false));
  const ui = dashboard(instance);
  ui.state.settings.syncEnabled = true;
  await ui.persistState();
  await instance.tick(1500);

  assert.equal(instance.sync.headerProfilesSync.state.profiles[0].name, "local");
  assert.equal(instance.writes.length, 1);
});

test("disabling sync cancels a scheduled upload", async () => {
  const instance = await worker(configuration(100, "local"));
  await instance.chrome.storage.local.set({ headerProfilesState: configuration(101, "edited") });
  await instance.chrome.storage.local.set({ headerProfilesState: configuration(102, "edited", false) });
  await instance.tick(1500);

  assert.equal(instance.writes.length, 0);
  assert.equal(instance.local.headerProfilesState.settings.syncEnabled, false);
});

test("a pause requested during a delayed pull is not overwritten", async () => {
  const instance = await worker(configuration(100, "local"));
  instance.sync.headerProfilesSync = { revision: 200, state: configuration(200, "cloud") };
  const started = deferred();
  const release = deferred();
  const get = instance.chrome.storage.local.get;
  let delayOnce = true;
  instance.chrome.storage.local.get = async (key) => {
    const snapshot = await get(key);
    if (key === "headerProfilesState" && delayOnce) {
      delayOnce = false;
      started.resolve();
      await release.promise;
    }
    return snapshot;
  };
  const pull = instance.context.pullFromSync();
  await started.promise;
  const ui = dashboard(instance);
  ui.state.globallyEnabled = false;
  const pause = ui.persistState();
  release.resolve();
  await Promise.all([pull, pause]);

  assert.equal(instance.local.headerProfilesState.globallyEnabled, false);
  assert.equal(instance.local.headerProfilesState.profiles[0].name, "local");
  assert.ok(instance.local.headerProfilesState.revision > 200);
});

test("disabling sync during an asynchronous cloud read cancels that upload", async () => {
  const instance = await worker(configuration(100, "local"));
  const started = deferred();
  const release = deferred();
  instance.chrome.storage.sync.get = async () => {
    started.resolve();
    await release.promise;
    return {};
  };
  const upload = instance.context.syncFromLocal(instance.local.headerProfilesState);
  await started.promise;
  const ui = dashboard(instance);
  ui.state.settings.syncEnabled = false;
  const disable = ui.persistState();
  release.resolve();
  await Promise.all([upload, disable]);

  assert.equal(instance.writes.length, 0);
  assert.equal(instance.local.headerProfilesState.settings.syncEnabled, false);
});

test("stale dashboard saves cannot overwrite a newer configuration", async () => {
  const instance = await worker(configuration(100, "initial", false));
  const first = dashboard(instance);
  const stale = dashboard(instance);
  first.state.profiles[0].name = "newer-edit";
  await first.persistState();
  stale.state.profiles[0].name = "stale-edit";
  await stale.persistState();

  assert.equal(instance.local.headerProfilesState.profiles[0].name, "newer-edit");
  assert.equal(stale.state.profiles[0].name, "newer-edit");
});

test("own storage notifications do not replace edits queued during a save", async () => {
  const instance = await worker(configuration(100, "initial", false));
  const ui = dashboard(instance);
  ui.watchStorage();
  const started = deferred();
  const release = deferred();
  const set = instance.chrome.storage.local.set;
  let delayOnce = true;
  instance.chrome.storage.local.set = async (values) => {
    if (delayOnce) {
      delayOnce = false;
      started.resolve();
      await release.promise;
    }
    await set(values);
  };
  ui.state.profiles[0].headers[0].value = "first";
  const first = ui.saveNow();
  await started.promise;
  ui.state.profiles[0].headers[0].value = "second";
  const second = ui.saveNow();
  release.resolve();
  await Promise.all([first, second]);

  assert.equal(instance.local.headerProfilesState.profiles[0].headers[0].value, "second");
  assert.equal(ui.state.profiles[0].headers[0].value, "second");
});

test("disabled devices do not read cloud state", async () => {
  const instance = await worker(configuration(100, "local", false));
  let reads = 0;
  instance.chrome.storage.sync.get = async () => {
    reads += 1;
    return {};
  };
  await instance.context.pullFromSync();
  await instance.context.syncFromLocal();
  assert.equal(reads, 0);
});

test("rejecting a stale save does not cancel the latest local upload", async () => {
  const instance = await worker(configuration(100, "initial"));
  const current = dashboard(instance);
  const stale = dashboard(instance);
  current.state.profiles[0].name = "latest-local";
  await current.persistState();
  stale.state.profiles[0].name = "stale";
  await stale.persistState();
  await instance.tick(1500);

  assert.equal(instance.sync.headerProfilesSync?.state.profiles[0].name, "latest-local");
});

test("an older cloud notification does not cancel the latest local upload", async () => {
  const instance = await worker(configuration(100, "initial"));
  await instance.chrome.storage.local.set({ headerProfilesState: configuration(300, "latest-local") });
  const remote = { revision: 200, state: configuration(200, "older-cloud") };
  instance.sync.headerProfilesSync = remote;
  instance.emit({ headerProfilesSync: { newValue: remote } }, "sync");
  await flush();
  await instance.tick(1500);

  assert.equal(instance.sync.headerProfilesSync.state.profiles[0].name, "latest-local");
});
