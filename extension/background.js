// 拡張アイコン（または Alt+Shift+P）でサイドパネルを開き、
// content script / 右クリックメニューからの選択文をパネルへ中継する。

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  chrome.contextMenus.create({
    id: "plamo-translate",
    title: "PLaMo で翻訳",
    contexts: ["selection"],
  });
});

// 開いているパネル（ウインドウごと）
const panels = new Map(); // windowId -> Port

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "panel") return;
  let windowId = null;
  port.onMessage.addListener((msg) => {
    if (msg.type === "hello") {
      windowId = msg.windowId;
      panels.set(windowId, port);
    }
  });
  port.onDisconnect.addListener(() => {
    if (windowId !== null && panels.get(windowId) === port) panels.delete(windowId);
  });
});

function forward(windowId, payload) {
  const port = panels.get(windowId);
  if (port) {
    port.postMessage(payload);
    return true;
  }
  return false;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if ((msg.type === "layout" || msg.type === "highlight") && sender.tab) {
    forward(sender.tab.windowId, { ...msg, tabId: sender.tab.id });
    return;
  }
  if (msg.type === "selection" && sender.tab) {
    const ok = forward(sender.tab.windowId, { ...msg, tabId: sender.tab.id });
    sendResponse({ delivered: ok });
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "plamo-translate" || !tab) return;
  // パネルが閉じていれば開く（ユーザー操作の中なので open できる）
  if (!panels.has(tab.windowId)) {
    await chrome.sidePanel.open({ windowId: tab.windowId });
    await chrome.storage.session.set({ pending: { text: info.selectionText, title: tab.title, context: "" } });
    return;
  }
  forward(tab.windowId, {
    type: "selection",
    text: info.selectionText,
    title: tab.title,
    context: "",
    force: true,
    tabId: tab.id,
  });
});

// ======================================================================
// 翻訳サーバーの自動起動・停止（Native Messaging ホスト native/plamo-host 経由）
// ======================================================================

const HOST = "dev.paperpile_plamo.server";
const IDLE_CHECK = "plamo-idle-check";

function hostCall(cmd, port) {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(HOST, { cmd, port }, (res) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message, noHost: true });
      else resolve(res || { ok: false, error: "no response" });
    });
  });
}

const portOf = (server) => {
  try {
    return Number(new URL(server).port) || 80;
  } catch {
    return 47820;
  }
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type !== "server") return;
  (async () => {
    const res = await hostCall(msg.cmd, portOf(msg.server));
    if (msg.cmd === "start" && res.ok && (res.started || res.starting)) {
      await chrome.storage.local.set({ serverStartedByUs: true, lastUse: Date.now() });
      chrome.alarms.create(IDLE_CHECK, { periodInMinutes: 5 });
    }
    sendResponse(res);
  })();
  return true; // 非同期で返す
});

// しばらく翻訳しなければ、自分で起動したサーバーを止めてメモリを空ける
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== IDLE_CHECK) return;
  const s = await chrome.storage.local.get(["serverStartedByUs", "lastUse", "autoServer", "idleMinutes", "server"]);
  if (!s.serverStartedByUs || s.autoServer === false) {
    chrome.alarms.clear(IDLE_CHECK);
    return;
  }
  const idle = (Number(s.idleMinutes) || 30) * 60 * 1000;
  if (Date.now() - (s.lastUse || 0) < idle) return;
  await hostCall("stop", portOf(s.server || "http://127.0.0.1:47820"));
  await chrome.storage.local.set({ serverStartedByUs: false });
  chrome.alarms.clear(IDLE_CHECK);
});
