// Run with node --experimental-default-type=module tests/test_login.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as flush } from "node:timers/promises";

const event = () => ({ addListener(fn) { this.fire = fn; } });
const config = { config: {} };
const session = {};
const storageArea = values => ({
  get: async () => ({ ...values }),
  set: async updates => Object.assign(values, updates),
  remove: async key => { delete values[key]; }
});
const tabs = [];
const italentTabs = [];
const navigation = [];
const tabTokens = new Map();
let onesCookies = [];
let italentCookies = [];
let tabQueries = 0;
let refreshedToken;
const visits = [];
globalThis.fetch = async (url, options) => {
  visits.push(url);
  if (url.endsWith("/auth/token/refresh")) {
    assert.equal(options.credentials, "include");
    return { ok: !!refreshedToken, json: async () => ({ data: { "ones-lt": refreshedToken } }) };
  }
  return { ok: true, url, text: async () => "" };
};
globalThis.chrome = {
  storage: { local: storageArea(config), session: storageArea(session) },
  runtime: { onInstalled: event(), onMessage: event() },
  cookies: { onChanged: event(), getAll: async ({ domain }) => {
    if (domain?.includes("reachauto")) return onesCookies;
    return domain === "italent.cn" ? italentCookies : [];
  } },
  alarms: { onAlarm: event() },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  windows: { update: async () => {} },
  tabs: {
    onUpdated: event(),
    query: async query => {
      if (Array.isArray(query.url) && query.url.every(url => url.includes(".italent.cn/"))) return [...italentTabs];
      tabQueries++;
      assert.equal(query.url, "https://ones.reachauto.com/*");
      return [...tabs];
    },
    create: async () => { const tab = { id: 1, windowId: 1 }; tabs.push(tab); return tab; },
    update: async (id, { url }) => navigation.push({ id, url })
  },
  scripting: { executeScript: async ({ target }) => [{ result: { tokens: tabTokens.get(target.tabId) || [] } }] }
};
await import("../extension/background.js");
await flush();
assert.deepEqual(visits, ["https://ones.reachauto.com/project/"]); // 后台启动零北森请求
async function connect() {
  return new Promise(resolve => chrome.runtime.onMessage.fire({ type: "connectOnes" }, {}, resolve));
}
const url = "https://ones.reachauto.com/project/";
const token = (uid, exp) => "h." + Buffer.from(JSON.stringify({ org_user_uuid: uid, exp })).toString("base64url") + ".s";
const later = Math.floor(Date.now() / 1000) + 3600;
const valid = token("userA", later);
const expired = token("userA", 1);

// All three silent paths work with zero ONES tabs, without even searching for one.
config.config = { user_id: "userA", user_name: "Test", auth_token: valid };
assert.deepEqual(await connect(), { synced: true });
config.config = {};
const getCookies = chrome.cookies.getAll;
chrome.cookies.getAll = query => {
  if ("partitionKey" in query) throw new TypeError("Partition query unsupported");
  return getCookies(query);
};
onesCookies = [
  { domain: "ones.reachauto.com", name: "ones-lt", value: "opaque-test-token" },
  { domain: "ones.reachauto.com", name: "ones-uid", value: "userA" }
];
assert.deepEqual(await connect(), { synced: true });
assert.equal(config.config.auth_token, "opaque-test-token");
assert.equal(config.config.user_id, "userA");
chrome.cookies.getAll = getCookies;
config.config = {};
onesCookies = [{ domain: "ones.reachauto.com", name: "ones-ids-sid", value: "live-session" }];
refreshedToken = valid;
assert.deepEqual(await connect(), { synced: true });
assert.equal(config.config.auth_token, valid);
assert.equal(config.config.user_id, "userA");
assert.equal(config.config.session_id, "live-session");
assert.equal(tabQueries, 0);
assert.equal(tabs.length, 0);
assert.deepEqual(navigation, []);

// A sign-in page becomes necessary when that session can no longer renew.
config.config = {};
refreshedToken = undefined;
assert.deepEqual(await connect(), { synced: false });
assert.deepEqual(navigation, [{ id: 1, url }]);
onesCookies = [];
tabTokens.set(1, [expired]);
await chrome.tabs.onUpdated.fire(1, { status: "complete" }, { url });
assert.equal(config.config.auth_token, undefined);
assert.deepEqual(await connect(), { synced: false }); // 复用现有标签页
assert.equal(tabs.length, 1);
assert.equal(session.pendingOnesLoginTab, 1);
tabTokens.set(1, [expired, valid]);
await chrome.tabs.onUpdated.fire(1, { status: "complete" }, { url: "https://login.example.test/" });
assert.equal(config.config.auth_token, undefined);
await chrome.tabs.onUpdated.fire(1, { status: "complete" }, { url });
assert.equal(config.config.auth_token, valid);
assert.equal(session.pendingOnesLoginTab, undefined);

const { checkAuth } = await import("../extension/src/engine.js");
onesCookies = [{ domain: "ones.reachauto.com", name: "ones-lt", value: expired }];
config.config.user_name = "Test";
assert.equal((await checkAuth()).authToken, valid);
config.config = {};
onesCookies = [];
tabs.unshift({ id: 2, active: true, windowId: 1 });
assert.deepEqual(await connect(), { synced: true }); // 首个页面无凭据，第二个可同步
assert.equal(navigation.length, 2);
assert.equal(tabs.length, 2);

// Exercise the actual popup button and its message handler together.
const popup = readFileSync(new URL("../extension/popup.html", import.meta.url), "utf8");
const elements = new Map();
for (const [, id] of popup.matchAll(/ id="([^"]+)"/g)) {
  elements.set(id, { style: {}, classList: { add() {} }, addEventListener(event, fn) { this[event] = fn; } });
}
globalThis.document = { getElementById: id => elements.get(id), querySelectorAll: () => [] };
chrome.runtime.getManifest = () => ({ version: "test" });
chrome.runtime.sendMessage = message => new Promise(resolve => chrome.runtime.onMessage.fire(message, {}, resolve));
onesCookies = [];
config.config = { user_name: "Test" };
await import("../extension/src/popup.js");
await flush();
const button = elements.get("btnConnectOnes");
assert.equal(button.style.display, "");
assert.equal(elements.has("btnSyncOnesTab"), false);
assert.equal(elements.has("btnLoginOnes"), false);
const click = button.click();
assert.equal(button.disabled, true);
assert.match(button.textContent, /连接中/);
await click;
assert.equal(config.config.auth_token, valid);
assert.equal(button.style.display, "none");
assert.equal(navigation.length, 2);
assert.ok(visits.every(url => !url.includes("italent.cn")));

// The Beisen popup shows the signed-in portal's name and reuses it only for the same staff ID.
const beisenRefresh = elements.get("btnRefresh");
const italentText = elements.get("italentText");
const executeOnesScript = chrome.scripting.executeScript;
const portalPath = "https://www.italent.cn/portal/iTalentHome/";
italentCookies = [{ name: "key-123456", value: "fixture", domain: "italent.cn" }];
italentTabs.push({ id: 3, url: `${portalPath}?xpuid=123456` });
let portalName = "测试用户";
chrome.scripting.executeScript = async ({ target, args, func }) => {
  assert.deepEqual(target, { tabId: 3 });
  const portalDocument = document;
  try {
    globalThis.document = { querySelector: selector => {
      assert.match(selector, /\.User__namearea/);
      return { textContent: ` ${portalName} ` };
    } };
    globalThis.location = new URL(`${portalPath}?xpuid=789012`);
    assert.equal(func(...args), ""); // Navigation since tab discovery must not return a different account's name.
    globalThis.location = new URL(italentTabs[0].url);
    return [{ result: func(...args) }];
  } finally {
    globalThis.document = portalDocument;
    delete globalThis.location;
  }
};
await beisenRefresh.click();
assert.match(italentText.textContent, / · 测试用户$/);
portalName = "新姓名";
await beisenRefresh.click();
assert.match(italentText.textContent, / · 新姓名$/);
italentTabs.length = 0;
await beisenRefresh.click();
assert.match(italentText.textContent, / · 新姓名$/);
italentCookies[0].name = "key-789012";
await beisenRefresh.click();
assert.match(italentText.textContent, /凭据已同步$/);
assert.doesNotMatch(italentText.textContent, /新姓名|789012/);
assert.ok(visits.every(url => !url.includes("italent.cn")));
italentCookies = [];
chrome.scripting.executeScript = executeOnesScript;

// A stalled response body must release the connection button and open sign-in.
const originalFetch = globalThis.fetch;
const stall = signal => new Promise((_, reject) => {
  signal.throwIfAborted();
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});
const refreshSignals = [];
globalThis.fetch = async (url, options) => {
  if (!url.endsWith("/auth/token/refresh")) return originalFetch(url, options);
  refreshSignals.push(options.signal);
  return { ok: true, json: () => stall(options.signal) };
};
config.config = { session_id: "expired-session" };
tabTokens.clear();
tabs.length = 0;
button.style.display = "";
const keepAlive = setTimeout(() => {}, 9000);
try {
  await button.click();
  assert.deepEqual(refreshSignals.map(s => s.aborted), [true]);
  assert.equal(tabs.length, 1);
  assert.equal(button.disabled, false);
  assert.match(elements.get("statusText").textContent, /完成登录/);

  // Bound the initial automatic probe even when headers arrived but HTML never finished.
  config.config = {};
  globalThis.fetch = async (url, { signal }) => ({ ok: true, url, text: () => stall(signal) });
  assert.equal((await checkAuth({ signal: AbortSignal.timeout(40) })).ok, false);
  globalThis.fetch = originalFetch;

  // One unresponsive tab must not prevent a second, signed-in tab from syncing.
  const execute = chrome.scripting.executeScript;
  tabs.unshift({ id: 2, active: true });
  chrome.scripting.executeScript = args => args.target.tabId === 2 ? new Promise(() => {}) : execute(args);
  tabTokens.set(1, [valid]);
  await button.click();
  assert.equal(config.config.auth_token, valid);
  assert.equal(button.style.display, "none");
  assert.equal(tabs.length, 2);

  chrome.runtime.sendMessage = async () => { throw Error("Worker unavailable"); };
  button.style.display = "";
  await button.click();
  assert.equal(button.disabled, false);
  assert.match(elements.get("statusText").textContent, /可重试/);
  assert.equal(elements.get("statusDetail").textContent, "Worker unavailable");
} finally {
  clearTimeout(keepAlive);
}
console.log("Login flow regressions passed.");
