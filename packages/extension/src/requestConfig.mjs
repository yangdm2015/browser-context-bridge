const DEFAULT_MAX_ENTRIES = 500;
const CAPTURE_LEVELS = new Set(["metadata", "body-shape", "safe-hints"]);

export function defaultRequestConfig() {
  return {
    enabled: false,
    methods: ["POST"],
    includeHosts: [],
    excludeHosts: [],
    excludeUrlPrefixes: [],
    captureBodyKeys: false,
    captureLevel: "metadata",
    captureRules: [],
    safeHintKeys: [],
    prune: { applyCurrentPolicy: false },
    capturePayload: false,
    captureHeaders: false,
    maxEntries: DEFAULT_MAX_ENTRIES,
  };
}

export function normalizeRequestConfig(input = {}) {
  const base = defaultRequestConfig();
  return {
    enabled: input.enabled === true,
    methods: normalizeMethods(input.methods, base.methods),
    includeHosts: normalizeHosts(input.includeHosts),
    excludeHosts: normalizeHosts(input.excludeHosts),
    excludeUrlPrefixes: normalizePrefixes(input.excludeUrlPrefixes),
    captureBodyKeys: input.captureBodyKeys === true,
    captureLevel: normalizeCaptureLevel(input.captureLevel, base.captureLevel),
    captureRules: normalizeCaptureRules(input.captureRules),
    safeHintKeys: normalizeSafeHintKeys(input.safeHintKeys),
    prune: normalizePrune(input.prune),
    capturePayload: false,
    captureHeaders: false,
    maxEntries: clampInt(input.maxEntries, base.maxEntries, 1, 5000),
  };
}

export function requestMatchesConfig(details, config) {
  if (!config.enabled || !details) return false;
  const method = String(details.method || "").toUpperCase();
  if (!config.methods.includes(method)) return false;
  const url = safeUrl(details.url);
  if (!url) return false;
  const href = url.href.toLowerCase();
  if (config.excludeUrlPrefixes.some((prefix) => href.startsWith(prefix))) return false;
  const host = url.hostname.toLowerCase();
  if (config.excludeHosts.some((excludeHost) => hostMatches(host, excludeHost))) return false;
  if (config.includeHosts.length > 0 && !config.includeHosts.some((includeHost) => hostMatches(host, includeHost))) {
    return false;
  }
  return true;
}

export function resolveRequestCapture(details, config) {
  let level = normalizeCaptureLevel(config.captureLevel, "metadata");
  let safeHintKeys = Array.isArray(config.safeHintKeys) ? config.safeHintKeys : [];
  for (const rule of Array.isArray(config.captureRules) ? config.captureRules : []) {
    if (!requestMatchesRule(details, rule)) continue;
    level = rule.level || level;
    safeHintKeys = rule.safeHintKeys.length ? rule.safeHintKeys : safeHintKeys;
  }
  return { level, safeHintKeys };
}

function normalizeMethods(value, fallback) {
  const methods = Array.isArray(value) ? value : fallback;
  const out = methods
    .map((method) => String(method || "").trim().toUpperCase())
    .filter(Boolean);
  return [...new Set(out)].length ? [...new Set(out)] : [...fallback];
}

function normalizeHosts(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const host = normalizeHost(item);
    if (host) out.push(host);
  }
  return [...new Set(out)];
}

function normalizePrefixes(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .map((item) => String(item || "").trim().toLowerCase())
    .filter(Boolean))];
}

function normalizeCaptureLevel(value, fallback) {
  const level = String(value || "").trim().toLowerCase();
  return CAPTURE_LEVELS.has(level) ? level : fallback;
}

function normalizeCaptureRules(value) {
  if (!Array.isArray(value)) return [];
  return value.map((rule) => {
    const record = rule && typeof rule === "object" ? rule : {};
    const match = record.match && typeof record.match === "object" ? record.match : {};
    const normalized = {
      match: {
        host: normalizeHost(match.host || ""),
        pathPrefix: normalizePath(match.pathPrefix),
        pathPattern: normalizePath(match.pathPattern),
      },
      level: normalizeCaptureLevel(record.level, ""),
      safeHintKeys: normalizeSafeHintKeys(record.safeHintKeys),
    };
    return normalized.match.host && normalized.level ? normalized : null;
  }).filter(Boolean).slice(0, 100);
}

function normalizeSafeHintKeys(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .map((item) => String(item || "").trim())
    .filter(Boolean))].slice(0, 80);
}

function normalizePrune(value) {
  const record = value && typeof value === "object" ? value : {};
  return { applyCurrentPolicy: record.applyCurrentPolicy === true };
}

function normalizeHost(raw) {
  const text = String(raw || "").trim().toLowerCase();
  if (!text) return "";
  try {
    return new URL(text.includes("://") ? text : `https://${text}`).hostname.replace(/^\./, "");
  } catch {
    return text.replace(/^\./, "");
  }
}

function hostMatches(actual, expected) {
  return actual === expected || actual.endsWith(`.${expected}`);
}

function requestMatchesRule(details, rule) {
  const url = safeUrl(details?.url);
  if (!url || !rule?.match?.host || !hostMatches(url.hostname.toLowerCase(), rule.match.host)) return false;
  if (rule.match.pathPattern && url.pathname !== rule.match.pathPattern) return false;
  if (rule.match.pathPrefix && !url.pathname.startsWith(rule.match.pathPrefix)) return false;
  return true;
}

function normalizePath(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  return text.startsWith("/") ? text : `/${text}`;
}

function safeUrl(value) {
  try {
    return new URL(String(value || ""));
  } catch {
    return null;
  }
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}
