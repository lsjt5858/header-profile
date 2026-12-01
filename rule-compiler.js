(function exposeHeaderRuleCompiler(root) {
  "use strict";

  // Single source of truth for the extension state shape, validation and
  // declarativeNetRequest compilation. Loaded by the service worker
  // (importScripts), by dashboard.html and by the unit tests.

  const STATE_VERSION = 3;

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
    filterLength: 2000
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
      floatingTools: false
    },
    profiles: [
      {
        id: "profile-1",
        name: "Profile 1",
        color: "#c86400",
        alwaysOn: false,
        headers: [],
        filters: []
      },
      {
        id: "profile-2",
        name: "Profile 2",
        color: "#4b4e60",
        alwaysOn: false,
        headers: [
          {
            id: "header-1",
            name: "x-tt-env",
            value: "ppe_bytehouse",
            enabled: true,
            operation: "set",
            comment: "",
            showComment: false
          },
          {
            id: "header-2",
            name: "x-tt-env",
            value: "qa_bytehouse",
            enabled: false,
            operation: "set",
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
        name: "Profile 3",
        color: "#62dc00",
        alwaysOn: false,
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
      name: `Profile ${index + 1}`,
      color: PROFILE_COLORS[index % PROFILE_COLORS.length],
      alwaysOn: false,
      headers: [],
      filters: []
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
      operation: header?.operation === "append" ? "append" : "set",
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
   * Turns anything that claims to be stored state (older versions, a hand
   * edited import, a partially corrupted object) into the current shape.
   * Missing ids are generated, duplicate ids are replaced, arrays are capped.
   */
  function normalizeState(value) {
    const source = value && Array.isArray(value.profiles) && value.profiles.length ? value : DEFAULT_STATE;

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
        name: String(profile?.name || `Profile ${index + 1}`).slice(0, LIMITS.profileNameLength),
        color: String(profile?.color || PROFILE_COLORS[index % PROFILE_COLORS.length]),
        alwaysOn: profile?.alwaysOn === true,
        headers,
        filters
      };
    });

    if (profiles.length === 0) profiles.push(emptyProfile(0));

    const activeProfileId = profiles.some((profile) => profile.id === value?.activeProfileId)
      ? value.activeProfileId
      : profiles[0].id;

    return {
      version: STATE_VERSION,
      revision: Number.isFinite(value?.revision) ? Math.max(0, Math.floor(value.revision)) : 0,
      activeProfileId,
      globallyEnabled: value?.globallyEnabled === true,
      settings: {
        showComments: value?.settings?.showComments === true,
        alwaysStayEnabled: value?.settings?.alwaysStayEnabled === true,
        floatingTools: value?.settings?.floatingTools === true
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
      issues.push(issue("empty-name", "info", "This row has no header name yet."));
      return { ok: false, issues, name, value };
    }

    if (name.length > LIMITS.nameLength || !HEADER_NAME_PATTERN.test(name)) {
      issues.push(issue("invalid-name", "error", `"${name}" is not a valid HTTP header name.`));
    }
    if (PROTECTED_REQUEST_HEADERS.has(name.toLowerCase())) {
      issues.push(issue("protected-header", "error", `Chrome refuses to modify "${name}"; this row is skipped.`));
    }
    if (RISKY_REQUEST_HEADERS.has(name.toLowerCase())) {
      issues.push(issue("risky-header", "warning", `Overriding "${name}" usually breaks the request; double-check this row.`));
    }
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) {
      issues.push(issue("invalid-value", "error", "The value contains control characters (newlines, tabs escapes) that Chrome rejects."));
    } else if (value.length > LIMITS.valueLength) {
      issues.push(issue("long-value", "warning", `The value is longer than ${LIMITS.valueLength} characters and may be truncated.`));
    }

    return { ok: !issues.some((entry) => entry.level === "error"), issues, name, value };
  }

  /** Validates a declarativeNetRequest urlFilter. */
  function validateFilter(pattern) {
    const value = String(pattern ?? "").trim();
    const issues = [];

    if (!value) {
      issues.push(issue("empty-filter", "info", "This URL filter is empty and will be ignored."));
      return { ok: false, issues, pattern: value };
    }
    if (/\s/.test(value)) {
      issues.push(issue("invalid-filter", "error", `"${value}" contains whitespace, which Chrome does not allow in a URL filter.`));
    }
    if (/[^\x20-\x7e]/.test(value)) {
      issues.push(issue("invalid-filter", "error", `"${value}" contains non-ASCII characters, which Chrome does not allow in a URL filter.`));
    }
    if (value.includes("\\")) {
      issues.push(issue("invalid-filter", "error", "Backslash escapes are not supported in URL filters."));
    }
    if (value.length > LIMITS.filterLength) {
      issues.push(issue("invalid-filter", "error", `The URL filter is longer than ${LIMITS.filterLength} characters.`));
    }
    if (value === "*" || value === "||*") {
      issues.push(issue("match-all", "warning", "This filter matches every URL; consider narrowing it."));
    }

    return { ok: !issues.some((entry) => entry.level === "error"), issues, pattern: value };
  }

  /**
   * Collapses the enabled rows of one profile into the requestHeaders payload.
   * Later rows win for the same header name (Chrome can only set one value),
   * and every shadowed row is reported so the UI can explain it.
   */
  function profileRequestHeaders(profile) {
    const warnings = [];
    const byName = new Map();

    for (const header of profile.headers || []) {
      const check = validateHeader(header);
      for (const entry of check.issues) {
        warnings.push(issue(entry.code, entry.level, entry.message, {
          profileId: profile.id,
          headerId: header.id
        }));
      }

      if (header.enabled === false || !check.ok) continue;

      const key = check.name.toLowerCase();
      const previous = byName.get(key);
      if (previous) {
        warnings.push(issue(
          "shadowed",
          "warning",
          `"${check.name}" is overridden by a later row ("${check.value}"), so "${previous.header.value}" never reaches the request.`,
          { profileId: profile.id, headerId: previous.source.id, winnerHeaderId: header.id }
        ));
      }

      const appendable = header.operation === "append" && canAppendHeader(check.name);
      if (header.operation === "append" && !appendable) {
        warnings.push(issue(
          "append-unsupported",
          "warning",
          `Chrome only supports append for a limited set of headers, so "${check.name}" is applied as an override.`,
          { profileId: profile.id, headerId: header.id }
        ));
      }

      byName.set(key, {
        header: check,
        source: header,
        operation: appendable ? "append" : "set"
      });
    }

    return {
      requestHeaders: [...byName.values()].map(({ header, operation }) => ({
        header: header.name,
        operation,
        value: header.value
      })),
      warnings
    };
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
        warnings.push(issue("duplicate-filter", "warning", `Duplicate URL filter "${check.pattern}" ignored.`, {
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
  function compile(state) {
    const warnings = [];
    const rules = [];

    if (!state || !Array.isArray(state.profiles) || state.profiles.length === 0) {
      return { rules, warnings };
    }

    const activeProfile = state.profiles.find((profile) => profile.id === state.activeProfileId) || state.profiles[0];
    if (!activeProfile) return { rules, warnings };

    const ordered = [
      ...state.profiles.filter((profile) => profile.alwaysOn && profile.id !== activeProfile.id),
      activeProfile
    ];
    const enabled = state.globallyEnabled === true;

    let ruleId = 1000;
    ordered.forEach((profile, profileIndex) => {
      const { requestHeaders, warnings: headerWarnings } = profileRequestHeaders(profile);
      warnings.push(...headerWarnings);

      const { patterns, warnings: filterWarnings } = profileFilters(profile);
      warnings.push(...filterWarnings);

      // Still validate every profile while paused so the UI can explain what
      // would happen, but do not emit rules.
      if (!enabled || requestHeaders.length === 0) return;

      const conditions = patterns.length ? patterns : [null];
      for (const pattern of conditions) {
        if (rules.length >= LIMITS.rules) {
          warnings.push(issue("rule-limit", "error", `The rule limit (${LIMITS.rules}) was reached; some filter combinations are not applied.`));
          break;
        }
        rules.push({
          id: ruleId++,
          priority: 100 + profileIndex,
          action: { type: "modifyHeaders", requestHeaders },
          condition: pattern
            ? { urlFilter: pattern, resourceTypes: RESOURCE_TYPES }
            : { resourceTypes: RESOURCE_TYPES }
        });
      }
    });

    return { rules, warnings };
  }

  function compileRules(state) {
    return compile(state).rules;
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
    uid,
    canAppendHeader,
    normalizeState,
    validateHeader,
    validateFilter,
    compile,
    compileRules
  };
})(globalThis);
