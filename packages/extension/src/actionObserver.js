// Content script (isolated world). Captures clicks, form submits and page dwell
// on allow-listed work hosts only, and only after a local runtime has enabled
// action capture. Input values are never read: forms report field names only.
(() => {
  const ACTION_CONFIG_KEY = "browser-context-bridge-action-config";
  const ACTION_CONFIG_MESSAGE = "browser-context-bridge-action-config";
  const CLICKABLE = "a[href],button,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=switch],input[type=submit],input[type=button],input[type=checkbox],input[type=radio],summary,select";
  const DWELL_POLL_MS = 1000;
  let config = null;
  let hasReceivedPushedConfig = false;
  let active = false;
  let pageUrl = location.href;
  let pageTitle = document.title;
  let activeMs = 0;
  let activeSince = null;
  let dwellTimer = null;

  function hostMatches(host, pattern) {
    return host === pattern || host.endsWith("." + pattern);
  }

  function allowed(cfg) {
    if (!cfg || cfg.enabled !== true) return false;
    if (location.protocol !== "http:" && location.protocol !== "https:") return false;
    const host = location.hostname.toLowerCase();
    const include = Array.isArray(cfg.includeHosts) ? cfg.includeHosts : [];
    const exclude = Array.isArray(cfg.excludeHosts) ? cfg.excludeHosts : [];
    return include.some((p) => hostMatches(host, p)) && !exclude.some((p) => hostMatches(host, p));
  }

  function isForeground() {
    return document.visibilityState === "visible" && document.hasFocus();
  }

  function startActive() {
    if (active && activeSince === null && isForeground()) activeSince = Date.now();
  }

  function stopActive() {
    if (activeSince !== null) {
      activeMs += Date.now() - activeSince;
      activeSince = null;
    }
  }

  function startDwellTimer() {
    if (dwellTimer !== null) return;
    dwellTimer = setInterval(() => {
      if (!active) {
        stopDwellTimer();
        return;
      }
      if (isForeground()) startActive(); else stopActive();
      if (document.title && location.href === pageUrl) pageTitle = document.title;
      if (location.href !== pageUrl) {
        // SPA navigation: close the previous page's dwell and start a new one.
        flushDwell("navigate");
        pageUrl = location.href;
        pageTitle = document.title;
      }
    }, DWELL_POLL_MS);
  }

  function stopDwellTimer() {
    if (dwellTimer === null) return;
    clearInterval(dwellTimer);
    dwellTimer = null;
  }

  function emit(event) {
    if (!active) return;
    try {
      void chrome.runtime.sendMessage({
        type: "browser-context-bridge-action",
        event: { ...event, url: event.url || location.href, title: event.title ?? document.title, ts: Date.now() },
      }).catch(() => {});
    } catch (_) {
      // Extension reloaded; this content script is orphaned.
    }
  }

  function flushDwell(reason) {
    stopActive();
    if (activeMs > 0) emit({ kind: "dwell", activeMs, reason, url: pageUrl, title: pageTitle });
    activeMs = 0;
    startActive();
  }

  function labelOf(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      // Only button-like inputs expose their value (it is the button caption).
      if (type === "submit" || type === "button") return el.value || el.getAttribute("aria-label") || "";
      return el.getAttribute("aria-label") || el.labels?.[0]?.innerText || el.name || type;
    }
    if (tag === "select") return el.getAttribute("aria-label") || el.labels?.[0]?.innerText || el.name || "select";
    return el.getAttribute("aria-label") || el.innerText || el.getAttribute("title") || el.querySelector?.("img[alt]")?.alt || "";
  }

  function onClick(e) {
    if (!active || !e.isTrusted) return;
    const target = e.target instanceof Element ? e.target : null;
    const el = target?.closest(CLICKABLE);
    if (!el || el.closest("[contenteditable=''],[contenteditable=true]")) return;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    emit({
      kind: "click",
      label: labelOf(el),
      element: role ? `${tag}[${role}]` : tag,
      href: tag === "a" ? el.href : "",
    });
  }

  function onSubmit(e) {
    if (!active || !e.isTrusted) return;
    const form = e.target instanceof HTMLFormElement ? e.target : null;
    if (!form) return;
    const fields = [];
    for (const el of Array.from(form.elements)) {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "hidden" || type === "submit" || type === "button") continue;
      const name = el.getAttribute("name") || el.id || el.getAttribute("aria-label");
      if (name) fields.push(name);
    }
    emit({
      kind: "submit",
      fields,
      label: e.submitter ? labelOf(e.submitter) : "",
      formName: form.getAttribute("name") || form.id || form.getAttribute("aria-label") || "",
    });
  }

  function applyConfig(next) {
    config = next;
    const nowActive = allowed(config);
    if (nowActive === active) return;
    if (!nowActive) {
      flushDwell("disabled");
      stopDwellTimer();
    }
    active = nowActive;
    activeMs = 0;
    activeSince = null;
    pageUrl = location.href;
    pageTitle = document.title;
    if (active) {
      startActive();
      startDwellTimer();
    }
  }

  document.addEventListener("click", onClick, true);
  document.addEventListener("submit", onSubmit, true);
  document.addEventListener("visibilitychange", () => {
    if (!active) return;
    if (document.visibilityState === "hidden") flushDwell("hidden");
    else startActive();
  });
  window.addEventListener("focus", startActive);
  window.addEventListener("blur", stopActive);
  window.addEventListener("pagehide", () => {
    if (active) flushDwell("leave");
    stopDwellTimer();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== ACTION_CONFIG_MESSAGE) return;
    hasReceivedPushedConfig = true;
    applyConfig(message.config);
  });

  void chrome.storage.local.get([ACTION_CONFIG_KEY]).then((stored) => {
    if (hasReceivedPushedConfig) return;
    applyConfig(stored[ACTION_CONFIG_KEY]);
  }).catch(() => {});
})();
