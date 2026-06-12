const MAX_BODY_KEYS = 80;
const MAX_KEY_LENGTH = 120;

export function extractRequestBodyKeys(requestBody) {
  const keys = new Set();
  addFormDataKeys(requestBody?.formData, keys);
  addJsonRawKeys(requestBody?.raw, keys);
  return [...keys].sort();
}

function addFormDataKeys(formData, keys) {
  if (!formData || typeof formData !== "object" || Array.isArray(formData)) return;
  for (const key of Object.keys(formData)) addKey(keys, key);
}

function addJsonRawKeys(rawParts, keys) {
  if (!Array.isArray(rawParts)) return;
  for (const part of rawParts) {
    if (keys.size >= MAX_BODY_KEYS) return;
    const text = bytesToText(part?.bytes).trim();
    if (!text || !/^[\[{]/.test(text)) continue;
    try {
      collectJsonKeys(JSON.parse(text), "", keys, 0);
    } catch (_) {}
  }
}

function collectJsonKeys(value, prefix, keys, depth) {
  if (keys.size >= MAX_BODY_KEYS || depth > 3 || value == null) return;
  if (Array.isArray(value)) {
    const nextPrefix = prefix ? `${prefix}[]` : "[]";
    for (const item of value.slice(0, 3)) collectJsonKeys(item, nextPrefix, keys, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  for (const rawKey of Object.keys(value)) {
    const key = sanitizeKey(rawKey);
    if (!key) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    addKey(keys, path);
    const child = value[rawKey];
    if (child && typeof child === "object") collectJsonKeys(child, path, keys, depth + 1);
    if (keys.size >= MAX_BODY_KEYS) return;
  }
}

function bytesToText(bytes) {
  if (!bytes) return "";
  if (typeof bytes === "string") return bytes;
  try {
    const view = toUint8Array(bytes);
    return view ? new TextDecoder("utf-8").decode(view) : "";
  } catch {
    return "";
  }
}

function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (Array.isArray(bytes)) return Uint8Array.from(bytes);
  return null;
}

function addKey(keys, rawKey) {
  if (keys.size >= MAX_BODY_KEYS) return;
  const key = sanitizeKey(rawKey);
  if (key) keys.add(key);
}

function sanitizeKey(rawKey) {
  return String(rawKey || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_KEY_LENGTH);
}
