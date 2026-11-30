import { checkAuth, checkItalentStatus } from "./engine.js";
import { applyI18n, t } from "./i18n.js";
import { readItalentDisplayName, withTimeout } from "./api.js";

const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const statusDetail = document.getElementById("statusDetail");
const italentDot = document.getElementById("italentDot");
const italentText = document.getElementById("italentText");
const italentDetail = document.getElementById("italentDetail");
const btnConnectOnes = document.getElementById("btnConnectOnes");
const btnLoginItalent = document.getElementById("btnLoginItalent");
const btnDashboard = document.getElementById("btnDashboard");
const btnRefresh = document.getElementById("btnRefresh");
const btnOptions = document.getElementById("btnOptions");
const monthLabel = document.getElementById("monthLabel");
const linkOnes = document.getElementById("linkOnes");
const versionTag = document.getElementById("versionTag");

// 读取 manifest 中的版本号
const manifest = chrome.runtime.getManifest();
versionTag.textContent = `v${manifest.version}`;

const now = new Date();
monthLabel.textContent = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
linkOnes.href = "https://ones.reachauto.com/project/";

// 注入 i18n 文案
applyI18n();

btnConnectOnes.addEventListener("click", async () => {
  if (btnConnectOnes.disabled) return;
  ++onesRequest;
  btnConnectOnes.disabled = true;
  btnRefresh.disabled = true;
  statusDot.className = "status-dot";
  btnConnectOnes.textContent = t("popupConnecting", "连接中…");
  statusText.textContent = t("popupConnectingStatus", "正在同步 ONES 登录凭据…");
  statusDetail.style.display = "none";
  try {
    const result = await withTimeout(chrome.runtime.sendMessage({ type: "connectOnes" }), 12000);
    if (!result || result.error) throw new Error(result?.error || "No response");
    if (result.synced) {
      renderOnesStatus({ ok: true });
    } else {
      statusText.textContent = t("popupAwaitingLogin", "请在已打开的 ONES 页面完成登录。");
    }
  } catch (e) {
    statusText.textContent = t("popupConnectFailed", "连接失败。可重试，或点下方「访问 ONES」登录。");
    statusDetail.textContent = e.message;
    statusDetail.style.display = "block";
  } finally {
    btnConnectOnes.disabled = false;
    btnRefresh.disabled = false;
    btnConnectOnes.textContent = t("popupBtnConnectOnes", "连接 ONES");
  }
});

// === 登录按钮逻辑 ===
async function openLoginPage(loginUrl, btn, siteName) {
  await chrome.tabs.create({ url: loginUrl });
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = t("popupLoginOpened", "已打开");
  setTimeout(() => {
    btn.disabled = false;
    btn.textContent = originalText;
  }, 2000);
  showToast(
    t("popupLoginTip", "已打开{site}登录页，完成登录后请重新点开本插件")
      .replace("{site}", siteName),
    "info"
  );
}

btnLoginItalent.addEventListener("click", () => {
  openLoginPage("https://www.italent.cn/portal/", btnLoginItalent, "北森");
});

// === 状态检测与渲染 ===

let statusRequest = 0;
let onesRequest = 0;
async function refreshStatus(syncItalent = false) {
  const request = ++statusRequest;
  const ones = ++onesRequest;
  // ONES 状态
  statusText.textContent = t("popupStatusChecking", "检查中...");
  statusDot.className = "status-dot";
  btnConnectOnes.style.display = "";
  statusDetail.style.display = "none";
  statusDetail.textContent = "";
  // 北森状态
  italentText.textContent = t("popupItalentChecking", "北森：检查中...");
  italentDot.className = "status-dot";
  btnLoginItalent.style.display = "none";
  italentDetail.style.display = "none";
  italentDetail.textContent = "";

  const failure = e => ({ ok: false, reason: e.message });
  await Promise.all([
    checkAuth().catch(failure).then(auth => { if (ones === onesRequest) renderOnesStatus(auth); }),
    checkItalentStatus(syncItalent).catch(failure).then(async italent => {
      if (request !== statusRequest) return;
      renderItalentStatus(italent);
      if (!italent.ok || (italent.userText && italent.userText !== italent.userId)) return;
      const name = await readItalentDisplayName(italent.userId, syncItalent).catch(() => "");
      if (name && request === statusRequest) renderItalentStatus({ ...italent, userText: name });
    })
  ]);
}

function renderOnesStatus(auth) {
  if (auth.ok) {
    btnConnectOnes.style.display = "none";
    statusDot.classList.add("ok");
    const displayName = auth.userName || (auth.userId ? `ID: ${auth.userId}` : "");
    const msg = auth.refreshed ? t("popupTokenRefreshed", "ONES：Token 已自动刷新") : t("popupLoggedIn", "ONES：已登录");
    statusText.textContent = displayName ? `${msg} · ${displayName}` : msg;
  } else if (auth.expired) {
    statusDot.classList.add("err");
    statusText.textContent = auth.reason || t("popupTokenExpired", "ONES：Token 已过期");
    btnConnectOnes.style.display = "";
  } else {
    statusDot.classList.add("warn");
    statusText.textContent = t("popupNotLoggedIn", "ONES：未登录");
    btnConnectOnes.style.display = "";
    if (auth.reason) {
      statusDetail.textContent = auth.reason;
      statusDetail.style.display = "block";
    }
  }
}

function renderItalentStatus(italent) {
  if (italent.ok) {
    italentDot.classList.add("ok");
    const name = italent.userText && italent.userText !== italent.userId ? italent.userText : "";
    const message = t("popupItalentLoggedIn", "北森考勤：凭据已同步");
    italentText.textContent = name ? `${message} · ${name}` : message;
  } else {
    if (!italent.skipped) italentDot.classList.add("warn");
    italentText.textContent = t("popupItalentNotLoggedIn", "北森考勤：未同步（可选）");
    btnLoginItalent.style.display = "";
  }
}

btnDashboard.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html") });
});

btnRefresh.addEventListener("click", () => refreshStatus(true));

btnOptions.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

function showToast(msg, type = "") {
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = msg;
  toast.style.fontSize = "12px";
  toast.style.padding = "6px 12px";
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 2500);
}

refreshStatus();
