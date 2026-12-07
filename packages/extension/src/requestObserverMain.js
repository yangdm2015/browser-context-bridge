(() => {
  const PAGE_SOURCE = "browser-context-bridge-request-observer";
  const MAX_CAPTURE_BYTES = 12 * 1024;
  const LOCAL_BROKER_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  const BROKER_PATH_PREFIX = "/api/browser-context-bridge/";
  const SKIP_CONTENT_TYPES = [
    "text/event-stream",
    "image/",
    "video/",
    "audio/",
    "font/",
    "application/octet-stream",
    "application/wasm",
    "application/pdf",
  ];

  if (window.__browserContextBridgeRequestObserverInstalled) return;
  window.__browserContextBridgeRequestObserverInstalled = true;

  const state = {
    enabled: false,
    methods: ["POST"],
    includeHosts: [],
    excludeHosts: [],
    excludeUrlPrefixes: [],
  };
  const originalFetch = window.fetch;
  const originalXhrOpen = XMLHttpRequest.prototype.open;
  const originalXhrSend = XMLHttpRequest.prototype.send;

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== window || !data || data.source !== PAGE_SOURCE || data.type !== "request-config") return;
    updateConfig(data.config);
  });
  window.postMessage({ source: PAGE_SOURCE, type: "request-observer-ready" }, "*");

  window.fetch = async function browserContextBridgeFetch(input, init) {
    const meta = resolveFetchRequest(input, init, Date.now());
    if (!shouldCapture(meta)) return originalFetch.apply(this, arguments);
    const response = await originalFetch.apply(this, arguments);
    void readFetchJsonBody(response).then((responseBody) => {
      emitObservedRequest(meta, response.status, responseBody, "fetch");
    });
    return response;
  };

  XMLHttpRequest.prototype.open = function browserContextBridgeOpen(method, url, ...rest) {
    this.__browserContextBridgeRequestMeta = {
      method: String(method || "GET").trim().toUpperCase(),
      requestUrl: toAbsoluteUrl(url),
    };
    return originalXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function browserContextBridgeSend(body, ...rest) {
    const meta = this.__browserContextBridgeRequestMeta;
    if (shouldCapture(meta)) {
      meta.timestamp = Date.now();
      this.addEventListener("loadend", () => {
        emitObservedRequest(meta, this.status, readXhrJsonBody(this), "xhr");
      }, { once: true });
    }
    return originalXhrSend.call(this, body, ...rest);
  };

  function updateConfig(config) {
    state.enabled = config?.enabled === true;
    state.methods = normalizeList(config?.methods).map((method) => method.toUpperCase());
    state.includeHosts = normalizeList(config?.includeHosts);
    state.excludeHosts = normalizeList(config?.excludeHosts);
    state.excludeUrlPrefixes = normalizeList(config?.excludeUrlPrefixes);
  }

  function shouldCapture(meta) {
    if (!state.enabled || !meta?.requestUrl || !meta?.method) return false;
    if (!state.methods.includes(String(meta.method).toUpperCase())) return false;
    const parsed = safeUrl(meta.requestUrl);
    if (!parsed) return false;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (LOCAL_BROKER_HOSTS.has(host) && parsed.pathname.toLowerCase().startsWith(BROKER_PATH_PREFIX)) {
      return false;
    }
    const href = parsed.href.toLowerCase();
    if (state.excludeUrlPrefixes.some((prefix) => href.startsWith(prefix))) return false;
    if (state.excludeHosts.some((blocked) => host === blocked || host.endsWith(`.${blocked}`))) return false;
    if (state.includeHosts.length > 0 && !state.includeHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) {
      return false;
    }
    return true;
  }

  function resolveFetchRequest(input, init, timestamp) {
    const request = input instanceof Request ? input : null;
    const method = String(init?.method || request?.method || "GET").trim().toUpperCase();
    const rawUrl = typeof input === "string" || input instanceof URL ? input : request?.url;
    return {
      method,
      requestUrl: toAbsoluteUrl(rawUrl),
      timestamp,
    };
  }

  async function readFetchJsonBody(response) {
    if (!response || response.type === "opaque") return undefined;
    const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
    if (contentType && SKIP_CONTENT_TYPES.some((prefix) => contentType.includes(prefix))) {
      return undefined;
    }
    const contentLength = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_CAPTURE_BYTES) return undefined;
    try {
      const text = await response.clone().text();
      if (byteLength(text) > MAX_CAPTURE_BYTES) return undefined;
      return parseJson(text);
    } catch {
      return undefined;
    }
  }

  function readXhrJsonBody(xhr) {
    try {
      if (xhr.responseType === "json") {
        const value = xhr.response;
        if (value === null || value === undefined) return undefined;
        const serialized = JSON.stringify(value);
        if (!serialized || byteLength(serialized) > MAX_CAPTURE_BYTES) return undefined;
        return value;
      }
      const text = typeof xhr.responseText === "string" ? xhr.responseText : "";
      if (!text || byteLength(text) > MAX_CAPTURE_BYTES) return undefined;
      return parseJson(text);
    } catch {
      return undefined;
    }
  }

  function emitObservedRequest(meta, responseStatus, responseBody, type) {
    if (!shouldCapture(meta) || responseBody === undefined) return;
    window.postMessage({
      source: PAGE_SOURCE,
      type: "request-observed",
      record: {
        method: meta.method,
        requestUrl: meta.requestUrl,
        responseStatus: Number.isFinite(Number(responseStatus)) ? Number(responseStatus) : undefined,
        responseBody,
        pageUrl: window.location.href,
        timestamp: Number.isFinite(Number(meta.timestamp)) ? Number(meta.timestamp) : Date.now(),
        type,
      },
    }, "*");
  }

  function parseJson(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed || !/^[\[{]/.test(trimmed)) return undefined;
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }

  function toAbsoluteUrl(value) {
    try {
      return new URL(String(value || ""), window.location.href).href;
    } catch {
      return "";
    }
  }

  function safeUrl(value) {
    try {
      return new URL(String(value || ""));
    } catch {
      return null;
    }
  }

  function normalizeList(value) {
    return Array.isArray(value) ? value.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean) : [];
  }

  function byteLength(value) {
    return new TextEncoder().encode(String(value)).byteLength;
  }
})();
