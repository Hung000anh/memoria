// content/modules/gemini-main-shim.js
// Chạy ở MAIN world lúc document_start để ngăn Chromium đóng băng/throttle tab Gemini ngầm

(() => {
  try {
    Object.defineProperty(Document.prototype, 'hidden', {
      get: () => false,
      configurable: true
    });
    Object.defineProperty(Document.prototype, 'visibilityState', {
      get: () => 'visible',
      configurable: true
    });
    Document.prototype.hasFocus = () => true;

    // Chặn các sự kiện báo tab bị ẩn để Gemini không chuyển sang chế độ tiết kiệm hoặc tạm dừng render
    const blockEvent = (e) => {
      e.stopImmediatePropagation();
    };
    for (const evt of ['visibilitychange', 'webkitvisibilitychange', 'freeze', 'pagehide']) {
      document.addEventListener(evt, blockEvent, true);
      window.addEventListener(evt, blockEvent, true);
    }

    // Quản lý hàng đợi rAF để Background Service Worker có thể xả trực tiếp khi tab nền bị Chrome đóng băng frame
    const pendingRafs = new Map();
    const origRAF = window.requestAnimationFrame.bind(window);
    const origCancelRAF = window.cancelAnimationFrame.bind(window);

    function flushPendingRafs() {
      if (pendingRafs.size === 0) return;
      const entries = Array.from(pendingRafs.entries());
      pendingRafs.clear();
      const now = performance.now();
      for (const [, fn] of entries) {
        try { fn(now); } catch (_) {}
      }
    }

    window.requestAnimationFrame = function (callback) {
      let id;
      const run = (ts) => {
        if (!pendingRafs.has(id)) return;
        pendingRafs.delete(id);
        callback(ts);
      };
      id = origRAF(run);
      pendingRafs.set(id, callback);
      setTimeout(() => run(performance.now()), 32);
      return id;
    };

    window.cancelAnimationFrame = function (id) {
      pendingRafs.delete(id);
      return origCancelRAF(id);
    };

    window.addEventListener('message', (e) => {
      if (e.source === window && e.data && e.data.__memoriaFlushRaf) {
        flushPendingRafs();
      }
    });
  } catch (_) {}
})();
