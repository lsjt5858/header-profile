const test = require("node:test");
const assert = require("node:assert/strict");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- fake chrome surface -------------------------------------------------
const storage = {};
const session = {};
let dynamicRules = [];
let sessionRules = [];
const appliedSnapshots = [];
const badge = {};
const messageHandlers = [];

const changeListeners = [];

function emitChanges(changes) {
  for (const listener of changeListeners) listener(changes, "local");
}

function emitSessionChanges(changes) {
  for (const listener of changeListeners) listener(changes, "session");
}

function readKey(store, key) {
  if (typeof key === "string") return { [key]: store[key] };
  if (Array.isArray(key)) return Object.fromEntries(key.map((entry) => [entry, store[entry]]));
  return { ...store };
}

global.importScripts = () => require("../rule-compiler.js");

global.chrome = {
  runtime: {
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    onMessage: { addListener(handler) { messageHandlers.push(handler); } }
  },
  declarativeNetRequest: {
    async getDynamicRules() {
      return dynamicRules;
    },
    async updateDynamicRules({ addRules }) {
      dynamicRules = validateAndCopy(addRules, "dynamic");
    },
    async getSessionRules() {
      return sessionRules;
    },
    async updateSessionRules({ addRules }) {
      sessionRules = validateAndCopy(addRules, "session");
    }
  },
  action: {
    async setBadgeText({ text }) { badge.text = text; },
    async setBadgeBackgroundColor({ color }) { badge.color = color; },
    async setBadgeTextColor({ color }) { badge.textColor = color; },
    async setTitle({ title }) { badge.title = title; }
  },
  tabs: {
    async create() {},
    onRemoved: { addListener() {} }
  },
  commands: {
    onCommand: { addListener() {} }
  },
  storage: {
    local: {
      async get(key) { return readKey(storage, key); },
      async set(values) {
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
          changes[key] = { oldValue: storage[key], newValue: value };
        }
        Object.assign(storage, values);
        emitChanges(changes);
      }
    },
    session: {
      async get(key) { return readKey(session, key); },
      async set(values) { Object.assign(session, values); }
    },
    sync: {
      async get(key) { return {}; },
      async set() {}
    },
    onChanged: {
      addListener(listener) { changeListeners.push(listener); }
    }
  }
};

// Seed a configuration where one row is valid and one row is rejected by
// "Chrome", before the service worker boots.
require("../rule-compiler.js");
const { normalizeState } = globalThis.HeaderRuleCompiler;
storage.headerProfilesState = normalizeState({
  version: 3,
  revision: 1,
  globallyEnabled: true,
  activeProfileId: "p1",
  settings: { showComments: false, alwaysStayEnabled: false, floatingTools: false },
  profiles: [
    {
      id: "p1",
      name: "P1",
      color: "#4b4e60",
      alwaysOn: false,
      headers: [
        { id: "good", name: "x-tt-env", value: "ppe_bytehouse", enabled: true },
        { id: "bad", name: "x-poison", value: "boom", enabled: true }
      ],
      filters: [{ id: "f1", pattern: "||bytehouse", enabled: true }]
    }
  ]
});

// A rejected rule is the point of this test; the status assertions below are
// stronger than the console warning the service worker emits.
console.warn = () => {};

function validateAndCopy(addRules, ruleset) {
  const poison = addRules.find((rule) =>
    (rule.action?.requestHeaders || []).some((header) => header.header === "x-poison")
  );
  if (poison) throw new Error("Rule with id 0 specifies a request header Chrome cannot modify");
  const badResponse = addRules.find((rule) =>
    (rule.action?.responseHeaders || []).some((header) => header.header === "x-bad-response")
  );
  if (badResponse) throw new Error("Response header x-bad-response cannot be modified");
  if (ruleset === "dynamic") {
    // Chrome rejects tabIds on dynamic rules; mirror that so the test cannot
    // pass with the invalid shape again.
    const scoped = addRules.find((rule) => Array.isArray(rule.condition?.tabIds));
    if (scoped) throw new Error("Rule condition specifies tabIds, which is only supported for session-scoped rules");
  }
  appliedSnapshots.push(addRules.length);
  return addRules.slice();
}

require("../background.js");

test("a rejected rule is removed on its own and reported", async () => {
  await sleep(500);

  assert.equal(dynamicRules.length, 1, "the valid rule must survive");
  assert.deepEqual(dynamicRules[0].action.requestHeaders, [
    { header: "x-tt-env", operation: "set", value: "ppe_bytehouse" }
  ]);
  assert.ok(appliedSnapshots.length >= 1, "rules must be applied through the fallback path");

  const status = session.headerProfilesStatus;
  assert.equal(status.ok, false);
  assert.equal(status.appliedRuleCount, 1);
  assert.equal(status.rejected.length, 1);
  assert.deepEqual(status.rejected[0].headers, ["请求 x-poison: boom"]);
  assert.match(status.rejected[0].error, /cannot modify/);

  assert.equal(badge.text, "!");
  assert.equal(badge.color, "#d32f2f");
  assert.match(badge.title, /rejected|Header Profiles/i);
});

test("the status keeps compiler warnings for the dashboard", async () => {
  const status = session.headerProfilesStatus;
  assert.ok(Array.isArray(status.warnings));
  assert.equal(typeof status.warningCount, "number");
  assert.equal(typeof status.at, "number");
});

test("TOGGLE_GLOBAL pauses, persists and respects alwaysStayEnabled", async () => {
  assert.equal(messageHandlers.length, 1, "the service worker must register one message handler");
  const handler = messageHandlers[0];

  const toggle = () =>
    new Promise((resolve) => {
      const handled = handler({ type: "TOGGLE_GLOBAL" }, {}, resolve);
      assert.equal(handled, true, "async messages must keep the channel open");
    });

  await toggle();
  await sleep(400);
  assert.equal(storage.headerProfilesState.globallyEnabled, false);
  assert.deepEqual(dynamicRules, [], "pausing must clear the dynamic rules");

  await toggle();
  await sleep(400);
  assert.equal(storage.headerProfilesState.globallyEnabled, true);
  assert.equal(dynamicRules.length, 1);

  // With "always stay enabled" on, pausing must be refused.
  storage.headerProfilesState = {
    ...storage.headerProfilesState,
    globallyEnabled: true,
    settings: { ...storage.headerProfilesState.settings, alwaysStayEnabled: true }
  };
  const locked = await toggle();
  assert.equal(locked.locked, true);
  assert.equal(locked.state.globallyEnabled, true);
});

test("unknown messages are ignored instead of throwing", () => {
  const handler = messageHandlers[0];
  assert.equal(handler({ type: "NOPE" }, {}, () => {}), false);
});

test("tab scope is applied to every rule and cleared again", async () => {
  session.headerProfilesTabScope = { tabId: 7 };
  emitSessionChanges({ headerProfilesTabScope: { newValue: { tabId: 7 } } });
  await sleep(400);

  assert.equal(dynamicRules.length, 0, "dynamic rules must be cleared when a tab scope is active");
  assert.ok(sessionRules.length > 0, "tab-scoped rules must be published as session rules");
  for (const rule of sessionRules) {
    assert.deepEqual(rule.condition.tabIds, [7]);
  }

  delete session.headerProfilesTabScope;
  emitSessionChanges({ headerProfilesTabScope: { newValue: undefined } });
  await sleep(400);

  assert.equal(sessionRules.length, 0, "session rules must be cleared when the tab scope is removed");
  for (const rule of dynamicRules) {
    assert.equal(rule.condition.tabIds, undefined);
  }
});

test("template values are resolved before rules are published", async () => {
  storage.headerProfilesState = normalizeState({
    version: 6,
    revision: Date.now(),
    globallyEnabled: true,
    activeProfileId: "tpl",
    settings: { alwaysStayEnabled: false, showComments: false, floatingTools: false, maskValues: false, syncEnabled: false },
    profiles: [{
      id: "tpl",
      number: 1,
      name: "Tpl",
      headers: [{ id: "h", name: "x-trace", value: "{{timestamp}}", enabled: true }],
      filters: []
    }]
  });
  emitChanges({ headerProfilesState: { newValue: storage.headerProfilesState } });
  await sleep(450);

  const value = dynamicRules[0].action.requestHeaders[0].value;
  assert.match(String(value), /^\d{10,}$/, "the template must be replaced with a real timestamp");
});

test("CYCLE_PROFILE rotates the active profile", async () => {
  storage.headerProfilesState = normalizeState({
    version: 6,
    revision: Date.now(),
    globallyEnabled: true,
    activeProfileId: "p1",
    settings: { alwaysStayEnabled: false, showComments: false, floatingTools: false, maskValues: false, syncEnabled: false },
    profiles: [
      { id: "p1", number: 1, name: "P1", headers: [{ id: "a", name: "x-a", value: "1", enabled: true }], filters: [] },
      { id: "p2", number: 2, name: "P2", headers: [{ id: "b", name: "x-b", value: "2", enabled: true }], filters: [] }
    ]
  });
  emitChanges({ headerProfilesState: { newValue: storage.headerProfilesState } });
  await sleep(400);

  const handler = messageHandlers[0];
  const result = await new Promise((resolve) => handler({ type: "CYCLE_PROFILE" }, {}, resolve));
  assert.equal(result.ok, true);
  assert.equal(result.state.activeProfileId, "p2");
  await sleep(400);
  assert.equal(dynamicRules[0].action.requestHeaders[0].header, "x-b");
});

test("enabling sync pushes the configuration to sync storage", async () => {
  let pushed = null;
  chrome.storage.sync.set = async (values) => {
    pushed = values;
  };

  storage.headerProfilesState = normalizeState({
    version: 6,
    revision: Date.now(),
    globallyEnabled: false,
    activeProfileId: "s1",
    settings: { alwaysStayEnabled: false, showComments: false, floatingTools: false, maskValues: false, syncEnabled: true },
    profiles: [{ id: "s1", number: 1, name: "S1", headers: [], filters: [] }]
  });
  emitChanges({ headerProfilesState: { newValue: storage.headerProfilesState } });
  await sleep(1900);

  assert.ok(pushed?.headerProfilesSync, "the worker must write to chrome.storage.sync");
  assert.equal(pushed.headerProfilesSync.state.profiles[0].name, "S1");
});

test("a rejected response header does not take the request headers down", async () => {
  storage.headerProfilesState = normalizeState({
    version: 6,
    revision: Date.now(),
    globallyEnabled: true,
    activeProfileId: "mix",
    settings: { alwaysStayEnabled: false, showComments: false, floatingTools: false, maskValues: false, syncEnabled: false },
    profiles: [{
      id: "mix",
      number: 1,
      name: "Mix",
      headers: [
        { id: "r1", name: "x-good-1", value: "a", enabled: true },
        { id: "r2", name: "x-good-2", value: "b", enabled: true },
        { id: "bad", name: "x-bad-response", value: "c", enabled: true, target: "response" }
      ],
      filters: []
    }]
  });
  emitChanges({ headerProfilesState: { newValue: storage.headerProfilesState } });
  await sleep(700);

  const names = dynamicRules.flatMap((rule) => [
    ...(rule.action.requestHeaders || []).map((header) => header.header),
    ...(rule.action.responseHeaders || []).map((header) => header.header)
  ]);

  assert.ok(names.includes("x-good-1"));
  assert.ok(names.includes("x-good-2"));
  assert.equal(names.includes("x-bad-response"), false);
  assert.ok(session.headerProfilesStatus.rejected.length >= 1);
});

test("unchecking all rows clears the rules and switches the toolbar badge off", async () => {
  const state = normalizeState({
    globallyEnabled: true, activeProfileId: "all-off",
    profiles: [{
      id: "all-off",
      headers: [
        { id: "ppe", name: "x-tt-env", value: "ppe", enabled: false },
        { id: "qa", name: "x-tt-env", value: "qa", enabled: false }
      ], filters: []
    }]
  });
  await chrome.storage.local.set({ headerProfilesState: state });
  await sleep(400);

  assert.deepEqual(dynamicRules, []);
  assert.deepEqual(sessionRules, []);
  assert.equal(session.headerProfilesStatus.appliedRuleCount, 0);
  assert.equal(badge.text, "OFF");
  assert.equal(badge.color, "#686b74");
  assert.match(badge.title, /未勾选|没有.*规则|关闭/);

  state.profiles[0].headers[0].enabled = true;
  state.revision += 1;
  await chrome.storage.local.set({ headerProfilesState: state });
  await sleep(400);
  assert.equal(badge.text, "ON");
  assert.equal(dynamicRules[0].action.requestHeaders[0].value, "ppe");
});
