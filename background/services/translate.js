// background/services/translate.js

const ENABLE_SPELLING_CORRECTION = true;
const LANGUAGETOOL_ENDPOINT = 'https://api.languagetool.org/v2/check';

async function correctSpelling(text) {
  if (!ENABLE_SPELLING_CORRECTION || !text || text.trim().length < 3) return text;

  try {
    const res = await fetch(LANGUAGETOOL_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text, language: 'auto' })
    });
    if (!res.ok) return text;

    const result = await res.json();
    const corrections = (Array.isArray(result.matches) ? result.matches : [])
      .filter(match => match?.issueType === 'misspelling' && match.replacements?.[0]?.value)
      .sort((left, right) => right.offset - left.offset);

    let corrected = text;
    corrections.forEach(match => {
      corrected = corrected.slice(0, match.offset) +
        match.replacements[0].value +
        corrected.slice(match.offset + match.length);
    });
    return corrected;
  } catch (error) {
    console.warn('[LanguageTool] Không thể sửa chính tả, dùng nguyên văn:', error.message || error);
    return text;
  }
}

async function fetchTranslation(text, targetLang) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${targetLang}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`Google API trả về mã lỗi ${res.status}`);
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    const rawText = await res.text();
    console.warn('Response dịch thuật không phải JSON:', rawText.substring(0, 500));
    throw new Error('Không thể phân tích dữ liệu dịch. Có thể bạn đang bị Google giới hạn tần suất yêu cầu. Vui lòng thử lại sau.');
  }

  const json = await res.json();
  let translatedText = '';
  if (json && json[0]) {
    json[0].forEach(item => {
      if (item[0]) translatedText += item[0];
    });
  }

  return {
    translatedText,
    detectedSourceLang: json[2] || ''
  };
}

function getTranslationSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get({
      translateTargetLang: 'vi',
      translateSecondaryTargetLang: 'en',
      translateEngine: 'google'
    }, resolve);
  });
}

function cleanAITranslation(rawText) {
  if (!rawText) return '';
  let cleaned = rawText.trim();

  // Xóa bao bọc code block nếu có
  if (cleaned.startsWith('```') && cleaned.endsWith('```')) {
    cleaned = cleaned.replace(/^```[a-z]*\n?/, '').replace(/\n?```$/, '').trim();
  }
  // Xóa bao bọc triple quotes nếu có
  if (cleaned.startsWith('"""') && cleaned.endsWith('"""')) {
    cleaned = cleaned.slice(3, -3).trim();
  }

  // Xóa các tiền tố dẫn lời thường gặp của AI
  cleaned = cleaned.replace(/^(Bản dịch|Translation|Dưới đây là bản dịch|Nội dung dịch|Kết quả dịch|Dịch nghĩa)\s*[:：]\s*/i, '');

  // Xóa dấu ngoặc kép bao ngoài nếu có
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith('“') && cleaned.endsWith('”'))) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  return cleaned.trim();
}

async function translateWithAI(text, settings, imageDataUrl = null) {
  const langMap = {
    vi: 'Tiếng Việt',
    en: 'Tiếng Anh',
    'zh-CN': 'Tiếng Trung (Giản thể)',
    zh: 'Tiếng Trung',
    ja: 'Tiếng Nhật',
    ko: 'Tiếng Hàn',
    fr: 'Tiếng Pháp',
    de: 'Tiếng Đức'
  };
  const targetName = langMap[settings.translateTargetLang] || settings.translateTargetLang;

  let prompt = '';
  if (imageDataUrl) {
    prompt = `[YÊU CẦU DỊCH HÌNH ẢNH]
Hãy đọc toàn bộ nội dung văn bản trong hình ảnh này và dịch chính xác sang ${targetName}.

QUY TẮC BẮT BUỘC:
1. CHỈ TRẢ VỀ DUY NHẤT BẢN DỊCH, không thêm bất kỳ câu dẫn, lời chào, ghi chú hay phần giải thích nào.
2. Tuyệt đối không thêm tiền tố như "Bản dịch:", "Translation:", "Nội dung trong ảnh:".
3. Giữ nguyên cấu trúc, ngắt dòng của nội dung trong ảnh.`;
  } else {
    prompt = `[YÊU CẦU DỊCH THUẬT]
Hãy dịch chính xác đoạn văn bản sau sang ${targetName}.

QUY TẮC BẮT BUỘC:
1. CHỈ TRẢ VỀ DUY NHẤT BẢN DỊCH, không thêm bất kỳ câu dẫn, lời giải thích hay ghi chú nào khác.
2. Tuyệt đối không thêm tiền tố như "Bản dịch:", "Translation:", "Kết quả:".
3. Giữ nguyên cấu trúc, dấu câu và các ngắt dòng của bản gốc.

Văn bản cần dịch:
"""
${text}
"""`;
  }

  let raw = '';
  if (typeof handleGeminiWebChat === 'function') {
    const res = await handleGeminiWebChat(prompt, imageDataUrl);
    raw = res.text;
  } else if (typeof GeminiService === 'function') {
    const service = new GeminiService();
    const parts = [];
    if (imageDataUrl) {
      const mime = imageDataUrl.split(',')[0].match(/:(.*?);/)?.[1] || 'image/png';
      const data = imageDataUrl.split(',')[1];
      parts.push({ inlineData: { mimeType: mime, data } });
    }
    parts.push({ text: prompt });
    const res = await service.chat([{ role: 'user', parts }]);
    raw = res.text;
  } else {
    throw new Error('Dịch vụ AI không khả dụng');
  }

  const cleaned = cleanAITranslation(raw);
  return {
    translatedText: cleaned || raw,
    detectedSourceLang: 'auto'
  };
}

async function translateWithSettings(text, settings, imageDataUrl = null) {
  if (settings.translateEngine === 'ai') {
    try {
      return await translateWithAI(text, settings, imageDataUrl);
    } catch (aiError) {
      console.warn('[Memoria] Dịch AI thất bại, dùng Google Dịch dự phòng:', aiError.message || aiError);
    }
  }

  const correctedText = await correctSpelling(text || '');
  let result = await fetchTranslation(correctedText, settings.translateTargetLang);
  if (result.detectedSourceLang === settings.translateTargetLang) {
    result = await fetchTranslation(correctedText, settings.translateSecondaryTargetLang);
  }
  return result;
}

async function translateTextBatch(texts) {
  const settings = await getTranslationSettings();
  const translations = new Array(texts.length);
  let cursor = 0;

  // Keep a bounded burst: six workers are faster for long pages while still
  // avoiding an unbounded request burst.
  const worker = async () => {
    while (cursor < texts.length) {
      const index = cursor++;
      try {
        const result = await translateWithSettings(texts[index], settings);
        translations[index] = { success: true, translatedText: result.translatedText };
      } catch (error) {
        translations[index] = { success: false, error: error.message || String(error) };
      }
    }
  };

  await Promise.all(Array.from({ length: 6 }, () => worker()));
  return { translations, targetLang: settings.translateTargetLang };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'translate_text') {
    getTranslationSettings().then(async (settings) => {
      try {
        const result = await translateWithSettings(request.text, settings, request.imageDataUrl);
        sendResponse({ success: true, translatedText: result.translatedText });
      } catch (error) {
        console.error('Lỗi dịch thuật:', error);
        sendResponse({ success: false, error: error.message || String(error) });
      }
    });
    return true;
  }

  if (request.action === 'translate_text_batch') {
    const texts = Array.isArray(request.texts)
      ? request.texts.filter(text => typeof text === 'string' && text.trim()).slice(0, 500)
      : [];
    translateTextBatch(texts)
      .then(result => sendResponse({ success: true, ...result }))
      .catch(error => sendResponse({ success: false, error: error.message || String(error) }));
    return true;
  }
});
