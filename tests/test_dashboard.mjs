// Run with node --experimental-default-type=module tests/test_dashboard.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as flush } from "node:timers/promises";

// Load the actual dashboard and API modules with a mock DOM and controlled HTTP responses.
const html = readFileSync(new URL("../extension/dashboard.html", import.meta.url), "utf8");
const elements = new Map();
for (const [, id] of html.matchAll(/ id="([^"]+)"/g)) {
  elements.set(id, {
    style: {}, classList: { add() {}, remove() {} }, querySelectorAll: () => [],
    addEventListener(event, listener) { this[event] = listener; }
  });
}
globalThis.document = { getElementById: id => elements.get(id), querySelectorAll: () => [] };
let focusDashboard;
globalThis.addEventListener = (event, fn) => { if (event === "focus") focusDashboard = fn; };
const storage = { config: { auth_token: "fixture", user_id: "user" } };
let storageChanged;
let beisenCookies = [{ name: "key-123456", value: "test", domain: "italent.cn" }];
globalThis.chrome = {
  storage: {
    local: {
      get: async () => storage,
      set: async data => {
        Object.assign(storage, data);
        storageChanged?.({ config: { newValue: data.config } }, "local");
      }
    },
    onChanged: { addListener(fn) { storageChanged = fn; } }
  },
  cookies: { getAll: async () => beisenCookies }
};

const requests = { tasks: [], types: [], filled: [], attendance: [], profile: [] };
let beisenRequestCount = 0;
globalThis.fetch = (url, options) => {
  if (new URL(url).hostname.endsWith(".italent.cn")) beisenRequestCount++;
  const body = options.body ? JSON.parse(options.body) : {};
  let queue;
  if (url.endsWith("/users/me")) queue = requests.profile;
  else if (url.endsWith("/onesql")) queue = requests.tasks;
  else if (body.query?.includes("alternativeIssueType")) queue = requests.types;
  else if (body.query?.includes("manhours(")) queue = requests.filled;
  else if (url.includes("/TableList?")) queue = requests.attendance;
  else throw new Error("Unexpected request " + url);
  return new Promise(resolve => queue.push({
    body, signal: options.signal, options,
    reply: (data, status = 200) => resolve({ ok: status === 200, status, text: async () => JSON.stringify(data) })
  }));
};
const taskRows = name => ({ data: [{ item: { uuid: "task", field001: name, field005: { category: "in_progress" } } }] });
const panel = elements.get("mainPanel");
const next = elements.get("btnNext");
const month = elements.get("monthInput");

await import("../extension/src/dashboard.js");
await flush();
assert.equal(storage.config.italent_user_id, "123456");
assert.equal(requests.attendance[0].body.search_data.items[0].value, "123456");
assert.ok(requests.attendance[0].signal instanceof AbortSignal);
const unestimatedTask = { item: { uuid: "unestimated", field001: "Task without estimate", field005: { category: "in_progress" } } };
requests.tasks[0].reply({ data: [...taskRows("First task").data, unestimatedTask,
  { item: { uuid: "third", field001: "Third task", field020: 100000, field005: { category: "in_progress" } } }] });
await flush();
assert.match(panel.innerHTML, /First task/);
assert.match(panel.innerHTML, /3 个/);
assert.equal(elements.get("userBadge").textContent, "ID: user");
assert.equal(requests.types.length, 0);
assert.match(panel.innerHTML, /col-filed">…</);
assert.equal(next.disabled, true);

const [year, monthNumber] = month.value.split("-").map(Number);
const timestamp = new Date(year, monthNumber - 1, 1, 12).getTime() / 1000;
requests.filled[0].reply({ data: { manhours: [{ type: "recorded", startTime: timestamp, hours: 250000, task: { uuid: "task" } }] } });
await flush();
assert.match(panel.innerHTML, /col-filed">2\.5h</);
assert.equal(elements.get("statFilled").textContent, "2.5h");
assert.equal(next.disabled, false); // Planning only needs tasks and recorded hours.
const group = {
  open: false, isConnected: true,
  addEventListener(event, listener) { this[event] = listener; },
  setOpen(open) { this.open = open; this.toggle(); }
};
elements.set("otherNormalTasks", group);
await next.click();
assert.match(panel.innerHTML, /data-task-uuid="task"/);
const [normalForm, overtimeForm] = panel.innerHTML.split("② 加班工时规划");
const [visibleRows, foldedRows] = normalForm.split('<details class="other-normal-tasks" id="otherNormalTasks">');
assert.match(visibleRows, /<\/tbody><\/table><\/div>$/);
assert.match(visibleRows, /data-task-uuid="task"/); // 本月已填 2.5h 的任务仍默认显示
assert.doesNotMatch(visibleRows, /data-task-uuid="unestimated"/);
assert.match(foldedRows, /<summary>.*其他任务（1）.*<\/summary>\s*<div[^>]*><table/);
assert.doesNotMatch(foldedRows, /class="col-(remain|filed)"/);
assert.match(foldedRows, /data-task-uuid="unestimated"\s+value="0"/);
assert.match(overtimeForm, /data-task-uuid="unestimated"\s+data-overtime="1"\s+value="0"/);

// Use the rendered inputs and the form's click/input handlers through to the preview.
const inputs = [...panel.innerHTML.matchAll(/<input\b[^>]*data-task-uuid="([^"]+)"([^>]*)>/g)].map(([, taskUuid, attrs]) => ({
  dataset: { taskUuid, overtime: attrs.includes('data-overtime="1"') ? "1" : undefined },
  value: attrs.match(/value="([^"]+)"/)[1],
  matches: selector => selector === "input[data-task-uuid]"
}));
panel.querySelectorAll = selector => selector === "input[data-task-uuid]" ? inputs : [];
group.setOpen(true);
const manualInput = inputs.find(input => input.dataset.taskUuid === "unestimated" && !input.dataset.overtime);
manualInput.value = "8";
panel.input({ target: manualInput });
const editingPanel = panel.innerHTML;
requests.attendance[0].reply({ biz_data: [] });
requests.profile[0].reply({ name: "Test" });
await flush();
assert.equal(panel.innerHTML, editingPanel);
assert.equal(elements.get("userBadge").textContent, "👤 Test");
group.setOpen(false);
group.setOpen(true);
assert.equal(manualInput.value, "8");
group.setOpen(false);
await next.click();
assert.match(panel.innerHTML, /本次新增 9\.0h，/); // 8h 手工填写 + 第三个任务默认 1h
const manualEntries = [...panel.innerHTML.matchAll(/<td style="text-align:right">([\d.]+)h<\/td>\s*<td>Task without estimate<\/td>/g)];
assert.equal(manualEntries.reduce((sum, match) => sum + Number(match[1]), 0), 8);
assert.ok(manualEntries.every(match => Number(match[1]) <= 8));
elements.delete("otherNormalTasks");
panel.querySelectorAll = () => [];

// Switch months twice. Resolve the older requests after the newer requests.
elements.get("btnNextMonth").click();
await flush();
assert.equal(elements.get("statFilled").textContent, "—");
assert.doesNotMatch(panel.innerHTML, /First task/);
elements.get("btnNextMonth").click();
await flush();
requests.tasks[2].reply(taskRows("Current month"));
requests.attendance[2].reply({ biz_data: [] });
await flush();
requests.filled[2].reply({ data: { manhours: null }, errors: [{ message: "Unavailable" }] });
await flush();
assert.match(panel.innerHTML, /Current month/);
assert.match(panel.innerHTML, /Unavailable.*重新加载/);
assert.equal(next.disabled, true); // Unknown filled hours must not be treated as zero.
const currentPanel = panel.innerHTML;
requests.tasks[1].reply(taskRows("Stale result"));
requests.filled[1].reply({ data: { manhours: [] } });
requests.attendance[1].reply({}, 502);
await flush();
assert.equal(panel.innerHTML, currentPanel);
assert.equal(next.disabled, true);

// Retry in the same month, then distinguish an empty list from a failed query.
elements.get("btnRefresh").click();
await flush();
requests.tasks[3].reply({ data: [] });
requests.filled[3].reply({ data: { manhours: [] } });
requests.attendance[3].reply({ biz_data: [] });
await flush();
assert.match(panel.innerHTML, /未找到活跃任务/);
assert.equal(next.disabled, false);
elements.get("btnRefresh").click();
await flush();
requests.tasks[4].reply({}, 401);
requests.filled[4].reply({ data: { manhours: [] } });
requests.attendance[4].reply({ biz_data: [] });
await flush();
assert.match(panel.innerHTML, /401/);
assert.equal(next.disabled, true);

const { checkItalentStatus } = await import("../extension/src/engine.js");
async function checkSkipped(cookies) {
  beisenCookies = cookies;
  const before = beisenRequestCount;
  assert.equal((await checkItalentStatus()).skipped, true);
  elements.get("btnRefresh").click();
  await flush();
  requests.tasks.at(-1).reply({ data: [] });
  requests.filled.at(-1).reply({ data: { manhours: [] } });
  await flush();
  assert.match(panel.innerHTML, /已跳过考勤/);
  assert.equal(next.disabled, false);
  assert.equal(beisenRequestCount, before);
}
await checkSkipped([]);
await checkSkipped([{ name: "vid", value: "visit", domain: "italent.cn" }]);  // 工号仍在缓存中
delete storage.config.italent_user_id;
await checkSkipped([{ name: "session", value: "session", domain: "italent.cn" }]); // 尚未同步工号
// All three tasks can be folded. Only their own table should have a header.
elements.get("btnRefresh").click();
await flush();
const allOther = [1, 2, 3].map(i => ({ item: { ...unestimatedTask.item, uuid: "other-" + i } }));
requests.tasks.at(-1).reply({ data: allOther });
requests.filled.at(-1).reply({ data: { manhours: [] } });
await flush();
await next.click();
const allOtherForm = panel.innerHTML.split("② 加班工时规划")[0];
const [beforeOther, otherDetails] = allOtherForm.split('<details class="other-normal-tasks" id="otherNormalTasks">');
assert.doesNotMatch(beforeOther, /<table/);
assert.match(otherDetails, /<summary>.*其他任务（3）/);
assert.equal((otherDetails.match(/data-task-uuid=/g) || []).length, 3);
beisenCookies = [{ name: "key-234567", value: "test", domain: "italent.cn" }];
elements.get("btnRefresh").click();
await flush();
assert.equal(requests.attendance.at(-1).body.search_data.items[0].value, "234567");
// Once monthly capacity is used, only overtime is available, even for the same task.
const [fullYear, fullMonth] = month.value.split("-").map(Number);
const capacity = parseFloat(elements.get("statCapacity").textContent);
requests.tasks.at(-1).reply({ data: [unestimatedTask] });
requests.filled.at(-1).reply({ data: { manhours: [{ type: "recorded", startTime: new Date(fullYear, fullMonth - 1, 1, 12).getTime() / 1000, hours: capacity * 100000 }] } });
requests.attendance.at(-1).reply({ biz_data: [] });
await flush();
await next.click();
const [fullNormal, fullOvertime] = panel.innerHTML.split("② 加班工时规划");
assert.match(fullNormal, /月度常规容量已满/);
assert.doesNotMatch(fullNormal, /data-task-uuid=/);
assert.match(fullOvertime, /data-task-uuid="unestimated"/);
assert.equal(requests.types.length, 0);

// Issue types are first needed when entering the transition step.
await next.click(); // preview
await next.click(); // confirm
await next.click(); // transitions, no entries to submit
assert.equal(requests.types.length, 1);
assert.match(requests.types[0].body.query, /uuid_in:\["unestimated"\]/);
assert.ok(requests.types[0].signal instanceof AbortSignal);
requests.types[0].reply({ data: { tasks: null } }, 503);
await flush();
assert.equal(next.disabled, false);
assert.match(panel.innerHTML, /状态流转已跳过/);

// An explicit start uses the returned issue type to choose the correct workflow.
document.body = { appendChild() {} };
document.createElement = () => ({ remove() {} });
globalThis.confirm = () => true;
storage.config.workflow = {
  Core: [{ status: "未开始", button: "Core start" }, { status: "进行中" }],
  Review: [{ status: "未开始", button: "Review start" }, { status: "进行中" }]
};
beisenCookies = [];
elements.get("btnRefresh").click();
await flush();
requests.tasks.at(-1).reply({ data: [{ item: { uuid: "todo", field001: "Todo", field005: { category: "to_do" } } }] });
requests.filled.at(-1).reply({ data: { manhours: [] } });
await flush();
assert.equal(next.disabled, false);
const workflowFetch = globalThis.fetch;
const mutations = [];
globalThis.fetch = async (url, options) => {
  if (url.endsWith("/transitions")) return { status: 200, text: async () => JSON.stringify([
    { name: "Core start", uuid: "wrong-step" }, { name: "Review start", uuid: "right-step" }
  ]) };
  if (url.endsWith("/new_transit")) {
    mutations.push(JSON.parse(options.body).transition_uuid);
    return { status: 204, text: async () => "" };
  }
  return workflowFetch(url, options);
};
const start = next.click();
assert.equal(next.disabled, true);
assert.deepEqual(mutations, []);
requests.types.at(-1).reply({ data: { tasks: [{ uuid: "todo", alternativeIssueType: { name: "Review" } }] } });
await start;
assert.deepEqual(mutations, ["right-step"]);
assert.match(panel.innerHTML, /② 加班工时规划/);
globalThis.fetch = workflowFetch;

// A provider-specific session cookie can be explicitly verified and then reused locally.
beisenCookies = [{ name: "tenant_session", value: "current", domain: "italent.cn" }];
const requestMock = globalThis.fetch;
let identityLookups = 0;
globalThis.fetch = async () => {
  identityLookups++;
  return { ok: true, text: async () => JSON.stringify({ StaffId: "345678" }) };
};
assert.equal((await checkItalentStatus(true)).userId, "345678");
assert.equal((await checkItalentStatus()).userId, "345678");
beisenCookies[0].value = "changed";
assert.equal((await checkItalentStatus()).skipped, true);
assert.equal(identityLookups, 1);
globalThis.fetch = requestMock;

// Returning from a signed-in portal recovers attendance without reloading ONES or relying on key-* cookies.
beisenCookies = [];
elements.get("btnRefresh").click();
await flush();
const counts = [requests.tasks.length, requests.filled.length];
requests.tasks.at(-1).reply({ data: [] });
requests.filled.at(-1).reply({ data: { manhours: [] } });
await flush();
assert.match(panel.innerHTML, /已跳过考勤.*打开北森.*重试考勤/);
const portal = { id: 5, url: "https://www.italent.cn/portal/iTalentHome/?xpuid=456789&quark_s=portal" };
const attendance = { id: 6, url: "https://www.italent.cn/portal/convoy/attendance?xpuid=456789" };
let pages = [{ id: 7, url: "https://www.italent.cn.example.test/portal/iTalentHome/?xpuid=999999" }];
chrome.tabs = { query: async () => pages };
assert.equal((await checkItalentStatus()).skipped, true);
pages.push(portal, attendance);
assert.equal((await checkItalentStatus()).userId, "456789");
focusDashboard();
await flush();
const indirect = requests.attendance.at(-1);
assert.equal(indirect.body.search_data.items[0].value, "456789");
assert.equal(indirect.options.credentials, "include");
assert.equal(indirect.options.headers.Cookie, undefined);
assert.equal(next.disabled, false);
let frameRequests = 0;
chrome.scripting = { executeScript: async ({ target, func, args }) => {
  assert.deepEqual(target, { tabId: 6, allFrames: true });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.location = new URL("https://www.italent.cn/portal/convoy/attendance");
    assert.equal(await func(...args), null);
    globalThis.location = new URL("https://cloud.italent.cn/attendance");
    globalThis.fetch = async (url, options) => {
      frameRequests++;
      assert.equal(new URL(url).pathname, "/api/v2/UI/TableList");
      assert.equal(options.credentials, "include");
      assert.equal(JSON.parse(options.body).search_data.items[0].value, "456789");
      const record = { SwipingCardDate: `${fullYear}/${fullMonth}/01`, WorkPeriod: "11", DateType: "工作日" };
      return { status: 200, text: async () => JSON.stringify({ biz_data: [record] }), url };
    };
    return [{ result: await func(...args) }];
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.location;
  }
} };
indirect.reply({}, 401);
await flush();
assert.equal(frameRequests, 1);
assert.match(panel.innerHTML, /已获取 2h 加班/);
assert.deepEqual([requests.tasks.length, requests.filled.length], counts);
assert.notEqual(storage.config.italent_user_id, "456789");

// A success-status response with no attendance list is still an error. Retry is attendance-only.
const retryAttendance = { addEventListener(event, listener) { this[event] = listener; } };
elements.set("btnRetryAttendance", retryAttendance);
elements.get("btnRefresh").click();
await flush();
requests.tasks.at(-1).reply({ data: [] });
requests.filled.at(-1).reply({ data: { manhours: [] } });
requests.attendance.at(-1).reply({ code: 200 });
await flush();
assert.match(panel.innerHTML, /不含考勤记录列表.*重试考勤/);
assert.equal(elements.get("statOvertime").textContent, "未获取");
retryAttendance.click();
await flush();
requests.attendance.at(-1).reply({ biz_data: [] });
await flush();
assert.match(panel.innerHTML, /已获取 0h 加班/);
assert.deepEqual([requests.tasks.length, requests.filled.length], counts.map(count => count + 1));
assert.equal(frameRequests, 1);
// A stuck response body for recorded hours must become a retryable error.
const { fetchFilled } = await import("../extension/src/engine.js");
const originalTimeout = AbortSignal.timeout;
AbortSignal.timeout = ms => originalTimeout(ms === 15000 ? 20 : ms);
globalThis.fetch = async (_url, { signal }) => ({
  status: 200,
  text: () => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
});
try {
  const filled = await fetchFilled(storage.config, "team", fullYear, fullMonth);
  assert.equal(filled.ok, false);
  assert.match(filled.reason, /超时/);
} finally {
  globalThis.fetch = requestMock;
  AbortSignal.timeout = originalTimeout;
}
console.log("Dashboard loading regressions passed.");
