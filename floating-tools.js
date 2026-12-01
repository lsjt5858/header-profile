(function initializeFloatingTools() {
  const STORAGE_KEY = "headerProfilesState";
  const HOST_ID = "header-profiles-floating-tool";
  let currentState;

  function activeProfile() {
    return currentState?.profiles?.find((profile) => profile.id === currentState.activeProfileId)
      || currentState?.profiles?.[0];
  }

  function removeTool() {
    document.getElementById(HOST_ID)?.remove();
  }

  function extensionAlive() {
    return Boolean(globalThis.chrome?.runtime?.id);
  }

  /** Sends a message, tolerating an extension reload (context invalidated). */
  async function send(message) {
    if (!extensionAlive()) {
      removeTool();
      return null;
    }
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      console.warn("Header Profiles: the extension context is no longer available", error);
      removeTool();
      return null;
    }
  }

  function flashLocked(button) {
    button.classList.add("locked");
    setTimeout(() => button.classList.remove("locked"), 600);
  }

  function renderTool() {
    if (!currentState?.settings?.floatingTools) {
      removeTool();
      return;
    }

    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      host.style.setProperty("all", "initial", "important");
      host.style.setProperty("position", "fixed", "important");
      host.style.setProperty("right", "18px", "important");
      host.style.setProperty("bottom", "82px", "important");
      host.style.setProperty("z-index", "2147483647", "important");
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = `
        <style>
          button { position: relative; display:grid; place-items:center; width:46px; height:46px; padding:0; border:3px solid #fff; border-radius:50%; background:#1478d4; color:#fff; box-shadow:0 5px 18px #0008; font:700 17px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; cursor:pointer; }
          button:hover { transform:scale(1.06); }
          button.off { background:#666b74; }
          button.locked { animation:header-profiles-locked .55s ease; }
          @keyframes header-profiles-locked {
            0%,100% { transform:translateX(0); }
            25% { transform:translateX(-3px); }
            75% { transform:translateX(3px); }
          }
          i { position:absolute; right:-3px; bottom:-3px; width:12px; height:12px; border:2px solid white; border-radius:50%; background:#18a24b; }
          button.off i { background:#ef2632; }
        </style>
        <button type="button" title="点击：切换配置 · Shift+点击：暂停/恢复 · 右键：打开设置"><span>H</span><i></i></button>`;
      shadow.querySelector("button").addEventListener("click", async (event) => {
        const button = shadow.querySelector("button");

        // Shift+click pauses/resumes; a plain click cycles the active profile.
        if (event.shiftKey) {
          const response = await send({ type: "TOGGLE_GLOBAL" });
          if (!response) return;
          if (response.locked) {
            flashLocked(button);
            button.title = "已开启“始终保持启用”，无法暂停";
            return;
          }
          if (response.state) {
            currentState = response.state;
            updateButton();
          }
          return;
        }

        const response = await send({ type: "CYCLE_PROFILE" });
        if (response?.state) {
          currentState = response.state;
          updateButton();
        }
      });
      shadow.querySelector("button").addEventListener("contextmenu", (event) => {
        event.preventDefault();
        void send({ type: "OPEN_DASHBOARD" });
      });
      document.documentElement.append(host);
    }

    updateButton();
  }

  function updateButton() {
    const host = document.getElementById(HOST_ID);
    const button = host?.shadowRoot?.querySelector("button");
    if (!button) return;
    const profile = activeProfile();
    const activity = HeaderRuleCompiler.getRuleActivity(currentState);
    const index = Math.max(0, currentState.profiles.findIndex((item) => item.id === profile?.id));
    button.querySelector("span").textContent = String(profile?.number ?? index + 1);
    button.classList.toggle("off", !activity.enabled);
    const status = activity.enabled ? "开" : currentState.globallyEnabled ? "关（没有可生效规则）" : "关（已暂停）";
    button.title = `${profile?.name || "Header Profiles"} · ${status}\n点击：切换配置 · Shift+点击：暂停/恢复 · 右键：打开设置`;
  }

  chrome.storage.local.get(STORAGE_KEY).then((result) => {
    currentState = result[STORAGE_KEY];
    renderTool();
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes[STORAGE_KEY]) return;
    currentState = changes[STORAGE_KEY].newValue;
    renderTool();
  });

  // Some pages rewrite <html> children; put the button back if it disappears.
  new MutationObserver(() => {
    if (currentState?.settings?.floatingTools && !document.getElementById(HOST_ID)) renderTool();
  }).observe(document.documentElement, { childList: true });
})();
