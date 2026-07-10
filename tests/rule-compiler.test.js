const test = require("node:test");
const assert = require("node:assert/strict");

require("../rule-compiler.js");

const { DEFAULT_STATE, compileRules } = globalThis.HeaderRuleCompiler;

test("the default profile produces one all-URL header rule", () => {
  const rules = compileRules(structuredClone(DEFAULT_STATE));

  assert.equal(rules.length, 1);
  assert.equal(rules[0].action.type, "modifyHeaders");
  assert.deepEqual(rules[0].action.requestHeaders, [
    { header: "x-tt-env", operation: "set", value: "ppe_bytehouse" }
  ]);
  assert.equal(rules[0].condition.urlFilter, undefined);
});

test("enabled URL filters compile as OR rules", () => {
  const state = structuredClone(DEFAULT_STATE);
  const activeProfile = state.profiles.find((profile) => profile.id === state.activeProfileId);
  activeProfile.filters = [
    { id: "a", pattern: "||example.com", enabled: true },
    { id: "b", pattern: "|https://api.example.net/", enabled: true },
    { id: "c", pattern: "||disabled.test", enabled: false }
  ];

  const rules = compileRules(state);
  assert.equal(rules.length, 2);
  assert.deepEqual(rules.map((rule) => rule.condition.urlFilter), [
    "||example.com",
    "|https://api.example.net/"
  ]);
});

test("disabled state and empty profiles produce no rules", () => {
  const paused = structuredClone(DEFAULT_STATE);
  paused.globallyEnabled = false;
  assert.deepEqual(compileRules(paused), []);

  const empty = structuredClone(DEFAULT_STATE);
  empty.activeProfileId = "profile-1";
  assert.deepEqual(compileRules(empty), []);
});

test("duplicate header names are case-insensitive and last-enabled wins", () => {
  const state = structuredClone(DEFAULT_STATE);
  const activeProfile = state.profiles.find((profile) => profile.id === state.activeProfileId);
  activeProfile.headers = [
    { id: "a", name: "X-Debug", value: "first", enabled: true },
    { id: "b", name: "x-debug", value: "second", enabled: true },
    { id: "c", name: "x-unused", value: "ignored", enabled: false }
  ];

  const [rule] = compileRules(state);
  assert.deepEqual(rule.action.requestHeaders, [
    { header: "x-debug", operation: "set", value: "second" }
  ]);
});

test("always-on profiles compile together with the active profile", () => {
  const state = structuredClone(DEFAULT_STATE);
  state.profiles[0].alwaysOn = true;
  state.profiles[0].headers = [
    { id: "always", name: "x-always", value: "on", enabled: true }
  ];

  const rules = compileRules(state);
  assert.equal(rules.length, 2);
  assert.equal(rules[0].action.requestHeaders[0].header, "x-always");
  assert.equal(rules[1].action.requestHeaders[0].header, "x-tt-env");
  assert.ok(rules[1].priority > rules[0].priority);
});

test("append is used only for Chrome-supported request headers", () => {
  const state = structuredClone(DEFAULT_STATE);
  const activeProfile = state.profiles.find((profile) => profile.id === state.activeProfileId);
  activeProfile.headers = [
    { id: "a", name: "accept-language", value: "zh-CN", enabled: true, operation: "append" },
    { id: "b", name: "x-custom", value: "safe fallback", enabled: true, operation: "append" }
  ];

  const [rule] = compileRules(state);
  assert.deepEqual(rule.action.requestHeaders, [
    { header: "accept-language", operation: "append", value: "zh-CN" },
    { header: "x-custom", operation: "set", value: "safe fallback" }
  ]);
});
