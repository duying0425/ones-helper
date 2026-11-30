// api.js — ONES / 北森 HTTP 请求封装（移植自 Python _request/_graphql 等）
// 浏览器扩展中 fetch 自带 Cookie（同域），但仍需手动注入 Authorization / Ones-User-Id
import { saveConfig } from "./config.js";

const BASE_URL = "https://ones.reachauto.com/project/api/project";
const OQL_BASE = "https://ones.reachauto.com/project/api/ones-project";
const GRAPHQL_PATH = "/team/{team}/items/graphql";

const ITALENT_PORTAL = "https://www.italent.cn";
const ITALENT_CLOUD = "https://cloud.italent.cn";

// === Cookie 操作 ===

// 对没有 AbortSignal 参数的浏览器 API 限制等待时间。
export function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function readOnesCookies() {
  const allCookies = [];
  const seen = new Set();

  const addCookie = (c) => {
    if (!c || !c.name) return;
    const k = `${c.name}@${c.domain}@${c.path}`;
    if (!seen.has(k)) {
      seen.add(k);
      allCookies.push(c);
    }
  };

  const queries = [
    { url: "https://ones.reachauto.com/project/" },
    { domain: "ones.reachauto.com" },
    { domain: "reachauto.com" },
    { domain: "reachauto.com", partitionKey: {} }
  ];
  const reads = await Promise.allSettled(queries.map(async q =>
    withTimeout(chrome.cookies.getAll(q), 1000)
  ));
  for (const read of reads) {
    if (read.status === "fulfilled" && Array.isArray(read.value)) {
      for (const c of read.value) addCookie(c);
    }
  }

  // 过滤 reachauto 相关
  const ones = allCookies.filter(c => /^(?:\.)?(?:ones\.|vpn\.)?reachauto\.com$/i.test(c.domain));

  const map = {};
  for (const c of ones) map[c.name] = c.value;

  // 1. 查找名称形如 ones-lt / ones_lt / token 的 Cookie
  let bestToken = map["ones-lt"] || map["ones_lt"] || map["token"] || map["access_token"] || "";

  // 2. 遍历所有 JWT 候选 Token (形如 eyJ...)，优先挑选未过期、且过期时间最晚的合法 Token
  const jwtCandidates = ones.filter(c => c.value?.startsWith("eyJ") && jwtUserId(c.value));
  if (jwtCandidates.length > 0) {
    const now = Math.floor(Date.now() / 1000);
    let maxExp = 0;
    for (const c of jwtCandidates) {
      const exp = jwtExp(c.value);
      if (exp > now) {
        if (exp > maxExp) {
          maxExp = exp;
          bestToken = c.value;
        }
      } else if (!bestToken) {
        bestToken = c.value;
      }
    }
  }

  if (bestToken) map["ones-lt"] = bestToken;

  const authToken = bestToken || "";
  const userId = jwtUserId(authToken) || map["ones-uid"] || map["ones_uid"] || "";

  return {
    auth_token: authToken,
    session_id: map["ones-ids-sid"] || map["session_id"] || "",
    user_id: userId,
    org_uuid: map["ones-org-uuid"] || "6ZKXo9yg",
    raw: map,
    cookieNames: Object.keys(map),
    hasAnyCookie: ones.length > 0,
    allCookieCount: ones.length
  };
}

// 从浏览器读取北森考勤系统的 Cookie
export async function readItalentCookies() {
  const queries = [
    { domain: "italent.cn" },
    { domain: "italent.cn", partitionKey: { topLevelSite: "https://italent.cn" } }
  ];
  const allCookies = [];
  const seen = new Set();
  const reads = await Promise.allSettled(queries.map(async q =>
    withTimeout(chrome.cookies.getAll(q), 1000)
  ));
  for (const read of reads) {
    if (read.status !== "fulfilled") continue;
    for (const c of read.value || []) {
      const key = `${c.name}@${c.domain}@${c.path}`;
      if (!seen.has(key)) {
        seen.add(key);
        allCookies.push(c);
      }
    }
  }

  const raw = {};
  const parts = [];
  let detectedUserId = "";
  for (const c of allCookies) {
    raw[c.name] = c.value;
    parts.push(`${c.name}=${c.value}`);
    // 关键加速：北森 Cookie 中形如 key-613220945 的键名直接包含员工工号，直读无需任何网络探测！
    if (!detectedUserId) {
      const m = c.name.match(/^key-(\d{6,12})$/);
      if (m && c.value) detectedUserId = m[1];
    }
  }
  return {
    cookieStr: parts.join("; "),
    hasCookie: allCookies.length > 0,
    quark_s: raw["quark_s"] || raw["_quark_s"] || "",
    vid: raw["vid"] || raw["_vid"] || "",
    userId: detectedUserId,
    raw
  };
}

async function readItalentPages() {
  try {
    const tabs = await withTimeout(chrome.tabs.query({ url: [`${ITALENT_PORTAL}/portal/*`, `${ITALENT_CLOUD}/attendance*`] }), 1000);
    return tabs.flatMap(tab => {
      if (!tab.url || tab.discarded || tab.frozen || tab.incognito) return [];
      const url = new URL(tab.url);
      const portalAttendance = url.origin === ITALENT_PORTAL && /^\/portal\/convoy\/attendance\/?$/i.test(url.pathname);
      const cloudAttendance = url.origin === ITALENT_CLOUD && /^\/attendance(?:\/|$)/i.test(url.pathname);
      const portalHome = url.origin === ITALENT_PORTAL && /^\/portal\/iTalentHome\/?$/i.test(url.pathname);
      if (!portalHome && !portalAttendance && !cloudAttendance) return [];
      const id = url.searchParams.get("xpuid") || "";
      return [{ tabId: tab.id, userId: /^\d{6,12}$/.test(id) ? id : "", portalHome, attendance: portalAttendance || cloudAttendance }];
    });
  } catch {
    return [];
  }
}

export async function readItalentDisplayName(userId, refresh = false) {
  if (!userId) return "";
  const { italentDisplayName } = await chrome.storage.local.get("italentDisplayName");
  const cachedName = italentDisplayName?.userId === userId ? italentDisplayName.name : "";
  if ((cachedName && !refresh) || !chrome.scripting) return cachedName;

  const pages = (await readItalentPages()).filter(page => page.portalHome && page.userId === userId);
  const names = await Promise.all(pages.map(async page => {
    try {
      const [frame] = await withTimeout(chrome.scripting.executeScript({
        target: { tabId: page.tabId },
        args: [userId],
        func: expectedUserId => {
          if (location.origin !== "https://www.italent.cn" || !/^\/portal\/iTalentHome\/?$/i.test(location.pathname) ||
              new URLSearchParams(location.search).get("xpuid") !== expectedUserId) return "";
          return document.querySelector(".Header__User--rectangle .User__namearea .namearea__content > span")?.textContent.trim() || "";
        }
      }), 1000);
      return frame?.result;
    } catch {
      return "";
    }
  }));
  const name = names.find(value => value && value !== userId);
  if (!name || name === cachedName) return cachedName;
  await chrome.storage.local.set({ italentDisplayName: { userId, name } });
  return name;
}

// 没有员工标记的登录方式，通过上次主动同步的会话认出用户。只保存摘要。
async function italentSessionSignature(raw) {
  const entries = Object.entries(raw).filter(([name, value]) =>
    value && !/^(?:_?vid$|_?quark_s$|_ga(?:_|$)|_gid$)/i.test(name)
  ).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return "";
  const bytes = new TextEncoder().encode(JSON.stringify(entries));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function readItalentCredentials(cfg, sync = false) {
  const cookies = await readItalentCookies();
  let userId = cookies.userId;
  let userText = userId === cfg.italent_user_id ? cfg.italent_user_text : "";
  let signature = "";
  if (!userId) {
    // 已登录的门户和出勤页面会在 URL 中带上员工 ID。仅使用当前标签页的值。
    const ids = new Set((await readItalentPages()).map(page => page.userId).filter(Boolean));
    if (ids.size === 1) {
      const [pageUserId] = ids;
      return { ...cookies, userId: pageUserId, userText: pageUserId };
    }
    if (!cookies.hasCookie) return null;
    if (!sync && !cfg.italent_session_signature) return null;
    signature = await italentSessionSignature(cookies.raw);
    if (!signature) return null;
    if (cfg.italent_user_id && signature === cfg.italent_session_signature) {
      userId = cfg.italent_user_id;
      userText = cfg.italent_user_text;
    } else if (sync) {
      const identity = await detectItalentUser(cookies.cookieStr, false, AbortSignal.timeout(15000));
      userId = identity?.userId;
      userText = identity?.userText;
    }
  }
  if (!userId) return null;
  userText ||= userId;
  if (cfg.italent_user_id !== userId || cfg.italent_user_text !== userText ||
      (cfg.italent_session_signature || "") !== signature) {
    await saveConfig({ italent_user_id: userId, italent_user_text: userText, italent_session_signature: signature });
  }
  return { ...cookies, userId, userText };
}

// 自动探测北森当前登录用户的 ID 和显示名
// 策略：优先从 Cookie 中解析 key-<StaffId>；如果已存在则0毫秒返回
export async function detectItalentUser(cookieStr = "", debug = false, signal) {
  // 1. 优先直接从 Cookie 字符串中解析 key-<StaffId>（极速，0毫秒开销，与命令行一致）
  if (cookieStr) {
    const m = cookieStr.match(/(?:^|;\s*)key-(\d{6,12})=/);
    if (m) {
      if (debug) console.log(`  [Italent] 直接从 Cookie 解析到工号: ${m[1]}`);
      return { userId: m[1], userText: m[1] };
    }
  }
  // 北森用户信息接口候选（按可能性排序）
  const userApis = [
    "https://cloud.italent.cn/api/v1/User/GetUserInfo",
    "https://www.italent.cn/api/v1/User/GetUserInfo",
    "https://cloud.italent.cn/api/v2/User/GetCurrentUser",
    "https://www.italent.cn/api/v2/User/GetCurrentUser"
  ];
  const headers = {
    "Accept": "application/json, text/plain, */*",
    "X-Sourced-By": "ajax"
  };
  for (const url of userApis) {
    if (signal?.aborted) return null;
    try {
      if (debug) console.log(`  [Italent] 尝试探测用户: ${url}`);
      const resp = await fetch(url, {
        method: "GET",
        headers,
        signal,
        credentials: "include"   // 扩展有 host_permissions，会自动带 cookie
      });
      if (!resp.ok) continue;
      const text = await resp.text();
      if (debug) console.log(`  [Italent] 响应: ${text.slice(0, 200)}`);
      let data;
      try { data = JSON.parse(text); } catch (e) { continue; }

      // 在 JSON 中递归查找可能的用户 ID 字段
      const idFields = ["StaffId", "StaffID", "staffId", "userId", "UserID", "id", "Id", "EmployeeId", "EmpCode"];
      const nameFields = ["Name", "DisplayName", "name", "UserName", "RealName", "nickName"];
      const found = findFields(data, idFields, nameFields);
      if (found) return found;
    } catch (e) {
      continue;
    }
  }

  // 降级：fetch 北森首页 HTML，尝试从内嵌的 JS 全局变量中提取
  if (signal?.aborted) return null;
  try {
    if (debug) console.log("  [Italent] 降级：解析首页 HTML");
    const resp = await fetch("https://www.italent.cn/", { credentials: "include", signal });
    if (resp.ok) {
      const html = await resp.text();
      // 北森 SPA 通常在 HTML 中嵌入 window.__INITIAL_STATE__ 或类似变量
      const idMatch = html.match(/(?:userId|StaffId|staffId|empId)["':\s]+["']?([^"'&\s,}]+)/i);
      const nameMatch = html.match(/(?:userName|name|displayName|realName)["':\s]+["']([^"'&]{1,50})["']/i);
      if (idMatch) {
        return { userId: idMatch[1], userText: nameMatch ? nameMatch[1] : idMatch[1] };
      }
    }
  } catch (e) { /* ignore */ }

  return null;
}

// 在 JSON 中递归查找用户 ID 和名称字段
function findFields(obj, idFields, nameFields, depth = 0) {
  if (depth > 5 || !obj || typeof obj !== "object") return null;
  let userId = "", userText = "";
  function walk(o) {
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      if (!userId && idFields.includes(k) && v) {
        userId = String(v);
      }
      if (!userText && nameFields.includes(k) && v) {
        userText = String(v);
      }
      if (userId && userText) return;
      if (v && typeof v === "object") walk(v);
    }
  }
  walk(obj);
  if (userId) return { userId, userText: userText || userId };
  return null;
}

// 从 JWT 中解析过期时间戳（秒），失败返回 0
export function jwtExp(token) {
  try {
    const payload = token.split(".")[1];
    const padded = payload + "=".repeat((4 - payload.length % 4) % 4);
    const json = JSON.parse(atob(padded.replace(/-/g, "+").replace(/_/g, "/")));
    return json.exp || 0;
  } catch (e) {
    return 0;
  }
}

// 从 JWT 解析 org_user_uuid（用于 API 请求头）
export function jwtUserId(token) {
  try {
    const payload = token.split(".")[1];
    const padded = payload + "=".repeat((4 - payload.length % 4) % 4);
    const json = JSON.parse(atob(padded.replace(/-/g, "+").replace(/_/g, "/")));
    return json.org_user_uuid || json.user_uuid || "";
  } catch (e) {
    return "";
  }
}

// 组装 Cookie 字符串（与 Python 命令行模式 _build_cookie 保持一致）
export function buildCookieStr(cfg) {
  const token = cfg.auth_token || "";
  const sid = cfg.session_id || "";
  const parts = [];
  if (token) parts.push(`ones-lt=${token}`);
  if (sid) parts.push(`ones-ids-sid=${sid}`);
  parts.push("ones-lang=zh");
  parts.push("ones-region-uuid=default");
  parts.push(`ones-org-uuid=${cfg.org_uuid || "6ZKXo9yg"}`);
  return parts.join("; ");
}

// 用 session_id 刷新 ones-lt token，返回新 token 或 null
export async function tryRefreshToken(cfg, signal = AbortSignal.timeout(8000)) {
  const refreshUrls = [
    "https://ones.reachauto.com/project/api/auth/token/refresh",
    "https://ones.reachauto.com/project/api/auth/sso/token",
    "https://ones.reachauto.com/ones/project/api/auth/token"
  ];
  const headers = {
    "Content-Type": "application/json",
    "Origin": "https://ones.reachauto.com",
    "Referer": "https://ones.reachauto.com/project/"
  };
  const cookieStr = buildCookieStr(cfg);
  if (cookieStr) {
    headers["Cookie"] = cookieStr;
  }

  for (const url of refreshUrls) {
    if (signal.aborted) break;
    try {
      const resp = await fetch(url, { method: "GET", headers, credentials: "include", signal });
      if (!resp.ok) continue;
      const data = await resp.json();
      const payload = data.data || data;
      const newToken = payload["ones-lt"] || payload.access_token || data.access_token;
      if (newToken) return newToken;
    } catch (e) {
      continue;
    }
  }
  return null;
}

// === 通用请求 ===

// ONES API 请求：完全匹配 CLI 命令行模式 _request
// 同时带上 Authorization, Ones-User-Id, Cookie, Origin, Referer Headers
export async function request(cfg, method, url, body = null, debug = false, signal) {
  const headers = {
    "Content-Type": "application/json;charset=UTF-8",
    "Origin": "https://ones.reachauto.com",
    "Referer": "https://ones.reachauto.com/project/"
  };
  // 如果有 token，加上 Authorization
  if (cfg.auth_token) {
    headers["Authorization"] = `Bearer ${cfg.auth_token}`;
  }
  if (cfg.user_id) {
    headers["Ones-User-Id"] = cfg.user_id;
  }
  const cookieStr = buildCookieStr(cfg);
  if (cookieStr) {
    headers["Cookie"] = cookieStr;
  }

  const opts = { method, headers, credentials: "include", signal };
  if (body) opts.body = JSON.stringify(body);

  if (debug) console.log(`  [${method}] ${url}`, body ? JSON.stringify(body).slice(0, 400) : "");

  try {
    const resp = await fetch(url, opts);
    const text = await resp.text();
    if (debug) console.log(`  [状态] ${resp.status}  [响应] ${text.slice(0, 500)}`);
    let data = {};
    if (text.trim()) {
      try { data = JSON.parse(text); } catch (e) { data = { _raw: text }; }
    }
    return { code: resp.status, data };
  } catch (e) {
    if (signal?.aborted) throw new Error("ONES 请求超时");
    if (debug) console.log(`  [异常] ${e.message}`);
    return { code: 0, data: {} };
  }
}

// GraphQL 请求
export async function gql(cfg, teamUuid, query, tag = "", debug = false, signal) {
  let url = `${BASE_URL}${GRAPHQL_PATH.replace("{team}", teamUuid)}`;
  if (tag) url += `?t=${tag}`;
  const { code, data } = await request(cfg, "POST", url, { query }, debug, signal);
  if (code === 200 && data && data.data !== undefined) return data.data;
  if (debug && code !== 200) console.log(`  [GraphQL 失败] code=${code}`);
  return null;
}

// OQL 请求
export async function oql(cfg, teamUuid, query, debug = false, signal) {
  const url = `${OQL_BASE}/team/${teamUuid}/workitems/onesql`;
  const { code, data } = await request(cfg, "POST", url, { query }, debug, signal);
  return { code, data };
}

// === 业务接口 ===

const CAT_CN = { to_do: "未开始", in_progress: "进行中", done: "已完成" };

// 获取 ONES 当前登录用户的姓名
// 策略1: 直接请求 ONES 官方用户信息 API: /project/api/project/users/me
// 策略2: 从 JWT token payload 中提取
// 策略3: 降级探测 HTML 及其他 me 接口变体
export async function fetchOnesUserName(cfg, debug = false) {
  // 策略1: 直接调用官方用户信息 API
  try {
    const url = "https://ones.reachauto.com/project/api/project/users/me";
    const { code, data } = await request(cfg, "GET", url, null, debug, AbortSignal.timeout(5000));
    if (code === 200 && data) {
      const user = data.data || data.user || data;
      if (user && typeof user === "object") {
        const name = user.name || user.nickname || user.realName || user.displayName || "";
        const email = user.email || user.mail || "";
        if (name) return { name, email, source: "api_users_me" };
      }
    }
  } catch (e) { /* ignore */ }

  // 策略2: 从 JWT token 的 payload 中提取用户名
  if (cfg.auth_token) {
    try {
      const payload = cfg.auth_token.split(".")[1];
      const padded = payload + "=".repeat((4 - payload.length % 4) % 4);
      const bytes = Uint8Array.from(atob(padded.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
      const json = JSON.parse(new TextDecoder().decode(bytes));
      const name = json.name || json.nickname || json.realName || json.displayName
                || json.user_name || json.userName || json.fullname || json.fullName || "";
      const email = json.email || json.mail || "";
      if (name) return { name, email, source: "jwt" };
    } catch (e) { /* ignore */ }
  }

  // 策略3: 从 ONES 主页 HTML 中提取用户名
  try {
    const resp = await fetch("https://ones.reachauto.com/project/", {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      signal: AbortSignal.timeout(5000)
    });
    if (resp.ok) {
      const html = await resp.text();
      const fieldPatterns = [
        /"realName"\s*:\s*"([\u4e00-\u9fa5a-zA-Z][\u4e00-\u9fa5a-zA-Z\s]{1,29})"/,
        /"displayName"\s*:\s*"([\u4e00-\u9fa5a-zA-Z][\u4e00-\u9fa5a-zA-Z\s]{1,29})"/,
        /"nickname"\s*:\s*"([\u4e00-\u9fa5a-zA-Z][\u4e00-\u9fa5a-zA-Z\s]{1,29})"/,
        /"userName"\s*:\s*"([\u4e00-\u9fa5a-zA-Z][\u4e00-\u9fa5a-zA-Z\s]{1,29})"/,
        /"name"\s*:\s*"([\u4e00-\u9fa5]{2,10})"/,
      ];
      for (const p of fieldPatterns) {
        const m = html.match(p);
        if (m && m[1]) return { name: m[1], email: "", source: "html" };
      }
    }
  } catch (e) { /* ignore */ }

  return null;
}

// GraphQL 补全任务的 issue_type
export async function fetchIssueTypes(cfg, teamUuid, tasks, debug = false) {
  if (!tasks.length) return;
  const uuidMap = new Map(tasks.map(t => [t.uuid, t]));
  const q = `{ tasks(filter:{uuid_in:${JSON.stringify([...uuidMap.keys()])}},limit:200){ uuid alternativeIssueType { name } } }`;
  const gdata = await gql(cfg, teamUuid, q, "", debug, AbortSignal.timeout(8000));
  if (!Array.isArray(gdata?.tasks)) throw new Error("未能读取任务类型");
  for (const t of gdata.tasks) {
    if (uuidMap.has(t.uuid)) {
      uuidMap.get(t.uuid)._issue_type = (t.alternativeIssueType || {}).name || "";
    }
  }
}

// OQL 查询我负责的未完成任务
export async function fetchTasks(cfg, teamUuid, debug = false) {
  if (debug) console.log("\n[DEBUG] OQL 查询我负责的未完成任务...");

  const oqlQuery = (
    "select uid(uuid,field001,field006.uuid,field006.name," +
    "field005.uuid,field005.name,field005.category," +
    "toDate(field027),toDate(field028),field019,field020) " +
    "from issue " +
    "where uid(field017) IN (uid('to_do'), uid('in_progress')) " +
    "AND uid(field004) IN (currentUser()) " +
    "order by field009 desc " +
    "limit 0, 200"
  );
  const signal = AbortSignal.timeout(15000);
  const { code, data } = await oql(cfg, teamUuid, oqlQuery, debug, signal);

  if (code === 200 && Array.isArray(data.data)) {
    const tasks = [];
    for (const row of data.data) {
      const item = row.item || {};
      const uuid = item.uuid || "";
      const name = item.field001 || "未命名";
      const proj = item.field006 || {};
      const pname = proj.name || "";
      const status = item.field005 || {};
      const cat = status.category || "";
      const sname = status.name || CAT_CN[cat] || cat;
      const suuid = status.uuid || "";
      const remaining = (item.field020 || 0) / 100000.0;
      const actual = (item.field019 || 0) / 100000.0;
      const estimated = Math.round((actual + remaining) * 10) / 10;
      const planStart = item.field027 || "";
      const planEnd = item.field028 || "";
      tasks.push({
        uuid,
        summary: name,
        _proj: pname,
        _display: pname ? `[${pname}] ${name}` : name,
        _done: false,
        _remaining: remaining,
        _estimated: estimated,
        _actual: actual,
        _plan_start: planStart,
        _plan_end: planEnd,
        _category: cat,
        _status_name: sname,
        _status_uuid: suuid,
        _issue_type: ""
      });
    }
    return { tasks, code: 200, reason: "" };
  }

  // OQL 失败 —— 区分认证失败 vs 其他错误
  if (code === 401 || code === 403) {
    return { tasks: [], code, reason: `OQL 认证失败（HTTP ${code}），token 无效或已过期` };
  }
  if (code === 404) {
    return { tasks: [], code, reason: `OQL 接口 404，team_uuid 可能不对：${teamUuid}` };
  }
  if (code === 0) {
    return { tasks: [], code, reason: "OQL 请求失败（网络错误或被 CORS 拦截）" };
  }

  // fallback: GraphQL
  if (debug) console.log(`  OQL 失败(${code})，降级到 GraphQL...`);
  const q = `{ tasks(filter:{assign:{uuid_in:["${cfg.user_id}"]}}, limit:50) { uuid summary project { uuid name } } }`;
  const gdata = await gql(cfg, teamUuid, q, "", debug, signal);
  if (gdata && gdata.tasks) {
    const tasks = gdata.tasks.map(t => {
      const pname = (t.project || {}).name || "";
      return {
        uuid: t.uuid,
        summary: t.summary,
        _proj: pname,
        _display: pname ? `[${pname}] ${t.summary}` : t.summary,
        _done: false,
        _category: "",
        _status_name: "",
        _status_uuid: "",
        _issue_type: ""
      };
    });
    return { tasks, code: 200, reason: "" };
  }
  return { tasks: [], code, reason: `OQL/GraphQL 均失败（HTTP ${code}）` };
}

// GraphQL 查询指定 UUID 列表的任务详情（用于展示已完成任务工时明细）
export async function fetchTasksByUuids(cfg, teamUuid, uuids, debug = false) {
  if (!uuids.length) return {};
  const uuidList = uuids.join('","');
  const q = `{ tasks(filter:{uuid_in:["${uuidList}"]},limit:200){ uuid summary project { uuid name } status { uuid name category } } }`;
  const gdata = await gql(cfg, teamUuid, q, "", debug);
  const result = {};
  for (const t of (gdata && gdata.tasks) || []) {
    const uuid = t.uuid || "";
    const proj = (t.project || {}).name || "";
    const sinfo = t.status || {};
    result[uuid] = {
      uuid,
      summary: t.summary || "",
      _proj: proj,
      _status_name: sinfo.name || "",
      _category: sinfo.category || "",
      _remaining: 0.0
    };
  }
  return result;
}

// GraphQL 查询当月已填工时
// 返回 {dateStr: hours, ..., _by_task: {task_uuid: hours}} 或 null
export async function fetchFilledHours(cfg, teamUuid, year, month, debug = false) {
  const uid = cfg.user_id || "";
  const q = `{ manhours(filter:{ owner:{uuid_in:["${uid}"]} } orderBy:{ startTime:DESC } limit:500) { uuid startTime hours type task { uuid } } }`;
  const url = `${BASE_URL}${GRAPHQL_PATH.replace("{team}", teamUuid)}`;
  const { code, data } = await request(cfg, "POST", url, { query: q }, debug, AbortSignal.timeout(15000));
  if (code !== 200) throw new Error(code ? `HTTP ${code}` : "无法连接 ONES");
  if (data?.errors?.length || !Array.isArray(data?.data?.manhours)) {
    throw new Error(data?.errors?.[0]?.message || "ONES 未返回已填工时");
  }

  const byDate = {};
  const byTask = {};
  for (const mh of data.data.manhours) {
    if (mh.type !== "recorded") continue;
    const ts = mh.startTime || 0;
    if (!ts) continue;
    const d = new Date(ts * 1000);
    if (d.getFullYear() !== year || (d.getMonth() + 1) !== month) continue;
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const h = (mh.hours || 0) / 100000.0;
    byDate[dateStr] = (byDate[dateStr] || 0.0) + h;
    const tuuid = (mh.task || {}).uuid || "";
    if (tuuid) byTask[tuuid] = (byTask[tuuid] || 0.0) + h;
  }
  byDate._by_task = byTask;
  return byDate;
}

// 添加工时（GraphQL mutation）
// 注意：GraphQL 规范要求使用 $var 变量时必须在 mutation 头部声明类型，且参数间用逗号分隔
const ADD_MANHOUR_QUERY = `
  mutation AddManhour(
    $mode: String!,
    $owner: String!,
    $task: String!,
    $type: String!,
    $start_time: Int!,
    $hours: Int!,
    $description: String!
  ) {
    addManhour(mode: $mode, owner: $owner, task: $task, type: $type,
               start_time: $start_time, hours: $hours, description: $description) {
      key
    }
  }
`;

export async function submitEntry(cfg, teamUuid, entry, debug = false) {
  // entry.date 是 "YYYY-MM-DD" 字符串
  const dt = new Date(`${entry.date}T09:00:00`);
  const url = `${BASE_URL}${GRAPHQL_PATH.replace("{team}", teamUuid)}?t=AddManhour`;
  const body = {
    query: ADD_MANHOUR_QUERY,
    variables: {
      mode: "simple",
      owner: cfg.user_id,
      task: entry.task_uuid,
      type: "recorded",
      start_time: Math.floor(dt.getTime() / 1000),
      hours: Math.round(entry.hours * 100000),
      description: ""
    }
  };
  const { code, data } = await request(cfg, "POST", url, body, debug);
  if (code === 200) {
    const key = ((data.data || {}).addManhour || {}).key || "";
    if (key) return { ok: true, msg: key };
    if (data.data !== undefined && !data.errors) return { ok: true, msg: String(data.data).slice(0, 40) };
  }
  return { ok: false, msg: `HTTP ${code}: ${JSON.stringify(data).slice(0, 100)}` };
}

// === 状态流转 ===

const TRANSITIONS_CACHE = new Map();

// GET /team/{team}/issue/{task_uuid}/v2/transitions
export async function fetchTransitions(cfg, teamUuid, taskUuid, debug = false) {
  if (TRANSITIONS_CACHE.has(taskUuid)) return TRANSITIONS_CACHE.get(taskUuid);
  const url = `${OQL_BASE}/team/${teamUuid}/issue/${taskUuid}/v2/transitions`;
  const { code, data } = await request(cfg, "GET", url, null, debug);
  let transitions = [];
  if (code === 200) {
    if (Array.isArray(data)) transitions = data;
    else if (Array.isArray(data.transitions)) transitions = data.transitions;
    else if (Array.isArray(data.data)) transitions = data.data;
  }
  TRANSITIONS_CACHE.set(taskUuid, transitions);
  return transitions;
}

// 从可用流转中挑选目标流转
export function pickTransition(transitions, buttonHint = "", toCategory = "", knownStatuses = null, last = false) {
  if (!transitions) return null;
  const knownCat = knownStatuses || {};

  if (buttonHint) {
    const matches = transitions.filter(tr => (tr.name || "").includes(buttonHint));
    if (matches.length) return last ? matches[matches.length - 1] : matches[0];
  }
  if (toCategory) {
    const matches = transitions.filter(tr => knownCat[tr.end_status_uuid || ""] === toCategory);
    if (matches.length) return last ? matches[matches.length - 1] : matches[0];
  }
  return null;
}

// 构建 ONES 评论 HTML
function makeCommentHtml(text) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let blockId = "";
  for (let i = 0; i < 8; i++) blockId += chars[Math.floor(Math.random() * chars.length)];
  const doc = {
    blocks: { root: [{ id: blockId, type: "text", text: [{ insert: text }] }] },
    meta: {},
    comments: {}
  };
  const docB64 = btoa(unescape(encodeURIComponent(JSON.stringify(doc))));
  const textB64 = btoa(unescape(encodeURIComponent(text)));
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<ones-editor-doc data-source="ones-editor-doc::${docB64}::ones-editor-doc"></ones-editor-doc>` +
    `<meta name="ones-editor-text" content="${textB64}" />` +
    `</head><body><p>    </p></body></html>`
  );
}

// 执行状态流转
export async function executeTransition(cfg, teamUuid, taskUuid, transitionUuid, comment = "", debug = false) {
  const url = `${BASE_URL}/team/${teamUuid}/task/${taskUuid}/new_transit`;
  let fieldValues = [];
  if (comment) {
    fieldValues = [{ field_uuid: "field057", value: makeCommentHtml(comment) }];
  }
  const body = { transition_uuid: transitionUuid, field_values: fieldValues };
  const { code, data } = await request(cfg, "POST", url, body, debug);
  if (code === 200 || code === 204) {
    const errs = (data && typeof data === "object") ? data.errors : null;
    if (!errs) {
      TRANSITIONS_CACHE.delete(taskUuid);
      return { ok: true, reason: "" };
    }
    return { ok: false, reason: String((errs[0] || {}).message || errs[0] || "").slice(0, 80) };
  }
  let reason = "";
  if (data && typeof data === "object") {
    reason = data.desc || data.errcode || `HTTP ${code}`;
  } else {
    reason = `HTTP ${code}`;
  }
  return { ok: false, reason: String(reason).slice(0, 80) };
}

// === 北森考勤 ===

// 在 JSON 中递归查找键名包含 patterns 之一的项
function findKeyByPattern(obj, patterns, defaultVal = null) {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const k of Object.keys(obj)) {
      for (const pat of patterns) {
        if (k.toLowerCase().includes(pat.toLowerCase())) return k;
      }
    }
    for (const v of Object.values(obj)) {
      const res = findKeyByPattern(v, patterns);
      if (res) return res;
    }
  } else if (Array.isArray(obj)) {
    for (const item of obj) {
      const res = findKeyByPattern(item, patterns);
      if (res) return res;
    }
  }
  return defaultVal;
}

// 寻找 JSON 中的记录列表
function extractPageList(data) {
  if (!data || typeof data !== "object") return null;
  for (const k of ["pageList", "pagelist", "data", "records", "rows", "list"]) {
    if (Array.isArray(data[k])) return data[k];
  }
  for (const v of Object.values(data)) {
    if (v && typeof v === "object") {
      const res = extractPageList(v);
      if (res) return res;
    }
  }
  return null;
}

function attendanceResult(status, text, url, finalUrl = "") {
  const responseUrl = finalUrl ? new URL(finalUrl) : url;
  if (status === 401 || status === 403 || responseUrl.origin !== url.origin ||
      /\/(?:login|signin|sso)(?:\/|$)/i.test(responseUrl.pathname)) {
    return { data: null, needsLogin: true, reason: "北森考勤会话不可用，请打开北森「我的出勤」后重试" };
  }
  if (status < 200 || status >= 300) return { data: null, reason: `北森 API HTTP ${status}` };

  let data;
  try { data = JSON.parse(text); } catch {
    return { data: null, needsLogin: true, reason: "北森未返回考勤数据，请打开北森「我的出勤」后重试" };
  }
  const code = data?.code;
  if (data?.success === false || (code && ![200, "200", "0"].includes(code))) {
    const needsLogin = [401, 403, "401", "403"].includes(code);
    return { data: null, needsLogin, reason: `北森提示: ${data.message || code || "考勤查询失败"}` };
  }
  if (!Array.isArray(data?.biz_data) && !extractPageList(data)) {
    return { data: null, reason: "北森返回的数据不含考勤记录列表" };
  }
  return { data, reason: "ok" };
}

async function fetchFromItalentAttendancePage(url, headers, body, userId) {
  if (url.origin !== ITALENT_CLOUD || url.pathname !== "/api/v2/UI/TableList") return null;
  const pages = (await readItalentPages()).filter(page => page.attendance);
  const page = pages.find(page => page.userId === userId) || pages.find(page => !page.userId);
  if (!page || !chrome.scripting) return null;
  try {
    const results = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: page.tabId, allFrames: true },
      args: [url.href, headers, body],
      func: async (requestUrl, requestHeaders, requestBody) => {
        if (location.origin !== "https://cloud.italent.cn" || !/^\/attendance(?:\/|$)/i.test(location.pathname)) return null;
        const response = await fetch(requestUrl, {
          method: "POST", headers: requestHeaders, body: requestBody,
          credentials: "include", signal: AbortSignal.timeout(8000)
        });
        return { status: response.status, text: await response.text(), url: response.url };
      }
    }), 8500);
    const response = results.find(frame => frame.result)?.result;
    return response ? attendanceResult(response.status, response.text, url, response.url) : null;
  } catch {
    return null;
  }
}

export async function fetchItalentAttendance(cfg, year, month, debug = false, sync = false) {
  const credentials = await readItalentCredentials(cfg, sync);
  if (!credentials) {
    return { data: null, skipped: true, reason: "未同步北森凭据，已跳过考勤" };
  }
  const { quark_s: quarkS, userId, userText } = credentials;
  const vid = cfg.italent_vid || credentials.vid;

  const url = cfg.italent_api_url ||
    "https://cloud.italent.cn/api/v2/UI/TableList" +
    "?viewName=Attendance.SingleObjectListView.EmpAttendanceDataList" +
    "&metaObjName=Attendance.AttendanceStatistics&app=Attendance" +
    "&PaaS-SourceApp=Attendance&PaaS-CurrentView=Attendance.AttendanceDataRecordNavView" +
    "&frontendVersion=2025121900" +
    "&shadow_context=%7BappModel%3A%22italent%22%2Cuppid%3A%221%22%7D&_qsrcapp=attendance";

  const fullUrl = new URL(url);
  if (fullUrl.protocol !== "https:" || !/(^|\.)italent\.cn$/.test(fullUrl.hostname)) {
    return { data: null, reason: "北森考勤接口地址无效" };
  }
  if (quarkS && !fullUrl.searchParams.has("quark_s")) fullUrl.searchParams.set("quark_s", quarkS);

  const lastDay = new Date(year, month, 0).getDate();
  const dateRange = `${year}/${String(month).padStart(2, "0")}/01-${year}/${String(month).padStart(2, "0")}/${String(lastDay).padStart(2, "0")}`;

  const signal = AbortSignal.timeout(15000);
  const timeoutReason = "北森考勤请求超时";

  const headers = {
    "Accept": "application/json, application/xml, text/play, text/html, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Content-Type": "application/json; charset=utf-8",
    "X-Sourced-By": "ajax"
  };
  if (vid) headers["vid"] = vid;

  const searchItems = [];
  if (userId) {
    searchItems.push({
      name: "Attendance.AttendanceStatistics.StaffId",
      text: userText || userId, value: userId, num: "1",
      metaObjName: "", metaFieldRelationIDPath: "", queryAreaSubNodes: false
    });
  }
  searchItems.push(
    {
      name: "Attendance.AttendanceStatistics.StdIsDeleted",
      text: "否", value: "0", num: "5",
      metaObjName: "", metaFieldRelationIDPath: "", queryAreaSubNodes: false
    },
    {
      name: "Attendance.AttendanceStatistics.Status",
      text: "启用", value: "1", num: "6",
      metaObjName: "", metaFieldRelationIDPath: "", queryAreaSubNodes: false
    },
    {
      name: "Attendance.AttendanceStatistics.SwipingCardDate",
      text: dateRange, value: dateRange, num: "",
      metaObjName: "", metaFieldRelationIDPath: "", queryAreaSubNodes: false
    }
  );

  const body = {
    table_data: {
      advance: { cmp_render: { viewPath: "MyAttendanceStatisticsTable", status: "enable" } },
      hasCheckColumn: true,
      ext_data: { ListViewLabel: "我的考勤列表" },
      columnGroups: null,
      isEnableGlobleCheck: false,
      hasRowHandler: true,
      paging: { total: 0, capacity: 100, page: 0, capacityList: [15, 30, 60, 100] },
      isAvatars: true,
      viewName: "Attendance.SingleObjectListView.EmpAttendanceDataList",
      operateColumWidth: 140,
      extendsParam: "",
      isSyncRowHandler: true,
      isFrozenOperationColumnHandler: false,
      isCustomListViewExisted: true,
      getTreeNodeUrl: null,
      sort_fields: [{ sort_column: "SwipingCardDate", sort_dir: "desc" }],
      linkRuleJsonV2: null,
      description: "员工出勤列表",
      metaObjName: "Attendance.AttendanceStatistics",
      isCustomListView: true,
      navViewIsCustom: false,
      navViewName: "Attendance.AttendanceDataRecordNavView",
      navViewVersion: "20240125162251229"
    },
    search_data: {
      metaObjName: "Attendance.AttendanceStatistics",
      searchView: "Attendance.EmpAttendanceDataSearch",
      items: searchItems,
      searchFormFilterJson: null
    }
  };

  const requestBody = JSON.stringify(body);
  if (debug) console.log(`  [Italent] 请求北森接口: ${fullUrl.pathname}`);
  let result;
  try {
    const resp = await fetch(fullUrl.href, {
      method: "POST",
      headers,
      body: requestBody,
      signal,
      credentials: "include"
    });
    result = attendanceResult(resp.status, await resp.text(), fullUrl, resp.redirected ? resp.url : "");
  } catch (e) {
    result = { data: null, needsLogin: !signal.aborted, reason: signal.aborted ? timeoutReason : `网络请求失败: ${e.message}` };
  }
  if (!result.needsLogin) return result;
  return await fetchFromItalentAttendancePage(fullUrl, headers, requestBody, userId) || result;
}

// 解析北森考勤数据，返回 {dateStr: overtimeHours}
export function parseItalentAttendance(data, year, month, debug = false, cfg = null) {
  const records = Array.isArray(data?.biz_data) ? data.biz_data : extractPageList(data);
  if (!records) {
    if (debug) console.log("  [Italent] 未找到数据列表");
    return {};
  }

  let stdHours = 9.0;
  if (cfg && cfg.italent_standard_work_hours) {
    stdHours = parseFloat(cfg.italent_standard_work_hours) || 9.0;
  }

  const overtimeMap = {};
  for (const r of records) {
    if (!r || typeof r !== "object") continue;

    const sc = r.SwipingCardDate || {};
    let dateStr = "";
    if (typeof sc === "object") dateStr = sc.value || sc.text || "";
    else dateStr = String(sc);

    const m = dateStr.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
    if (!m) continue;
    const y = parseInt(m[1]), mo = parseInt(m[2]), d = parseInt(m[3]);
    if (y !== year || mo !== month) continue;

    const dateKey = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

    const wp = r.WorkPeriod || {};
    let wpStr = "0";
    if (typeof wp === "object") wpStr = wp.value || wp.text || "0";
    else wpStr = String(wp);
    const workPeriod = parseFloat(wpStr) || 0.0;

    const dtObj = r.DateType || {};
    let dateTypeText = "";
    if (typeof dtObj === "object") dateTypeText = dtObj.text || "";
    else dateTypeText = String(dtObj);
    const isWorkday = !dateTypeText.includes("公休") && !dateTypeText.includes("节假") && !dateTypeText.includes("假");

    let ot = 0;
    if (isWorkday) ot = Math.max(0, workPeriod - stdHours);
    else ot = workPeriod;

    if (ot > 0) overtimeMap[dateKey] = Math.floor(ot + 0.5);
  }

  if (debug) {
    console.log("  [Italent] 解析完成:");
    for (const d of Object.keys(overtimeMap).sort()) console.log(`    ${d}: ${overtimeMap[d]}h`);
  }
  return overtimeMap;
}
