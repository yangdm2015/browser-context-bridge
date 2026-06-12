const MAX_BODY_ITEMS = 80;
const MAX_KEY_LENGTH = 120;
const MAX_HINT_LENGTH = 160;
const SENSITIVE_KEY_RE = /(token|cookie|secret|password|passwd|authorization|auth|credential|session|csrf|prompt|content|message|markdown|code)/i;

export function extractRequestBodyShape(requestBody) {
  const items = new Map();
  addFormDataShape(requestBody?.formData, items);
  addJsonRaw(requestBody?.raw, {
    onValue(path, value) {
      addShape(items, path, value);
    },
  });
  return [...items.values()].sort((a, b) => a.path.localeCompare(b.path)).slice(0, MAX_BODY_ITEMS);
}

export function extractSafeRequestHints(requestBody, safeHintKeys = []) {
  const allowed = new Set((Array.isArray(safeHintKeys) ? safeHintKeys : [])
    .map((key) => sanitizeKey(key))
    .filter((key) => key && !isSensitiveKey(key)));
  if (allowed.size === 0) return {};
  const hints = {};
  const visit = (path, value) => {
    const key = sanitizeKey(path);
    const leaf = sanitizeKey(key.split(".").pop()?.replace(/\[\]$/, ""));
    if (!key || (!allowed.has(key) && !allowed.has(leaf)) || isSensitiveKey(key)) return;
    const hint = safeHintValue(value);
    if (hint !== undefined) hints[key] = hint;
  };
  addFormDataHints(requestBody?.formData, visit);
  addJsonRaw(requestBody?.raw, { onValue: visit });
  return hints;
}

function addFormDataShape(formData, items) {
  if (!formData || typeof formData !== "object" || Array.isArray(formData)) return;
  for (const key of Object.keys(formData)) addShape(items, key, firstFormValue(formData[key]));
}

function addFormDataHints(formData, visit) {
  if (!formData || typeof formData !== "object" || Array.isArray(formData)) return;
  for (const key of Object.keys(formData)) visit(key, firstFormValue(formData[key]));
}

function addJsonRaw(rawParts, visitor) {
  if (!Array.isArray(rawParts)) return;
  for (const part of rawParts) {
    const text = bytesToText(part?.bytes).trim();
    if (!text || !/^[\[{]/.test(text)) continue;
    try {
      collectJson(JSON.parse(text), "", visitor, 0);
    } catch (_) {}
  }
}

function collectJson(value, prefix, visitor, depth) {
  if (depth > 3 || value == null) return;
  if (prefix) visitor.onValue(prefix, value);
  if (Array.isArray(value)) {
    const nextPrefix = prefix ? `${prefix}[]` : "[]";
    for (const item of value.slice(0, 3)) collectJson(item, nextPrefix, visitor, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  for (const rawKey of Object.keys(value)) {
    const key = sanitizeKey(rawKey);
    if (!key) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    collectJson(value[rawKey], path, visitor, depth + 1);
  }
}

function addShape(items, rawPath, value) {
  if (items.size >= MAX_BODY_ITEMS) return;
  const path = sanitizeKey(rawPath);
  if (!path || items.has(path)) return;
  items.set(path, {
    path,
    type: valueType(value),
    sizeBucket: sizeBucket(value),
  });
}

function safeHintValue(value) {
  if (value == null) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > MAX_HINT_LENGTH) return undefined;
  return text;
}

function valueType(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function sizeBucket(value) {
  if (value == null) return "empty";
  const length = typeof value === "string"
    ? value.length
    : Array.isArray(value)
      ? value.length
      : typeof value === "object"
        ? Object.keys(value).length
        : 1;
  if (length === 0) return "empty";
  if (length <= 16) return "short";
  if (length <= 120) return "medium";
  return "long";
}

function firstFormValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function sanitizeKey(rawKey) {
  return String(rawKey || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_KEY_LENGTH);
}

function isSensitiveKey(key) {
  return SENSITIVE_KEY_RE.test(key);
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
