const MATCH_WINDOW_MS = 15_000;

export function normalizeObservedRequest(details, context = {}, now = Date.now()) {
  const method = String(details?.method || "").trim().toUpperCase();
  const requestUrl = safeUrl(details?.requestUrl || details?.url);
  if (!method || !requestUrl) return null;
  const responseStatus = finiteNumber(details?.responseStatus ?? details?.status);
  if (responseStatus === null && details?.responseBody === undefined) return null;
  const timestamp = parseTimestamp(details?.timestamp, now);
  return {
    method,
    requestUrl,
    pageUrl: safeText(details?.pageUrl || context.pageUrl),
    responseStatus,
    responseBody: details?.responseBody,
    tabId: normalizeTabId(context.tabId ?? details?.tabId),
    timeMs: timestamp,
    timestamp: new Date(timestamp).toISOString(),
    type: safeText(details?.type),
  };
}

export function findMatchingRecord(records, observed) {
  let best = null;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!record || String(record.method || "").toUpperCase() !== observed.method) continue;
    if (normalizeUrl(record.requestUrl) !== normalizeUrl(observed.requestUrl)) continue;
    if (observed.tabId !== null && normalizeTabId(record.tabId) !== observed.tabId) continue;
    const diff = Math.abs(Number(record.timeMs || 0) - observed.timeMs);
    if (diff > MATCH_WINDOW_MS) continue;
    const candidate = {
      record,
      hasResponseBody: record.responseBody !== undefined ? 1 : 0,
      diff,
      index,
    };
    if (!best || compareCandidate(candidate, best) < 0) best = candidate;
  }
  return best?.record || null;
}

export function createObservedRecord(requestId, observed) {
  return {
    requestId,
    timeMs: observed.timeMs,
    timestamp: observed.timestamp,
    tabId: observed.tabId,
    pageUrl: observed.pageUrl,
    method: observed.method,
    requestUrl: observed.requestUrl,
    requestBodyKeys: [],
    bodyShape: [],
    safeHints: {},
    requestBody: undefined,
    responseStatus: observed.responseStatus ?? undefined,
    responseBodyKeys: [],
    responseBody: undefined,
    errorText: undefined,
    type: observed.type || undefined,
  };
}

export function applyObservedResponse(record, observed, responseBodyKeys, responseBody) {
  if (typeof observed.pageUrl === "string" && observed.pageUrl) record.pageUrl = observed.pageUrl;
  if (observed.tabId !== null) record.tabId = observed.tabId;
  if (typeof observed.responseStatus === "number") record.responseStatus = observed.responseStatus;
  if (Array.isArray(responseBodyKeys) && responseBodyKeys.length > 0) {
    record.responseBodyKeys = mergeKeys(record.responseBodyKeys, responseBodyKeys);
  }
  if (responseBody !== undefined) record.responseBody = responseBody;
  if (!record.type && observed.type) record.type = observed.type;
}

function mergeKeys(existing, incoming) {
  return [...new Set([...(Array.isArray(existing) ? existing : []), ...incoming])].slice(0, 200);
}

function normalizeUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    parsed.hash = "";
    return parsed.href;
  } catch {
    return String(url || "");
  }
}

function safeUrl(url) {
  try {
    return new URL(String(url || ""), globalThis.location?.href || undefined).href;
  } catch {
    return "";
  }
}

function safeText(value) {
  return typeof value === "string" ? value : "";
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeTabId(tabId) {
  const id = Number(tabId);
  return Number.isInteger(id) && id >= 0 ? id : null;
}

function parseTimestamp(value, fallback) {
  const parsed = value instanceof Date
    ? value.getTime()
    : Number.isFinite(Number(value))
      ? Number(value)
      : Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function compareCandidate(left, right) {
  if (left.hasResponseBody !== right.hasResponseBody) return left.hasResponseBody - right.hasResponseBody;
  if (left.diff !== right.diff) return left.diff - right.diff;
  return right.index - left.index;
}
