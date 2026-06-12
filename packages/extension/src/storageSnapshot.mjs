const BLOCKED_HEADER_NAMES = new Set([
  "host",
  "connection",
  "content-length",
  "cookie",
  "user-agent",
  "accept-encoding",
]);

export function sanitizeRequestHeaders(headers = []) {
  const sanitized = {};
  for (const header of headers || []) {
    const name = String(header?.name || "").trim();
    const value = header?.value;
    if (!name || value === undefined || value === null) continue;
    if (BLOCKED_HEADER_NAMES.has(name.toLowerCase())) continue;
    sanitized[name] = String(value);
  }
  return sanitized;
}

export function createStorageSnapshotReader(chromeApi, options = {}) {
  const maxHeaderEntries = options.maxHeaderEntries || 200;
  const headersByTabOrigin = new Map();
  const headersByOrigin = new Map();

  function recordBeforeSendHeaders(details) {
    const origin = getOrigin(details?.url);
    if (!origin) return;
    const headers = sanitizeRequestHeaders(details.requestHeaders || []);
    const tabId = Number(details.tabId);
    if (Number.isFinite(tabId) && tabId >= 0) {
      setBounded(headersByTabOrigin, `${tabId}|${origin}`, headers, maxHeaderEntries);
    }
    setBounded(headersByOrigin, origin, headers, maxHeaderEntries);
  }

  async function readForUrl(url) {
    const target = parseUrl(url);
    if (!target) return { found: false, reason: "invalid-url" };

    const tabs = await chromeApi.tabs.query({});
    const tab = pickMatchingTab(tabs || [], target);
    if (!tab?.id) return { found: false, reason: "no-matching-tab" };

    const page = await readPageContext(chromeApi, tab.id);
    return {
      found: true,
      url: tab.url,
      localStorage: page.localStorage,
      sessionStorage: page.sessionStorage,
      userAgent: page.userAgent,
      language: page.language,
      languages: page.languages,
      headers:
        headersByTabOrigin.get(`${tab.id}|${target.origin}`) ||
        headersByOrigin.get(target.origin) ||
        {},
    };
  }

  return { recordBeforeSendHeaders, readForUrl };
}

function setBounded(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const first = map.keys().next().value;
    map.delete(first);
  }
}

function parseUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

function getOrigin(url) {
  return parseUrl(url)?.origin || "";
}

function pickMatchingTab(tabs, target) {
  const sameOrigin = tabs.filter((tab) => getOrigin(tab.url) === target.origin);
  if (!sameOrigin.length) return null;
  const targetHref = stripHash(target.href);
  return (
    sameOrigin.find((tab) => stripHash(tab.url) === targetHref) ||
    sameOrigin.find((tab) => tab.active) ||
    sameOrigin[0]
  );
}

function stripHash(url) {
  try {
    const parsed = new URL(String(url || ""));
    parsed.hash = "";
    return parsed.href;
  } catch {
    return "";
  }
}

async function readPageContext(chromeApi, tabId) {
  const results = await chromeApi.scripting.executeScript({
    target: { tabId },
    func: () => {
      const readStorage = (storage) => {
        const out = {};
        for (let i = 0; i < storage.length; i += 1) {
          const key = storage.key(i);
          if (key !== null) out[key] = String(storage.getItem(key) ?? "");
        }
        return out;
      };
      return {
        localStorage: readStorage(window.localStorage),
        sessionStorage: readStorage(window.sessionStorage),
        userAgent: navigator.userAgent,
        language: navigator.language,
        languages: Array.from(navigator.languages || []),
      };
    },
  });
  const result = results?.[0]?.result || {};
  return {
    localStorage: normalizeRecord(result.localStorage),
    sessionStorage: normalizeRecord(result.sessionStorage),
    userAgent: typeof result.userAgent === "string" ? result.userAgent : "",
    language: typeof result.language === "string" ? result.language : "",
    languages: Array.isArray(result.languages) ? result.languages.map(String) : [],
  };
}

function normalizeRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = String(item ?? "");
  return out;
}
