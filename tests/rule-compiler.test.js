const test = require("node:test");
const assert = require("node:assert/strict");

require("../rule-compiler.js");

const {
  DEFAULT_STATE,
  compile,
  compileRules,
  normalizeState,
  validateHeader,
  validateFilter,
  matchesUrl,
  previewForUrl,
  parseImport,
  migrate,
  emptyScope,
  resolveValue,
  resolveTemplates,
  VALUE_TEMPLATES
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

  assert.equal(state.version, 6);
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
    assert.equal(state.version, 6);
  }
});

test("a single profile is enough and cannot be removed by normalization", () => {
  const state = normalizeState({ profiles: [{ name: "solo", headers: [] }] });
  assert.equal(state.profiles.length, 1);
  assert.equal(state.activeProfileId, state.profiles[0].id);
});

test("remove rows delete the header and ignore the value", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).headers = [
    { id: "a", name: "x-tt-env", value: "unused", enabled: true, operation: "remove" }
  ];

  const { rules } = compile(state);
  assert.deepEqual(rules[0].action.requestHeaders, [
    { header: "x-tt-env", operation: "remove" }
  ]);

  // A CR/LF value cannot leak into a remove rule.
  const withControl = stateClone();
  withControl.globallyEnabled = true;
  activeProfile(withControl).headers = [
    { id: "a", name: "x-tt-env", value: "a\nb", enabled: true, operation: "remove" }
  ];
  assert.equal(compile(withControl).rules.length, 1);
});

test("a later remove row wins over an earlier set row", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).headers = [
    { id: "a", name: "x-debug", value: "1", enabled: true },
    { id: "b", name: "x-debug", value: "", enabled: true, operation: "remove" }
  ];

  const { rules, warnings } = compile(state);
  assert.deepEqual(rules[0].action.requestHeaders, [{ header: "x-debug", operation: "remove" }]);
  assert.ok(warnings.some((entry) => entry.code === "shadowed"));
});

test("urlFilter matching follows Chrome's anchors closely enough for previews", () => {
  assert.equal(matchesUrl("https://example.com/x", "||example.com"), true);
  assert.equal(matchesUrl("https://www.example.com/x", "||example.com"), true);
  assert.equal(matchesUrl("https://notexample.com/x", "||example.com"), false);

  assert.equal(matchesUrl("https://api.example.com/v1", "|https://api.example.com/"), true);
  assert.equal(matchesUrl("http://api.example.com/v1", "|https://api.example.com/"), false);

  assert.equal(matchesUrl("https://example.com/a/b", "*/a/*"), true);
  assert.equal(matchesUrl("https://example.com", "||example.com^"), true);
  assert.equal(matchesUrl("https://example.com/path", "||example.com^"), true);
  assert.equal(matchesUrl("https://example.com.evil.test/", "||example.com^"), false);
});

test("previewForUrl reports the headers that would be sent, highest priority first", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  state.profiles[0].alwaysOn = true;
  state.profiles[0].headers = [
    { id: "always", name: "x-shared", value: "from-always-on", enabled: true },
    { id: "only-always", name: "x-always", value: "1", enabled: true }
  ];
  state.profiles[0].filters = [];
  activeProfile(state).headers = [
    { id: "active", name: "x-shared", value: "from-active", enabled: true },
    { id: "gone", name: "x-remove-me", value: "", enabled: true, operation: "remove" }
  ];

  const preview = previewForUrl(state, "https://bytehouse.bytedance.net/console");
  const byName = Object.fromEntries(preview.headers.map((header) => [header.header, header.value || ""]));
  assert.equal(byName["x-shared"], "from-active");
  assert.equal(byName["x-always"], "1");
  assert.ok(preview.headers.some((header) => header.header === "x-remove-me" && header.operation === "remove"));
  assert.equal(preview.rules.length, 2);

  const paused = stateClone();
  assert.equal(previewForUrl(paused, "https://bytehouse.bytedance.net").rules.length, 0);
});

test("parseImport accepts our own export", () => {
  const result = parseImport(JSON.stringify(DEFAULT_STATE));
  assert.equal(result.source, "header-profiles");
  assert.equal(result.skippedFilters, 0);
  assert.equal(result.state.profiles.length, DEFAULT_STATE.profiles.length);
});

test("parseImport maps a ModHeader export and counts regex filters it cannot express", () => {
  const modheader = {
    version: 2,
    profiles: [{
      title: "MH profile",
      headers: [
        { name: "x-tt-env", value: "ppe_bytehouse", enabled: true },
        { name: "accept-language", value: "zh-CN", enabled: true, appendMode: true },
        { name: "x-off", value: "0", enabled: false }
      ],
      filters: [{ urlRegex: ".*bytehouse.*" }, { urlFilter: "||example.test" }]
    }]
  };

  const result = parseImport(JSON.stringify(modheader));
  assert.equal(result.source, "modheader");
  assert.equal(result.skippedFilters, 1);
  assert.equal(result.state.globallyEnabled, false, "imports start paused");
  assert.equal(result.state.profiles.length, 1);

  const profile = result.state.profiles[0];
  assert.equal(profile.name, "MH profile");
  assert.equal(profile.headers.length, 3);
  assert.equal(profile.headers[1].operation, "append");
  assert.deepEqual(profile.filters.map((filter) => filter.pattern), ["||example.test"]);
});

test("parseImport accepts curl commands", () => {
  const result = parseImport("curl 'https://bytehouse.bytedance.net/' -H 'x-tt-env: ppe_bytehouse' -H \"accept-language: zh-CN\"");
  assert.equal(result.source, "curl");
  assert.equal(result.state.globallyEnabled, false);
  assert.deepEqual(
    result.state.profiles[0].headers.map((header) => `${header.name}=${header.value}`),
    ["x-tt-env=ppe_bytehouse", "accept-language=zh-CN"]
  );
});

test("parseImport rejects empty and unknown input", () => {
  assert.throws(() => parseImport(""), /空|empty/i);
  assert.throws(() => parseImport("{\"hello\":1}"), /配置|profiles|JSON/i);
  assert.throws(() => parseImport("curl https://example.com"), /curl|header|命令/i);
});

test("auto-activating profiles apply only inside their URL filters", () => {
  const state = stateClone();
  state.globallyEnabled = true;

  const auto = state.profiles[0];
  auto.autoActivate = true;
  auto.headers = [{ id: "a", name: "x-env", value: "from-auto", enabled: true }];
  auto.filters = [{ id: "f", pattern: "||ppe.test", enabled: true }];

  const active = activeProfile(state);
  active.filters = [];
  active.headers = [{ id: "b", name: "x-base", value: "always", enabled: true }];

  const onPpe = previewForUrl(state, "https://ppe.test/work");
  assert.deepEqual(
    onPpe.headers.map((header) => `${header.header}=${header.value}`).sort(),
    ["x-base=always", "x-env=from-auto"]
  );

  const elsewhere = previewForUrl(state, "https://other.test/work");
  assert.deepEqual(elsewhere.headers.map((header) => `${header.header}=${header.value}`), ["x-base=always"]);
});

test("auto-activation without a URL filter is ignored with a warning", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  state.profiles[0].autoActivate = true;
  state.profiles[0].headers = [{ id: "a", name: "x-auto", value: "1", enabled: true }];
  state.profiles[0].filters = [];

  const { rules, warnings } = compile(state);
  assert.equal(rules.length, 1, "only the active profile compiles");
  assert.ok(warnings.some((entry) => entry.code === "auto-without-filters"));
  assert.equal(previewForUrl(state, "https://anything.test").headers.some((h) => h.header === "x-auto"), false);
});

test("the active profile outranks auto profiles, which outrank always-on profiles", () => {
  const state = stateClone();
  state.globallyEnabled = true;

  const alwaysOn = state.profiles[0];
  alwaysOn.alwaysOn = true;
  alwaysOn.headers = [{ id: "a", name: "x-shared", value: "always", enabled: true }];
  alwaysOn.filters = [];

  const auto = state.profiles[2];
  auto.autoActivate = true;
  auto.headers = [{ id: "b", name: "x-shared", value: "auto", enabled: true }];
  auto.filters = [{ id: "f", pattern: "||shared.test", enabled: true }];

  const active = activeProfile(state);
  active.headers = [{ id: "c", name: "x-shared", value: "active", enabled: true }];
  active.filters = [];

  const { rules } = compile(state);
  const priorities = rules.map((rule) => rule.priority);
  assert.ok(priorities[0] < priorities[1], "always-on has the lowest priority");
  assert.ok(priorities[1] < priorities[2], "the active profile has the highest priority");

  const preview = previewForUrl(state, "https://shared.test/");
  assert.equal(preview.headers.find((header) => header.header === "x-shared").value, "active");
});

test("migrate upgrades an old payload to the current state version", () => {
  const old = {
    version: 3,
    revision: 7,
    globallyEnabled: true,
    activeProfileId: "p1",
    settings: { showComments: true, alwaysStayEnabled: false, floatingTools: false },
    profiles: [{
      id: "p1",
      name: "Old",
      color: "#4b4e60",
      alwaysOn: false,
      headers: [{ id: "h", name: "x-a", value: "1", enabled: true }],
      filters: []
    }]
  };

  const migrated = migrate(structuredClone(old));
  assert.equal(migrated.version, 6);
  assert.equal(migrated.profiles[0].autoActivate, false);
  assert.equal(migrated.profiles[0].headers[0].value, "1");

  const normalized = normalizeState(structuredClone(old));
  assert.equal(normalized.version, 6);
  assert.equal(normalized.revision, 7);
  assert.equal(normalized.profiles[0].autoActivate, false);
});

test("alwaysOn wins over autoActivate when both are set", () => {
  const normalized = normalizeState({
    version: 6,
    globallyEnabled: true,
    profiles: [{ id: "p", name: "both", alwaysOn: true, autoActivate: true, headers: [], filters: [] }]
  });
  assert.equal(normalized.profiles[0].alwaysOn, true);
  assert.equal(normalized.profiles[0].autoActivate, false);
});

test("scope exclusions, methods and resource types reach the DNR condition", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).filters = [{ id: "f", pattern: "||example.test", enabled: true }];
  activeProfile(state).scope = {
    excludedDomains: ["analytics.example.test", "cdn.other.test"],
    methods: ["get", "post"],
    resourceTypes: ["xmlhttprequest", "main_frame"]
  };

  const { rules } = compile(state);
  const [rule] = rules;
  assert.deepEqual(rule.condition.excludedRequestDomains, ["analytics.example.test", "cdn.other.test"]);
  assert.deepEqual(rule.condition.requestMethods, ["get", "post"]);
  assert.deepEqual(rule.condition.resourceTypes, ["xmlhttprequest", "main_frame"]);
});

test("an empty scope falls back to every resource type and no filters", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).filters = [];
  activeProfile(state).scope = emptyScope();

  const { rules } = compile(state);
  const [rule] = rules;
  assert.equal(rule.condition.excludedRequestDomains, undefined);
  assert.equal(rule.condition.requestMethods, undefined);
  assert.equal(rule.condition.urlFilter, undefined);
  assert.ok(rule.condition.resourceTypes.length >= 10);
});

test("normalizeState drops invalid scope entries", () => {
  const state = normalizeState({
    version: 6,
    globallyEnabled: true,
    profiles: [{
      id: "p",
      name: "P",
      headers: [],
      filters: [],
      scope: {
        excludedDomains: ["good.test", "https://bad.test/path", "bad domain", "sub.good.test", "good.test"],
        methods: ["GET", "post", "TRACE"],
        resourceTypes: ["xmlhttprequest", "nope", "image"]
      }
    }]
  });

  assert.deepEqual(state.profiles[0].scope.excludedDomains, ["good.test", "sub.good.test"]);
  assert.deepEqual(state.profiles[0].scope.methods, ["get", "post"]);
  assert.deepEqual(state.profiles[0].scope.resourceTypes, ["xmlhttprequest", "image"]);
});

test("tab scope narrows every rule to the given tab ids", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  state.profiles[0].alwaysOn = true;
  state.profiles[0].headers = [{ id: "a", name: "x-a", value: "1", enabled: true }];
  activeProfile(state).headers = [{ id: "b", name: "x-b", value: "2", enabled: true }];

  const { rules } = compile(state, { tabIds: [42, 7] });
  assert.equal(rules.length, 2);
  for (const rule of rules) {
    assert.deepEqual(rule.condition.tabIds, [42, 7]);
  }

  const unscoped = compile(state);
  assert.equal(unscoped.rules[0].condition.tabIds, undefined);
});

test("previewForUrl honours tab scope", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).filters = [];

  const scoped = previewForUrl(state, "https://bytehouse.test/", { tabIds: [9] });
  assert.deepEqual(scoped.rules[0].condition.tabIds, [9]);
});

test("scope dedupes before applying the domain cap", () => {
  const repeated = Array.from({ length: 50 }, () => "same.test");
  const extra = Array.from({ length: 10 }, (_, index) => `host${index}.test`);
  const state = normalizeState({
    version: 6,
    globallyEnabled: true,
    profiles: [{
      id: "p",
      name: "P",
      headers: [],
      filters: [],
      scope: { excludedDomains: [...repeated, ...extra], methods: [], resourceTypes: [] }
    }]
  });

  const domains = state.profiles[0].scope.excludedDomains;
  assert.equal(domains.length, 11, "duplicates must not consume the 50-domain quota");
  assert.ok(domains.includes("host9.test"));
});

test("the URL preview respects excluded domains", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).filters = [{ id: "f", pattern: "||excluded.test", enabled: true }];
  activeProfile(state).headers = [{ id: "h", name: "x-env", value: "1", enabled: true }];
  activeProfile(state).scope = {
    excludedDomains: ["excluded.test"],
    methods: [],
    resourceTypes: []
  };

  const blocked = previewForUrl(state, "https://excluded.test/page");
  assert.equal(blocked.rules.length, 0);
  assert.equal(blocked.headers.length, 0);

  const subdomain = previewForUrl(state, "https://api.excluded.test/page");
  assert.equal(subdomain.headers.length, 0);

  const other = previewForUrl(state, "https://other.test/page");
  assert.equal(other.headers.length, 0, "urlFilter still gates other hosts");

  const matching = stateClone();
  matching.globallyEnabled = true;
  activeProfile(matching).filters = [{ id: "f", pattern: "||excluded.test", enabled: true }];
  activeProfile(matching).headers = [{ id: "h", name: "x-env", value: "1", enabled: true }];
  assert.equal(previewForUrl(matching, "https://excluded.test/page").headers.length, 1);
});

test("response headers compile into responseHeaders, not requestHeaders", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).headers = [
    { id: "req", name: "x-tt-env", value: "ppe", enabled: true, target: "request" },
    { id: "res", name: "x-response", value: "1", enabled: true, target: "response" }
  ];

  const { rules } = compile(state);
  assert.deepEqual(rules[0].action.requestHeaders, [{ header: "x-tt-env", operation: "set", value: "ppe" }]);
  assert.deepEqual(rules[0].action.responseHeaders, [{ header: "x-response", operation: "set", value: "1" }]);
});

test("append is downgraded for response headers", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  activeProfile(state).headers = [
    { id: "res", name: "content-language", value: "zh-CN", enabled: true, target: "response", operation: "append" }
  ];

  const { rules, warnings } = compile(state);
  assert.deepEqual(rules[0].action.responseHeaders, [
    { header: "content-language", operation: "set", value: "zh-CN" }
  ]);
  assert.ok(warnings.some((entry) => entry.code === "append-unsupported"));
});

test("value templates are resolved per apply", () => {
  assert.equal(resolveValue("plain", 1), "plain");
  assert.equal(resolveValue("{{timestamp}}", 1700000000000), "1700000000000");
  const localDate = new Date(1700000000000);
  const pad = (value) => String(value).padStart(2, "0");
  assert.equal(
    resolveValue("{{date}}", 1700000000000),
    `${localDate.getFullYear()}-${pad(localDate.getMonth() + 1)}-${pad(localDate.getDate())}`
  );
  assert.match(resolveValue("{{uuid}}", 1), /-/);
  assert.match(resolveValue("{{random}}", 1), /^[0-9]+$/);
  assert.equal(VALUE_TEMPLATES.length, 4);

  const state = stateClone();
  activeProfile(state).headers = [{
    id: "tpl",
    name: "x-trace",
    value: "{{date}}/{{timestamp}}",
    enabled: true
  }];

  const resolved = resolveTemplates(state, 1700000000000);
  const expectedDate = resolveValue("{{date}}", 1700000000000);
  assert.equal(
    resolved.profiles.find((profile) => profile.id === state.activeProfileId).headers[0].value,
    `${expectedDate}/1700000000000`
  );
  assert.equal(state.profiles.find((profile) => profile.id === state.activeProfileId).headers[0].value, "{{date}}/{{timestamp}}", "the source state must stay untouched");
});

test("cross-profile conflicts are reported with the winning profile", () => {
  const state = stateClone();
  state.globallyEnabled = true;
  state.profiles[0].alwaysOn = true;
  state.profiles[0].headers = [{ id: "a", name: "x-shared", value: "always", enabled: true }];
  state.profiles[0].filters = [];
  activeProfile(state).headers = [{ id: "b", name: "x-shared", value: "active", enabled: true }];
  activeProfile(state).filters = [];

  const { warnings } = compile(state);
  const conflict = warnings.find((entry) => entry.code === "cross-profile-conflict");
  assert.ok(conflict);
  assert.equal(conflict.profileId, state.profiles[0].id);
  assert.equal(conflict.headerId, "a");
  assert.equal(conflict.winnerProfileId, state.activeProfileId);
});

test("profile numbers are stable, unique and normalised", () => {
  const state = normalizeState({
    version: 6,
    globallyEnabled: true,
    profiles: [
      { id: "a", name: "A", headers: [], filters: [] },
      { id: "b", name: "B", headers: [], filters: [] },
      { id: "c", name: "C", number: 9, headers: [], filters: [] }
    ]
  });

  const numbers = state.profiles.map((profile) => profile.number);
  assert.equal(new Set(numbers).size, numbers.length, "numbers must be unique");
  assert.equal(state.profiles[2].number, 9, "an explicit non-conflicting number is preserved");
});

test("mask and sync settings survive normalisation", () => {
  const state = normalizeState({
    version: 6,
    globallyEnabled: false,
    settings: { maskValues: true, syncEnabled: true },
    profiles: [{ id: "p", name: "P", headers: [], filters: [] }]
  });
  assert.equal(state.settings.maskValues, true);
  assert.equal(state.settings.syncEnabled, true);
});
