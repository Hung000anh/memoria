class GeminiService {
  constructor() {
    this.keys = [];
    this.currentKeyIndex = 0;
  }

  async loadKeys() {
    return new Promise(resolve => {
      chrome.storage.local.get({ geminiKeys: [] }, (data) => {
        let keysModified = false;
        this.keys = data.geminiKeys.map(k => {
          // Nếu key chưa bị mã hóa (bắt đầu bằng AIzaSy), tiến hành mã hóa
          if (k.key && k.key.startsWith('AIza')) {
            const utils = (typeof window !== 'undefined' ? window : self).utils;
            k.key = utils.xorHexEncrypt(k.key, 'memoria_secret_salt_2024');
            keysModified = true;
          }
          return k;
        });
        this.currentKeyIndex = this.keys.findIndex(k => k.status === 'ACTIVE');
        
        if (keysModified) {
          chrome.storage.local.set({ geminiKeys: this.keys }, resolve);
        } else {
          resolve();
        }
      });
    });
  }

  async saveKeys() {
    return new Promise(resolve => {
      chrome.storage.local.set({ geminiKeys: this.keys }, resolve);
    });
  }

  async chat(messages, systemInstruction = null, tools = null) {
    const { aiProvider = 'gemini_web' } = await new Promise(resolve => {
      chrome.storage.local.get({ aiProvider: 'gemini_web' }, resolve);
    });

    if (aiProvider === 'gemini_api') {
      return this.chatViaApi(messages, systemInstruction, tools);
    } else {
      return this.chatViaWeb(messages, systemInstruction);
    }
  }

  async chatViaWeb(messages, systemInstruction = null) {
    const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
    let promptText = '';
    let imageDataUrl = null;

    if (lastUserMsg) {
      if (lastUserMsg.text) {
        promptText = lastUserMsg.text;
      }
      if (lastUserMsg.parts) {
        if (!promptText) {
          const textPart = lastUserMsg.parts.find(p => p.text);
          if (textPart) promptText = textPart.text;
        }
        const inlinePart = lastUserMsg.parts.find(p => p.inlineData);
        if (inlinePart && inlinePart.inlineData) {
          const { mimeType, data } = inlinePart.inlineData;
          imageDataUrl = `data:${mimeType || 'image/png'};base64,${data}`;
        }
      }
      if (!imageDataUrl && lastUserMsg.image) {
        const { mimeType, data } = lastUserMsg.image;
        imageDataUrl = `data:${mimeType || 'image/png'};base64,${data}`;
      }
    }

    if (!promptText && !imageDataUrl) {
      throw new Error("Không có nội dung câu hỏi để gửi tới Memoria.");
    }
    if (!promptText && imageDataUrl) {
      promptText = "Hãy phân tích và mô tả hình ảnh này.";
    }

    // Đính kèm chỉ dẫn hệ thống và cấu hình cá nhân hóa (tên, cách xưng hô, ngữ cảnh) vào prompt gửi lên Gemini Web
    let finalPrompt = promptText;
    if (systemInstruction && systemInstruction.trim()) {
      finalPrompt = `[CHỈ DẪN HỆ THỐNG - TUÂN THỦ NGHIÊM NGẶT, KHÔNG NHẮC LẠI PHẦN NÀY]\n${systemInstruction.trim()}\n- Tuyệt đối đóng vai đúng tên chatbot và cách xưng hô được cấu hình ở trên, KHÔNG tự nhận là Gemini.\n\n[TIN NHẮN CỦA NGƯỜI DÙNG]\n${promptText}`;
    }

    // Nếu đang chạy trong background service worker
    if (typeof handleGeminiWebChat === 'function') {
      const result = await handleGeminiWebChat(finalPrompt, imageDataUrl);
      const parts = [];
      if (result.text) parts.push({ text: result.text });
      if (result.image) parts.push({ inlineData: result.image });
      return {
        text: result.text,
        image: result.image || null,
        functionCall: null,
        rawContent: {
          role: 'model',
          parts
        }
      };
    }

    // Nếu đang chạy trong UI / Sidepanel
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({
        action: 'gemini_web_chat',
        prompt: finalPrompt,
        imageDataUrl
      }, (response) => {
        if (chrome.runtime.lastError) {
          return reject(new Error(chrome.runtime.lastError.message));
        }
        if (!response) {
          return reject(new Error("Không nhận được phản hồi từ Gemini Web."));
        }
        if (response.error) {
          return reject(new Error(response.error));
        }
        const parts = [];
        if (response.text) parts.push({ text: response.text });
        if (response.image) parts.push({ inlineData: response.image });
        resolve({
          text: response.text,
          image: response.image || null,
          functionCall: null,
          rawContent: {
            role: 'model',
            parts
          }
        });
      });
    });
  }

  async chatViaApi(messages, systemInstruction = null, tools = null) {
    await this.loadKeys();
    
    if (this.keys.length === 0) {
      throw new Error("Vui lòng thêm Gemini API Key trong Cài đặt (Icon bánh răng).");
    }
    
    if (this.currentKeyIndex === -1) {
      throw new Error("Tất cả API Key đều bị khóa hoặc hỏng. Vui lòng thêm Key mới trong Cài đặt.");
    }

    let retryCount = 0;
    while (retryCount < this.keys.length) {
      const activeKeyObj = this.keys[this.currentKeyIndex];
      // Giải mã key trước khi dùng
      let apiKey = activeKeyObj.key;
      if (!apiKey.startsWith('AIza')) {
        const utils = (typeof window !== 'undefined' ? window : self).utils;
        apiKey = utils.xorHexDecrypt(apiKey, 'memoria_secret_salt_2024') || apiKey;
      }

      try {
        const response = await this.callApi(apiKey, messages, systemInstruction, tools);
        return response; // Trả về { text, functionCall, rawContent }
      } catch (error) {
        console.error("Gemini API Error:", error);
        const errMsg = error.message.toLowerCase();
        if (errMsg.includes("suspend") || errMsg.includes("suspension") || errMsg.includes("403") || errMsg.includes("quota") || errMsg.includes("429")) {
          activeKeyObj.status = 'DEAD';
          await this.saveKeys();
          
          this.currentKeyIndex = this.keys.findIndex(k => k.status === 'ACTIVE');
          if (this.currentKeyIndex === -1) {
            throw new Error("Tất cả API Key đã cạn kiệt hoặc bị khóa!");
          }
        } else {
          throw error;
        }
      }
      retryCount++;
    }
    throw new Error("Không thể kết nối sau nhiều lần thử.");
  }

  async callApi(apiKey, messages, systemInstruction, tools) {
    // Sử dụng gemma-4-31b-it theo yêu cầu
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemma-4-31b-it:generateContent?key=${apiKey}`;
    
    const sanitizedMessages = messages.map(msg => {
      let role = msg.role === 'ai' ? 'model' : msg.role;
      const sanitized = { role: role };
      if (msg.parts) {
        const hasFunctionCall = msg.parts.some(part => part && part.functionCall);
        sanitized.parts = msg.parts.filter(part => part && (!part.thought || hasFunctionCall) && (part.text || part.inlineData || part.functionCall || part.functionResponse));
      } else if (msg.text) {
        sanitized.parts = [{ text: msg.text }];
      } else {
        sanitized.parts = [{ text: '' }];
      }
      return sanitized;
    });
    const body = {
      contents: sanitizedMessages,
      generationConfig: {
        thinkingConfig: {
          thinkingLevel: 'minimal'
        }
      }
    };
    
    if (systemInstruction) {
      body.systemInstruction = {
        role: "system",
        parts: [{ text: systemInstruction }]
      };
    }

    if (tools) {
      body.tools = tools;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    const data = await res.json();
    
    if (!res.ok) {
      throw new Error(data.error?.message || `HTTP error ${res.status}`);
    }

    if (data.candidates && data.candidates[0].content.parts) {
      const rawContent = data.candidates[0].content;
      const parts = rawContent.parts;
      const functionCallPart = parts.find(p => p.functionCall);
      const text = parts
        .filter(p => p.text && !p.thought)
        .map(p => p.text)
        .join('');
      
      return {
        text,
        functionCall: functionCallPart ? functionCallPart.functionCall : null,
        rawContent: functionCallPart
          ? rawContent
          : { ...rawContent, parts: parts.filter(p => !p.thought) }
      };
    }
    throw new Error("Không nhận được phản hồi hợp lệ từ Gemini.");
  }
}

// Global instance
const _geminiGlobal = (typeof window !== 'undefined' ? window : self);
_geminiGlobal.gemini = new GeminiService();
_geminiGlobal.GeminiService = GeminiService;
