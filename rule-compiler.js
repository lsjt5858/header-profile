(function exposeHeaderRuleCompiler(root) {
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

  const DEFAULT_STATE = {
    version: 2,
    activeProfileId: "profile-2",
    globallyEnabled: true,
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
          { id: "header-1", name: "x-tt-env", value: "ppe_bytehouse", enabled: true },
          { id: "header-2", name: "x-tt-env", value: "qa_bytehouse", enabled: false }
        ],
        filters: []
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

  function canAppendHeader(name) {
    return APPENDABLE_REQUEST_HEADERS.has(String(name || "").trim().toLowerCase());
  }

  function normalizedHeaderOperations(profile) {
    const operations = new Map();

    for (const header of profile?.headers || []) {
      const name = String(header.name || "").trim();
      if (!header.enabled || !name) continue;

      operations.set(name.toLowerCase(), {
        header: name,
        operation: header.operation === "append" && canAppendHeader(name) ? "append" : "set",
        value: String(header.value ?? "")
      });
    }

    return [...operations.values()];
  }

  function compileRules(state) {
    if (!state?.globallyEnabled) return [];

    const activeProfile = state.profiles.find((profile) => profile.id === state.activeProfileId) || state.profiles[0];
    const profiles = [
      ...state.profiles.filter((profile) => profile.alwaysOn && profile.id !== activeProfile?.id),
      activeProfile
    ].filter(Boolean);

    const rules = [];
    let ruleId = 1000;

    profiles.forEach((profile, profileIndex) => {
      const requestHeaders = normalizedHeaderOperations(profile);
      if (requestHeaders.length === 0) return;

      const filters = (profile.filters || [])
        .filter((filter) => filter.enabled && String(filter.pattern || "").trim())
        .slice(0, 100);
      const conditions = filters.length
        ? filters.map((filter) => ({ urlFilter: String(filter.pattern).trim() }))
        : [{}];

      conditions.forEach((filterCondition) => {
        rules.push({
          id: ruleId++,
          priority: 100 + profileIndex,
          action: { type: "modifyHeaders", requestHeaders },
          condition: { ...filterCondition, resourceTypes: RESOURCE_TYPES }
        });
      });
    });

    return rules;
  }

  root.HeaderRuleCompiler = { DEFAULT_STATE, RESOURCE_TYPES, APPENDABLE_REQUEST_HEADERS, canAppendHeader, compileRules };
})(globalThis);
