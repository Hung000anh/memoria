// content/modules/gemini-bridge.js
// Cầu nối giao tiếp giữa Memoria và giao diện web Google Gemini (gemini.google.com)

(() => {
  if (window.__memoriaGeminiBridgeInjected) return;
  window.__memoriaGeminiBridgeInjected = true;

  console.log('[Memoria Bridge] Loaded on:', window.location.href);

  function notifyProgress(text) {
    try {
      chrome.runtime.sendMessage({ action: 'gemini_progress', text });
    } catch (_) {}
  }

  function notifyStream(text) {
    try {
      chrome.runtime.sendMessage({ action: 'gemini_stream', text });
    } catch (_) {}
  }

  // Tìm phần tử nhập prompt của Gemini
  function findGeminiInput() {
    const selectors = [
      'rich-textarea [contenteditable="true"]',
      'rich-textarea .ql-editor',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"][aria-label*="prompt" i]',
      'div[contenteditable="true"][aria-label*="câu lệnh" i]',
      'div[contenteditable="true"][aria-label*="yêu cầu" i]',
      'div[contenteditable="true"]',
      'textarea.text-input-field_textarea',
      'textarea'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    const richTextarea = document.querySelector('rich-textarea');
    if (richTextarea && richTextarea.shadowRoot) {
      const el = richTextarea.shadowRoot.querySelector('[contenteditable="true"]')
        || richTextarea.shadowRoot.querySelector('textarea');
      if (el) return el;
    }
    return null;
  }

  // Kiểm tra xem nút có phải là nút Dừng (Stop) không
  function isStopButton(btn) {
    if (!btn) return false;
    const label = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.title || '')).toLowerCase();
    const mattooltip = (btn.getAttribute('mattooltip') || '').toLowerCase();
    const text = (btn.innerText || btn.textContent || '').trim().toLowerCase();
    const isExplicitStop = label.includes('stop') || label.includes('dừng')
      || mattooltip.includes('stop') || mattooltip.includes('dừng')
      || text === 'stop' || text.includes('dừng');
    const hasStopIcon = !!btn.querySelector('svg rect, mat-icon[fonticon="stop"]');
    return isExplicitStop || hasStopIcon;
  }

  // Tìm nút Gửi (Send button) - TUYỆT ĐỐI không lấy nút Dừng
  function findSendButton() {
    const scope = document.querySelector('input-area-v2, input-area, .input-area-container, form') || document;

    // Ưu tiên 1: Nút chứa icon mũi tên gửi (arrow_upward / send) trên giao diện mới của Gemini
    const arrowIcons = scope.querySelectorAll(
      'mat-icon[fonticon="arrow_upward"], mat-icon[data-mat-icon-name="arrow_upward"], ' +
      'mat-icon[fonticon="send"], mat-icon[data-mat-icon-name="send"]'
    );
    for (const icon of arrowIcons) {
      const btn = icon.closest('button');
      if (btn && !isStopButton(btn) && isElementVisible(btn)) return btn;
    }

    // Ưu tiên 2: Các selector theo aria-label / class truyền thống
    const selectors = [
      'button[aria-label*="Send" i]',
      'button[aria-label*="Gửi" i]',
      'button.send-button',
      'button[data-testid="send-button"]',
      'button[mattooltip*="Send" i]',
      'button[mattooltip*="Gửi" i]',
      'button[aria-label*="Submit" i]',
      '.send-button-container button',
      'rich-textarea + button'
    ];
    for (const sel of selectors) {
      const btn = scope.querySelector(sel) || document.querySelector(sel);
      if (btn && !isStopButton(btn) && isElementVisible(btn)) return btn;
    }
    const richTextarea = document.querySelector('rich-textarea');
    if (richTextarea && richTextarea.shadowRoot) {
      for (const sel of selectors) {
        const btn = richTextarea.shadowRoot.querySelector(sel);
        if (btn && !isStopButton(btn)) return btn;
      }
    }
    const allButtons = Array.from(scope.querySelectorAll('button'));
    return allButtons.find(b => {
      if (isStopButton(b) || !isElementVisible(b)) return false;
      const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.title || '')).toLowerCase();
      const text = (b.innerText || b.textContent || '').trim().toLowerCase();
      return label.includes('send') || label.includes('gửi') || text === 'send' || text === 'gửi';
    }) || null;
  }

  // Kiểm tra trạng thái trang và tài khoản
  function checkGeminiPageState() {
    const url = window.location.href;
    if (url.includes('accounts.google.com')) {
      return { ok: false, error: 'NOT_LOGGED_IN', message: 'Bạn chưa đăng nhập tài khoản Google.' };
    }

    const signInBtn = document.querySelector('a[href*="accounts.google.com"], button[aria-label*="Sign in" i], button[aria-label*="Đăng nhập" i]');
    const input = findGeminiInput();
    if (signInBtn && !input) {
      return { ok: false, error: 'NOT_LOGGED_IN', message: 'Vui lòng đăng nhập Google trên tab Gemini.' };
    }

    // Đóng các banner/popup thông báo che màn hình nếu có
    const dismissBtns = document.querySelectorAll(
      'button[aria-label*="Dismiss" i], button[aria-label*="Đóng" i], button[aria-label*="Got it" i], button[aria-label*="Hiểu rồi" i]'
    );
    dismissBtns.forEach(btn => {
      try { btn.click(); } catch (_) {}
    });

    return { ok: true };
  }

  // Lấy danh sách các câu trả lời của mô hình
  function getModelResponses() {
    const selectors = [
      'model-response',
      '[data-test-id="model-response"]',
      'message-content.model-response-text',
      'message-content',
      '[data-message-author-role="model"]',
      '[data-turn="model"]',
      '.model-response-text',
      '.response-container',
      '[data-message-id]'
    ];
    for (const sel of selectors) {
      const list = document.querySelectorAll(sel);
      if (list && list.length > 0) return Array.from(list);
    }
    return [];
  }

  // Kiểm tra phần tử có thực sự hiển thị trên màn hình không (loại bỏ opacity 0 hoặc visibility hidden)
  function isElementVisible(el) {
    if (!el) return false;
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    return el.offsetParent !== null &&
      getComputedStyle(el).visibility !== 'hidden' &&
      getComputedStyle(el).opacity !== '0' &&
      getComputedStyle(el).display !== 'none';
  }

  // Kiểm tra xem có nút Dừng nào đang hiển thị không
  function hasVisibleStopButton() {
    const btns = document.querySelectorAll(
      '.send-button-container button, rich-textarea ~ button, button[aria-label*="Stop" i], button[aria-label*="Dừng" i]'
    );
    for (const b of btns) {
      if (isStopButton(b) && isElementVisible(b)) return true;
    }
    return false;
  }

  // Kiểm tra xem câu trả lời gần nhất đã hiển thị thanh công cụ hoàn tất (Copy, Like...) chưa
  function hasCompletedActions(latestResponse) {
    if (!latestResponse) return false;
    const container = latestResponse.closest('model-response, [data-turn="model"], .response-container')
      || latestResponse.parentElement
      || latestResponse;
    const actionBtn = container.querySelector(
      'button[aria-label*="Copy" i], button[aria-label*="Sao chép" i], ' +
      'button[aria-label*="Good response" i], button[aria-label*="Thích" i], ' +
      '.response-actions, message-actions, [data-test-id="action-bar"]'
    );
    return isElementVisible(actionBtn);
  }

  // Kiểm tra xem Gemini có đang tạo câu trả lời không
  function isGenerating(latestResponse = null) {
    // 1. Kiểm tra nút Dừng thực sự hiển thị
    if (hasVisibleStopButton()) return true;

    // 2. Kiểm tra hiệu ứng loading / spinner thực sự hiển thị
    if (latestResponse) {
      const spinner = latestResponse.querySelector(
        '.loading-indicator, mat-spinner, loading-element, .streaming-dot, .cursor'
      );
      if (isElementVisible(spinner)) return true;
    }

    return false;
  }

  // Chuyển đổi cấu trúc DOM của Gemini thành định dạng Markdown chuẩn có xuống dòng
  function domToMarkdown(node) {
    if (!node) return '';

    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue;
    }

    if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = node.tagName.toLowerCase();

      // Bỏ qua các thành phần nút bấm hoặc giao diện không phải nội dung
      if (['button', 'mat-icon', 'style', 'script', 'mat-ripple'].includes(tag) ||
          node.classList.contains('response-actions') ||
          node.classList.contains('button-container') ||
          node.classList.contains('search-status') ||
          node.classList.contains('grounding-chip') ||
          node.classList.contains('sources-carousel') ||
          node.classList.contains('loading-indicator') ||
          node.classList.contains('thought-container') ||
          node.tagName.toLowerCase().includes('search-chip') ||
          node.tagName.toLowerCase().includes('grounding') ||
          (node.getAttribute('role') === 'button' && tag !== 'a')) {
        return '';
      }

      // Bảng biểu (table)
      if (tag === 'tr') {
        const cells = Array.from(node.children).filter(c => ['th', 'td'].includes(c.tagName.toLowerCase()));
        if (!cells.length) return '';
        const rowText = cells.map(c => Array.from(c.childNodes).map(domToMarkdown).join('').trim().replace(/\n+/g, ' ')).join(' | ');
        const isHeader = cells.every(c => c.tagName.toLowerCase() === 'th') || node.parentElement?.tagName.toLowerCase() === 'thead';
        if (isHeader) {
          const sep = cells.map(() => '---').join(' | ');
          return `\n| ${rowText} |\n| ${sep} |\n`;
        }
        return `\n| ${rowText} |\n`;
      }
      if (['th', 'td'].includes(tag)) {
        return Array.from(node.childNodes).map(domToMarkdown).join('').trim();
      }
      if (tag === 'table') {
        const text = Array.from(node.childNodes).map(domToMarkdown).join('').trim();
        return `\n\n${text}\n\n`;
      }

      // Khối mã (Code block)
      if (tag === 'pre') {
        const code = node.querySelector('code');
        const codeText = code ? (code.innerText || code.textContent) : (node.innerText || node.textContent);
        return `\n\`\`\`\n${codeText.trim()}\n\`\`\`\n`;
      }
      if (tag === 'code' && node.parentElement?.tagName.toLowerCase() !== 'pre') {
        return `\`${node.textContent}\``;
      }

      // Tiêu đề
      if (/^h[1-6]$/.test(tag)) {
        const level = '#'.repeat(parseInt(tag[1]));
        const text = Array.from(node.childNodes).map(domToMarkdown).join('').trim();
        return `\n\n${level} ${text}\n\n`;
      }

      // Đoạn văn
      if (tag === 'p') {
        const text = Array.from(node.childNodes).map(domToMarkdown).join('').trim();
        if (node.parentElement?.tagName.toLowerCase() === 'li') {
          return `${text}\n`;
        }
        return `\n\n${text}\n\n`;
      }

      // Danh sách (li)
      if (tag === 'li') {
        const text = Array.from(node.childNodes).map(domToMarkdown).join('').trim();
        return `\n- ${text}`;
      }

      // Ngắt dòng
      if (tag === 'br') {
        return '\n';
      }

      // Hình ảnh minh họa / thumbnail sản phẩm
      if (tag === 'img') {
        if (node.closest('mat-icon, .avatar, .response-actions, message-actions, .source-icon')) return '';
        const src = node.currentSrc || node.getAttribute('src') || node.src || '';
        const w = node.naturalWidth || node.width || 0;
        if (src && /^https?:\/\//i.test(src) && (w === 0 || w >= 48)) {
          const alt = (node.getAttribute('alt') || 'image').replace(/[\[\]]/g, '').trim();
          return `\n![${alt}](${src})\n`;
        }
        return '';
      }

      // Liên kết (a)
      if (tag === 'a') {
        const href = node.getAttribute('href') || node.href || '';
        const text = Array.from(node.childNodes).map(domToMarkdown).join('').trim().replace(/\s+/g, ' ');
        if (href && /^https?:\/\//i.test(href)) {
          return text ? `[${text}](${href})` : href;
        }
        return text;
      }

      // In đậm
      if (tag === 'strong' || tag === 'b') {
        const text = Array.from(node.childNodes).map(domToMarkdown).join('');
        return `**${text}**`;
      }

      // In nghiêng
      if (tag === 'em' || tag === 'i') {
        const text = Array.from(node.childNodes).map(domToMarkdown).join('');
        return `*${text}*`;
      }

      // Đệ quy cho các thẻ chứa khác (div, span, ul, ol, message-content...)
      return Array.from(node.childNodes).map(domToMarkdown).join('');
    }

    return '';
  }

  // Trích xuất văn bản từ câu trả lời của mô hình
  function extractResponseText(responseEl) {
    if (!responseEl) return '';
    const markdownPanel = responseEl.querySelector('.markdown, .markdown-main-panel, [class*="markdown"], .message-content');
    const target = markdownPanel || responseEl;

    let text = domToMarkdown(target);
    if (!text || !text.trim()) {
      text = target.innerText || target.textContent || '';
    }

    // Làm gọn các dòng trống thừa và xóa placeholder {image} nếu có
    return text.replace(/^\s*\{image\}\s*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  }

  // Trích xuất URL hoặc dataUrl của hình ảnh được Gemini tạo ra trong khối phản hồi
  function extractGeneratedImage(responseEl) {
    if (!responseEl) return null;
    const container = responseEl.closest('model-response, [data-turn="model"], .response-container') || responseEl;
    const generatedImgs = container.querySelectorAll('generated-image img, single-image img');
    const allImgs = generatedImgs.length > 0 ? generatedImgs : container.querySelectorAll('img');
    for (const img of allImgs) {
      // Không loại trừ <button> vì Gemini bọc ảnh tạo ra bên trong button để bấm phóng to
      if (img.closest('mat-icon, .avatar, .response-actions, message-actions, .source-icon')) continue;
      // Nếu không phải generated-image/single-image thì bỏ qua thumbnail sản phẩm để tránh nhận nhầm
      if (generatedImgs.length === 0 && img.closest('.thumbnail-wrapper')) continue;
      const rect = img.getBoundingClientRect();
      const w = img.naturalWidth || img.width || rect.width || 0;
      const h = img.naturalHeight || img.height || rect.height || 0;
      const minSize = generatedImgs.length > 0 ? 80 : 140;
      if (w < minSize || h < minSize) continue;
      const src = img.currentSrc || img.src || '';
      if (!src) continue;

      if (src.startsWith('data:image/')) {
        return { imageDataUrl: src };
      }
      // Nếu là blob: cùng origin -> chuyển đồng bộ sang dataUrl qua canvas
      if (src.startsWith('blob:') && img.complete && img.naturalWidth > 0) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          canvas.getContext('2d').drawImage(img, 0, 0);
          return { imageDataUrl: canvas.toDataURL('image/png') };
        } catch (_) {}
      }
      if (/^https?:\/\//i.test(src)) {
        return { imageUrl: src };
      }
    }
    return null;
  }

  // Kiểm tra xem đoạn văn bản có phải chỉ là thông báo trạng thái tạm thời của Gemini không
  function isSearchStatusOnly(text) {
    if (!text) return true;
    const trimmed = text.trim().toLowerCase();
    return trimmed === 'đang tìm kiếm trên web' ||
           trimmed === 'tìm kiếm trên web' ||
           trimmed === 'searching the web' ||
           trimmed === 'searching the web...' ||
           trimmed === 'đang suy nghĩ...' ||
           trimmed === 'đang suy nghĩ' ||
           trimmed === 'đang tạo hình ảnh của bạn' ||
           trimmed === 'đang tạo ảnh của bạn' ||
           trimmed === 'đang tạo hình ảnh' ||
           trimmed === 'đang tạo ảnh' ||
           trimmed === 'creating your image' ||
           trimmed === 'generating your image' ||
           trimmed === 'generating image' ||
           trimmed.startsWith('đang tìm kiếm trên web') ||
           trimmed.startsWith('searching the web') ||
           trimmed.startsWith('đang tạo hình ảnh') ||
           trimmed.startsWith('creating your image') ||
           trimmed.startsWith('generating your image');
  }

  // Đếm số lượng ảnh đang được đính kèm trong vùng nhập liệu của Gemini
  function countInputImagePreviews() {
    const inputArea = document.querySelector('input-area-v2, input-area, .input-area-container, form') || document.body;
    const previews = inputArea.querySelectorAll(
      'uploader-file-preview, [data-test-id="file-preview"], .file-preview-container, ' +
      'img[src^="blob:"], .image-preview, [class*="file-preview"]'
    );
    return previews.length;
  }

  // Chờ preview ảnh xuất hiện trong vùng nhập liệu
  async function waitForImagePreview(beforeCount, timeoutMs = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (countInputImagePreviews() > beforeCount) {
        // Đợi thêm một chút để hoàn tất upload/render thumbnail
        await new Promise(r => setTimeout(r, 600));
        return true;
      }
      await new Promise(r => setTimeout(r, 150));
    }
    return false;
  }

  // Đính kèm hình ảnh vào Gemini qua Paste, Drag&Drop hoặc File Input (có xác nhận preview)
  async function attachImageToGemini(dataUrl) {
    if (!dataUrl || !dataUrl.includes(',')) return false;
    console.log('[Memoria Bridge] Đang đính kèm ảnh vào Gemini...');
    try {
      const arr = dataUrl.split(',');
      const mime = arr[0].match(/:(.*?);/)?.[1] || 'image/png';
      const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
      const bstr = atob(arr[1]);
      let n = bstr.length;
      const u8arr = new Uint8Array(n);
      while (n--) {
        u8arr[n] = bstr.charCodeAt(n);
      }
      const file = new File([u8arr], `image.${ext}`, { type: mime });
      const beforeCount = countInputImagePreviews();
      const inputEl = findGeminiInput();

      // Phương thức 1: Giả lập sự kiện Paste trực tiếp vào ô nhập
      if (inputEl) {
        try {
          inputEl.focus();
          const dt = new DataTransfer();
          dt.items.add(file);
          const pasteEvent = new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            composed: true,
            clipboardData: dt
          });
          inputEl.dispatchEvent(pasteEvent);
          if (await waitForImagePreview(beforeCount, 2200)) {
            console.log('[Memoria Bridge] Đã đính kèm ảnh thành công qua Paste!');
            return true;
          }
        } catch (e) {
          console.warn('[Memoria Bridge] Paste ảnh không kích hoạt preview:', e);
        }
      }

      // Phương thức 2: Giả lập kéo thả (Drag & Drop) vào khung nhập
      const dropTarget = document.querySelector('input-area-v2, input-area, rich-textarea, .input-area-container') || inputEl;
      if (dropTarget) {
        try {
          const dt = new DataTransfer();
          dt.items.add(file);
          for (const type of ['dragenter', 'dragover', 'drop']) {
            dropTarget.dispatchEvent(new DragEvent(type, {
              bubbles: true,
              cancelable: true,
              composed: true,
              dataTransfer: dt
            }));
          }
          if (await waitForImagePreview(beforeCount, 2200)) {
            console.log('[Memoria Bridge] Đã đính kèm ảnh thành công qua Drag & Drop!');
            return true;
          }
        } catch (e) {
          console.warn('[Memoria Bridge] Drop ảnh không thành công:', e);
        }
      }

      // Phương thức 3: Tìm input[type="file"] (nếu chưa có thì thử bấm nút + / Upload để tạo)
      let fileInput = document.querySelector('input[type="file"]');
      if (!fileInput) {
        const uploadBtn = document.querySelector(
          'button[aria-label*="Upload" i], button[aria-label*="Tải lên" i], ' +
          'button[aria-label*="Add files" i], button[aria-label*="Thêm tệp" i], ' +
          'button[aria-label*="Open upload" i], button[mattooltip*="Add" i]'
        );
        if (uploadBtn) {
          uploadBtn.click();
          await new Promise(r => setTimeout(r, 350));
          fileInput = document.querySelector('input[type="file"]');
        }
      }

      if (fileInput) {
        try {
          const dt = new DataTransfer();
          dt.items.add(file);
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          fileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          if (await waitForImagePreview(beforeCount, 2500)) {
            console.log('[Memoria Bridge] Đã đính kèm ảnh thành công qua fileInput!');
            return true;
          }
        } catch (e) {
          console.warn('[Memoria Bridge] File input không thành công:', e);
        }
      }
    } catch (err) {
      console.warn('[Memoria Bridge] Không thể đính kèm ảnh:', err);
    }
    return false;
  }

  // Điền văn bản vào ô prompt
  async function insertPrompt(inputEl, text) {
    console.log('[Memoria Bridge] Điền câu hỏi vào ô prompt:', text);
    inputEl.focus();

    // Hiển thị viền xanh để người dùng thấy rõ Memoria đang thao tác
    inputEl.style.outline = '3px solid #10b981';
    setTimeout(() => { try { inputEl.style.outline = ''; } catch (_) {} }, 2500);

    inputEl.innerHTML = '';

    const lines = text.split('\n');
    for (const line of lines) {
      const p = document.createElement('p');
      if (line) {
        p.textContent = line;
      } else {
        p.innerHTML = '<br>';
      }
      inputEl.appendChild(p);
    }

    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) {}

    inputEl.dispatchEvent(new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      composed: true,
      inputType: 'insertText',
      data: text
    }));
    inputEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    inputEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

    await new Promise(r => setTimeout(r, 300));
  }

  // Bấm nút gửi duy nhất 1 lần (không ấn đúp hay ấn nhầm nút Dừng)
  async function submitPrompt(inputEl) {
    console.log('[Memoria Bridge] Chuẩn bị bấm nút gửi...');
    const startWait = Date.now();
    let sendBtn = null;

    // Đợi tối đa 5s cho nút gửi sẵn sàng (đặc biệt khi vừa upload ảnh xong)
    while (Date.now() - startWait < 5000) {
      sendBtn = findSendButton();
      if (sendBtn && !isStopButton(sendBtn)) {
        if (!sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true') {
          break;
        }
      }
      inputEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      await new Promise(r => setTimeout(r, 150));
    }

    console.log('[Memoria Bridge] Nút gửi tìm được:', sendBtn);

    if (sendBtn && !isStopButton(sendBtn)) {
      sendBtn.style.outline = '3px solid #10b981';
      setTimeout(() => { try { sendBtn.style.outline = ''; } catch (_) {} }, 2000);

      sendBtn.disabled = false;
      sendBtn.removeAttribute('aria-disabled');

      // Click duy nhất 1 lần, tuyệt đối không click lặp lại để tránh gửi 2 tin nhắn giống nhau
      console.log('[Memoria Bridge] Thực hiện click gửi...');
      sendBtn.click();
      return true;
    }

    // Nếu không có nút gửi thì mới dùng phím Enter
    console.log('[Memoria Bridge] Dùng phím Enter dự phòng.');
    inputEl.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      composed: true,
      cancelable: true
    }));

    return true;
  }

  let activePollSession = null;

  // Kiểm tra trạng thái phản hồi 1 lần (được Background Service Worker gọi định kỳ để không bị Chrome đóng băng)
  function pollActiveSession() {
    const s = activePollSession;
    if (!s) {
      return { done: true, error: 'Không có phiên chờ phản hồi đang hoạt động.' };
    }

    // Kích thích NgZone và xả hàng đợi requestAnimationFrame trong MAIN world để tab nền không bị đóng băng
    try {
      window.postMessage({ __memoriaFlushRaf: true }, '*');
      window.dispatchEvent(new Event('focus'));
    } catch (_) {}

    const responses = getModelResponses();
    // Tuyệt đối không đọc câu trả lời cũ nếu phần tử phản hồi mới chưa được tạo ra trong DOM
    if (responses.length <= s.previousCount) {
      if (Date.now() - s.startTime > 6000) {
        const errorBanner = document.querySelector('[role="alert"], .error-message, .alert-message');
        if (errorBanner) {
          const msg = 'Memoria thông báo: ' + (errorBanner.innerText || errorBanner.textContent).trim();
          activePollSession = null;
          return { done: true, error: msg };
        }
      }
      return { done: false, status: 'waiting' };
    }

    const latestResponse = responses[responses.length - 1];
    // Cuộn phần trả lời vào vùng nhìn thấy để kích hoạt lazy-render footer/copy-button khi tab ở nền
    try {
      latestResponse.scrollIntoView({ block: 'end', behavior: 'instant' });
    } catch (_) {}

    const currentText = extractResponseText(latestResponse);
    const currentCopyCount = document.querySelectorAll('copy-button').length;

    if (currentText && currentText.length > 0 && currentText !== s.lastTextBefore) {
      if (!isSearchStatusOnly(currentText)) {
        if (currentText !== s.latestSeenText) {
          s.latestSeenText = currentText;
          s.lastTextChangeAt = Date.now();
        }
      }
    }

    s.hasStarted = true;

    const responseContainer = latestResponse.closest('model-response, [data-turn="model"], .response-container') || latestResponse;
    const generatedImg = extractGeneratedImage(responseContainer);

    if ((s.latestSeenText.length > 0 && !isSearchStatusOnly(s.latestSeenText)) || generatedImg) {
      const buildDonePayload = () => {
        const finalText = !isSearchStatusOnly(s.latestSeenText) ? s.latestSeenText : '';
        activePollSession = null;
        return {
          done: true,
          text: finalText,
          imageDataUrl: generatedImg?.imageDataUrl || null,
          imageUrl: generatedImg?.imageUrl || null
        };
      };

      if (currentCopyCount > s.previousCopyCount) {
        return buildDonePayload();
      }

      const hasCopyInside = !!responseContainer.querySelector('copy-button');
      if (hasCopyInside || hasCompletedActions(latestResponse)) {
        return buildDonePayload();
      }

      const generating = isGenerating(latestResponse);
      if (!generating) {
        if (currentText === s.stableText) {
          s.stableCount++;
          if (s.stableCount >= 3) {
            return buildDonePayload();
          }
        } else {
          s.stableText = currentText;
          s.stableCount = 0;
        }
      } else {
        s.stableCount = 0;
        // Nếu tab nền chưa kịp repaint nút Stop/Copy nhưng chữ (hoặc ảnh) đã ngừng nhảy quá 4.5 giây -> tự động chốt hoàn tất
        if (s.lastTextChangeAt && (Date.now() - s.lastTextChangeAt >= 4500)) {
          return buildDonePayload();
        }
      }

      if (s.latestSeenText.length > 0 && !isSearchStatusOnly(s.latestSeenText)) {
        return { done: false, status: 'streaming', text: s.latestSeenText };
      }
      return { done: false, status: 'generating_image' };
    }

    if (currentText && isSearchStatusOnly(currentText)) {
      const lower = currentText.trim().toLowerCase();
      if (lower.includes('tạo hình ảnh') || lower.includes('tạo ảnh') || lower.includes('image')) {
        return { done: false, status: 'generating_image' };
      }
      return { done: false, status: 'searching' };
    }

    return { done: false, status: 'answering' };
  }

  // Bắt đầu cuộc trò chuyện mới
  function triggerNewChat() {
    const newChatBtn = document.querySelector(
      'a[aria-label*="New chat" i], button[aria-label*="New chat" i], button[aria-label*="Cuộc trò chuyện mới" i], a[href="/app"]'
    );
    if (newChatBtn) {
      newChatBtn.click();
      return true;
    }
    if (window.location.pathname !== '/app') {
      window.location.href = 'https://gemini.google.com/app';
    }
    return true;
  }

  const GEMINI_BRIDGE_VERSION = 23;

  // Lắng nghe các tin nhắn từ Memoria Background
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'gemini_bridge_ping') {
      const state = checkGeminiPageState();
      const hasInput = !!findGeminiInput();
      sendResponse({ status: 'ok', version: GEMINI_BRIDGE_VERSION, loggedIn: state.ok, ready: state.ok && hasInput });
      return false;
    }

    if (request.action === 'gemini_bridge_new_chat') {
      activePollSession = null;
      const res = triggerNewChat();
      sendResponse({ success: res });
      return false;
    }

    if (request.action === 'gemini_bridge_poll') {
      sendResponse(pollActiveSession());
      return false;
    }

    if (request.action === 'gemini_bridge_send') {
      (async () => {
        try {
          notifyProgress('Đang kết nối Memoria...');
          const state = checkGeminiPageState();
          if (!state.ok) {
            return sendResponse({ success: false, error: state.error || state.message });
          }

          notifyProgress('Đang chuẩn bị khung nhập...');
          let input = findGeminiInput();
          let waitInputTime = 0;
          while (!input && waitInputTime < 15000) {
            await new Promise(r => setTimeout(r, 500));
            waitInputTime += 500;
            input = findGeminiInput();
          }

          if (!input) {
            return sendResponse({
              success: false,
              error: 'Không tìm thấy ô nhập câu hỏi. Vui lòng kiểm tra lại tab nền.'
            });
          }

          // Đính kèm ảnh nếu có
          if (request.imageDataUrl) {
            notifyProgress('Đang tải ảnh vào Memoria...');
            const attached = await attachImageToGemini(request.imageDataUrl);
            if (!attached) {
              return sendResponse({
                success: false,
                error: 'Không thể đính kèm hình ảnh lên phiên làm việc ngầm. Vui lòng thử lại.'
              });
            }
          }

          const existingResponses = getModelResponses();
          const previousCount = existingResponses.length;
          const previousCopyCount = document.querySelectorAll('copy-button').length;
          const lastTextBefore = previousCount > 0 ? extractResponseText(existingResponses[previousCount - 1]) : '';

          notifyProgress('Đang gửi câu hỏi tới Memoria...');
          await insertPrompt(input, request.prompt);

          notifyProgress('Đang gửi yêu cầu...');
          await submitPrompt(input);

          activePollSession = {
            startTime: Date.now(),
            previousCount,
            previousCopyCount,
            lastTextBefore,
            hasStarted: false,
            latestSeenText: '',
            stableText: '',
            stableCount: 0
          };

          notifyProgress('Memoria đang suy nghĩ...');
          sendResponse({ success: true, polling: true });
        } catch (error) {
          activePollSession = null;
          sendResponse({ success: false, error: error.message || 'Lỗi không xác định khi tương tác với Memoria.' });
        }
      })();
      return true; // async response
    }
  });
})();
