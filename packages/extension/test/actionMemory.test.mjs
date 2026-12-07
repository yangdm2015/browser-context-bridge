import test from "node:test";
import assert from "node:assert/strict";
import {
  createActionMemory,
  isActionHostAllowed,
  normalizeActionConfig,
  sanitizeActionUrl,
} from "../src/actionMemory.mjs";

function fakeStorage() {
  const data = {};
  return {
    data,
    async get(keys) { return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, structuredClone(data[k])])); },
    async set(values) { Object.assign(data, structuredClone(values)); },
  };
}

const WORK = { enabled: true, includeHosts: ["code.example.org", "docs.example.com"], excludeHosts: ["sso.docs.example.com"] };

test("capture is off until configured", async () => {
  const memory = createActionMemory({ storage: fakeStorage() });
  assert.equal(await memory.record({ kind: "click", label: "Merge", url: "https://code.example.org/a/b/-/merge_requests/1" }), null);
  assert.equal(normalizeActionConfig({}).enabled, false);
});

test("allow-list matches host and subdomains, exclude wins, entertainment hosts are dropped", () => {
  const config = normalizeActionConfig(WORK);
  assert.equal(isActionHostAllowed("https://code.example.org/x", config), true);
  assert.equal(isActionHostAllowed("https://team.docs.example.com/docx/1", config), true);
  assert.equal(isActionHostAllowed("https://sso.docs.example.com/login", config), false);
  assert.equal(isActionHostAllowed("https://www.bilibili.com/video/1", config), false);
  assert.equal(isActionHostAllowed("https://evilcode.example.org.invalid/", config), false);
  assert.equal(isActionHostAllowed("chrome://extensions", config), false);
});

test("sensitive query values are redacted", () => {
  const url = sanitizeActionUrl("https://u:p@code.example.org/x?access_token=abc&tab=changes&code=9");
  assert.equal(url, "https://code.example.org/x?access_token=redacted&tab=changes&code=redacted");
});

test("click, submit and dwell are recorded with sequence numbers; values never kept", async () => {
  const storage = fakeStorage();
  const memory = createActionMemory({ storage, flushDelayMs: 1 });
  await memory.configure(WORK);
  const tabUrl = "https://code.example.org/g/p/-/merge_requests/7";
  const click = await memory.record({ kind: "click", label: "  Merge\n now ", element: "button", url: tabUrl, title: "MR !7" }, { tabUrl, tabId: 3 });
  assert.equal(click.label, "Merge now");
  assert.equal(click.seq, 1);
  assert.equal(click.tabId, 3);
  const submit = await memory.record({ kind: "submit", fields: ["title", "password", "title"], label: "Save", value: "secret", url: tabUrl }, { tabUrl });
  assert.deepEqual(submit.fields, ["title", "password"]);
  assert.equal("value" in submit, false);
  assert.equal(await memory.record({ kind: "dwell", activeMs: 500, url: tabUrl }, { tabUrl }), null, "short dwell dropped");
  const dwell = await memory.record({ kind: "dwell", activeMs: 65000, url: tabUrl }, { tabUrl });
  assert.equal(dwell.activeMs, 65000);
  assert.equal(await memory.record({ kind: "keypress", url: tabUrl }, { tabUrl }), null);
  const recent = await memory.getRecent({ afterSeq: 1 });
  assert.deepEqual(recent.events.map((e) => e.kind), ["submit", "dwell"]);
  assert.equal(recent.seq, 3);
  assert.ok(recent.instanceId);
});

test("tab URL decides the host; off-list tabs are ignored even if the page lies", async () => {
  const memory = createActionMemory({ storage: fakeStorage() });
  await memory.configure(WORK);
  assert.equal(await memory.record({ kind: "click", label: "x", url: "https://code.example.org/" }, { tabUrl: "https://www.bilibili.com/" }), null);
  const prev = await memory.record({ kind: "dwell", activeMs: 5000, url: "https://code.example.org/old" }, { tabUrl: "https://code.example.org/new" });
  assert.equal(prev.url, "https://code.example.org/old", "same-host previous route kept for SPA dwell");
});

test("events persist across service worker restarts and are capped", async () => {
  const storage = fakeStorage();
  const first = createActionMemory({ storage, maxEvents: 2, flushDelayMs: 1 });
  await first.configure(WORK);
  const tabUrl = "https://code.example.org/";
  for (const label of ["a", "b", "c"]) await first.record({ kind: "click", label, url: tabUrl }, { tabUrl });
  await first.flush();
  const second = createActionMemory({ storage });
  const recent = await second.getRecent({});
  assert.deepEqual(recent.events.map((e) => e.label), ["b", "c"]);
  assert.equal(recent.oldestSeq, 2);
  assert.equal(recent.instanceId, (await first.getRecent({})).instanceId);
  const next = await second.record({ kind: "click", label: "d", url: tabUrl }, { tabUrl });
  assert.equal(next.seq, 4);
});

test("disabling clears buffered events", async () => {
  const memory = createActionMemory({ storage: fakeStorage() });
  await memory.configure(WORK);
  await memory.record({ kind: "click", label: "a", url: "https://code.example.org/" }, { tabUrl: "https://code.example.org/" });
  await memory.configure({ enabled: false });
  assert.equal((await memory.getRecent({})).events.length, 0);
});
