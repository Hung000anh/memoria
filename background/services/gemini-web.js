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
    notifyProgress('Đang khởi tạo phiên Memoria ngầm...');
    // Tạo tab ở chế độ nền (active: false, pinned: true) để thu nhỏ gọn gàng và không gián đoạn người dùng
    tab = await chrome.tabs.create({
      url: 'https://gemini.google.com/app',
      active: false,
      pinned: true
    });
    memoriaGeminiTabId = tab.id;
  }

  if (tab.status !== 'complete') {
    notifyProgress('Đang tải Memoria...');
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

const REQUIRED_BRIDGE_VERSION = 23;

async function resolveGeneratedImage(imageDataUrl, imageUrl) {
  if (imageDataUrl && imageDataUrl.includes(',')) {
    const mime = imageDataUrl.split(',')[0].match(/:(.*?);/)?.[1] || 'image/png';
    const data = imageDataUrl.split(',')[1];
    return { mimeType: mime, data };
  }
  if (imageUrl) {
    try {
      const res = await fetch(imageUrl, { credentials: 'include' });
      if (res.ok) {
        const mimeType = res.headers.get('content-type') || 'image/png';
        const bytes = new Uint8Array(await res.arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        return { mimeType, data: btoa(bin) };
      }
    } catch (err) {
      console.warn('[Memoria] Không thể tải ảnh tạo ra từ URL:', err);
    }
  }
  return null;
}

function sendMessageToTab(tabId, msg) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, msg, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(res);
    });
  });
}

function notifyStream(text) {
  try {
    chrome.runtime.sendMessage({ action: 'gemini_stream', text }).catch(() => {});
  } catch (_) {}
}

async function reloadGeminiTabSilently(tabId) {
  if (!tabId) return;
  try {
    await chrome.tabs.reload(tabId);
    if (typeof waitForTabComplete === 'function') {
      await waitForTabComplete(tabId, 20000).catch(() => {});
    } else {
      await new Promise(r => setTimeout(r, 2500));
    }
  } catch (_) {}
}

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
  notifyProgress('Đang kết nối tới Memoria...');
  const tab = await ensureGeminiTab();
  if (!tab || !tab.id) {
    throw new Error('Không thể khởi tạo hoặc tìm tab Memoria ngầm.');
  }

  await ensureBridgeReady(tab.id);

  let sendRes;
  try {
    sendRes = await sendMessageToTab(tab.id, {
      action: 'gemini_bridge_send',
      prompt,
      imageDataUrl
    });
  } catch (err) {
    await reloadGeminiTabSilently(tab.id);
    throw new Error(err.message || 'Mất kết nối với tab ngầm. Đã tự động tải lại, vui lòng thử lại.');
  }

  if (!sendRes) {
    await reloadGeminiTabSilently(tab.id);
    throw new Error('Không nhận được phản hồi từ tab ngầm. Đã tự động tải lại.');
  }
  if (!sendRes.success) {
    if (sendRes.error === 'NOT_LOGGED_IN') {
      chrome.tabs.update(tab.id, { active: true });
      throw new Error('Vui lòng đăng nhập tài khoản Google trên tab vừa mở để tiếp tục.');
    }
    throw new Error(sendRes.error || 'Lỗi khi gửi yêu cầu tới Memoria.');
  }

  if (!sendRes.polling && sendRes.text) {
    return { text: sendRes.text };
  }

  // Background Service Worker tự chủ động poll mỗi 200ms -> đánh thức tab ngầm liên tục, không bị Chrome đóng băng
  const startTime = Date.now();
  const timeoutMs = 90000;
  let lastStreamedText = '';
  let lastStatus = '';

  while (Date.now() - startTime < timeoutMs) {
    await new Promise(r => setTimeout(r, 200));
    let pollRes;
    try {
      pollRes = await sendMessageToTab(tab.id, { action: 'gemini_bridge_poll' });
    } catch (_) {
      continue;
    }

    if (!pollRes) continue;

    if (pollRes.done) {
      if (pollRes.text || pollRes.imageDataUrl || pollRes.imageUrl) {
        const image = await resolveGeneratedImage(pollRes.imageDataUrl, pollRes.imageUrl);
        return { text: pollRes.text || '', image };
      }
      throw new Error(pollRes.error || 'Lỗi không xác định khi nhận phản hồi.');
    }

    if (pollRes.status === 'streaming' && pollRes.text) {
      if (pollRes.text !== lastStreamedText) {
        lastStreamedText = pollRes.text;
        notifyStream(lastStreamedText);
      }
    } else if (pollRes.status === 'generating_image' && lastStatus !== 'generating_image') {
      lastStatus = 'generating_image';
      notifyProgress('Memoria đang tạo hình ảnh...');
    } else if (pollRes.status === 'searching' && lastStatus !== 'searching') {
      lastStatus = 'searching';
      notifyProgress('Memoria đang tìm kiếm trên web...');
    } else if (pollRes.status === 'answering' && lastStatus !== 'answering') {
      lastStatus = 'answering';
      notifyProgress('Memoria đang trả lời...');
    }
  }

  if (lastStreamedText) {
    return { text: lastStreamedText };
  }

  // Nếu thực sự quá 90s mà không có phản hồi -> tự động reload tab ngầm để phục hồi cho lần tới
  await reloadGeminiTabSilently(tab.id);
  throw new Error('Hết thời gian chờ phản hồi từ Memoria (90s). Đã tự động làm mới phiên ngầm.');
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

  if (request.action === 'gemini_web_reload_tab') {
    ensureGeminiTab()
      .then(t => reloadGeminiTabSilently(t?.id))
      .then(() => sendResponse({ success: true }))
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
