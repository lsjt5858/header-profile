const test = require("node:test");
const assert = require("node:assert/strict");

require("../rule-compiler.js");

const {
  DEFAULT_STATE,
  compile,
  compileRules,
  normalizeState,
  validateHeader,
  validateFilter
} = globalThis.HeaderRuleCompiler;

function stateClone() {
  return normalizeState(structuredClone(DEFAULT_STATE));
}

function activeProfile(state) {
  return state.profiles.find((profile) => profile.id === state.activeProfileId);
}

test("a fresh install starts paused and is scoped to bytehouse hosts", () => {
  const state = stateClone();

  assert.equal(state.globallyEnabled, false);
  assert.deepEqual(compileRules(state), []);

  assert.equal(activeProfile(state).filters.length, 1);
  assert.equal(activeProfile(state).filters[0].pattern, "||bytehouse");

  state.globallyEnabled = true;
  const { rules } = compile(state);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].condition.urlFilter, "||bytehouse");
  assert.deepEqual(rules[0].action.requestHeaders, [
    { header: "x-tt-env", operation: "set", value: "ppe_bytehouse" }
  ]);
});

test("a profile without filters compiles to one all-URL rule", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).filters = [];

  const [rule] = compileRules(state);
  assert.equal(rule.condition.urlFilter, undefined);
  assert.deepEqual(rule.condition.resourceTypes, [
    "main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object",
    "xmlhttprequest", "ping", "csp_report", "media", "websocket", "other"
  ]);
});

test("enabled URL filters compile as OR rules and invalid ones are skipped", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  const profile = activeProfile(state);
  profile.filters = [
    { id: "a", pattern: "||example.com", enabled: true },
    { id: "b", pattern: "|https://api.example.net/", enabled: true },
    { id: "c", pattern: "||disabled.test", enabled: false },
    { id: "d", pattern: "not a filter", enabled: true }
  ];

  const { rules, warnings } = compile(state);
  assert.deepEqual(rules.map((rule) => rule.condition.urlFilter), [
    "||example.com",
    "|https://api.example.net/"
  ]);
  assert.ok(warnings.some((entry) => entry.code === "invalid-filter" && entry.filterId === "d"));
});

test("disabled state and empty profiles produce no rules", () => {
  const paused = stateClone();
  assert.deepEqual(compileRules(paused), []);

  const empty = stateClone();
  empty.globallyEnabled = true;
  empty.activeProfileId = "profile-1";
  assert.deepEqual(compileRules(empty), []);
});

test("duplicate header names are case-insensitive, last-enabled wins and is reported", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).headers = [
    { id: "a", name: "X-Debug", value: "first", enabled: true },
    { id: "b", name: "x-debug", value: "second", enabled: true },
    { id: "c", name: "x-unused", value: "ignored", enabled: false }
  ];

  const { rules, warnings } = compile(state);
  assert.deepEqual(rules[0].action.requestHeaders, [
    { header: "x-debug", operation: "set", value: "second" }
  ]);

  const shadowed = warnings.find((entry) => entry.code === "shadowed");
  assert.ok(shadowed, "the shadowed row must be reported");
  assert.equal(shadowed.headerId, "a");
  assert.equal(shadowed.winnerHeaderId, "b");
});

test("always-on profiles compile together with the active profile", () => {
  const state = stateClone();
  state.globallyEnabled = true;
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
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).headers = [
    { id: "a", name: "accept-language", value: "zh-CN", enabled: true, operation: "append" },
    { id: "b", name: "x-custom", value: "safe fallback", enabled: true, operation: "append" }
  ];

  const { rules, warnings } = compile(state);
  assert.deepEqual(rules[0].action.requestHeaders, [
    { header: "accept-language", operation: "append", value: "zh-CN" },
    { header: "x-custom", operation: "set", value: "safe fallback" }
  ]);
  assert.ok(warnings.some((entry) => entry.code === "append-unsupported" && entry.headerId === "b"));
});

test("one broken row no longer takes the whole configuration down", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).headers = [
    { id: "bad-1", name: "bad header", value: "x", enabled: true },
    { id: "bad-2", name: "content-length", value: "0", enabled: true },
    { id: "bad-3", name: "x-newline", value: "a\nb", enabled: true },
    { id: "good", name: "x-tt-env", value: "qa_bytehouse", enabled: true }
  ];

  const { rules, warnings } = compile(state);
  assert.deepEqual(rules[0].action.requestHeaders, [
    { header: "x-tt-env", operation: "set", value: "qa_bytehouse" }
  ]);

  const codes = warnings.map((entry) => entry.code);
  assert.ok(codes.includes("invalid-name"));
  assert.ok(codes.includes("protected-header"));
  assert.ok(codes.includes("invalid-value"));
});

test("validation helpers explain what is wrong", () => {
  assert.equal(validateHeader({ name: "x-ok", value: "1" }).ok, true);
  assert.equal(validateHeader({ name: "", value: "" }).issues[0].code, "empty-name");
  assert.equal(validateHeader({ name: "x-bad name", value: "1" }).ok, false);
  assert.equal(validateHeader({ name: "x-tab", value: "a\tb" }).ok, true);
  assert.equal(validateHeader({ name: "x-crlf", value: "a\rb" }).ok, false);

  assert.equal(validateFilter("||example.com").ok, true);
  assert.equal(validateFilter("  ||example.com  ").pattern, "||example.com");
  assert.equal(validateFilter("example com").ok, false);
  assert.equal(validateFilter("*").issues[0].code, "match-all");
});

test("normalizeState repairs ids, caps arrays and keeps the revision", () => {
  const state = normalizeState({
    version: 1,
    revision: 42.9,
    globallyEnabled: true,
    activeProfileId: "missing",
    profiles: [
      {
        id: "dup",
        name: "A",
        headers: [
          { id: "same", name: "a", value: "1" },
          { id: "same", name: "b", value: "2" }
        ],
        filters: [{ id: "same-filter", pattern: "||a.test" }, { id: "same-filter", pattern: "||b.test" }]
      },
      { id: "dup", name: "B" }
    ]
  });

  assert.equal(state.version, 3);
  assert.equal(state.revision, 42);
  assert.equal(state.activeProfileId, "dup");
  assert.equal(state.settings.showComments, false);

  const headerIds = state.profiles[0].headers.map((header) => header.id);
  assert.equal(new Set(headerIds).size, 2, "duplicate header ids are replaced");
  const filterIds = state.profiles[0].filters.map((filter) => filter.id);
  assert.equal(new Set(filterIds).size, 2, "duplicate filter ids are replaced");
  assert.notEqual(state.profiles[0].id, state.profiles[1].id);
});

test("normalizeState falls back to the default state for garbage", () => {
  for (const garbage of [null, undefined, {}, { profiles: [] }, { profiles: "nope" }]) {
    const state = normalizeState(garbage);
    assert.equal(state.profiles.length, DEFAULT_STATE.profiles.length);
    assert.equal(state.version, 3);
  }
});

test("a single profile is enough and cannot be removed by normalization", () => {
  const state = normalizeState({ profiles: [{ name: "solo", headers: [] }] });
  assert.equal(state.profiles.length, 1);
  assert.equal(state.activeProfileId, state.profiles[0].id);
});
