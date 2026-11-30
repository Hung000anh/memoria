// background/services/gemini-web.js
// Quản lý tab nền và điều phối giao tiếp với Google Gemini Web

let memoriaGeminiTabId = null;

// Lắng nghe sự kiện đóng tab để dọn dẹp id
chrome.tabs.onRemoved.addListener((removedTabId) => {
  if (removedTabId === memoriaGeminiTabId) {
    memoriaGeminiTabId = null;
  }
});

function notifyProgress(text) {
  try {
    chrome.runtime.sendMessage({ action: 'gemini_progress', text }).catch(() => {});
  } catch (_) {}
}

// Tìm tab Gemini hiện có hoặc tạo tab nền mới (không nhảy màn hình)
async function ensureGeminiTab() {
  let tab = null;

  if (memoriaGeminiTabId) {
    try {
      tab = await chrome.tabs.get(memoriaGeminiTabId);
    } catch (_) {
      memoriaGeminiTabId = null;
      tab = null;
    }
  }

  if (!tab) {
    const existingTabs = await chrome.tabs.query({ url: "*://gemini.google.com/*" });
    const inactiveTab = existingTabs.find(t => !t.active) || existingTabs[0];
    if (inactiveTab) {
      memoriaGeminiTabId = inactiveTab.id;
      tab = inactiveTab;
    }
  }

  if (!tab) {
    notifyProgress('Đang mở tab Gemini Web ngầm...');
    // Tạo tab ở chế độ nền (active: false, pinned: true) để thu nhỏ gọn gàng và không gián đoạn người dùng
    tab = await chrome.tabs.create({
      url: 'https://gemini.google.com/app',
      active: false,
      pinned: true
    });
    memoriaGeminiTabId = tab.id;
  }

  if (tab.status !== 'complete') {
    notifyProgress('Đang tải trang Gemini...');
    if (typeof waitForTabComplete === 'function') {
      try {
        await waitForTabComplete(tab.id, 20000);
      } catch (e) {
        console.warn('[Memoria] waitForTabComplete timeout/warn:', e.message);
      }
    } else {
      await new Promise(resolve => {
        const listener = (tid, info) => {
          if (tid === tab.id && info.status === 'complete') {
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }
        };
        chrome.tabs.onUpdated.addListener(listener);
        setTimeout(resolve, 20000);
      });
    }
  }

  if (tab && tab.id) {
    try {
      chrome.tabs.update(tab.id, { autoDiscardable: false });
    } catch (_) {}
  }

  return tab;
}

const REQUIRED_BRIDGE_VERSION = 7;

// Đảm bảo bridge script đã được tải vào tab
async function ensureBridgeReady(tabId) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const ping = await new Promise((resolve, reject) => {
        chrome.tabs.sendMessage(tabId, { action: 'gemini_bridge_ping' }, (res) => {
          if (chrome.runtime.lastError) return reject(chrome.runtime.lastError);
          resolve(res);
        });
      });
      if (ping && ping.status === 'ok') {
        if (ping.version === REQUIRED_BRIDGE_VERSION) {
          return ping;
        }
        console.log('[Memoria] Tab Gemini đang chạy phiên bản cầu nối cũ (' + ping.version + '), tự động tải lại tab...');
        await chrome.tabs.reload(tabId);
        await new Promise(r => setTimeout(r, 2000));
        continue;
      }
    } catch (_) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content/modules/gemini-bridge.js']
        });
      } catch (err) {
        console.warn('[Memoria] Không thể inject gemini-bridge:', err);
      }
      await new Promise(r => setTimeout(r, 600));
    }
  }
  throw new Error('Không thể kết nối với script cầu nối trên trang Gemini. Vui lòng mở tab Gemini để kiểm tra.');
}

// Xử lý gửi câu hỏi tới Gemini Web (hoạt động hoàn toàn ở chế độ nền)
async function handleGeminiWebChat(prompt, imageDataUrl = null) {
  notifyProgress('Đang kết nối tới tab Gemini...');
  const tab = await ensureGeminiTab();
  if (!tab || !tab.id) {
    throw new Error('Không thể khởi tạo hoặc tìm tab Gemini Web.');
  }

  await ensureBridgeReady(tab.id);

  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tab.id, {
      action: 'gemini_bridge_send',
      prompt,
      imageDataUrl
    }, (response) => {
      if (chrome.runtime.lastError) {
        return reject(new Error(chrome.runtime.lastError.message || 'Không thể kết nối với tab Gemini.'));
      }
      if (!response) {
        return reject(new Error('Không nhận được phản hồi từ tab Gemini.'));
      }
      if (!response.success) {
        if (response.error === 'NOT_LOGGED_IN') {
          // Chỉ bật tab lên khi cần người dùng đăng nhập tài khoản Google
          chrome.tabs.update(tab.id, { active: true });
          return reject(new Error('Vui lòng đăng nhập tài khoản Google trên tab Gemini vừa mở để tiếp tục.'));
        }
        return reject(new Error(response.error || 'Lỗi khi lấy phản hồi từ Gemini.'));
      }
      resolve({ text: response.text });
    });
  });
}

// Bắt đầu cuộc trò chuyện mới trên Gemini Web
async function handleGeminiWebNewChat() {
  if (!memoriaGeminiTabId) return;
  try {
    const tab = await chrome.tabs.get(memoriaGeminiTabId);
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { action: 'gemini_bridge_new_chat' }, () => {
      if (chrome.runtime.lastError) {
        chrome.tabs.update(tab.id, { url: 'https://gemini.google.com/app' });
      }
    });
  } catch (_) {
    memoriaGeminiTabId = null;
  }
}

// Mở hoặc hiển thị tab Gemini khi người dùng chủ động yêu cầu
async function handleOpenGeminiTab() {
  const tab = await ensureGeminiTab();
  if (tab && tab.id) {
    await chrome.tabs.update(tab.id, { active: true });
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch (_) {}
  }
  return tab;
}

// Đăng ký listener nhận message từ Sidepanel / Settings / Content scripts
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'gemini_web_chat') {
    handleGeminiWebChat(request.prompt, request.imageDataUrl)
      .then(res => sendResponse(res))
      .catch(err => sendResponse({ error: err.message || err.toString() }));
    return true;
  }

  if (request.action === 'gemini_web_new_chat') {
    handleGeminiWebNewChat()
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }

  if (request.action === 'gemini_web_open_tab') {
    handleOpenGeminiTab()
      .then(t => sendResponse({ success: true, tabId: t?.id }))
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }

  if (request.action === 'gemini_web_check_status') {
    (async () => {
      try {
        const tab = await ensureGeminiTab();
        const ping = await ensureBridgeReady(tab.id);
        sendResponse({
          connected: !!ping,
          loggedIn: ping?.loggedIn ?? false,
          tabId: tab.id
        });
      } catch (err) {
        sendResponse({ connected: false, error: err.message });
      }
    })();
    return true;
  }
});
