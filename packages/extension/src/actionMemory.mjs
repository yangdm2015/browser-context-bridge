// Opt-in user action capture (clicks, form submits, page dwell) for work hosts.
// Disabled until a trusted local runtime sends browserContext.actions.configure.
// Never stores input values, passwords, cookies or page text beyond a short
// label of the clicked control.

const ACTION_CONFIG_KEY = "browser-context-bridge-action-config";
const ACTION_EVENTS_KEY = "browser-context-bridge-action-events";
const ACTION_KINDS = new Set(["click", "submit", "dwell"]);
const DEFAULT_MAX_EVENTS = 3000;
const DEFAULT_FLUSH_DELAY_MS = 1500;
const DEFAULT_MAX_WAIT_MS = 5000;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024;
const SENSITIVE_QUERY_KEY = /token|code|ticket|secret|pass|auth|sign|key|session|cookie|credential/i;

function stringList(value) {
  return Array.isArray(value)
    ? [...new Set(value.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean))]
    : [];
}

function normalizeActionConfig(raw) {
  const config = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: config.enabled === true,
    includeHosts: stringList(config.includeHosts),
    excludeHosts: stringList(config.excludeHosts),
    minDwellMs: clampNumber(config.minDwellMs, 1000, 3600000, 3000),
    updatedAt: typeof config.updatedAt === "string" ? config.updatedAt : new Date().toISOString(),
  };
}

function semanticActionConfigJson(config) {
  const normalized = normalizeActionConfig(config);
  return JSON.stringify({
    enabled: normalized.enabled,
    includeHosts: normalized.includeHosts,
    excludeHosts: normalized.excludeHosts,
    minDwellMs: normalized.minDwellMs,
  });
}

function areActionConfigsEquivalent(left, right) {
  return semanticActionConfigJson(left) === semanticActionConfigJson(right);
}

function hostMatches(host, pattern) {
  return host === pattern || host.endsWith("." + pattern);
}

// Allow-list only: a host must match includeHosts and must not match excludeHosts.
function isActionHostAllowed(url, config) {
  if (!config?.enabled) return false;
  let host;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    host = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!config.includeHosts.some((pattern) => hostMatches(host, pattern))) return false;
  return !config.excludeHosts.some((pattern) => hostMatches(host, pattern));
}

function sanitizeActionUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    parsed.username = "";
    parsed.password = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY.test(key)) parsed.searchParams.set(key, "redacted");
    }
    if (parsed.hash.length > 80) parsed.hash = "";
    return parsed.toString().slice(0, 400);
  } catch {
    return "";
  }
}

function shortText(value, max = 80) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampNonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function clampPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

function byteLength(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

function normalizeActionEvent(raw, config) {
  if (!raw || typeof raw !== "object" || !ACTION_KINDS.has(raw.kind)) return null;
  const url = sanitizeActionUrl(raw.url);
  if (!url || !isActionHostAllowed(url, config)) return null;
  const event = {
    kind: raw.kind,
    ts: new Date(clampNumber(raw.ts, 0, 8640000000000000, Date.now())).toISOString(),
    host: new URL(url).hostname.toLowerCase(),
    url,
    title: shortText(raw.title, 120),
  };
  if (raw.kind === "click") {
    event.label = shortText(raw.label);
    event.element = shortText(raw.element, 24);
    if (raw.href) event.href = sanitizeActionUrl(raw.href);
    if (!event.label && !event.href) return null;
  } else if (raw.kind === "submit") {
    event.fields = stringList(raw.fields).map((name) => shortText(name, 40)).slice(0, 30);
    event.label = shortText(raw.label);
    event.formName = shortText(raw.formName, 60);
  } else {
    event.activeMs = clampNumber(raw.activeMs, 0, 86400000, 0);
    if (event.activeMs < config.minDwellMs) return null;
    event.reason = shortText(raw.reason, 20);
  }
  return event;
}

function buildBoundedActionSnapshot(instanceId, seq, events, maxEvents, maxTotalBytes) {
  const headerBytes = byteLength(JSON.stringify({ instanceId, seq, events: [] }));
  const limit = Math.min(events.length, clampPositiveInt(maxEvents, DEFAULT_MAX_EVENTS));
  const selected = [];
  let totalBytes = headerBytes;

  for (let i = events.length - 1; i >= 0 && selected.length < limit; i -= 1) {
    const event = events[i];
    if (!event || typeof event !== "object") continue;
    const entryBytes = byteLength(JSON.stringify(event));
    const separatorBytes = selected.length > 0 ? 1 : 0;
    if (totalBytes + separatorBytes + entryBytes > maxTotalBytes) break;
    selected.push(event);
    totalBytes += separatorBytes + entryBytes;
  }

  selected.reverse();
  return { instanceId, seq, events: selected };
}

function createActionMemory({
  storage,
  configStorage,
  eventsStorage,
  maxEvents = DEFAULT_MAX_EVENTS,
  flushDelayMs = DEFAULT_FLUSH_DELAY_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
} = {}) {
  const cfgStorage = configStorage ?? storage;
  const evtStorage = eventsStorage ?? storage;
  const delayMs = clampNonNegativeInt(flushDelayMs, DEFAULT_FLUSH_DELAY_MS);
  const maxWait = Math.max(delayMs, clampNonNegativeInt(maxWaitMs, DEFAULT_MAX_WAIT_MS));
  const byteCap = clampPositiveInt(maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);

  let config = normalizeActionConfig({});
  let configPersisted = false;
  let lastConfigSemanticJson = null;
  let events = [];
  let seq = 0;
  let instanceId = "";
  let hydrated = null;

  let dirty = false;
  let flushTimer = null;
  let maxWaitTimer = null;
  let inFlight = null;
  let lastEventsJson = null;
  let flushWaiters = [];

  async function hydrate() {
    let storedConfig;
    let storedEvents;
    if (cfgStorage && cfgStorage === evtStorage && cfgStorage.get) {
      const stored = await cfgStorage.get([ACTION_CONFIG_KEY, ACTION_EVENTS_KEY]);
      storedConfig = stored?.[ACTION_CONFIG_KEY];
      storedEvents = stored?.[ACTION_EVENTS_KEY];
    } else {
      const [cfgResult, evtResult] = await Promise.all([
        cfgStorage?.get ? cfgStorage.get([ACTION_CONFIG_KEY]) : Promise.resolve({}),
        evtStorage?.get ? evtStorage.get([ACTION_EVENTS_KEY]) : Promise.resolve({}),
      ]);
      storedConfig = cfgResult?.[ACTION_CONFIG_KEY];
      storedEvents = evtResult?.[ACTION_EVENTS_KEY];
    }

    if (storedConfig) {
      config = normalizeActionConfig(storedConfig);
      configPersisted = true;
      lastConfigSemanticJson = semanticActionConfigJson(config);
    }
    if (storedEvents && typeof storedEvents === "object") {
      events = Array.isArray(storedEvents.events) ? storedEvents.events.slice(-maxEvents) : [];
      seq = Number(storedEvents.seq) || 0;
      instanceId = typeof storedEvents.instanceId === "string" ? storedEvents.instanceId : "";
      if (instanceId) {
        const snapshot = buildBoundedActionSnapshot(instanceId, seq, events, maxEvents, byteCap);
        lastEventsJson = JSON.stringify(snapshot);
      }
    }
    if (!instanceId) instanceId = randomId();
  }

  function ready() {
    if (!hydrated) hydrated = hydrate().catch(() => { if (!instanceId) instanceId = randomId(); });
    return hydrated;
  }

  function clearTimers() {
    if (flushTimer) clearTimeout(flushTimer);
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    flushTimer = null;
    maxWaitTimer = null;
  }

  function resolveWaiters() {
    if (flushWaiters.length === 0) return;
    const waiters = flushWaiters;
    flushWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function scheduleFlush() {
    if (!evtStorage?.set) return;
    dirty = true;
    if (inFlight) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      triggerWriteIfReady();
    }, delayMs);
    flushTimer?.unref?.();

    if (!maxWaitTimer && maxWait > 0) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        triggerWriteIfReady();
      }, maxWait);
      maxWaitTimer?.unref?.();
    }
  }

  function triggerWriteIfReady() {
    if (!dirty || inFlight) return;
    clearTimers();
    startWrite();
  }

  function startWrite() {
    if (!evtStorage?.set || inFlight || !dirty) return;
    clearTimers();
    dirty = false;
    const snapshot = buildBoundedActionSnapshot(instanceId, seq, events, maxEvents, byteCap);
    const serialized = JSON.stringify(snapshot);

    if (serialized === lastEventsJson) {
      if (!dirty) resolveWaiters();
      else if (flushWaiters.length > 0) startWrite();
      else scheduleFlush();
      return;
    }

    inFlight = Promise.resolve()
      .then(() => evtStorage.set({ [ACTION_EVENTS_KEY]: snapshot }))
      .then(() => {
        lastEventsJson = serialized;
      })
      .catch(() => {})
      .finally(() => {
        inFlight = null;
        if (dirty) {
          if (flushWaiters.length > 0) startWrite();
          else scheduleFlush();
        } else {
          resolveWaiters();
        }
      });
  }

  function flush() {
    if (!evtStorage?.set) return Promise.resolve();
    clearTimers();
    if (!dirty && !inFlight) return Promise.resolve();
    return new Promise((resolve) => {
      flushWaiters.push(resolve);
      if (!inFlight && dirty) startWrite();
    });
  }

  async function configure(raw) {
    await ready();
    const nextSemantic = semanticActionConfigJson(raw);
    const changed = !configPersisted || nextSemantic !== lastConfigSemanticJson;
    if (changed) {
      config = normalizeActionConfig({ ...raw, updatedAt: new Date().toISOString() });
      lastConfigSemanticJson = nextSemantic;
      configPersisted = true;
      if (cfgStorage?.set) await cfgStorage.set({ [ACTION_CONFIG_KEY]: config });
    }
    if (!config.enabled && events.length) {
      events = [];
      dirty = true;
      await flush();
    }
    return config;
  }

  async function record(raw, sender = {}) {
    await ready();
    // The tab URL from Chrome decides the host; the page-reported URL is kept
    // only when it is on the same host (e.g. dwell for the previous SPA route).
    let url = raw?.url;
    if (sender.tabUrl) {
      if (!isActionHostAllowed(sender.tabUrl, config)) return null;
      if (hostOf(url) !== hostOf(sender.tabUrl)) url = sender.tabUrl;
    }
    const event = normalizeActionEvent({ ...raw, url }, config);
    if (!event) return null;
    event.seq = ++seq;
    if (Number.isInteger(sender.tabId)) event.tabId = sender.tabId;
    events.push(event);
    if (events.length > maxEvents) events = events.slice(events.length - maxEvents);
    scheduleFlush();
    return event;
  }

  async function getRecent(query = {}) {
    await ready();
    const afterSeq = Number(query.afterSeq) || 0;
    const limit = clampNumber(query.limit, 1, 2000, 500);
    const matching = events.filter((event) => event.seq > afterSeq);
    return {
      instanceId,
      seq,
      oldestSeq: events[0]?.seq ?? seq,
      config,
      events: matching.slice(0, limit),
      hasMore: matching.length > limit,
    };
  }

  return { configure, record, getRecent, flush, ready, get config() { return config; } };
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function randomId() {
  const bytes = new Uint8Array(8);
  globalThis.crypto?.getRandomValues?.(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("") || String(Date.now());
}

export {
  ACTION_CONFIG_KEY,
  ACTION_EVENTS_KEY,
  DEFAULT_FLUSH_DELAY_MS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MAX_WAIT_MS,
  areActionConfigsEquivalent,
  createActionMemory,
  isActionHostAllowed,
  normalizeActionConfig,
  normalizeActionEvent,
  sanitizeActionUrl,
};
