const PAGE_SOURCE = "browser-context-bridge-request-observer";
const REQUEST_CONFIG_KEY = "browser-context-bridge-request-config";
const REQUEST_CONFIG_MESSAGE = "browser-context-bridge-request-config";
let currentConfig = null;
let hasReceivedPushedConfig = false;
let lastPostedConfigJson = "";

window.addEventListener("message", (event) => {
  const data = event.data;
  if (event.source !== window || !data || data.source !== PAGE_SOURCE) return;
  if (data.type === "request-observer-ready") {
    postConfig(currentConfig, { force: true });
    return;
  }
  if (data.type !== "request-observed") return;
  if (!isCaptureActive(currentConfig)) return;
  try {
    void chrome.runtime.sendMessage({
      type: "browser-context-bridge-request-observed",
      record: data.record,
    }).catch(() => {});
  } catch (_) {}
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.type !== REQUEST_CONFIG_MESSAGE) return;
  hasReceivedPushedConfig = true;
  currentConfig = message.config;
  postConfig(currentConfig);
});

void chrome.storage.local.get([REQUEST_CONFIG_KEY]).then((stored) => {
  if (hasReceivedPushedConfig) return;
  currentConfig = stored[REQUEST_CONFIG_KEY];
  postConfig(currentConfig);
}).catch(() => {});

function isCaptureActive(rawConfig) {
  return Boolean(rawConfig && typeof rawConfig === "object" && rawConfig.enabled === true && rawConfig.capturePayload === true);
}

function projectConfig(rawConfig) {
  const config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  return {
    enabled: config.enabled === true && config.capturePayload === true,
    methods: Array.isArray(config.methods)
      ? config.methods.map((method) => String(method || "").trim().toUpperCase()).filter(Boolean)
      : ["POST"],
    includeHosts: stringList(config.includeHosts),
    excludeHosts: stringList(config.excludeHosts),
    excludeUrlPrefixes: stringList(config.excludeUrlPrefixes),
  };
}

function postConfig(rawConfig, options = {}) {
  const projected = projectConfig(rawConfig);
  const serialized = JSON.stringify(projected);
  if (!options.force && serialized === lastPostedConfigJson) return;
  lastPostedConfigJson = serialized;
  window.postMessage({
    source: PAGE_SOURCE,
    type: "request-config",
    config: projected,
  }, "*");
}

function stringList(value) {
  return Array.isArray(value) ? value.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean) : [];
}
