(function exposeHeaderRuleCompiler(root) {
  "use strict";

  // Single source of truth for the extension state shape, validation and
  // declarativeNetRequest compilation. Loaded by the service worker
  // (importScripts), by dashboard.html and by the unit tests.

  const STATE_VERSION = 6;

  const RESOURCE_TYPES = [
    "main_frame",
    "sub_frame",
    "stylesheet",
    "script",
    "image",
    "font",
    "object",
    "xmlhttprequest",
    "ping",
    "csp_report",
    "media",
    "websocket",
    "other"
  ];

  const REQUEST_METHODS = ["get", "post", "put", "patch", "delete", "head", "options", "connect"];

  // A curated subset offered by the scope dialog; the compiler accepts any
  // resource type Chrome knows about.
  const SCOPE_RESOURCE_TYPES = [
    "main_frame", "sub_frame", "xmlhttprequest", "script", "stylesheet",
    "image", "font", "media", "websocket", "other"
  ];

  const APPENDABLE_REQUEST_HEADERS = new Set([
    "accept", "accept-encoding", "accept-language", "access-control-request-headers",
    "cache-control", "connection", "content-language", "cookie", "forwarded",
    "if-match", "if-none-match", "keep-alive", "range", "te", "trailer",
    "transfer-encoding", "upgrade", "user-agent", "via", "want-digest", "x-forwarded-for"
  ]);

  // RFC 7230 token characters.
  const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

  // Chrome's declarativeNetRequest refuses these; a rule containing one is
  // rejected as a whole, so they are blocked before compilation.
  const PROTECTED_REQUEST_HEADERS = new Set(["content-length"]);

  // Legal to set, but almost always a mistake: surfaced as a warning instead
  // of silently changing behaviour.
  const RISKY_REQUEST_HEADERS = new Set(["host", "connection", "transfer-encoding"]);

  const LIMITS = {
    profiles: 20,
    headers: 200,
    filters: 100,
    // Chrome allows 5000 dynamic rules; keep a wide margin for other features.
    rules: 900,
    nameLength: 256,
    valueLength: 8192,
    commentLength: 500,
    profileNameLength: 48,
    filterLength: 2000,
    excludedDomains: 50
  };

  const PROFILE_COLORS = ["#c86400", "#4b4e60", "#62dc00", "#086fd3", "#a340bb", "#008f82", "#d13c3c"];

  // Fresh installs start paused: nothing is injected into any site until the
  // user explicitly enables the extension. The demo profile is also scoped to
  // ByteHouse hosts instead of <all_urls>.
  const DEFAULT_STATE = {
    version: STATE_VERSION,
    revision: 0,
    activeProfileId: "profile-2",
    globallyEnabled: false,
    settings: {
      showComments: false,
      alwaysStayEnabled: false,
      floatingTools: false,
      maskValues: false,
      syncEnabled: false
    },
    profiles: [
      {
        id: "profile-1",
        number: 1,
        name: "Profile 1",
        color: "#c86400",
        alwaysOn: false,
        autoActivate: false,
        scope: emptyScope(),
        headers: [],
        filters: []
      },
      {
        id: "profile-2",
        number: 2,
        name: "Profile 2",
        color: "#4b4e60",
        alwaysOn: false,
        autoActivate: false,
        scope: emptyScope(),
        headers: [
          {
            id: "header-1",
            name: "x-tt-env",
            value: "ppe_bytehouse",
            enabled: true,
            operation: "set",
            target: "request",
            comment: "",
            showComment: false
          },
          {
            id: "header-2",
            name: "x-tt-env",
            value: "qa_bytehouse",
            enabled: false,
            operation: "set",
            target: "request",
            comment: "",
            showComment: false
          }
        ],
        filters: [
          { id: "filter-1", pattern: "||bytehouse", enabled: true }
        ]
      },
      {
        id: "profile-3",
        number: 3,
        name: "Profile 3",
        color: "#62dc00",
        alwaysOn: false,
        autoActivate: false,
        scope: emptyScope(),
        headers: [],
        filters: []
      }
    ]
  };

  function deepFreeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
  }

  deepFreeze(DEFAULT_STATE);

  function uid(prefix) {
    if (root.crypto?.randomUUID) return `${prefix}-${root.crypto.randomUUID()}`;
    return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function canAppendHeader(name) {
    return APPENDABLE_REQUEST_HEADERS.has(String(name || "").trim().toLowerCase());
  }

  function emptyProfile(index) {
    return {
      id: uid("profile"),
      number: index + 1,
      name: `Profile ${index + 1}`,
      color: PROFILE_COLORS[index % PROFILE_COLORS.length],
      alwaysOn: false,
      headers: [],
      filters: []
    };
  }

  function emptyScope() {
    return { excludedDomains: [], methods: [], resourceTypes: [] };
  }

  function isValidDomain(domain) {
    const value = String(domain ?? "").trim().toLowerCase();
    if (!value || value.length > 253) return false;
    if (value.includes("..")) return false;
    return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(value);
  }

  function normalizeScope(value) {
    const domains = (Array.isArray(value?.excludedDomains) ? value.excludedDomains : [])
      .map((domain) => String(domain ?? "").trim().toLowerCase())
      .filter((domain) => isValidDomain(domain));

    const methods = (Array.isArray(value?.methods) ? value.methods : [])
      .map((method) => String(method ?? "").toLowerCase())
      .filter((method) => REQUEST_METHODS.includes(method));

    const resourceTypes = (Array.isArray(value?.resourceTypes) ? value.resourceTypes : [])
      .map((type) => String(type ?? ""))
      .filter((type) => RESOURCE_TYPES.includes(type));

    return {
      // De-duplicate before applying the cap, otherwise repeated lines eat the
      // quota and valid domains silently disappear.
      excludedDomains: [...new Set(domains)].slice(0, LIMITS.excludedDomains),
      methods: [...new Set(methods)],
      resourceTypes: [...new Set(resourceTypes)]
    };
  }

  function normalizeHeader(header, seenIds) {
    let id = String(header?.id || "").trim() || uid("header");
    if (seenIds.has(id)) id = uid("header");
    seenIds.add(id);

    return {
      id,
      name: String(header?.name ?? "").slice(0, LIMITS.nameLength),
      value: String(header?.value ?? "").slice(0, LIMITS.valueLength),
      enabled: header?.enabled !== false,
      operation: header?.operation === "remove" ? "remove" : header?.operation === "append" ? "append" : "set",
      target: header?.target === "response" ? "response" : "request",
      comment: String(header?.comment ?? "").slice(0, LIMITS.commentLength),
      showComment: header?.showComment === true
    };
  }

  function normalizeFilter(filter, seenIds) {
    let id = String(filter?.id || "").trim() || uid("filter");
    if (seenIds.has(id)) id = uid("filter");
    seenIds.add(id);

    return {
      id,
      pattern: String(filter?.pattern ?? "").slice(0, LIMITS.filterLength),
      enabled: filter?.enabled !== false
    };
  }

  /**
   * Explicit upgrade path for stored payloads. v1/v2 already share the current
   * profile/header shape, so those steps are no-ops kept for traceability;
   * v3 -> v4 introduces `autoActivate`.
   */
  const MIGRATIONS = {
    1: (state) => state,
    2: (state) => state,
    3: (state) => ({
      ...state,
      profiles: (Array.isArray(state?.profiles) ? state.profiles : []).map((profile) => ({
        autoActivate: false,
        ...profile
      }))
    }),
    4: (state) => ({
      ...state,
      profiles: (Array.isArray(state?.profiles) ? state.profiles : []).map((profile) => ({
        scope: emptyScope(),
        ...profile
      }))
    }),
    // v6 adds profile.number, header.target and the mask/sync settings; the
    // normaliser fills every default, so this is an explicit marker only.
    5: (state) => state
  };

  function migrate(value) {
    if (!value || typeof value !== "object" || !Array.isArray(value.profiles)) return value;

    let state = value;
    const declared = Number.isFinite(state.version) ? Math.floor(state.version) : 1;
    const start = Math.min(Math.max(declared, 1), STATE_VERSION);

    for (let version = start; version < STATE_VERSION; version += 1) {
      const migration = MIGRATIONS[version];
      state = { ...(migration ? migration(state) : state), version: version + 1 };
    }

    return state;
  }

  /**
   * Turns anything that claims to be stored state (older versions, a hand
   * edited import, a partially corrupted object) into the current shape.
   * Missing ids are generated, duplicate ids are replaced, arrays are capped.
   */
  function normalizeState(value) {
    const migrated = migrate(value);
    const source = migrated && Array.isArray(migrated.profiles) && migrated.profiles.length ? migrated : DEFAULT_STATE;

    const seenProfileIds = new Set();
    const profiles = source.profiles.slice(0, LIMITS.profiles).map((profile, index) => {
      let id = String(profile?.id || "").trim() || uid("profile");
      if (seenProfileIds.has(id)) id = uid("profile");
      seenProfileIds.add(id);

      const headerIds = new Set();
      const filterIds = new Set();
      const headers = (Array.isArray(profile?.headers) ? profile.headers : [])
        .slice(0, LIMITS.headers)
        .map((header) => normalizeHeader(header, headerIds));
      const filters = (Array.isArray(profile?.filters) ? profile.filters : [])
        .slice(0, LIMITS.filters)
        .map((filter) => normalizeFilter(filter, filterIds));

      return {
        id,
        number: Number.isFinite(profile?.number) && profile.number > 0 ? Math.floor(profile.number) : index + 1,
        name: String(profile?.name || `Profile ${index + 1}`).slice(0, LIMITS.profileNameLength),
        color: String(profile?.color || PROFILE_COLORS[index % PROFILE_COLORS.length]),
        alwaysOn: profile?.alwaysOn === true,
        autoActivate: profile?.autoActivate === true && profile?.alwaysOn !== true,
        scope: normalizeScope(profile?.scope),
        headers,
        filters
      };
    });

    if (profiles.length === 0) profiles.push(emptyProfile(0));

    // Profile numbers are stable identities shown in the rail; repair duplicates.
    const usedNumbers = new Set();
    let nextNumber = Math.max(0, ...profiles.map((profile) => profile.number)) + 1;
    for (const profile of profiles) {
      if (usedNumbers.has(profile.number)) profile.number = nextNumber++;
      usedNumbers.add(profile.number);
    }

    const activeProfileId = profiles.some((profile) => profile.id === migrated?.activeProfileId)
      ? migrated.activeProfileId
      : profiles[0].id;

    return {
      version: STATE_VERSION,
      revision: Number.isFinite(migrated?.revision) ? Math.max(0, Math.floor(migrated.revision)) : 0,
      activeProfileId,
      globallyEnabled: migrated?.globallyEnabled === true,
      settings: {
        showComments: migrated?.settings?.showComments === true,
        alwaysStayEnabled: migrated?.settings?.alwaysStayEnabled === true,
        floatingTools: migrated?.settings?.floatingTools === true,
        maskValues: migrated?.settings?.maskValues === true,
        syncEnabled: migrated?.settings?.syncEnabled === true
      },
      profiles
    };
  }

  function issue(code, level, message, extra) {
    return { code, level, message, ...extra };
  }

  /** Validates a single header row without touching the rule output. */
  function validateHeader(header) {
    const issues = [];
    const name = String(header?.name ?? "").trim();
    const value = String(header?.value ?? "");

    if (!name) {
      issues.push(issue("empty-name", "info", "这一行还没有请求头名称。"));
      return { ok: false, issues, name, value };
    }

    if (name.length > LIMITS.nameLength || !HEADER_NAME_PATTERN.test(name)) {
      issues.push(issue("invalid-name", "error", `"${name}" 不是合法的 HTTP 请求头名称。`));
    }
    if (PROTECTED_REQUEST_HEADERS.has(name.toLowerCase())) {
      issues.push(issue("protected-header", "error", `Chrome 不允许修改 "${name}"，此行已跳过。`));
    }
    const removing = header?.operation === "remove";
    if (!removing && RISKY_REQUEST_HEADERS.has(name.toLowerCase())) {
      issues.push(issue("risky-header", "warning", `覆盖 "${name}" 通常会导致请求异常，请再确认这一行。`));
    }
    if (removing) {
      return { ok: issues.length === 0, issues, name, value };
    }
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) {
      issues.push(issue("invalid-value", "error", "值里包含 Chrome 会拒绝的控制字符（例如换行）。"));
    } else if (value.length > LIMITS.valueLength) {
      issues.push(issue("long-value", "warning", `值超过 ${LIMITS.valueLength} 个字符，可能被截断。`));
    }

    return { ok: !issues.some((entry) => entry.level === "error"), issues, name, value };
  }

  /** Validates a declarativeNetRequest urlFilter. */
  function validateFilter(pattern) {
    const value = String(pattern ?? "").trim();
    const issues = [];

    if (!value) {
      issues.push(issue("empty-filter", "info", "URL 过滤为空，已忽略。"));
      return { ok: false, issues, pattern: value };
    }
    if (/\s/.test(value)) {
      issues.push(issue("invalid-filter", "error", `"${value}" 含空格，Chrome 的 URL 过滤不允许。`));
    }
    if (/[^\x20-\x7e]/.test(value)) {
      issues.push(issue("invalid-filter", "error", `"${value}" 含非 ASCII 字符，Chrome 的 URL 过滤不允许。`));
    }
    if (value.includes("\\")) {
      issues.push(issue("invalid-filter", "error", "URL 过滤不支持反斜杠转义。"));
    }
    if (value.length > LIMITS.filterLength) {
      issues.push(issue("invalid-filter", "error", `URL 过滤长度超过 ${LIMITS.filterLength} 个字符。`));
    }
    if (value === "*" || value === "||*") {
      issues.push(issue("match-all", "warning", "该过滤会匹配所有 URL，建议缩小范围。"));
    }

    return { ok: !issues.some((entry) => entry.level === "error"), issues, pattern: value };
  }

  /**
   * Collapses the enabled rows of one profile into the requestHeaders payload.
   * Later rows win for the same header name (Chrome can only set one value),
   * and every shadowed row is reported so the UI can explain it.
   */
  function profileHeaderOperations(profile) {
    const warnings = [];
    const byKey = new Map();

    for (const header of profile.headers || []) {
      const check = validateHeader(header);
      for (const entry of check.issues) {
        warnings.push(issue(entry.code, entry.level, entry.message, {
          profileId: profile.id,
          headerId: header.id
        }));
      }

      if (header.enabled === false || !check.ok) continue;

      const target = header.target === "response" ? "response" : "request";
      const key = `${target}:${check.name.toLowerCase()}`;
      const previous = byKey.get(key);
      if (previous) {
        const winner = header.operation === "remove"
          ? `删除了 "${check.name}"`
          : `把 "${check.name}" 设为 "${check.value}"`;
        warnings.push(issue(
          "shadowed",
          "warning",
          `后面的同名行${winner}，因此 "${previous.header.value}" 不会生效。`,
          { profileId: profile.id, headerId: previous.source.id, winnerHeaderId: header.id }
        ));
      }

      const appendable = target === "request" && header.operation === "append" && canAppendHeader(check.name);
      if (header.operation === "append" && !appendable) {
        warnings.push(issue(
          "append-unsupported",
          "warning",
          target === "response"
            ? `响应头不支持追加，因此 "${check.name}" 会按覆盖处理。`
            : `Chrome 只对少量请求头支持追加，因此 "${check.name}" 会按覆盖处理。`,
          { profileId: profile.id, headerId: header.id }
        ));
      }

      byKey.set(key, {
        header: check,
        source: header,
        target,
        operation: header.operation === "remove" ? "remove" : appendable ? "append" : "set"
      });
    }

    const requestHeaders = [];
    const responseHeaders = [];

    for (const { header, target, operation } of byKey.values()) {
      const entry = operation === "remove"
        ? { header: header.name, operation }
        : { header: header.name, operation, value: header.value };
      if (target === "response") responseHeaders.push(entry);
      else requestHeaders.push(entry);
    }

    return { requestHeaders, responseHeaders, warnings };
  }

  /**
   * Warns when two applied profiles fight over the same header name. The later
   * entry in `ordered` has the higher priority and wins.
   */
  function patternsOverlap(left, right) {
    // A profile without filters applies everywhere, so it always overlaps.
    if (left.length === 0 || right.length === 0) return true;
    return left.some((pattern) => right.includes(pattern));
  }

  function crossProfileWarnings(ordered) {
    const warnings = [];
    const winners = new Map();

    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      const entry = ordered[index];
      const lists = [["request", entry.requestHeaders], ["response", entry.responseHeaders]];

      for (const [target, list] of lists) {
        for (const header of list) {
          const key = `${target}:${header.header.toLowerCase()}`;
          const winner = winners.get(key);
          if (!winner) {
            winners.set(key, { profile: entry.profile, header, patterns: entry.patterns });
            continue;
          }

          // Two append rows coexist in DNR; only set/remove shadow each other.
          if (header.operation === "append" && winner.header.operation === "append") continue;
          // Non-overlapping URL filters never fight over the same request.
          if (!patternsOverlap(entry.patterns, winner.patterns)) continue;

          const sourceRow = (entry.profile.headers || []).find((row) => (
            row.enabled !== false
            && row.name.trim().toLowerCase() === header.header.toLowerCase()
            && (row.target === "response" ? "response" : "request") === target
          ));

          warnings.push(issue(
            "cross-profile-conflict",
            "warning",
            `"${header.header}" 同时出现在“${entry.profile.name}”和“${winner.profile.name}”中；在两者都匹配的请求上，“${entry.profile.name}”这条会被覆盖。`,
            {
              profileId: entry.profile.id,
              headerId: sourceRow?.id,
              winnerProfileId: winner.profile.id
            }
          ));
        }
      }
    }

    return warnings;
  }


  function profileFilters(profile) {
    const warnings = [];
    const patterns = [];
    const seen = new Set();

    for (const filter of profile.filters || []) {
      if (!filter || filter.enabled === false) continue;

      const check = validateFilter(filter.pattern);
      for (const entry of check.issues) {
        warnings.push(issue(entry.code, entry.level, entry.message, {
          profileId: profile.id,
          filterId: filter.id
        }));
      }
      if (!check.ok) continue;

      if (seen.has(check.pattern)) {
        warnings.push(issue("duplicate-filter", "warning", `重复的 URL 过滤 "${check.pattern}" 已忽略。`, {
          profileId: profile.id,
          filterId: filter.id
        }));
        continue;
      }

      seen.add(check.pattern);
      patterns.push(check.pattern);
    }

    return { patterns, warnings };
  }

  /**
   * Compiles state into DNR rules plus a flat list of issues. Never throws on
   * user input: invalid rows and filters are skipped and reported instead of
   * poisoning the whole rule set.
   */
  function buildCondition(pattern, scope, tabIds) {
    const resolvedScope = scope || emptyScope();
    const condition = {
      resourceTypes: resolvedScope.resourceTypes.length ? [...resolvedScope.resourceTypes] : RESOURCE_TYPES
    };
    if (pattern) condition.urlFilter = pattern;
    if (resolvedScope.excludedDomains.length) condition.excludedRequestDomains = [...resolvedScope.excludedDomains];
    if (resolvedScope.methods.length) condition.requestMethods = [...resolvedScope.methods];
    if (tabIds.length) condition.tabIds = [...tabIds];
    return condition;
  }

  function compile(state, options = {}) {
    const warnings = [];
    const rules = [];
    const profileIds = new Set();
    const tabIds = Array.isArray(options?.tabIds)
      ? options.tabIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)
      : [];

    if (!state || !Array.isArray(state.profiles) || state.profiles.length === 0) {
      return { rules, warnings, profileIds: [] };
    }

    const activeProfile = state.profiles.find((profile) => profile.id === state.activeProfileId) || state.profiles[0];
    if (!activeProfile) return { rules, warnings, profileIds: [] };

    // Validate every profile exactly once so each issue is reported once.
    const prepared = state.profiles.map((profile) => {
      const headers = profileHeaderOperations(profile);
      const filters = profileFilters(profile);
      warnings.push(...headers.warnings, ...filters.warnings);
      return {
        profile,
        requestHeaders: headers.requestHeaders,
        responseHeaders: headers.responseHeaders,
        patterns: filters.patterns
      };
    });

    const byId = new Map(prepared.map((entry) => [entry.profile.id, entry]));

    for (const entry of prepared) {
      if (entry.profile.alwaysOn && entry.patterns.length === 0) {
        warnings.push(issue(
          "global-scope",
          "info",
          `"${entry.profile.name}" 始终生效且没有 URL 过滤，会作用于所有请求。`,
          { profileId: entry.profile.id }
        ));
      }
    }

    const autoEntries = prepared
      .filter((entry) => entry.profile.autoActivate && !entry.profile.alwaysOn && entry.profile.id !== activeProfile.id)
      .filter((entry) => {
        const usable = entry.patterns.length > 0;
        if (!usable) {
          warnings.push(issue(
            "auto-without-filters",
            "warning",
            `"${entry.profile.name}" 开启了自动生效但没有有效的 URL 过滤，已忽略。`,
            { profileId: entry.profile.id }
          ));
        }
        return usable;
      });

    const alwaysOnEntries = prepared.filter(
      (entry) => entry.profile.alwaysOn && entry.profile.id !== activeProfile.id
    );

    // Priority order: the active profile wins, then auto profiles (list order),
    // then always-on profiles.
    const ordered = [...alwaysOnEntries, ...autoEntries, byId.get(activeProfile.id)].filter(Boolean);

    warnings.push(...crossProfileWarnings(ordered));

    const enabled = state.globallyEnabled === true;
    let ruleId = 1000;

    ordered.forEach((entry, profileIndex) => {
      const hasHeaders = entry.requestHeaders.length > 0 || entry.responseHeaders.length > 0;
      if (!enabled || !hasHeaders) return;

      const conditions = entry.patterns.length ? entry.patterns : [null];
      for (const pattern of conditions) {
        if (rules.length >= LIMITS.rules) {
          warnings.push(issue("rule-limit", "error", `规则数量达到上限（${LIMITS.rules}），部分过滤组合未下发。`));
          break;
        }
        const action = { type: "modifyHeaders" };
        if (entry.requestHeaders.length > 0) action.requestHeaders = entry.requestHeaders;
        if (entry.responseHeaders.length > 0) action.responseHeaders = entry.responseHeaders;

        rules.push({
          id: ruleId++,
          priority: 100 + profileIndex,
          action,
          condition: buildCondition(pattern, entry.profile.scope, tabIds)
        });
        profileIds.add(entry.profile.id);
      }
    });

    return { rules, warnings, profileIds: [...profileIds] };
  }

  function getRuleActivity(state) {
    // Preserve the user's pause preference; empty/invalid rows simply mean
    // there is nothing to run, even when the global switch allows rules.
    const configured = compile({ ...state, globallyEnabled: true });
    const hasRules = configured.rules.length > 0;
    const enabled = state?.globallyEnabled === true && hasRules;
    return {
      hasRules,
      enabled,
      ruleCount: enabled ? configured.rules.length : 0,
      profileIds: enabled ? configured.profileIds : []
    };
  }


  function compileRules(state) {
    return compile(state).rules;
  }

  const filterCache = new Map();

  /**
   * Translates a declarativeNetRequest urlFilter into a RegExp good enough for
   * a local preview. Chrome remains the source of truth; this only powers the
   * "test my headers" panel so users can see what should match.
   */
  function urlFilterToRegExp(pattern) {
    const source = String(pattern ?? "").trim();
    if (filterCache.has(source)) return filterCache.get(source);

    let body = source;
    let prefix = "";
    let suffix = "";

    if (body.startsWith("||")) {
      prefix = "^(?:[a-z][a-z0-9+.-]*:)?//(?:[^/?#]*\\.)?";
      body = body.slice(2);
    } else if (body.startsWith("|")) {
      prefix = "^";
      body = body.slice(1);
    }
    if (body.endsWith("|")) {
      suffix = "$";
      body = body.slice(0, -1);
    }

    let escaped = "";
    for (const char of body) {
      if (char === "*") escaped += ".*";
      else if (char === "^") escaped += "(?:[^a-zA-Z0-9_\\-.%]|$)";
      else escaped += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    const regexp = new RegExp(prefix + escaped + suffix, "i");
    if (filterCache.size > 200) filterCache.clear();
    filterCache.set(source, regexp);
    return regexp;
  }

  function matchesUrl(url, pattern) {
    if (!url) return false;
    try {
      return urlFilterToRegExp(pattern).test(String(url));
    } catch (error) {
      return false;
    }
  }

  /**
   * Answers "if I open this URL, which headers are sent?". Higher priority
   * rules win per header name, matching Chrome's precedence.
   */
  function hostFromUrl(url) {
    try {
      return new URL(String(url)).hostname.toLowerCase();
    } catch (error) {
      const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(String(url));
      return match ? match[1].toLowerCase() : "";
    }
  }

  function isExcludedHost(host, excludedDomains) {
    if (!host || !excludedDomains?.length) return false;
    return excludedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
  }

  function previewForUrl(state, url, options = {}) {
    const { rules, warnings } = compile(state, options);
    const host = hostFromUrl(url);
    const matched = rules.filter((rule) => {
      if (rule.condition.urlFilter && !matchesUrl(url, rule.condition.urlFilter)) return false;
      if (isExcludedHost(host, rule.condition.excludedRequestDomains)) return false;
      return true;
    });
    matched.sort((left, right) => right.priority - left.priority || left.id - right.id);

    const headers = [];
    const seen = new Set();
    for (const rule of matched) {
      const lists = [
        ["request", rule.action.requestHeaders || []],
        ["response", rule.action.responseHeaders || []]
      ];
      for (const [target, list] of lists) {
        for (const header of list) {
          const key = `${target}:${header.header.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          headers.push({ ...header, target, ruleId: rule.id, priority: rule.priority });
        }
      }
    }

    return {
      url: String(url || ""),
      host,
      globallyEnabled: state?.globallyEnabled === true,
      totalRules: rules.length,
      hasMethodScope: rules.some((rule) => (rule.condition.requestMethods || []).length > 0),
      rules: matched,
      headers,
      warnings
    };
  }

  function headerFromModHeader(header) {
    const operation = header?.appendMode === true || header?.operation === "append"
      ? "append"
      : header?.operation === "remove"
        ? "remove"
        : "set";
    return {
      name: String(header?.name ?? ""),
      value: String(header?.value ?? ""),
      enabled: header?.enabled !== false,
      operation,
      comment: String(header?.comment ?? "")
    };
  }

  function parseCurl(command) {
    const headers = [];
    const pattern = /(?:-H|--header)\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+))/g;
    let match;
    while ((match = pattern.exec(command))) {
      const raw = match[1] ?? match[2] ?? match[3] ?? "";
      const separator = raw.indexOf(":");
      if (separator <= 0) continue;
      const name = raw.slice(0, separator).trim();
      if (!name) continue;
      headers.push({ name, value: raw.slice(separator + 1).trim(), enabled: true, operation: "set" });
    }

    if (headers.length === 0) throw new Error("这条 curl 命令里没有 -H/--header");

    return {
      version: STATE_VERSION,
      revision: 0,
      globallyEnabled: false,
      activeProfileId: "imported-curl",
      settings: {},
      profiles: [{
        id: "imported-curl",
        name: "从 curl 导入",
        color: PROFILE_COLORS[0],
        alwaysOn: false,
        headers,
        filters: []
      }]
    };
  }

  /**
   * Accepts this extension's export, a ModHeader export or a curl command.
   * Imports always start paused so nothing is injected until the user enables
   * the extension.
   */
  function parseImport(raw) {
    const text = String(raw ?? "").trim();
    if (!text) throw new Error("文件是空的");
    if (/^curl(\s|$)/i.test(text)) {
      const state = normalizeState(parseCurl(text));
      state.globallyEnabled = false;
      return { state, source: "curl", skippedFilters: 0 };
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new Error("既不是合法 JSON，也不是 curl 命令");
    }

    const profiles = Array.isArray(json) ? json : Array.isArray(json?.profiles) ? json.profiles : null;
    if (!profiles || profiles.length === 0) throw new Error("文件里没有找到任何配置");

    const looksLikeOurs = Boolean(json?.settings)
      || typeof json?.activeProfileId === "string"
      || profiles.some((profile) => (profile?.filters || []).some((filter) => typeof filter?.pattern === "string"));

    if (looksLikeOurs) {
      return {
        state: normalizeState(json),
        source: "header-profiles",
        skippedFilters: 0,
        redacted: json?.redacted === true
      };
    }

    let skippedFilters = 0;
    const mapped = {
      version: STATE_VERSION,
      revision: 0,
      globallyEnabled: false,
      activeProfileId: "",
      settings: {},
      profiles: profiles.slice(0, LIMITS.profiles).map((profile, index) => {
        const filters = [];
        for (const filter of profile?.filters || []) {
          if (typeof filter?.pattern === "string") {
            filters.push({ pattern: filter.pattern, enabled: filter.enabled !== false });
          } else if (typeof filter?.urlFilter === "string") {
            filters.push({ pattern: filter.urlFilter, enabled: filter.enabled !== false });
          } else {
            // ModHeader stores regex filters, which urlFilter cannot express.
            skippedFilters += 1;
          }
        }

        return {
          id: uid("profile"),
          name: String(profile?.title || profile?.name || `导入 ${index + 1}`),
          color: PROFILE_COLORS[index % PROFILE_COLORS.length],
          alwaysOn: false,
          headers: (profile?.headers || []).map(headerFromModHeader),
          filters
        };
      })
    };

    const state = normalizeState(mapped);
    state.globallyEnabled = false;
    state.activeProfileId = state.profiles[0].id;
    return { state, source: "modheader", skippedFilters };
  }

  const VALUE_TEMPLATES = ["{{uuid}}", "{{timestamp}}", "{{date}}", "{{random}}"];
  const TEMPLATE_PATTERN = /\{\{(uuid|timestamp|date|random)\}\}/g;

  /** Replaces {{uuid}} / {{timestamp}} / {{date}} / {{random}} in a value. */
  function resolveValue(value, now = Date.now()) {
    const text = String(value ?? "");
    if (!text.includes("{{")) return text;

    return text.replace(TEMPLATE_PATTERN, (match, token) => {
      if (token === "uuid") {
        return root.crypto?.randomUUID
          ? root.crypto.randomUUID()
          : `${now}-${Math.random().toString(16).slice(2, 10)}`;
      }
      if (token === "timestamp") return String(now);
      if (token === "date") {
        const date = new Date(now);
        const pad = (value) => String(value).padStart(2, "0");
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
      }
      return String(Math.floor(Math.random() * 1e6));
    });
  }

  /**
   * Returns a copy of the state with template values resolved. Called by the
   * service worker right before compiling, so each apply gets fresh values.
   */
  function resolveTemplates(state, now = Date.now()) {
    const clone = typeof structuredClone === "function"
      ? structuredClone(state)
      : JSON.parse(JSON.stringify(state));

    for (const profile of clone?.profiles || []) {
      for (const header of profile.headers || []) {
        if (typeof header.value === "string" && header.value.includes("{{")) {
          header.value = resolveValue(header.value, now);
        }
      }
    }

    return clone;
  }

  root.HeaderRuleCompiler = {
    STATE_VERSION,
    DEFAULT_STATE,
    RESOURCE_TYPES,
    APPENDABLE_REQUEST_HEADERS,
    HEADER_NAME_PATTERN,
    PROTECTED_REQUEST_HEADERS,
    RISKY_REQUEST_HEADERS,
    LIMITS,
    PROFILE_COLORS,
    REQUEST_METHODS,
    SCOPE_RESOURCE_TYPES,
    emptyScope,
    isValidDomain,
    normalizeScope,
    uid,
    canAppendHeader,
    normalizeState,
    migrate,
    MIGRATIONS,
    validateHeader,
    validateFilter,
    compile,
    getRuleActivity,
    compileRules,
    matchesUrl,
    urlFilterToRegExp,
    previewForUrl,
    parseImport,
    resolveValue,
    resolveTemplates,
    VALUE_TEMPLATES
  };
})(globalThis);
