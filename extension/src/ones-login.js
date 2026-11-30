import { jwtExp, jwtUserId, withTimeout } from "./api.js";
import { loadConfig, saveConfig } from "./config.js";
import { checkAuth } from "./engine.js";

const projectUrl = "https://ones.reachauto.com/project/";

async function syncOnesTab(tabId, waitMs = 1000) {
  let results;
  try {
    results = await withTimeout(chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: () => {
        if (location.origin !== "https://ones.reachauto.com") return null;
        const cookie = name => document.cookie.split("; ").find(part => part.startsWith(name + "="))?.slice(name.length + 1);
        return {
          tokens: [localStorage.getItem("ones-lt"), cookie("ones-lt"), localStorage.getItem("auth_token"), localStorage.getItem("token")],
          sessionId: localStorage.getItem("ones-ids-sid") || localStorage.getItem("session_id") || cookie("ones-ids-sid"),
          orgUuid: localStorage.getItem("ones-org-uuid") || localStorage.getItem("org_uuid") || cookie("ones-org-uuid")
        };
      }
    }), waitMs);
  } catch {
    // 登录重定向期间页面可能无法读取，继续检查其他标签页。
    return false;
  }
  const credentials = results?.[0]?.result;
  const now = Date.now() / 1000;
  const token = credentials?.tokens.find(value => value && jwtUserId(value) && (!jwtExp(value) || jwtExp(value) > now));
  if (!token) return false;

  const cfg = await loadConfig();
  const userId = jwtUserId(token);
  const sameUser = userId === cfg.user_id;
  await saveConfig({
    user_id: userId, auth_token: token,
    user_name: sameUser ? cfg.user_name : "",
    session_id: credentials.sessionId || (sameUser ? cfg.session_id : ""),
    org_uuid: credentials.orgUuid || (sameUser ? cfg.org_uuid : "6ZKXo9yg")
  });
  return true;
}

export async function connectOnes() {
  if ((await checkAuth({ probe: false, signal: AbortSignal.timeout(2500) })).ok) {
    await chrome.storage.session.remove("pendingOnesLoginTab");
    return { synced: true };
  }
  const tabs = await chrome.tabs.query({ url: "https://ones.reachauto.com/*" });
  tabs.sort((a, b) => Number(b.active) - Number(a.active));
  const deadline = Date.now() + 2500;
  for (const tab of tabs) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    if (tab.discarded || tab.frozen) continue;
    if (await syncOnesTab(tab.id, Math.min(1000, remaining))) {
      await chrome.storage.session.remove("pendingOnesLoginTab");
      return { synced: true };
    }
  }

  // 先记下标签页，再导航。登录跳转会关闭弹窗，后续同步由后台完成。
  const tab = tabs[0] || await chrome.tabs.create({ url: "about:blank", active: false });
  await chrome.storage.session.set({ pendingOnesLoginTab: tab.id });
  await chrome.tabs.update(tab.id, { url: projectUrl, active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return { synced: false };
}

export async function finishOnesLogin(tabId) {
  const { pendingOnesLoginTab } = await chrome.storage.session.get("pendingOnesLoginTab");
  if (pendingOnesLoginTab === tabId && await syncOnesTab(tabId)) {
    await chrome.storage.session.remove("pendingOnesLoginTab");
  }
}
