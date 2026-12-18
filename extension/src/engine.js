// engine.js — 业务编排层（对应 Python main 流程，但拆分成可被 UI 调用的步骤）
// 设计原则：每个函数返回数据，UI 决定如何渲染/确认。不直接弹窗或阻塞。

import { readOnesCookies, jwtExp, jwtUserId, tryRefreshToken,
         readItalentCredentials, fetchOnesUserName,
         fetchTasks, fetchFilledHours, fetchTasksByUuids,
         fetchTransitions, pickTransition, executeTransition,
         fetchItalentAttendance, parseItalentAttendance,
         submitEntry } from "./api.js";
import { workingDays } from "./holidays.js";
import { distribute } from "./distribute.js";
import { findStep, eligibleForUpdate, eligibleForMonthFullClose } from "./workflow.js";
import { loadConfig, saveConfig } from "./config.js";

const WD_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

// === 认证状态检查 ===

// 用探测请求判断登录状态：fetch ONES 主页，看是否重定向到登录页
// 关键：用 credentials: "include" 让浏览器自动带 cookie
// 加超时保护：8 秒内无响应视为失败，避免 popup 卡在"检查中"
// 副作用1: 若从 finalUrl 中识别到 team_uuid，会自动保存到 storage（实现自动读取）
// 副作用2: 若从 HTML 中提取到 ones-lt token，会自动保存到 storage（让后续 OQL 能带 Authorization）
async function probeOnesLogin(signal) {
  try {
    const resp = await fetch("https://ones.reachauto.com/project/", {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      signal
    });
    // 检查最终 URL（如果被重定向到登录页，说明未登录）
    const finalUrl = resp.url || "";
    if (finalUrl.includes("/login") || finalUrl.includes("/signin")) {
      return { ok: false, status: resp.status, finalUrl };
    }
    // HTTP 200 且没跳登录页 = 已登录
    if (resp.ok) {
      let html = "";
      try { html = await resp.text(); } catch (e) { /* ignore */ }

      // 从 finalUrl 中自动提取 team_uuid（URL 形如 /project/#/team/{team_uuid}/...）
      const teamMatch = finalUrl.match(/\/team\/([A-Za-z0-9]{6,})/);
      if (teamMatch && teamMatch[1]) {
        const cfg = await loadConfig();
        if (cfg.team_uuid !== teamMatch[1]) {
          await saveConfig({ team_uuid: teamMatch[1] });
        }
      }

      // 从 HTML 中提取 ones-lt token（ONES SPA 通常在 script 中嵌入 token）
      // 这是关键：有了 token 才能解析 user_id（org_user_uuid），OQL 才能工作
      let token = "";
      const tokenPatterns = [
        /"ones-lt"\s*:\s*"([A-Za-z0-9_.-]{20,})"/,
        /ones-lt=([A-Za-z0-9_.-]{20,})/,
        /"token"\s*:\s*"(eyJ[A-Za-z0-9_.-]{20,})"/,  // JWT 形式
        /"accessToken"\s*:\s*"(eyJ[A-Za-z0-9_.-]{20,})"/,
        /"auth_token"\s*:\s*"(eyJ[A-Za-z0-9_.-]{20,})"/
      ];
      for (const p of tokenPatterns) {
        const m = html.match(p);
        if (m && m[1]) { token = m[1]; break; }
      }
      if (token) {
        // 解析 JWT 拿到 org_user_uuid（与 Python 原版一致）
        const uid = jwtUserId(token);
        const exp = jwtExp(token);
        if (uid && (!exp || exp > Date.now() / 1000)) {
          const cfg = await loadConfig();
          await saveConfig({ auth_token: token, user_id: uid, user_name: cfg.user_id === uid ? cfg.user_name : "" });
          return { ok: true, userId: uid, authToken: token, source: "probe" };
        }
      }

      return { ok: true, userId: "", authToken: "" };
    }
    return { ok: false, status: resp.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 返回当前认证状态
// 关键：必须有 auth_token + user_id 才算真正登录（OQL 需要 Authorization 头 + Ones-User-Id 头）
// 插件会自动从 Chrome Cookies 中捕获 ones-lt 和 ones-ids-sid，并解析 user_id
export async function checkAuth({ probe = true, signal = AbortSignal.timeout(8000) } = {}) {
  const cfg = await loadConfig();

  // 1. 优先尝试从浏览器 Chrome Cookies 直接捕获 ones-lt, ones-ids-sid, ones-org-uuid
  let cookieData = null;
  try {
    cookieData = await readOnesCookies();
  } catch (e) {}

  let authToken = (cookieData && cookieData.auth_token) || cfg.auth_token || "";
  // 页面刚同步了新凭据时，浏览器中可能还留着同一用户的过期 Cookie。
  const cookieExp = jwtExp(authToken);
  const nowSeconds = Date.now() / 1000;
  if (cookieExp && cookieExp <= nowSeconds && jwtExp(cfg.auth_token) > nowSeconds &&
      jwtUserId(authToken) === jwtUserId(cfg.auth_token)) {
    authToken = cfg.auth_token;
  }
  let sessionId = (cookieData && cookieData.session_id) || cfg.session_id || "";
  const orgUuid = (cookieData && cookieData.org_uuid) || cfg.org_uuid || "6ZKXo9yg";
  let userId = jwtUserId(authToken) || (cookieData?.auth_token === authToken && cookieData.user_id) ||
               (cfg.auth_token === authToken && cfg.user_id) || "";
  let userName = cfg.user_name || "";

  // 短期令牌可能已从 Cookie 中消失，但浏览器的登录会话仍能续期。
  const exp = jwtExp(authToken);
  const expired = exp > 0 && exp <= nowSeconds;
  let refreshed = false;
  if (expired || (!authToken && sessionId)) {
    const newToken = await tryRefreshToken({ auth_token: authToken, session_id: sessionId, org_uuid: orgUuid }, signal);
    const newExp = jwtExp(newToken);
    const newUserId = jwtUserId(newToken) || (expired ? userId : cookieData?.user_id);
    if (newToken && newUserId && (!newExp || newExp > Date.now() / 1000)) {
      authToken = newToken;
      userId = newUserId;
      refreshed = true;
    } else {
      authToken = "";
    }
  }

  if (authToken && userId) {
    const updates = {};
    if (authToken !== cfg.auth_token) updates.auth_token = authToken;
    if (sessionId !== cfg.session_id) updates.session_id = sessionId;
    if (orgUuid !== cfg.org_uuid) updates.org_uuid = orgUuid;
    if (userId !== cfg.user_id) {
      updates.user_id = userId;
      updates.user_name = userName = "";
    }
    if (Object.keys(updates).length > 0) await saveConfig(updates);
    if (!userName) {
      fetchAndCacheUserName({ ...cfg, ...updates }).catch(() => {});
    }
    return { ok: true, userId, userName, authToken, sessionId, refreshed };
  }

  // 3. 降级：若无有效 token，发请求触发浏览器携带最新登录 Session/Cookie 并重新扫描
  if (!probe || signal.aborted) return { ok: false };
  const loginPage = await probeOnesLogin(signal);

  // 探测请求完成后，再次从 Cookie 尝试抓取（因为 probe 请求可能让浏览器刷写入了最新 Cookie）
  let latestCookieData = null;
  try {
    latestCookieData = await readOnesCookies();
  } catch (e) {}

  if (latestCookieData && latestCookieData.auth_token) {
    const latestToken = latestCookieData.auth_token;
    const exp = jwtExp(latestToken);
    const now = Math.floor(Date.now() / 1000);
    const latestUserId = jwtUserId(latestToken) || latestCookieData.user_id;
    if (latestUserId && (!exp || exp > now)) {
      authToken = latestToken;
      userId = latestUserId;
      sessionId = latestCookieData.session_id || sessionId;
      if (cfg.user_id !== userId) userName = "";
      await saveConfig({ auth_token: authToken, user_id: userId, user_name: userName, session_id: sessionId });
      if (!userName) fetchAndCacheUserName({ ...cfg, auth_token: authToken, user_id: userId }).catch(() => {});
      return { ok: true, userId, userName, authToken, sessionId };
    }
  }

  if (loginPage.ok && loginPage.authToken && loginPage.userId) {
    if (cfg.user_id !== loginPage.userId) userName = "";
    if (!userName) fetchAndCacheUserName({ ...cfg, auth_token: loginPage.authToken, user_id: loginPage.userId }).catch(() => {});
    return { ok: true, userId: loginPage.userId, userName, authToken: loginPage.authToken, sessionId };
  }

  return {
    ok: false,
    reason: loginPage.error ? `探测失败: ${loginPage.error}` : "未在浏览器中获取到有效的 ONES 登录凭证，请先在浏览器中登录 ones.reachauto.com",
    userId: "", userName: "", authToken: "", sessionId
  };
}

// 获取并缓存 ONES 用户姓名到 storage，避免每次 popup 都查询
// 返回姓名字符串（失败返回空串）
async function fetchAndCacheUserName(cfg) {
  try {
    const info = await fetchOnesUserName(cfg, false);
    if (info?.name && (await loadConfig()).user_id === cfg.user_id) {
      await saveConfig({ user_name: info.name });
      return info.name;
    }
  } catch (e) { /* ignore */ }
  return "";
}

// 构造一个完整的 cfg 对象，供 API 调用使用
export async function buildCfg() {
  let cfg = await loadConfig();

  // 若 user_id 为空，自动通过 jwtUserId 解析
  if (!cfg.user_id && cfg.auth_token) {
    cfg.user_id = jwtUserId(cfg.auth_token);
  }

  // 若缺失凭证，尝试通过 Cookie 补全
  if (!cfg.auth_token || !cfg.user_id) {
    try {
      const cdata = await readOnesCookies();
      if (cdata.auth_token) cfg.auth_token = cdata.auth_token;
      if (cdata.session_id) cfg.session_id = cdata.session_id;
      if (cdata.user_id) cfg.user_id = cdata.user_id;
    } catch (e) {}
  }

  return {
    ...cfg,
    auth_token: cfg.auth_token || "",
    session_id: cfg.session_id || "",
    user_id: cfg.user_id || jwtUserId(cfg.auth_token) || "",
    org_uuid: cfg.org_uuid || "6ZKXo9yg"
  };
}

// === 主流程：分步实现 ===

// 步骤1：初始化月份、工作日、容量
export async function initMonth(year, month) {
  const cfg = await buildCfg();
  const wdays = workingDays(year, month, cfg);
  const wdayStrs = wdays.map(d => dateToStr(d));
  const capacity = wdays.length * 8;
  return { cfg, year, month, wdays: wdayStrs, capacity };
}

export async function checkItalentStatus(sync = false) {
  const cfg = await loadConfig();
  const credentials = await readItalentCredentials(cfg, sync);
  if (!credentials) return { ok: false, skipped: true };
  return { ok: true, userId: credentials.userId, userText: credentials.userText,
           cookieCount: Object.keys(credentials.raw).length };
}

// 步骤2：获取考勤系统加班数据（直连 TableList 接口，不再额外重复预先探测）
export async function fetchAttendanceData(cfg, year, month, debug = false, sync = false) {
  const res = await fetchItalentAttendance(cfg, year, month, debug, sync);
  if (!res || !res.data) {
    return { ok: false, skipped: !!res?.skipped, needsLogin: !!res?.needsLogin,
             reason: res?.reason || "无法连通北森考勤接口", overtimeMap: {} };
  }
  const overtimeMap = parseItalentAttendance(res.data, year, month, debug, cfg);
  const totalOt = Object.values(overtimeMap).reduce((a, b) => a + b, 0);
  return { ok: true, overtimeMap, totalOt };
}

// 步骤3：查询本月已填工时
export async function fetchFilled(cfg, teamUuid, year, month, debug = false) {
  let result;
  try {
    result = await fetchFilledHours(cfg, teamUuid, year, month, debug);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  const byTask = result._by_task || {};
  let total = 0;
  for (const [k, v] of Object.entries(result)) {
    if (k !== "_by_task") total += v;
  }
  return { ok: true, byDate: result, byTask, total };
}

// 步骤4：获取任务列表
export async function fetchTaskList(cfg, teamUuid, debug = false) {
  const result = await fetchTasks(cfg, teamUuid, debug);
  // fetchTasks 现在返回 { tasks, code, reason }
  const tasks = result.tasks || [];
  const code = result.code || 0;
  const reason = result.reason || "";
  // 只有 HTTP 200 且确实没查到任务，才算"未找到任务"
  // 401/403/404/0 都算认证或请求失败
  if (code === 200 && !reason) {
    return { ok: true, tasks, code, reason: tasks.length === 0 ? "本月暂无未完成任务" : "" };
  }
  return { ok: false, tasks, code, reason: reason || `查询失败（HTTP ${code}）` };
}

// 步骤5：根据任务列表 + 已填工时 + 月度容量，计算每个任务的默认工时
// 对应 Python input_hours 的默认值计算逻辑
export function calcDefaultHours(tasks, taskFilled, capacity, totalFilled) {
  let monthRemain = Math.max(0, capacity - totalFilled);
  const result = {};
  for (const t of tasks) {
    const filed = taskFilled[t.uuid] || 0;
    const taskRem = t._remaining || 0;
    let defaultH = 0;
    if (taskRem > 0 && monthRemain > 0) {
      defaultH = Math.round(Math.min(taskRem, monthRemain) * 10) / 10;
      monthRemain = Math.max(0, monthRemain - defaultH);
    }
    result[t.uuid] = { name: t._display || t.summary, uuid: t.uuid, hours: defaultH, filed, taskRem };
  }
  return result;
}

// 步骤5b：根据任务剩余预计工时 + 考勤加班 + 4h兜底容量，计算每个任务的默认加班工时
// 完全对齐 Python CLI 逻辑：优先考勤打卡加班分配，若任务仍有剩余工时，继续按每日4h上限补充分配
export function calcDefaultOvertimeHours(tasks, normalDefaults = {}, attendance = null, wdays = [], overtimeDailyMax = 4) {
  const result = {};
  const hasAttendance = attendance && attendance.ok && attendance.overtimeMap;
  let remainAttOt = hasAttendance ? (attendance.totalOt || 0) : 0;

  // 阶段 1：优先从北森考勤打卡加班中分配（考勤优先）
  let totalAttOtAllocated = 0;
  const taskDynamicRem = {};
  for (const t of tasks) {
    const norm = (normalDefaults && normalDefaults[t.uuid]) ? (normalDefaults[t.uuid].hours || 0) : 0;
    const rem = Math.max(0, (t._remaining || 0) - norm);
    taskDynamicRem[t.uuid] = rem;

    let attH = 0;
    if (rem > 0 && remainAttOt > 0) {
      attH = Math.round(Math.min(rem, remainAttOt) * 10) / 10;
      remainAttOt = Math.max(0, Math.round((remainAttOt - attH) * 10) / 10);
      taskDynamicRem[t.uuid] = Math.max(0, Math.round((rem - attH) * 10) / 10);
      totalAttOtAllocated = Math.round((totalAttOtAllocated + attH) * 10) / 10;
    }
    result[t.uuid] = {
      name: t._display || t.summary,
      uuid: t.uuid,
      hours: attH,
      attHours: attH,
      fallbackHours: 0,
      taskRem: taskDynamicRem[t.uuid]
    };
  }

  // 阶段 2：如果任务仍有剩余工时，按每天最多 overtimeDailyMax（默认 4h）的补充容量分配
  const total4hCapacity = (wdays || []).length * overtimeDailyMax;
  let remain4hCap = Math.max(0, Math.round((total4hCapacity - totalAttOtAllocated) * 10) / 10);

  for (const t of tasks) {
    const rem = taskDynamicRem[t.uuid] || 0;
    if (rem > 0 && remain4hCap > 0) {
      const extraH = Math.round(Math.min(rem, remain4hCap) * 10) / 10;
      remain4hCap = Math.max(0, Math.round((remain4hCap - extraH) * 10) / 10);
      taskDynamicRem[t.uuid] = Math.max(0, Math.round((rem - extraH) * 10) / 10);
      result[t.uuid].hours = Math.round((result[t.uuid].hours + extraH) * 10) / 10;
      result[t.uuid].fallbackHours = extraH;
      result[t.uuid].taskRem = taskDynamicRem[t.uuid];
    }
  }

  return result;
}

// 步骤6：分配工时到工作日
// taskHours: { uuid: {name, uuid, hours, is_overtime?} }
// 返回 { entries, remaining }
export function distributeHours(taskHours, wdays, filledHours, dailyLimit = 8.0) {
  return distribute(taskHours, wdays, filledHours, dailyLimit);
}

// 步骤7：批量执行状态流转
// targets: 待处理的任务列表
// 返回 { updated: [...], failed: [...], skipped: [...] }
// 状态名 → category 的映射（用于流转后更新任务的 _category 字段）
const STATUS_TO_CAT = {
  "未开始": "to_do",
  "进行中": "in_progress",
  "完成审核中": "in_progress",
  "已完成": "done"
};

export async function batchStatusUpdate(cfg, teamUuid, targets, debug = false) {
  const updated = [], failed = [], skipped = [];
  for (const t of targets) {
    const step = findStep(cfg, t);
    if (!step) { skipped.push({ task: t, reason: "无匹配 workflow 步骤" }); continue; }
    const transitions = await fetchTransitions(cfg, teamUuid, t.uuid, debug);
    if (!transitions || !transitions.length) {
      skipped.push({ task: t, reason: "无可用流转，或 API 失败" });
      continue;
    }
    const tr = pickTransition(transitions, step.button);
    if (!tr) {
      skipped.push({ task: t, reason: `找不到按钮 '${step.button}'` });
      continue;
    }
    const { ok, reason } = await executeTransition(cfg, teamUuid, t.uuid, tr.uuid, step.comment, debug);
    if (ok) {
      // 根据目标状态名更新 _category，保证后续候选筛选正确
      const newCat = STATUS_TO_CAT[step.to_status];
      if (newCat) t._category = newCat;
      t._status_name = step.to_status;
      updated.push({ task: t, toStatus: step.to_status });
    } else {
      failed.push({ task: t, reason });
    }
  }
  return { updated, failed, skipped };
}

// 步骤8：提交工时
// entries: [{task_uuid, task_name, date, hours, is_overtime}]
// 返回 { ok: [...], fail: [...] }
export async function submitEntries(cfg, teamUuid, entries, debug = false) {
  const okList = [], failList = [];
  for (const e of entries) {
    const { ok, msg } = await submitEntry(cfg, teamUuid, e, debug);
    if (ok) okList.push({ entry: e, key: msg });
    else failList.push({ entry: e, reason: msg });
  }
  return { ok: okList, fail: failList };
}

// 步骤9a：阶段1 候选筛选（未开始 → 进行中）
export function filterStage1Candidates(cfg, tasks) {
  return tasks.filter(t => t._category === "to_do" && findStep(cfg, t) !== null);
}

// 步骤9：阶段2 候选筛选（进行中 → 提交审核）
// tasks: 全部任务；submittedByTask: {uuid: hours} 本次提交的工时
// 注：findStep 需要 cfg（读 workflow 配置），因此提供 async 版本由调用方传入 cfg
export async function filterStage2CandidatesAsync(cfg, tasks, year, month, submittedByTask = {}) {
  return tasks.filter(t => {
    if (!(t._status_name || "").includes("进行中")) return false;
    if (t._category !== "in_progress") return false;
    if (findStep(cfg, t) === null) return false;
    const extra = submittedByTask[t.uuid] || 0;
    return eligibleForUpdate(t, year, month, extra);
  });
}

// 步骤10：阶段3 候选筛选（完成审核中 → 已完成）
export function filterStage3Candidates(cfg, tasks, year, month) {
  return tasks.filter(t => {
    if (t._category !== "in_progress") return false;
    if ((t._status_name || "").includes("进行中")) return false;  // 阶段2已处理
    if (findStep(cfg, t) === null) return false;
    return eligibleForUpdate(t, year, month);
  });
}

// 步骤11：阶段2b 候选筛选（月度已满，任务当月结束 → 提交审核）
export function filterMonthFullCandidates(cfg, tasks, year, month) {
  return tasks.filter(t => {
    if (t._category !== "in_progress") return false;
    if (!(t._status_name || "").includes("进行中")) return false;
    if (findStep(cfg, t) === null) return false;
    return eligibleForMonthFullClose(t, year, month);
  });
}

// 步骤12：最终状态刷新 + 汇总
// 返回 { byDate, byTask, total, filledDays, taskRows: [...] }
export async function refreshFinalStatus(cfg, teamUuid, year, month, wdays, capacity, tasks, debug = false) {
  await sleep(1000); // 等服务器处理
  const filled = await fetchFilled(cfg, teamUuid, year, month, debug);
  if (!filled.ok) return filled;
  const result = filled.byDate;
  const byTask = filled.byTask;
  let total = 0;
  for (const [k, v] of Object.entries(result)) {
    if (k !== "_by_task") total += v;
  }
  const filledDays = wdays.filter(d => (result[d] || 0) >= 8 - 0.01).length;
  const taskMap = new Map(tasks.map(t => [t.uuid, t]));

  const shownUuids = new Set();
  const rows = [];

  // 1. 先展示本月有工时的活跃任务
  for (const t of tasks) {
    if (!byTask[t.uuid]) continue;
    rows.push({
      proj: t._proj || "",
      summary: t.summary || "",
      status: t._status_name || "",
      filed: byTask[t.uuid],
      taskRem: t._remaining || 0,
      isActive: true
    });
    shownUuids.add(t.uuid);
  }

  // 2. by_task 里有但不在活跃任务里的（已完成任务），逐条 GraphQL 查询
  const otherUuids = Object.keys(byTask).filter(u => !shownUuids.has(u));
  if (otherUuids.length) {
    const doneMap = await fetchTasksByUuids(cfg, teamUuid, otherUuids, debug);
    for (const uuid of otherUuids) {
      const info = doneMap[uuid] || {};
      rows.push({
        proj: info._proj || "",
        summary: info.summary || uuid,
        status: info._status_name || "已完成",
        filed: byTask[uuid],
        taskRem: 0,
        isActive: false
      });
    }
  }

  return { ok: true, byDate: result, byTask, total, filledDays, rows };
}

// === 辅助函数 ===

export function dateToStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function weekdayName(dateStr) {
  const d = new Date(dateStr);
  return WD_NAMES[d.getDay()];
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
