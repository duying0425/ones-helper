// dashboard.js — 独立工时填写面板（替代原控制台交互流程）

import {
  initMonth, buildCfg, fetchAttendanceData, fetchFilled, fetchTaskList,
  calcDefaultHours, calcDefaultOvertimeHours, distributeHours, batchStatusUpdate, submitEntries,
  filterStage1Candidates, filterStage2CandidatesAsync, filterStage3Candidates, filterMonthFullCandidates,
  refreshFinalStatus, dateToStr, weekdayName, checkAuth
} from "./engine.js";
import { findStep } from "./workflow.js";
import { fetchIssueTypes } from "./api.js";
import { applyI18n, t } from "./i18n.js";

// 注入 i18n 文案
applyI18n();

// 渲染版本号
const manifest = typeof chrome !== "undefined" && chrome.runtime?.getManifest ? chrome.runtime.getManifest() : null;
const versionTag = document.getElementById("dashboardVersionTag");
if (versionTag && manifest) {
  versionTag.textContent = `v${manifest.version}`;
}

// === 全局状态 ===
const state = {
  step: 1,
  year: new Date().getFullYear(),
  month: new Date().getMonth() + 1,
  debug: false,
  dryRun: false,

  cfg: null,
  teamUuid: "",
  wdays: [],
  capacity: 0,

  attendance: null,        // {ok, overtimeMap, totalOt?}
  filled: null,            // {ok, byDate, byTask, total}
  taskList: null,
  taskTypesLoaded: false,
  get tasks() { return this.taskList?.tasks || []; },

  // 用户在步骤2中调整的工时 {uuid: hours}
  taskHours: {},
  overtimeHours: {},
  userNormalHours: {},
  userOvertimeHours: {},
  otherNormalTasksExpanded: false,

  // 分配结果
  entries: [],
  overtimeEntries: [],

  // 提交结果与状态
  isSubmitting: false,
  submitResult: null,

  // 流转状态
  startingTasks: false,
  transitioningKind: null,
  _transitionsLoaded: false,
  _stage1Candidates: [],
  _stage2Candidates: [],
  _stage3Candidates: [],
  _monthFullCandidates: [],
  _result_stage1: null,
  _result_stage2: null,
  _result_stage3: null,
  _result_monthFull: null,
  _selectedTransitions: {
    stage1: new Set(),
    stage2: new Set(),
    stage3: new Set(),
    monthFull: new Set()
  },
  _knownTransitionCandidates: {
    stage1: new Set(),
    stage2: new Set(),
    stage3: new Set(),
    monthFull: new Set()
  },
  _dismissedTransitions: {
    stage1: new Set(),
    stage2: new Set(),
    stage3: new Set(),
    monthFull: new Set()
  },

  finalStatus: null
};

// === DOM ===
const monthInput = document.getElementById("monthInput");
const btnPrevMonth = document.getElementById("btnPrevMonth");
const btnNextMonth = document.getElementById("btnNextMonth");
const btnDebug = document.getElementById("btnDebug");
const btnOptions = document.getElementById("btnOptions");
const btnRefresh = document.getElementById("btnRefresh");
const btnDryRun = document.getElementById("btnDryRun");
const btnNext = document.getElementById("btnNext");
const mainPanel = document.getElementById("mainPanel");
const userBadge = document.getElementById("userBadge");

const statCapacity = document.getElementById("statCapacity");
const statFilled = document.getElementById("statFilled");
const statGap = document.getElementById("statGap");
const statOvertime = document.getElementById("statOvertime");

const steps = [1, 2, 3, 4, 5, 6].map(i => document.getElementById(`step${i}`));

// === 初始化 ===

function pad2(n) { return String(n).padStart(2, "0"); }

function setMonth(y, m) {
  state.year = y;
  state.month = m;
  monthInput.value = `${y}-${pad2(m)}`;
}

monthInput.addEventListener("change", () => {
  const [y, m] = monthInput.value.split("-").map(Number);
  if (y && m) {
    setMonth(y, m);
    loadAll();
  }
});

btnPrevMonth.addEventListener("click", () => {
  let m = state.month - 1, y = state.year;
  if (m < 1) { m = 12; y--; }
  setMonth(y, m);
  loadAll();
});

btnNextMonth.addEventListener("click", () => {
  let m = state.month + 1, y = state.year;
  if (m > 12) { m = 1; y++; }
  setMonth(y, m);
  loadAll();
});

btnDebug.addEventListener("click", () => {
  state.debug = !state.debug;
  btnDebug.style.background = state.debug ? "var(--color-warning)" : "";
  btnDebug.style.color = state.debug ? "white" : "";
});

btnOptions.addEventListener("click", () => chrome.runtime.openOptionsPage());
btnDryRun.addEventListener("click", () => {
  state.dryRun = !state.dryRun;
  btnDryRun.style.background = state.dryRun ? "var(--color-primary)" : "";
  btnDryRun.style.color = state.dryRun ? "white" : "";
  if (state.dryRun) showToast("已开启预览模式（不提交）", "info");
});
btnRefresh.addEventListener("click", () => loadAll());

btnNext.addEventListener("click", () => goNext());

mainPanel.addEventListener("change", e => {
  const target = e.target;
  if (!target) return;
  const selectAllKind = target.dataset?.transitionSelectAll;
  if (selectAllKind && state._selectedTransitions[selectAllKind]) {
    const candidates = getTransitionCandidates(selectAllKind);
    const selected = state._selectedTransitions[selectAllKind];
    if (target.checked) {
      for (const t of candidates) selected.add(t.uuid);
    } else {
      selected.clear();
    }
    syncTransitionSelectionUI(selectAllKind);
    return;
  }
  const kind = target.dataset?.transitionKind;
  const uuid = target.dataset?.taskUuid;
  if (kind && uuid && state._selectedTransitions[kind]) {
    const selected = state._selectedTransitions[kind];
    if (target.checked) selected.add(uuid);
    else selected.delete(uuid);
    syncTransitionSelectionUI(kind);
  }
});

setMonth(state.year, state.month);

// === 状态流转勾选管理 ===

const TRANSITION_KINDS = ["stage1", "stage2", "stage3", "monthFull"];
const TRANSITION_BUTTON_META = {
  stage1: { id: "btnExecStage1", prefix: "执行阶段1流转 (开始任务)" },
  stage2: { id: "btnExecStage2", prefix: "执行阶段2流转 (提交审核)" },
  stage3: { id: "btnExecStage3", prefix: "执行阶段3流转 (设为已完成)" },
  monthFull: { id: "btnExecMonthFull", prefix: "执行月满流转" }
};

function resetTransitionState() {
  state.startingTasks = false;
  state.transitioningKind = null;
  state._transitionsLoaded = false;
  state._stage1Candidates = [];
  state._stage2Candidates = [];
  state._stage3Candidates = [];
  state._monthFullCandidates = [];
  state._result_stage1 = null;
  state._result_stage2 = null;
  state._result_stage3 = null;
  state._result_monthFull = null;
  for (const kind of TRANSITION_KINDS) {
    state._selectedTransitions[kind] = new Set();
    state._knownTransitionCandidates[kind] = new Set();
    state._dismissedTransitions[kind] = new Set();
  }
}

function getTransitionCandidates(kind) {
  if (kind === "stage1") return state._stage1Candidates || [];
  if (kind === "stage2") return state._stage2Candidates || [];
  if (kind === "stage3") return state._stage3Candidates || [];
  if (kind === "monthFull") return state._monthFullCandidates || [];
  return [];
}

function setTransitionCandidates(kind, candidates) {
  const dismissed = state._dismissedTransitions[kind];
  const filtered = (candidates || []).filter(t => !dismissed.has(t.uuid));
  if (kind === "stage1") state._stage1Candidates = filtered;
  else if (kind === "stage2") state._stage2Candidates = filtered;
  else if (kind === "stage3") state._stage3Candidates = filtered;
  else if (kind === "monthFull") state._monthFullCandidates = filtered;

  const currentIds = new Set(filtered.map(t => t.uuid));
  const selected = state._selectedTransitions[kind];
  const known = state._knownTransitionCandidates[kind];

  for (const id of [...selected]) {
    if (!currentIds.has(id)) selected.delete(id);
  }
  // 新筛选出的候选任务默认全部勾选
  for (const t of filtered) {
    if (!known.has(t.uuid)) {
      known.add(t.uuid);
      selected.add(t.uuid);
    }
  }
}

function getSelectedTransitionTasks(kind) {
  const selected = state._selectedTransitions[kind];
  return getTransitionCandidates(kind).filter(t => selected.has(t.uuid));
}

function appendTransitionResult(kind, result) {
  const key = `_result_${kind}`;
  if (!state[key]) {
    state[key] = { updated: [], failed: [], skipped: [] };
  }
  const resolvedIds = new Set([
    ...result.updated.map(u => u.task.uuid),
    ...result.failed.map(f => f.task.uuid),
    ...result.skipped.map(s => s.task.uuid)
  ]);
  state[key].failed = state[key].failed.filter(f => !resolvedIds.has(f.task.uuid));
  state[key].updated.push(...result.updated);
  state[key].failed.push(...result.failed);
  state[key].skipped.push(...result.skipped);
}

function syncStage1FromTasks() {
  const todoTasks = (state.tasks || []).filter(t => t._category === "to_do");
  setTransitionCandidates("stage1", todoTasks);
}

function syncSelectAllCheckbox(kind) {
  const candidates = getTransitionCandidates(kind);
  const selected = state._selectedTransitions[kind];
  const selCount = candidates.filter(t => selected.has(t.uuid)).length;
  for (const cb of mainPanel.querySelectorAll(`input[data-transition-select-all="${kind}"]`)) {
    cb.checked = candidates.length > 0 && selCount === candidates.length;
    cb.indeterminate = selCount > 0 && selCount < candidates.length;
  }
  return { total: candidates.length, selCount };
}

function syncTransitionSelectionUI(kind) {
  const selected = state._selectedTransitions[kind];
  for (const cb of mainPanel.querySelectorAll(`input[data-transition-kind="${kind}"]`)) {
    const isChecked = selected.has(cb.dataset?.taskUuid);
    cb.checked = isChecked;
    const row = cb.closest?.("tr");
    if (row?.classList) row.classList.toggle("row-unselected", !isChecked);
  }
  const { total, selCount } = syncSelectAllCheckbox(kind);

  if (kind === "stage1" && state.step === 1) {
    const countEl = document.getElementById("stage1BannerCount");
    if (countEl) countEl.textContent = String(selCount);
    const btnStart = document.getElementById("btnStartTodoTasks");
    if (btnStart) {
      btnStart.disabled = selCount === 0 || !state.taskList?.ok || state.startingTasks;
      btnStart.textContent = state.startingTasks ? "正在启动…" : `启动已选任务 (${selCount}/${total})`;
    }
  }

  const badgeEl = document.getElementById(`badgeCount_${kind}`);
  if (badgeEl && total > 0) {
    badgeEl.textContent = `已选 ${selCount} / ${total} 个候选`;
  }
  const meta = TRANSITION_BUTTON_META[kind];
  const btn = meta ? document.getElementById(meta.id) : null;
  if (btn) {
    btn.disabled = selCount === 0 || !!state.transitioningKind;
    btn.textContent = state.transitioningKind === kind
      ? "正在流转…"
      : `${meta.prefix} (已选 ${selCount}/${total} 个)`;
  }
}

// === 步骤控制 ===

function setStep(n) {
  state.step = n;
  steps.forEach((el, i) => {
    el.classList.remove("active", "done");
    if (i + 1 < n) el.classList.add("done");
    else if (i + 1 === n) el.classList.add("active");
  });
  render();
}

async function ensureTaskTypes() {
  if (state.taskTypesLoaded) return;
  const loadId = activeLoad;
  await fetchIssueTypes(state.cfg, state.teamUuid, state.tasks, state.debug);
  if (loadId === activeLoad) state.taskTypesLoaded = true;
}

async function startTodoTasks(todoTasks, reRender = true) {
  if (!todoTasks?.length || state.startingTasks) return;
  const loadId = activeLoad;
  state.startingTasks = true;
  updateNextBtn();
  const btn1 = document.getElementById("btnStartTodoTasks");
  const btn2 = document.getElementById("btnStartTodoStep2");
  if (btn1) { btn1.disabled = true; btn1.textContent = "正在启动..."; }
  if (btn2) { btn2.disabled = true; btn2.textContent = "正在启动..."; }

  showToast(`正在启动 ${todoTasks.length} 个未开始任务...`, "info");
  try {
    await ensureTaskTypes();
    if (loadId !== activeLoad) return;
    const result = await batchStatusUpdate(state.cfg, state.teamUuid, todoTasks, state.debug);
    if (loadId !== activeLoad) return;
    appendTransitionResult("stage1", result);
    for (const s of result.skipped) {
      state._dismissedTransitions.stage1.add(s.task.uuid);
      state._selectedTransitions.stage1.delete(s.task.uuid);
    }
    for (const u of result.updated) {
      state._selectedTransitions.stage1.delete(u.task.uuid);
    }
    syncStage1FromTasks();
    if (result.updated.length > 0) {
      showToast(`成功启动 ${result.updated.length} 个任务为「进行中」`, "success");
    }
    if (result.failed.length > 0) {
      showToast(`${result.failed.length} 个任务启动失败`, "error");
    }
    if (result.skipped.length > 0 && result.updated.length === 0 && result.failed.length === 0) {
      showToast(`未找到匹配的工作流步骤，已跳过`, "warning");
    }
  } catch (err) {
    if (loadId !== activeLoad) return;
    console.error("Start todo tasks error:", err);
    showToast(`启动任务时出错: ${err.message}`, "error");
  } finally {
    if (loadId === activeLoad) {
      state.startingTasks = false;
      if (reRender) render();
    }
  }
}

async function goNext() {
  if (state.step === 1) {
    if (!canPlanHours() || state.startingTasks) return;
    // 阶段1：未开始任务启动（仅针对已勾选的未开始任务，默认全选）
    const todoTasks = getTransitionCandidates("stage1");
    const selectedTodo = getSelectedTransitionTasks("stage1");
    if (selectedTodo.length > 0 && !state.dryRun) {
      const scopeText = selectedTodo.length === todoTasks.length
        ? `${selectedTodo.length} 个`
        : `已勾选的 ${selectedTodo.length}/${todoTasks.length} 个`;
      const ok = confirm(`检测到 ${scopeText}任务处于「未开始」状态。\n\n是否立即启动为「进行中」？（与命令行逻辑一致，推荐启动）\n- 点击【确定】：调用 API 自动启动已选任务为进行中\n- 点击【取消】：暂不启动，直接进入工时规划`);
      if (ok) {
        const loadId = activeLoad;
        await startTodoTasks(selectedTodo, false);
        if (loadId !== activeLoad) return;
      }
    }
    // 进入规划时固定考勤依据，避免迟到的响应改变已经填写的加班分配。
    if (!state.attendance) {
      state.attendance = { ok: false, skipped: true, reason: "进入规划时北森考勤尚未返回，本次按每日加班上限分配" };
    }
    setStep(2);
  } else if (state.step === 2) {
    // 保存工时输入，进入步骤3
    collectTaskHours();
    computeDistribution();
    setStep(3);
  } else if (state.step === 3) {
    // 预览确认，进入步骤4
    if (state.dryRun) {
      showToast(t("dashboardPreviewMode", "预览模式：不会真实提交"), "info");
      setStep(6);
    } else {
      setStep(4);
    }
  } else if (state.step === 4) {
    const allEntries = [...state.entries, ...state.overtimeEntries];
    if (allEntries.length === 0 || state.submitResult) {
      // 已完成提交或无工时，进入步骤5
      setStep(5);
    } else {
      // 执行提交
      doSubmit();
    }
  } else if (state.step === 5) {
    if (state.transitioningKind) return;
    const s1 = getSelectedTransitionTasks("stage1");
    const s2 = getSelectedTransitionTasks("stage2");
    const s3 = getSelectedTransitionTasks("stage3");
    if ((s1.length > 0 || s2.length > 0 || s3.length > 0) && !state.dryRun) {
      const parts = [];
      if (s1.length > 0) parts.push(`阶段1: ${s1.length} 个`);
      if (s2.length > 0) parts.push(`阶段2: ${s2.length} 个`);
      if (s3.length > 0) parts.push(`阶段3: ${s3.length} 个`);
      const ok = confirm(`检测到仍有已勾选的待流转任务（${parts.join("，")}）。\n\n是否立即执行已选任务的流转？\n- 点击【确定】：自动执行已选任务流转后进入最终状态\n- 点击【取消】：暂不流转，直接进入最终状态`);
      if (ok) {
        btnNext.disabled = true;
        try {
          const loadId = activeLoad;
          if (s1.length > 0) await execTransitionBatch("stage1", false, s1, false);
          if (loadId !== activeLoad) return;
          if (s2.length > 0) await execTransitionBatch("stage2", false, s2, false);
          if (loadId !== activeLoad) return;
          if (s3.length > 0) await execTransitionBatch("stage3", false, s3, false);
          if (loadId !== activeLoad) return;
        } finally {
          btnNext.disabled = false;
        }
      }
    }
    // 状态流转处理完毕，进入步骤6
    setStep(6);
  } else if (state.step === 6) {
    // 完成，重新加载
    loadAll();
  }
}

// === Banner 摘要实时更新 ===

function updateBannerStats({ filled, plannedNormal = 0, plannedOt = 0 } = {}) {
  const cap = state.capacity;
  if (statCapacity) statCapacity.textContent = state.cfg ? `${cap}h` : "—";

  const totalFilled = filled ?? (state.filled?.ok ? state.filled.total : null);
  const totalPlanned = plannedNormal + plannedOt;

  if (statFilled) {
    if (totalFilled === null) {
      statFilled.textContent = "—";
    } else if (totalPlanned > 0) {
      statFilled.textContent = `${totalFilled.toFixed(1)}h (+${totalPlanned.toFixed(1)}h)`;
    } else {
      statFilled.textContent = `${totalFilled.toFixed(1)}h`;
    }
  }

  if (statGap) {
    const gap = cap - (totalFilled + plannedNormal);
    if (totalFilled === null) {
      statGap.textContent = "—";
      statGap.className = "value";
    } else if (gap > 0.01) {
      statGap.textContent = `${t("dashboardGapRemain", "还差")} ${gap.toFixed(1)}h`;
      statGap.className = "value warn";
    } else {
      const otText = plannedOt > 0 ? ` (+${plannedOt.toFixed(1)}h加班)` : "";
      statGap.textContent = `${t("dashboardGapFull", "已填满")}${otText}`;
      statGap.className = "value ok";
    }
  }

  if (statOvertime) {
    const att = state.attendance;
    if (!att) {
      statOvertime.textContent = "—";
      statOvertime.title = "";
      statOvertime.style.color = "";
    } else if (att.ok) {
      const otTotal = att.totalOt || 0;
      statOvertime.textContent = plannedOt > 0 ? `${otTotal.toFixed(1)}h (已排${plannedOt.toFixed(1)}h)` : `${otTotal.toFixed(1)}h`;
      statOvertime.title = `北森考勤连通成功！含 ${Object.keys(att.overtimeMap || {}).length} 天加班数据（共 ${otTotal.toFixed(1)}h）。超出考勤部分将按每日上限 +${state.cfg?.overtime_daily_max || 4}h 兜底分配`;
      statOvertime.style.color = "";
    } else {
      const status = att.skipped ? t("dashboardAttendanceSkipped", "已跳过") : t("dashboardOvertimeDisabled", "未获取");
      statOvertime.textContent = plannedOt > 0 ? `已排 ${plannedOt.toFixed(1)}h` : status;
      statOvertime.title = att.reason || "无法获取考勤数据，加班将按每日上限模式分配";
      statOvertime.style.color = "var(--color-text-secondary)";
    }
  }
}

// === 加载数据 ===

let activeLoad = 0;

// 从北森标签页返回时，只更新第 1 步的考勤。已开始规划时沿用当时的依据。
globalThis.addEventListener?.("focus", () => {
  if (state.attendance?.skipped || state.attendance?.needsLogin) loadAttendance();
});

async function loadAttendance(sync = false) {
  if (!state.cfg || state.step !== 1) return;
  const { cfg, year, month, debug } = state;
  const loadId = activeLoad;
  if (state.attendance) {
    state.attendance = null;
    render();
  }
  const result = await fetchAttendanceData(cfg, year, month, debug, sync)
    .catch(e => ({ ok: false, reason: e.message || String(e) }));
  if (loadId === activeLoad && state.step === 1) {
    state.attendance = result;
    render();
  }
}

function canPlanHours() {
  return state.taskList?.ok && state.filled?.ok;
}

function showAccount(userId, userName) {
  userBadge.textContent = userName && userName !== userId ? `👤 ${userName}` : `ID: ${userId}`;
  userBadge.style.display = "inline-block";
}

chrome.storage.onChanged?.addListener((changes, area) => {
  const cfg = changes.config?.newValue;
  if (area === "local" && cfg?.user_id && cfg.user_id === state.cfg?.user_id) {
    showAccount(cfg.user_id, cfg.user_name);
  }
});

async function loadAll() {
  const loadId = ++activeLoad;
  const { year, month, debug } = state;
  state.cfg = null;
  userBadge.style.display = "none";
  state.taskList = null;
  state.taskTypesLoaded = false;
  state.filled = null;
  state.attendance = null;
  state.taskHours = {};
  state.overtimeHours = {};
  state.userNormalHours = {};
  state.userOvertimeHours = {};
  state.otherNormalTasksExpanded = false;
  state.entries = [];
  state.overtimeEntries = [];
  state.submitResult = null;
  state.isSubmitting = false;
  resetTransitionState();
  state.finalStatus = null;

  setStep(1);

  function display(key, result) {
    if (loadId !== activeLoad || state.step !== 1) return;
    state[key] = result;
    if (key === "taskList") syncStage1FromTasks();
    render();
  }

  async function loadSection(key, request) {
    let result;
    try {
      result = await request;
    } catch (e) {
      result = { ok: false, reason: e.message || String(e) };
    }
    display(key, result);
  }

  try {
    // 先检查认证状态，确保 auth_token / user_id 已就绪（必要时自动刷新 token）
    // 这一步是用浏览器 cookie 换取 API 可用的 token，是自动读取的关键环节
    const auth = await checkAuth();
    if (loadId !== activeLoad) return;
    if (!auth.ok) {
      mainPanel.innerHTML = `<div class="empty-state" style="color:var(--color-danger)">${escapeHtml(auth.reason || "未登录")}，请先在浏览器中登录 ones.reachauto.com</div>`;
      return;
    }

    // 初始化月份（此时 buildCfg 会读到 checkAuth 刚写入的 token）
    const monthData = await initMonth(year, month);
    if (loadId !== activeLoad) return;
    state.cfg = monthData.cfg;
    showAccount(state.cfg.user_id, state.cfg.user_name || auth.userName);
    state.teamUuid = state.cfg.team_uuid || "SpBJdKsD";
    state.wdays = monthData.wdays;
    state.capacity = monthData.capacity;

    render();
    const { cfg, teamUuid } = state;
    await Promise.all([
      loadSection("taskList", fetchTaskList(cfg, teamUuid, debug)),
      loadSection("filled", fetchFilled(cfg, teamUuid, year, month, debug)),
      loadAttendance()
    ]);
  } catch (e) {
    if (loadId !== activeLoad) return;
    mainPanel.innerHTML = `<div class="empty-state" style="color:var(--color-danger)">加载失败: ${escapeHtml(e.message)}</div>`;
  }
}

// === 步骤2：收集工时输入 ===

function collectTaskHours() {
  state.taskHours = {};
  state.overtimeHours = {};
  const inputs = mainPanel.querySelectorAll("input[data-task-uuid]");
  for (const inp of inputs) {
    const uuid = inp.dataset.taskUuid;
    const isOt = inp.dataset.overtime === "1";
    const val = parseFloat(inp.value) || 0;
    if (val > 0) {
      const task = state.tasks.find(t => t.uuid === uuid);
      const name = task ? (task._display || task.summary) : uuid;
      if (isOt) {
        state.overtimeHours[uuid] = { name, uuid, hours: val, is_overtime: true };
        state.userOvertimeHours[uuid] = val;
      } else {
        state.taskHours[uuid] = { name, uuid, hours: val };
        state.userNormalHours[uuid] = val;
      }
    } else {
      if (isOt) {
        delete state.overtimeHours[uuid];
        state.userOvertimeHours[uuid] = 0;
      } else {
        delete state.taskHours[uuid];
        state.userNormalHours[uuid] = 0;
      }
    }
  }
}

function computeDistribution() {
  const currentFilledHours = state.filled.ok ? { ...removeByKeyTask(state.filled.byDate) } : {};
  state.entries = [];
  state.overtimeEntries = [];

  // 1. 正常工时分配 (每天上限 8.0h)
  if (Object.keys(state.taskHours).length > 0) {
    const result = distributeHours(state.taskHours, state.wdays, currentFilledHours, 8.0);
    state.entries = result.entries;
    for (const e of state.entries) {
      currentFilledHours[e.date] = (currentFilledHours[e.date] || 0) + e.hours;
    }
  }

  // 2. 加班工时两阶段叠加分配
  if (Object.keys(state.overtimeHours).length > 0) {
    const otDailyMax = state.cfg.overtime_daily_max || 4;
    const hasAttendance = state.attendance && state.attendance.ok && state.attendance.overtimeMap;

    if (hasAttendance) {
      // 阶段 1：优先按考勤系统实际打卡上限分配 (每天上限 8.0 + 当天考勤加班)
      const otMap = state.attendance.overtimeMap;
      const attLimit = {};
      for (const d of state.wdays) {
        attLimit[d] = 8.0 + (otMap[d] || 0);
      }

      const attResult = distributeHours(state.overtimeHours, state.wdays, currentFilledHours, attLimit);
      state.overtimeEntries.push(...attResult.entries);
      for (const e of attResult.entries) {
        currentFilledHours[e.date] = (currentFilledHours[e.date] || 0) + e.hours;
      }

      // 计算各任务在阶段 1 已分配的考勤工时，检查是否仍有未分配完的超出部分
      const allocatedByTask = {};
      for (const e of attResult.entries) {
        allocatedByTask[e.task_uuid] = (allocatedByTask[e.task_uuid] || 0) + e.hours;
      }

      const remainingOtHours = {};
      for (const [uuid, info] of Object.entries(state.overtimeHours)) {
        const remaining = Math.round((info.hours - (allocatedByTask[uuid] || 0)) * 100) / 100;
        if (remaining > 0.001) {
          remainingOtHours[uuid] = { ...info, hours: remaining };
        }
      }

      // 阶段 2：超出考勤部分，按每天 8 + otDailyMax 兜底补满
      // 优先在无考勤加班（纯 8h）的日期上追加，超出后再补在已有考勤加班的日期上
      if (Object.keys(remainingOtHours).length > 0) {
        const fallbackLimit = 8.0 + otDailyMax;
        const prioritizedWdays = [
          ...state.wdays.filter(d => !otMap[d]),
          ...state.wdays.filter(d => !!otMap[d])
        ];
        const fbResult = distributeHours(remainingOtHours, prioritizedWdays, currentFilledHours, fallbackLimit);
        state.overtimeEntries.push(...fbResult.entries);
        for (const e of fbResult.entries) {
          currentFilledHours[e.date] = (currentFilledHours[e.date] || 0) + e.hours;
        }
      }
    } else {
      // 无考勤数据：直接按每天 8 + otDailyMax 兜底分配
      const fallbackLimit = 8.0 + otDailyMax;
      const result = distributeHours(state.overtimeHours, state.wdays, currentFilledHours, fallbackLimit);
      state.overtimeEntries = result.entries;
      for (const e of result.entries) {
        currentFilledHours[e.date] = (currentFilledHours[e.date] || 0) + e.hours;
      }
    }
    state.overtimeEntries.sort((a, b) => a.date.localeCompare(b.date));
  }
}

function removeByKeyTask(byDate) {
  const out = {};
  for (const [k, v] of Object.entries(byDate)) {
    if (k !== "_by_task") out[k] = v;
  }
  return out;
}

// === 步骤4：提交工时 ===

async function doSubmit() {
  const allEntries = [...state.entries, ...state.overtimeEntries];
  if (allEntries.length === 0) {
    state.submitResult = { ok: [], fail: [] };
    render();
    return;
  }

  state.isSubmitting = true;
  mainPanel.innerHTML = `<div class="empty-state"><span class="loading"></span> ${t("dashboardSubmitting", "正在提交")} ${allEntries.length} 条工时记录...</div>`;
  updateNextBtn();

  try {
    const result = await submitEntries(state.cfg, state.teamUuid, allEntries, state.debug);
    state.submitResult = result;
    const okHours = result.ok.reduce((s, it) => s + (it.entry?.hours || 0), 0);
    if (state.filled && typeof state.filled.total === "number") {
      state.filled.total += okHours;
    }
    const taskMap = new Map((state.tasks || []).map(t => [t.uuid, t]));
    for (const r of result.ok) {
      const tuuid = r.entry?.task_uuid;
      const hours = r.entry?.hours || 0;
      const t = taskMap.get(tuuid);
      if (t) {
        t._actual = Math.round(((t._actual || 0) + hours) * 100) / 100;
        t._remaining = Math.max(0, Math.round(((t._remaining || 0) - hours) * 100) / 100);
      }
    }
    updateBannerStats({ filled: state.filled?.total });
    showToast(`${t("dashboardSubmitDone", "提交完成：成功")} ${result.ok.length} ${t("dashboardSubmitFail", "条，失败")} ${result.fail.length}`,
              result.fail.length > 0 ? "warning" : "success");
  } catch (e) {
    console.error("Submit error:", e);
    showToast(`提交发生错误: ${e.message}`, "error");
    state.submitResult = { ok: [], fail: [{ entry: { date: "-", hours: 0, task_name: "-" }, reason: e.message }] };
  } finally {
    state.isSubmitting = false;
    render();
  }
}

// === 步骤5：状态流转 ===

async function refreshTransitionCandidates() {
  // 阶段1：未开始 → 进行中（仅纳入候选由用户勾选，不再自动强行流转）
  const stage1Candidates = filterStage1Candidates(state.cfg, state.tasks);
  setTransitionCandidates("stage1", stage1Candidates);

  // 阶段2：进行中 → 提交审核（doSubmit 已更新 t._actual，不再重复累加）
  const stage2Candidates = await filterStage2CandidatesAsync(state.cfg, state.tasks, state.year, state.month, {});
  setTransitionCandidates("stage2", stage2Candidates);

  // 阶段3：完成审核中 → 已完成（候选）
  const stage3Candidates = filterStage3Candidates(state.cfg, state.tasks, state.year, state.month);
  setTransitionCandidates("stage3", stage3Candidates);

  // 阶段2b：月度已满，当月结束 → 提交审核（候选）
  const monthFullCandidates = filterMonthFullCandidates(state.cfg, state.tasks, state.year, state.month);
  setTransitionCandidates("monthFull", monthFullCandidates);
}

async function doTransitions() {
  await refreshTransitionCandidates();
}

// === 渲染 ===

function render() {
  try {
    switch (state.step) {
      case 1: renderStep1(); break;
      case 2: renderStep2(); break;
      case 3: renderStep3(); break;
      case 4: renderStep4(); break;
      case 5: renderStep5(); break;
      case 6: renderStep6(); break;
    }
  } catch (e) {
    console.error("Render error at step", state.step, e);
    mainPanel.innerHTML = `<div class="empty-state" style="color:var(--color-danger)">
      <p><b>页面渲染发生异常</b></p>
      <p style="margin-top:8px;font-size:12px">${escapeHtml(e.message || String(e))}</p>
    </div>`;
  }
  updateNextBtn();
}

function updateNextBtn() {
  let nextLabel = t("dashboardNextBtn", "下一步");
  let nextDisabled = false;

  if (state.step === 1) {
    nextLabel = t("dashboardNextBtn", "下一步");
    nextDisabled = !canPlanHours() || state.startingTasks;
  } else if (state.step === 2) {
    nextLabel = t("dashboardCalcBtn", "计算分配");
    nextDisabled = state.startingTasks;
  } else if (state.step === 3) {
    nextLabel = state.dryRun ? t("dashboardPreviewDone", "完成预览") : t("dashboardNextBtn", "下一步");
  } else if (state.step === 4) {
    const allEntries = [...state.entries, ...state.overtimeEntries];
    if (state.isSubmitting) {
      nextLabel = t("dashboardSubmitting", "正在提交") + "...";
      nextDisabled = true;
    } else if (state.submitResult || allEntries.length === 0) {
      nextLabel = t("dashboardNextBtn", "下一步");
      nextDisabled = false;
    } else {
      nextLabel = t("dashboardConfirmSubmit", "确认提交");
      nextDisabled = false;
    }
  } else if (state.step === 5) {
    nextLabel = t("dashboardNextBtn", "下一步");
    nextDisabled = !state._transitionsLoaded || !!state.transitioningKind;
  } else if (state.step === 6) {
    nextLabel = t("dashboardRestart", "重新开始");
  }

  btnNext.textContent = nextLabel;
  btnNext.disabled = nextDisabled;
}

function renderStep1() {
  updateBannerStats();
  if (!state.cfg) {
    mainPanel.innerHTML = `<div class="empty-state"><span class="loading"></span> ${t("dashboardLoading", "正在加载数据...")}</div>`;
    return;
  }
  const html = [];

  // 考勤状态
  const attendance = state.attendance;
  html.push(`<div class="section-title">考勤系统 <span class="badge">${
    !attendance ? "查询中… 现在进入规划将按每日加班上限分配" : attendance.ok ? `已获取 ${attendance.totalOt || 0}h 加班` :
    escapeHtml(attendance.reason || "未获取")
  }</span>`);
  if (attendance && !attendance.ok) {
    if (attendance.skipped || attendance.needsLogin) {
      html.push(`<a href="https://www.italent.cn/portal/" target="_blank" rel="noopener">${t("dashboardOpenItalent", "打开北森")}</a>`);
    }
    html.push(`<button class="btn-secondary btn-sm" id="btnRetryAttendance">${t("dashboardRetryAttendance", "重试考勤")}</button>`);
  }
  html.push("</div>");

  // 已填工时状态
  html.push(`<div class="section-title">已填工时 <span class="badge">${
    !state.filled ? "查询中… 读取后可进入规划" : state.filled.ok ? `共 ${state.filled.total.toFixed(1)}h` :
    `${escapeHtml(state.filled.reason || "查询失败")} · 请点「重新加载」重试`
  }</span></div>`);

  // 任务列表预览
  if (!state.taskList) {
    html.push('<div class="empty-state"><span class="loading"></span> 正在查询活跃任务…</div>');
  } else if (state.taskList.ok === false) {
    html.push(`<div class="empty-state">任务查询失败：${escapeHtml(state.taskList.reason)}</div>`);
  } else if (state.tasks.length > 0) {
    const todoTasks = getTransitionCandidates("stage1");
    const todoSet = new Set(todoTasks.map(t => t.uuid));
    const selectedTodo = getSelectedTransitionTasks("stage1");
    const hasTodo = todoTasks.length > 0;
    if (hasTodo) {
      html.push(`<div class="section-desc warn" style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">
        <div><strong>⚠️ 待启动任务</strong>：检测到 <b>${todoTasks.length}</b> 个任务处于「未开始」状态（已选 <b id="stage1BannerCount">${selectedTodo.length}</b> 个）。可在下方勾选要启动的任务。</div>
        <button class="btn-primary btn-sm" id="btnStartTodoTasks" ${selectedTodo.length > 0 && state.taskList.ok && !state.startingTasks ? "" : "disabled"} style="white-space:nowrap;margin-left:14px;cursor:pointer">${state.startingTasks ? "正在启动…" : `启动已选任务 (${selectedTodo.length}/${todoTasks.length})`}</button>
      </div>`);
    }

    html.push(`<div class="section-title">活跃任务 <span class="badge">${state.tasks.length} 个</span></div>`);
    html.push(`<div class="card"><table class="table task-table">`);
    html.push(`<thead><tr>
      ${hasTodo ? `<th class="col-check"><input type="checkbox" class="transition-checkbox" data-transition-select-all="stage1" ${selectedTodo.length === todoTasks.length ? "checked" : ""} aria-label="全选未开始任务" title="全选/取消全选未开始任务" /></th>` : ""}
      <th class="col-proj">项目</th><th>任务</th><th class="col-status">状态</th>
      <th class="col-remain">剩余预计</th><th class="col-filed">本月已填</th>
    </tr></thead><tbody>`);
    for (const t of state.tasks) {
      const filed = state.filled?.byTask?.[t.uuid];
      const filedText = filed > 0 ? `${filed.toFixed(1)}h` : (state.filled ? "—" : "…");
      const isTodoCandidate = todoSet.has(t.uuid);
      const isChecked = isTodoCandidate && state._selectedTransitions.stage1.has(t.uuid);
      html.push(`<tr${isTodoCandidate && !isChecked ? ' class="row-unselected"' : ""}>
        ${hasTodo ? `<td class="col-check">${isTodoCandidate ? `<input type="checkbox" class="transition-checkbox" data-transition-kind="stage1" data-task-uuid="${escapeHtml(t.uuid)}" ${isChecked ? "checked" : ""} aria-label="选择启动 ${escapeHtml(t.summary || "")}" />` : ""}</td>` : ""}
        <td>${escapeHtml(t._proj || "")}</td>
        <td>${escapeHtml(t.summary || "")}</td>
        <td><span class="status-badge ${t._category}">${escapeHtml(t._status_name || "")}</span></td>
        <td class="col-remain">${t._remaining > 0 ? t._remaining.toFixed(0) + "h" : "-"}</td>
        <td class="col-filed">${filedText}</td>
      </tr>`);
    }
    html.push(`</tbody></table></div>`);
  } else {
    html.push(`<div class="empty-state">未找到活跃任务（检查认证或切换月份）</div>`);
  }

  mainPanel.innerHTML = html.join("");
  syncSelectAllCheckbox("stage1");

  document.getElementById("btnRetryAttendance")?.addEventListener("click", () => loadAttendance(true));
  const btnStart = document.getElementById("btnStartTodoTasks");
  if (btnStart) {
    btnStart.addEventListener("click", () => {
      startTodoTasks(getSelectedTransitionTasks("stage1"), true);
    });
  }
}

function renderStep2() {
  const totalFilled = state.filled.ok ? state.filled.total : 0;
  const taskFilled = state.filled.ok ? state.filled.byTask : {};
  const monthRemain = Math.max(0, state.capacity - totalFilled);
  const defaults = calcDefaultHours(state.tasks, taskFilled, state.capacity, totalFilled);
  state.step2Defaults = defaults;

  const otAvailable = state.attendance && state.attendance.ok ? (state.attendance.totalOt || 0) : 0;
  const otDailyMax = state.cfg?.overtime_daily_max || 4;
  const otDefaults = calcDefaultOvertimeHours(state.tasks, defaults, state.attendance, state.wdays, otDailyMax);

  const html = [];

  const todoTasks = getTransitionCandidates("stage1");
  const selectedTodo = getSelectedTransitionTasks("stage1");
  if (todoTasks.length > 0) {
    html.push(`<div class="section-desc warn" style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">
      <div><strong>⚠️ 待启动任务</strong>：仍有 <b>${todoTasks.length}</b> 个任务处于「未开始」状态${
        selectedTodo.length > 0
          ? `（已选 <b>${selectedTodo.length}</b> 个）。建议先启动为「进行中」后再记工时。`
          : `（当前未勾选，可在步骤 5「状态流转」中按需勾选启动）。`
      }</div>
      ${selectedTodo.length > 0 ? `<button class="btn-secondary btn-sm" id="btnStartTodoStep2" style="white-space:nowrap;margin-left:14px;cursor:pointer">启动已选任务 (${selectedTodo.length}/${todoTasks.length})</button>` : ""}
    </div>`);
  }

  // 1. 正常工时区域（普通工时）
  if (monthRemain < 0.01) {
    html.push(`<div class="section-title">① 普通工时规划 <span class="badge">月度常规容量已满（${state.capacity}h）</span></div>`);
    html.push(`<div class="section-desc">📌 <strong>普通工时（常规出勤）</strong>：本月常规工时已达标（已填满 ${state.capacity}h），无需录入普通工时，所有新增工时将直接记为加班工时。</div>`);
  } else {
    html.push(`<div class="section-title">① 普通工时规划 <span class="badge">月度常规缺口 ${monthRemain.toFixed(1)}h</span> <span class="badge" id="badgeNormalPlanned">本次已排 0.0h</span></div>`);
    html.push(`<div class="section-desc">📌 <strong>普通工时（常规出勤）</strong>：按工作日每天上限 8.0h 排期，用于满足本月标准在勤容量。系统已根据任务剩余预计自动分摊。</div>`);
    const normalRows = [];
    const otherRows = [];
    for (const t of state.tasks) {
      const def = defaults[t.uuid] || { hours: 0, filed: 0, taskRem: 0 };
      const userVal = state.userNormalHours[t.uuid] !== undefined ? state.userNormalHours[t.uuid] : def.hours;
      const isOther = def.taskRem <= 0 && def.filed <= 0;
      const rows = isOther ? otherRows : normalRows;
      rows.push(`<tr>
        <td>${escapeHtml(t._proj || "")}</td>
        <td>${escapeHtml(t.summary || "")}</td>
        <td><span class="status-badge ${t._category}">${escapeHtml(t._status_name || "")}</span></td>
        ${isOther ? "" : `<td class="col-remain">${def.taskRem > 0 ? def.taskRem.toFixed(0) + "h" : "-"}</td>
        <td class="col-filed">${def.filed > 0 ? def.filed.toFixed(1) + "h" : "-"}</td>`}
        <td class="col-hours">
          <input class="input hours-input" type="number" min="0" step="0.5"
            data-task-uuid="${escapeHtml(t.uuid)}"
            value="${userVal}" placeholder="0" aria-label="${escapeHtml(t._display || t.summary)}的普通工时（小时）"
            title="工作日每日最多填报 8.0h，用于满足月度常规出勤容量" />
        </td>
      </tr>`);
    }
    if (normalRows.length) {
      html.push(`<div class="card"><table class="table task-table"><thead><tr>
        <th class="col-proj">项目</th><th>任务</th><th class="col-status">状态</th>
        <th class="col-remain">总剩余预计</th><th class="col-filed">本月已填</th>
        <th class="col-hours">普通工时 (h)<div class="col-subtext">8h/天上限 · 满额止</div></th>
        </tr></thead><tbody>`, ...normalRows, `</tbody></table></div>`);
    }
    if (otherRows.length) {
      html.push(`<details class="other-normal-tasks" id="otherNormalTasks"${state.otherNormalTasksExpanded ? " open" : ""}>
        <summary><strong>其他任务（${otherRows.length}）</strong><span>剩余预计和本月已填均为 0</span></summary>
        <div class="other-tasks-table"><table class="table task-table" aria-label="其他任务的普通工时"><thead><tr>
        <th class="col-proj">项目</th><th>任务</th><th class="col-status">状态</th>
        <th class="col-hours">普通工时 (h)</th>
        </tr></thead><tbody>`, ...otherRows, `</tbody></table></div></details>`);
    }
  }

  // 2. 加班工时区域（支持考勤优先 + 4h/天 兜底补满）
  html.push(`<div class="section-title" style="margin-top:24px">② 加班工时规划 ${
    otAvailable > 0
      ? `<span class="badge">北森考勤打卡共计 ${otAvailable.toFixed(1)}h</span>`
      : ""
  }<span class="badge">支持无打卡日 +${otDailyMax}h/天 补满</span> <span class="badge" id="badgeOtPlanned">本次已排 0.0h</span></div>`);
  html.push(`<div class="section-desc ot">⚡ <strong>加班工时（超出 8h 部分）</strong>：优先排入北森考勤实际打卡加班日；若任务仍有剩余工时，挑选未打卡加班的工作日继续按每日最多 +${otDailyMax}h 补满。</div>`);

  if (state.tasks.length > 0) {
    html.push(`<div class="card"><table class="table task-table">`);
    html.push(`<thead><tr>
      <th class="col-proj">项目</th><th>任务</th><th class="col-status">状态</th>
      <th class="col-remain">总剩余预计</th>
      <th class="col-dyn-rem">扣除普通后待排</th>
      <th class="col-hours">
        <div>加班工时 (h)</div>
        <div class="col-subtext">考勤优先 · +4h补满</div>
      </th>
    </tr></thead><tbody>`);
    for (const t of state.tasks) {
      const rem = t._remaining || 0;
      const userNormal = state.userNormalHours[t.uuid] !== undefined ? state.userNormalHours[t.uuid] : (defaults[t.uuid]?.hours || 0);
      const dynRem = Math.max(0, Math.round((rem - userNormal) * 10) / 10);
      const otDef = otDefaults[t.uuid] || { hours: 0, taskRem: 0 };
      const userOt = state.userOvertimeHours[t.uuid] !== undefined ? state.userOvertimeHours[t.uuid] : otDef.hours;
      html.push(`<tr>
        <td>${escapeHtml(t._proj || "")}</td>
        <td>${escapeHtml(t.summary || "")}</td>
        <td><span class="status-badge ${t._category}">${escapeHtml(t._status_name || "")}</span></td>
        <td class="col-remain">${rem > 0 ? rem.toFixed(0) + "h" : "-"}</td>
        <td class="col-dyn-rem" data-dyn-rem-uuid="${escapeHtml(t.uuid)}" data-orig-rem="${rem}">${
          dynRem > 0
            ? `<span style="color:var(--color-warning);font-weight:500">${dynRem.toFixed(1)}h</span>`
            : `<span style="color:var(--color-success)">已填满</span>`
        }</td>
        <td class="col-hours">
          <input class="input hours-input" type="number" min="0" step="0.5"
            data-task-uuid="${escapeHtml(t.uuid)}" data-overtime="1"
            value="${userOt}" placeholder="0"
            title="超出每日 8h 的加班工时（优先匹配打卡日，超出部分在无打卡工作日每天最多排 +${otDailyMax}h）" />
        </td>
      </tr>`);
    }
    html.push(`</tbody></table></div>`);
  } else {
    html.push(`<div class="empty-state">未找到活跃任务</div>`);
  }

  mainPanel.innerHTML = html.join("");
  setupStep2Listeners();
}

function setupStep2Listeners() {
  const otherTasks = document.getElementById("otherNormalTasks");
  otherTasks?.addEventListener("toggle", () => {
    if (otherTasks.isConnected) state.otherNormalTasksExpanded = otherTasks.open;
  });
  const syncStep2Stats = () => {
    let totalNormal = 0;
    let totalOt = 0;
    const inputs = mainPanel.querySelectorAll("input[data-task-uuid]");
    for (const inp of inputs) {
      const uuid = inp.dataset.taskUuid;
      const isOt = inp.dataset.overtime === "1";
      const val = parseFloat(inp.value) || 0;
      if (isOt) {
        totalOt += val;
        state.userOvertimeHours[uuid] = val;
      } else {
        totalNormal += val;
        state.userNormalHours[uuid] = val;
      }
    }

    // 动态刷新加班表中的“扣除普通后待排”
    const dynElems = mainPanel.querySelectorAll("[data-dyn-rem-uuid]");
    const defs = state.step2Defaults || {};
    for (const elem of dynElems) {
      const tuuid = elem.dataset.dynRemUuid;
      const origRem = parseFloat(elem.dataset.origRem) || 0;
      const curNormal = state.userNormalHours[tuuid] !== undefined ? state.userNormalHours[tuuid] : (defs[tuuid]?.hours || 0);
      const curDyn = Math.max(0, Math.round((origRem - curNormal) * 10) / 10);
      elem.innerHTML = curDyn > 0
        ? `<span style="color:var(--color-warning);font-weight:500">${curDyn.toFixed(1)}h</span>`
        : `<span style="color:var(--color-success)">已填满</span>`;
    }

    const badgeNormalPlanned = document.getElementById("badgeNormalPlanned");
    if (badgeNormalPlanned) {
      badgeNormalPlanned.textContent = `本次已排 ${totalNormal.toFixed(1)}h`;
    }
    const badgeOtPlanned = document.getElementById("badgeOtPlanned");
    if (badgeOtPlanned) {
      badgeOtPlanned.textContent = `本次已排 ${totalOt.toFixed(1)}h`;
    }

    updateBannerStats({ plannedNormal: totalNormal, plannedOt: totalOt });
  };

  mainPanel.addEventListener("input", e => {
    if (e.target && e.target.matches("input[data-task-uuid]")) {
      const uuid = e.target.dataset.taskUuid;
      const isOt = e.target.dataset.overtime === "1";
      const val = parseFloat(e.target.value) || 0;
      if (isOt) {
        state.userOvertimeHours[uuid] = val;
      } else {
        state.userNormalHours[uuid] = val;
      }
      syncStep2Stats();
    }
  });

  // 初始进入步骤2时触发一次统计更新
  syncStep2Stats();

  const btnStartS2 = document.getElementById("btnStartTodoStep2");
  if (btnStartS2) {
    btnStartS2.addEventListener("click", async () => {
      collectTaskHours();
      await startTodoTasks(getSelectedTransitionTasks("stage1"), true);
    });
  }
}

function renderStep3() {
  const allEntries = [...state.entries, ...state.overtimeEntries];
  const otPlanned = state.overtimeEntries.reduce((a, e) => a + e.hours, 0);
  const newPlanned = state.entries.reduce((a, e) => a + e.hours, 0);

  const filledDateMap = state.filled.ok ? removeByKeyTask(state.filled.byDate) : {};
  const totalFilled = state.filled.ok ? state.filled.total : 0;
  const totalAfter = totalFilled + newPlanned + otPlanned;

  updateBannerStats({ plannedNormal: newPlanned, plannedOt: otPlanned });

  const html = [];
  html.push(`<div class="section-title">分配预览 <span class="badge">本次新增 ${newPlanned.toFixed(1)}h${
    otPlanned > 0 ? ` + 加班 ${otPlanned.toFixed(1)}h` : ""
  }，提交后 ${totalAfter.toFixed(1)}h / ${state.capacity}h</span></div>`);

  // 日历视图
  html.push(`<div class="card calendar-card">`);
  html.push(`<div class="calendar-legend">
    <div class="legend-item"><span class="legend-swatch" style="background:white"></span>未填</div>
    <div class="legend-item"><span class="legend-swatch" style="background:#FFF7E8"></span>部分</div>
    <div class="legend-item"><span class="legend-swatch" style="background:#E8FFEA"></span>已满</div>
    <div class="legend-item"><span class="legend-swatch" style="background:#F7F8FA"></span>非工作日</div>
  </div>`);

  // 构造当月日历
  const newByDay = {};
  for (const e of allEntries) {
    if (!newByDay[e.date]) newByDay[e.date] = [];
    newByDay[e.date].push(e);
  }
  const firstDay = new Date(state.year, state.month - 1, 1);
  const lastDay = new Date(state.year, state.month, 0).getDate();
  const startWeekday = firstDay.getDay(); // 0=周日
  const todayStr = dateToStr(new Date());

  html.push(`<div class="calendar-grid">`);
  const weekHeaders = ["日", "一", "二", "三", "四", "五", "六"];
  for (const w of weekHeaders) {
    html.push(`<div class="calendar-cell" style="background:#F7F8FA;text-align:center;font-weight:600;color:var(--color-text-secondary)">${w}</div>`);
  }
  // 前置空格
  for (let i = 0; i < startWeekday; i++) {
    html.push(`<div class="calendar-cell empty"></div>`);
  }
  for (let day = 1; day <= lastDay; day++) {
    const dateStr = `${state.year}-${pad2(state.month)}-${pad2(day)}`;
    const wd = new Date(state.year, state.month - 1, day).getDay();
    const isWeekend = wd === 0 || wd === 6;
    const isWorkday = state.wdays.includes(dateStr);
    const already = filledDateMap[dateStr] || 0;
    const adding = (newByDay[dateStr] || []).reduce((a, e) => a + e.hours, 0);
    const total = already + adding;
    const taskNames = (newByDay[dateStr] || []).map(e => e.task_name.slice(0, 12)).join(",");

    let cls = "calendar-cell";
    if (!isWorkday) cls += isWeekend ? "" : " off";
    else if (isWeekend) cls += " weekend";
    if (dateStr === todayStr) cls += " today";
    if (isWorkday) {
      if (total >= 8 - 0.01) cls += " full";
      else if (total > 0) cls += " partial";
    }

    html.push(`<div class="${cls}">
      <div class="date-num">${day}</div>
      ${isWorkday ? `<div class="hours">${already.toFixed(1)}h${adding > 0 ? ` +${adding.toFixed(1)}h` : ""}</div>` : ""}
      ${taskNames ? `<div class="task-name" title="${escapeHtml(taskNames)}">${escapeHtml(taskNames)}</div>` : ""}
    </div>`);
  }
  html.push(`</div></div>`);

  // 明细列表
  if (allEntries.length > 0) {
    html.push(`<div class="section-title">工时明细 <span class="badge">${allEntries.length} 条</span></div>`);
    html.push(`<div class="card"><table class="table">`);
    html.push(`<thead><tr><th style="width:120px">日期</th><th style="width:60px">星期</th><th style="width:80px;text-align:right">工时</th><th>任务</th>${state.debug ? "<th>UUID</th>" : ""}</tr></thead><tbody>`);
    for (const e of allEntries) {
      html.push(`<tr>
        <td>${e.date}</td>
        <td>${weekdayName(e.date)}</td>
        <td style="text-align:right">${e.hours.toFixed(1)}h${e.is_overtime ? ' <span class="tag tag-warning">加班</span>' : ""}</td>
        <td>${escapeHtml(e.task_name)}</td>
        ${state.debug ? `<td style="font-family:monospace;font-size:11px;color:var(--color-info)">${escapeHtml(e.task_uuid)}</td>` : ""}
      </tr>`);
    }
    html.push(`</tbody></table></div>`);
  }

  mainPanel.innerHTML = html.join("");
}

function renderStep4() {
  if (state.isSubmitting) {
    const allEntries = [...state.entries, ...state.overtimeEntries];
    mainPanel.innerHTML = `<div class="empty-state"><span class="loading"></span> ${t("dashboardSubmitting", "正在提交")} ${allEntries.length} 条工时记录...</div>`;
    return;
  }
  if (state.submitResult) {
    renderSubmitLog();
    return;
  }
  const allEntries = [...state.entries, ...state.overtimeEntries];
  const total = allEntries.reduce((a, e) => a + e.hours, 0);
  if (allEntries.length === 0) {
    mainPanel.innerHTML = `<div class="empty-state">
      <p>未输入工时记录，无需提交</p>
      <p style="margin-top:8px;color:var(--color-text-secondary)">点击右下角"下一步"继续</p>
    </div>`;
    return;
  }
  mainPanel.innerHTML = `<div class="empty-state">
    <p>即将提交 <b>${allEntries.length}</b> 条工时记录，共 <b>${total.toFixed(1)}h</b></p>
    <p style="margin-top:8px;color:var(--color-text-secondary)">点击右下角"确认提交"开始</p>
  </div>`;
}

function renderSubmitLog() {
  const r = state.submitResult;
  const html = [];
  html.push(`<div class="section-title">提交日志 <span class="badge">成功 ${r.ok.length} / 失败 ${r.fail.length}</span></div>`);
  html.push(`<div class="submit-log">`);
  for (const item of r.ok) {
    html.push(`<div class="ok">✓ ${item.entry.date}  ${item.entry.hours.toFixed(1)}h  ${escapeHtml(item.entry.task_name.slice(0, 40))}</div>`);
  }
  for (const item of r.fail) {
    html.push(`<div class="fail">✗ ${item.entry.date}  ${item.entry.hours.toFixed(1)}h  ${escapeHtml(item.entry.task_name.slice(0, 40))}  (${escapeHtml(item.reason)})</div>`);
  }
  html.push(`</div>`);
  mainPanel.innerHTML = html.join("");
}

async function renderStep5() {
  if (!state._transitionsLoaded) {
    const loadId = activeLoad;
    mainPanel.innerHTML = `<div class="empty-state"><span class="loading"></span> 正在计算状态流转候选...</div>`;
    btnNext.disabled = true;
    try {
      await ensureTaskTypes();
      if (loadId !== activeLoad) return;
      await doTransitions();
    } catch (e) {
      if (loadId !== activeLoad) return;
      console.error("Transitions load error:", e);
      state._transitionsLoaded = true;
      mainPanel.innerHTML = `<div class="empty-state">状态流转已跳过：${escapeHtml(e.message)}。点击下一步查看最终状态。</div>`;
      updateNextBtn();
      return;
    }
    if (loadId !== activeLoad) return;
    state._transitionsLoaded = true;
    updateNextBtn();
    renderStep5();
    return;
  }

  const html = [];

  // 阶段1：未开始 → 进行中（有候选或已有执行结果时展示）
  const stage1 = getTransitionCandidates("stage1");
  if (stage1.length > 0 || state._result_stage1) {
    html.push(renderTransitionSection("stage1", "阶段1：未开始 → 进行中", "btn-primary"));
  }

  // 阶段2：进行中 → 提交审核
  html.push(renderTransitionSection("stage2", "阶段2：进行中 → 提交审核", "btn-primary"));

  // 阶段3：完成审核中 → 已完成
  html.push(renderTransitionSection("stage3", "阶段3：完成审核中 → 已完成", "btn-primary"));

  // 阶段2b：月度已满
  html.push(renderTransitionSection("monthFull", "阶段2b：月度已满，当月结束 → 提交审核", "btn-secondary"));

  mainPanel.innerHTML = html.join("");

  // 同步全选框的 indeterminate 状态并绑定执行按钮
  for (const kind of TRANSITION_KINDS) {
    syncSelectAllCheckbox(kind);
    const meta = TRANSITION_BUTTON_META[kind];
    const btn = document.getElementById(meta.id);
    if (btn) btn.addEventListener("click", () => execTransitionBatch(kind));
  }
}

function renderTransitionSection(kind, title, btnClass) {
  const candidates = getTransitionCandidates(kind);
  const selected = getSelectedTransitionTasks(kind);
  const result = state[`_result_${kind}`];
  const meta = TRANSITION_BUTTON_META[kind];

  let badgeText = "0 个候选";
  if (candidates.length > 0) {
    badgeText = `已选 ${selected.length} / ${candidates.length} 个候选`;
  } else if (result) {
    badgeText = `更新 ${result.updated.length} / 失败 ${result.failed.length}${result.skipped.length ? ` / 跳过 ${result.skipped.length}` : ""}`;
  }

  const html = [];
  html.push(`<div class="section-title">${title} <span class="badge" id="badgeCount_${kind}">${badgeText}</span></div>`);
  if (candidates.length > 0) {
    html.push(renderTransitionTable(candidates, kind));
    const isBusy = !!state.transitioningKind;
    const isRunning = state.transitioningKind === kind;
    const btnLabel = isRunning
      ? "正在流转…"
      : `${meta.prefix} (已选 ${selected.length}/${candidates.length} 个)`;
    html.push(`<div class="transition-actions">
      <button class="${btnClass} btn-sm" id="${meta.id}" ${selected.length === 0 || isBusy ? "disabled" : ""}>${btnLabel}</button>
      <span class="transition-select-hint">默认全选候选任务，可取消勾选不需要流转的任务</span>
    </div>`);
  }
  if (result) {
    html.push(renderTransitionResult(result));
  }
  if (candidates.length === 0 && !result) {
    html.push(`<div class="empty-state">${t("dashboardNoTransitionCandidates", "无可流转任务")}</div>`);
  }
  return html.join("");
}

function renderTransitionResult(result) {
  if (!result) return "";
  const html = [];
  html.push(`<div class="card transition-candidates" style="margin-bottom:14px"><table class="table"><tbody>`);
  for (const u of result.updated) {
    html.push(`<tr>
      <td style="width:75px"><span class="tag tag-success">✓ 成功</span></td>
      <td>${escapeHtml(u.task._display || u.task.summary)}</td>
      <td style="color:var(--color-success)">→ 状态已变更为：<b>${escapeHtml(u.toStatus)}</b></td>
    </tr>`);
  }
  for (const f of result.failed) {
    html.push(`<tr>
      <td style="width:75px"><span class="tag tag-danger">✗ 失败</span></td>
      <td>${escapeHtml(f.task._display || f.task.summary)}</td>
      <td style="color:var(--color-danger)">${escapeHtml(f.reason)}</td>
    </tr>`);
  }
  for (const s of result.skipped) {
    html.push(`<tr>
      <td style="width:75px"><span class="tag tag-warning">- 跳过</span></td>
      <td>${escapeHtml(s.task._display || s.task.summary)}</td>
      <td style="color:var(--color-text-secondary)">${escapeHtml(s.reason)}</td>
    </tr>`);
  }
  html.push(`</tbody></table></div>`);
  return html.join("");
}

function renderTransitionTable(tasks, kind) {
  const selected = state._selectedTransitions[kind];
  const allSelected = tasks.length > 0 && tasks.every(t => selected.has(t.uuid));
  const html = [`<div class="card transition-candidates"><table class="table"><thead><tr>
    <th class="col-check"><input type="checkbox" class="transition-checkbox" data-transition-select-all="${kind}" ${allSelected ? "checked" : ""} aria-label="全选/取消全选" title="全选/取消全选" /></th>
    <th>项目</th><th>任务</th><th>状态</th><th>类型</th>
    <th style="width:90px">计划开始</th><th style="width:90px">计划结束</th>
    <th style="width:100px;text-align:right">已填/预估</th><th>流转到</th>
  </tr></thead><tbody>`];
  for (const t of tasks) {
    const step = findStep(state.cfg, t);
    const hours = t._estimated > 0 ? `${t._actual.toFixed(0)}h/${t._estimated.toFixed(0)}h` : `${t._actual.toFixed(0)}h/-`;
    const isChecked = selected.has(t.uuid);
    html.push(`<tr${isChecked ? "" : ' class="row-unselected"'}>
      <td class="col-check"><input type="checkbox" class="transition-checkbox" data-transition-kind="${kind}" data-task-uuid="${escapeHtml(t.uuid)}" ${isChecked ? "checked" : ""} aria-label="选择任务 ${escapeHtml(t.summary || "")}" /></td>
      <td>${escapeHtml(t._proj || "")}</td>
      <td>${escapeHtml(t.summary || "")}</td>
      <td><span class="status-badge ${t._category}">${escapeHtml(t._status_name || "")}</span></td>
      <td>${escapeHtml(t._issue_type || "")}</td>
      <td>${escapeHtml((t._plan_start || "").slice(0, 10) || "-")}</td>
      <td>${escapeHtml((t._plan_end || "").slice(0, 10) || "-")}</td>
      <td style="text-align:right">${hours}</td>
      <td>${step ? `→ ${escapeHtml(step.to_status)}` : "-"}</td>
    </tr>`);
  }
  html.push(`</tbody></table></div>`);
  return html.join("");
}

async function execTransitionBatch(kind, promptUser = true, explicitTasks = null, reRender = true) {
  if (state.transitioningKind) return;
  if (state.dryRun) {
    showToast(t("dashboardPreviewMode", "预览模式：不会真实提交"), "info");
    return;
  }
  const targets = explicitTasks || getSelectedTransitionTasks(kind);
  if (!targets.length) {
    showToast(t("dashboardNoTaskSelected", "请先勾选至少一个任务"), "warning");
    return;
  }

  if (promptUser && !confirm(`${t("dashboardExecTransition", "确认执行")} ${targets.length} ${t("dashboardTasksTransition", "个任务的状态流转？")}`)) return;

  const loadId = activeLoad;
  state.transitioningKind = kind;
  updateNextBtn();
  for (const k of TRANSITION_KINDS) syncTransitionSelectionUI(k);
  showToast(t("dashboardTransitionRunning", "正在执行流转..."), "info");
  try {
    const result = await batchStatusUpdate(state.cfg, state.teamUuid, targets, state.debug);
    if (loadId !== activeLoad) return;
    const skipText = result.skipped.length > 0 ? `，跳过 ${result.skipped.length}` : "";
    showToast(`${t("dashboardTransitionDone", "流转完成：成功")} ${result.updated.length}，${t("dashboardSubmitFail", "失败")} ${result.failed.length}${skipText}`,
              result.failed.length > 0 ? "warning" : "success");

    for (const s of result.skipped) {
      state._dismissedTransitions[kind].add(s.task.uuid);
      state._selectedTransitions[kind].delete(s.task.uuid);
    }
    for (const u of result.updated) {
      state._selectedTransitions[kind].delete(u.task.uuid);
    }

    appendTransitionResult(kind, result);
    await refreshTransitionCandidates();
  } finally {
    if (loadId === activeLoad) {
      state.transitioningKind = null;
      updateNextBtn();
      if (reRender && state.step === 5) renderStep5();
    }
  }
}

function renderStep6() {
  // 显示最终汇总
  const html = [];
  html.push(`<div class="section-title">最终状态</div>`);

  if (!state.filled.ok) {
    html.push(`<div class="empty-state">无法获取最终状态</div>`);
    mainPanel.innerHTML = html.join("");
    return;
  }

  // 刷新数据
  refreshFinalStatus(state.cfg, state.teamUuid, state.year, state.month, state.wdays, state.capacity, state.tasks, state.debug)
    .then(r => {
      state.finalStatus = r;
      if (!r.ok) {
        mainPanel.innerHTML = `<div class="empty-state">刷新失败</div>`;
        return;
      }
      if (state.filled) {
        state.filled.total = r.total;
      }
      updateBannerStats({ filled: r.total });
      const gap = state.capacity - r.total;
      html.push(`<div class="card"><table class="table"><thead><tr>
        <th>项目</th><th>任务</th><th>状态</th>
        <th style="text-align:right">本月已填</th><th style="text-align:right">任务剩余</th>
      </tr></thead><tbody>`);
      for (const row of r.rows) {
        let badgeClass = "done";
        if (row.status.includes("审核")) {
          badgeClass = "review";
        } else if (row.status.includes("进行中")) {
          badgeClass = "in_progress";
        } else if (row.status.includes("未开始")) {
          badgeClass = "to_do";
        } else if (row.isActive) {
          badgeClass = "in_progress";
        }
        html.push(`<tr>
          <td>${escapeHtml(row.proj)}</td>
          <td>${escapeHtml(row.summary)}</td>
          <td><span class="status-badge ${badgeClass}">${escapeHtml(row.status)}</span></td>
          <td style="text-align:right">${row.filed.toFixed(1)}h</td>
          <td style="text-align:right">${row.taskRem > 0 ? row.taskRem.toFixed(0) + "h" : "-"}</td>
        </tr>`);
      }
      html.push(`</tbody></table>`);
      html.push(`<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--color-border);text-align:right">
        合计: ${r.total.toFixed(1)}h / ${state.capacity}h
        <span class="${gap > 0.01 ? "tag tag-warning" : "tag tag-success"}" style="margin-left:8px">
          ${gap > 0.01 ? `还差 ${gap.toFixed(1)}h` : "已填满"}
        </span>
      </div></div>`);

      html.push(`<div class="empty-state" style="margin-top:20px">✓ ${t("dashboardAllDone", "全部流程已完成")}</div>`);
      mainPanel.innerHTML = html.join("");
    });
}

// === 工具 ===

function escapeHtml(s) {
  if (s == null) return "";
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}

function showToast(msg, type = "") {
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = msg;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 2500);
}

// === 启动 ===
loadAll();
