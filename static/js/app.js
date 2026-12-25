(() => {
  "use strict";

  const state = {
    chats: [],
    activeChatId: null,
    messages: [],
    searchQuery: "",
    isStreaming: false,
    abortController: null,
    pendingDeleteChatId: null,
    geminiConfigured: document.body.dataset.geminiConfigured === "true",
    autoScroll: true,
    pendingImage: null,
    userName: "",
    isListening: false,
    recognition: null,
    activeSpeakBtn: null,
  };

  const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

  const els = {
    sidebar: document.getElementById("sidebar"),
    sidebarBackdrop: document.getElementById("sidebar-backdrop"),
    sidebarOpenBtn: document.getElementById("sidebar-open-btn"),
    sidebarCloseBtn: document.getElementById("sidebar-close-btn"),
    brandHomeBtn: document.getElementById("brand-home-btn"),
    newChatBtn: document.getElementById("new-chat-btn"),
    mobileNewChatBtn: document.getElementById("mobile-new-chat-btn"),
    chatSearchInput: document.getElementById("chat-search-input"),
    chatList: document.getElementById("chat-list"),
    chatListEmpty: document.getElementById("chat-list-empty"),
    apiStatusDot: document.getElementById("api-status-dot"),
    apiStatusText: document.getElementById("api-status-text"),
    configBanner: document.getElementById("config-banner"),
    activeChatTitle: document.getElementById("active-chat-title"),
    chatScrollArea: document.getElementById("chat-scroll-area"),
    welcomeView: document.getElementById("welcome-view"),
    messagesContainer: document.getElementById("messages-container"),
    scrollBottomBtn: document.getElementById("scroll-bottom-btn"),
    chatForm: document.getElementById("chat-form"),
    messageInput: document.getElementById("message-input"),
    sendBtn: document.getElementById("send-btn"),
    stopBtn: document.getElementById("stop-btn"),
    themeSwitcher: document.getElementById("theme-switcher"),
    themeToggleBtn: document.getElementById("theme-toggle-btn"),
    themeCurrentLabel: document.getElementById("theme-current-label"),
    themeMenu: document.getElementById("theme-menu"),
    attachBtn: document.getElementById("attach-btn"),
    imageInput: document.getElementById("image-input"),
    imagePreviewBar: document.getElementById("image-preview-bar"),
    imagePreviewThumb: document.getElementById("image-preview-thumb"),
    imagePreviewName: document.getElementById("image-preview-name"),
    imagePreviewSize: document.getElementById("image-preview-size"),
    removeImageBtn: document.getElementById("remove-image-btn"),
    micBtn: document.getElementById("mic-btn"),
    settingsBtn: document.getElementById("settings-btn"),
    settingsModal: document.getElementById("settings-modal"),
    userNameInput: document.getElementById("user-name-input"),
    cancelSettingsBtn: document.getElementById("cancel-settings-btn"),
    saveSettingsBtn: document.getElementById("save-settings-btn"),
    deleteModal: document.getElementById("delete-modal"),
    deleteChatName: document.getElementById("delete-chat-name"),
    cancelDeleteBtn: document.getElementById("cancel-delete-btn"),
    confirmDeleteBtn: document.getElementById("confirm-delete-btn"),
    toastContainer: document.getElementById("toast-container"),
  };

  const graphemeSegmenter =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
      : null;

  function splitGraphemes(text) {
    if (!text) return [];
    if (graphemeSegmenter) {
      return Array.from(graphemeSegmenter.segment(text), (item) => item.segment);
    }
    return Array.from(text);
  }

  function isMobileViewport() {
    return window.innerWidth <= 768;
  }

  function setSidebarOpen(open) {
    if (isMobileViewport()) {
      document.body.classList.toggle("sidebar-open-mobile", open);
      els.sidebarBackdrop.hidden = !open;
    } else {
      document.body.classList.toggle("sidebar-collapsed", !open);
    }
  }

  function closeMobileSidebarIfNeeded() {
    if (isMobileViewport()) {
      setSidebarOpen(false);
    }
  }

  function showToast(message, isError = false) {
    const toast = document.createElement("div");
    toast.className = isError ? "toast error" : "toast";
    toast.textContent = message;
    els.toastContainer.appendChild(toast);
    window.setTimeout(() => {
      toast.remove();
    }, 4000);
  }

  function escapeHtml(text) {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeUrl(url) {
    const trimmed = url.trim();
    if (/^(https?:\/\/|\/)/i.test(trimmed)) {
      return trimmed;
    }
    return "#";
  }

  function renderInlineMarkdown(text) {
    const codeTokens = [];
    let html = text.replace(/`([^`\n]+)`/g, (_, code) => {
      const token = `\u0000CODE${codeTokens.length}\u0000`;
      codeTokens.push(`<code class="inline-code">${escapeHtml(code)}</code>`);
      return token;
    });

    html = escapeHtml(html);

    // Links: [label](url)
    html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
      const safeHref = escapeHtml(sanitizeUrl(url));
      return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });

    // Bold, italic, strikethrough
    html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    html = html.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

    html = html.replace(/\u0000CODE(\d+)\u0000/g, (_, index) => codeTokens[Number(index)] || "");
    return html;
  }

  function renderTextSegment(segment) {
    const lines = segment.replace(/\r\n/g, "\n").split("\n");
    const parts = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^\s{0,3}([-*_])\1{2,}\s*$/.test(line)) {
        parts.push("<hr />");
        i += 1;
        continue;
      }

      // Headings
      const headingMatch = line.match(/^\s{0,3}(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        parts.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
        i += 1;
        continue;
      }

      // Blockquote
      if (/^\s*>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i += 1;
        }
        parts.push(`<blockquote>${quoteLines.map(renderInlineMarkdown).join("<br />")}</blockquote>`);
        continue;
      }

      // Table (header + separator)
      if (
        i + 1 < lines.length &&
        line.includes("|") &&
        /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(lines[i + 1])
      ) {
        const parseRow = (rowLine) =>
          rowLine
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((cell) => renderInlineMarkdown(cell.trim()));

        const headers = parseRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          rows.push(parseRow(lines[i]));
          i += 1;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>`;
        const tbody = rows.length
          ? `<tbody>${rows
            .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
            .join("")}</tbody>`
          : "";
        parts.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
        continue;
      }

      // Unordered list
      if (/^\s*[-*•]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
          items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*[-*•]\s+/, ""))}</li>`);
          i += 1;
        }
        parts.push(`<ul>${items.join("")}</ul>`);
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
          i += 1;
        }
        parts.push(`<ol>${items.join("")}</ol>`);
        continue;
      }

      // Paragraph
      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s{0,3}(#{1,4})\s+/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) &&
        !/^\s*[-*•]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !/^\s{0,3}([-*_])\1{2,}\s*$/.test(lines[i])
      ) {
        paraLines.push(renderInlineMarkdown(lines[i]));
        i += 1;
      }
      parts.push(`<p>${paraLines.join("<br />")}</p>`);
    }

    return parts.join("");
  }

  function renderMarkdown(markdownText) {
    if (!markdownText) return "";
    const normalized = markdownText.replace(/\r\n/g, "\n");
    const segments = [];
    const fenceRegex = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)(?:```|$)/g;
    let lastIndex = 0;
    let match;

    while ((match = fenceRegex.exec(normalized)) !== null) {
      if (match.index > lastIndex) {
        segments.push(renderTextSegment(normalized.slice(lastIndex, match.index)));
      }
      const lang = escapeHtml(match[1] || "code");
      const codeContent = escapeHtml(match[2].replace(/\n$/, ""));
      segments.push(
        `<div class="code-block">` +
        `<div class="code-block-header">` +
        `<span class="code-lang">${lang}</span>` +
        `<button type="button" class="copy-code-btn">Copy</button>` +
        `</div>` +
        `<pre><code>${codeContent}</code></pre>` +
        `</div>`
      );
      lastIndex = fenceRegex.lastIndex;
    }

    if (lastIndex < normalized.length) {
      segments.push(renderTextSegment(normalized.slice(lastIndex)));
    }

    return segments.join("");
  }

  async function copyTextToClipboard(text, buttonEl, originalLabel) {
    try {
      await navigator.clipboard.writeText(text);
      if (buttonEl) {
        buttonEl.textContent = "Copied!";
        window.setTimeout(() => {
          buttonEl.textContent = originalLabel;
        }, 1600);
      }
    } catch {
      showToast("Unable to copy to clipboard.", true);
    }
  }

  function updateApiStatusUI() {
    els.configBanner.hidden = state.geminiConfigured;
    els.apiStatusDot.classList.toggle("warning", !state.geminiConfigured);
    els.apiStatusText.textContent = state.geminiConfigured
      ? "Snappy Ready"
      : "API Key Missing";
  }

  function updateScrollButtonVisibility() {
    const area = els.chatScrollArea;
    const distanceFromBottom = area.scrollHeight - area.scrollTop - area.clientHeight;
    state.autoScroll = distanceFromBottom < 80;
    els.scrollBottomBtn.hidden = distanceFromBottom < 140 || state.messages.length === 0;
  }

  function scrollToBottom(force = false) {
    if (!force && !state.autoScroll) return;
    els.chatScrollArea.scrollTop = els.chatScrollArea.scrollHeight;
  }

  function resizeTextarea() {
    const input = els.messageInput;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
    updateSendButtonState();
  }

  function updateSendButtonState() {
    const hasText = els.messageInput.value.trim().length > 0;
    const hasImage = Boolean(state.pendingImage);
    els.sendBtn.disabled = state.isStreaming || (!hasText && !hasImage);
  }

  function setStreamingUI(streaming) {
    state.isStreaming = streaming;
    els.sendBtn.hidden = streaming;
    els.stopBtn.hidden = !streaming;
    updateSendButtonState();
  }

  function renderSidebar() {
    const query = state.searchQuery.trim().toLowerCase();
    const filtered = query
      ? state.chats.filter((c) => c.title.toLowerCase().includes(query))
      : state.chats;

    els.chatList.innerHTML = "";
    els.chatListEmpty.hidden = filtered.length > 0;

    if (filtered.length === 0) {
      els.chatListEmpty.querySelector("p").textContent = query
        ? "No matching chats"
        : "No saved chats yet.";
      els.chatListEmpty.querySelector("span").textContent = query
        ? "Try another keyword."
        : "Start a conversation to save it here.";
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const chat of filtered) {
      const item = document.createElement("div");
      item.className = `chat-item${chat.id === state.activeChatId ? " active" : ""}`;
      item.dataset.chatId = chat.id;

      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "chat-item-select";
      selectBtn.title = chat.title;
      selectBtn.innerHTML = `
        <svg class="chat-item-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
        <span class="chat-item-title"></span>
      `;
      selectBtn.querySelector(".chat-item-title").textContent = chat.title;
      selectBtn.addEventListener("click", () => {
        openChat(chat.id);
        closeMobileSidebarIfNeeded();
      });

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "chat-item-delete";
      deleteBtn.title = "Delete chat";
      deleteBtn.setAttribute("aria-label", `Delete chat ${chat.title}`);
      deleteBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      `;
      deleteBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        openDeleteModal(chat);
      });

      item.appendChild(selectBtn);
      item.appendChild(deleteBtn);
      fragment.appendChild(item);
    }

    els.chatList.appendChild(fragment);
  }

  function updateHeaderTitle() {
    const active = state.chats.find((c) => c.id === state.activeChatId);
    els.activeChatTitle.textContent = active ? active.title : "Snappy";
  }

  function createUserMessageElement(content, imageData = null) {
    const row = document.createElement("div");
    row.className = "message-row user";
    const bubble = document.createElement("div");
    bubble.className = "user-bubble";

    if (imageData) {
      const img = document.createElement("img");
      img.className = "user-image-attachment";
      img.src = imageData;
      img.alt = "Uploaded image";
      bubble.appendChild(img);
    }

    if (content) {
      const textSpan = document.createElement("span");
      textSpan.textContent = content;
      bubble.appendChild(textSpan);
    }

    row.appendChild(bubble);
    return row;
  }

  function createAssistantMessageShell() {
    const row = document.createElement("div");
    row.className = "message-row assistant";
    row.innerHTML = `
      <div class="assistant-avatar" aria-hidden="true">
        <svg viewBox="0 0 36 36" fill="none">
          <rect x="2" y="2" width="32" height="32" rx="10" fill="url(#snappy-tile-grad)" />
          <rect x="2.6" y="2.6" width="30.8" height="30.8" rx="9.4" stroke="url(#snappy-tile-sheen)" stroke-width="1.2" />
          <path
            d="M20 8L11.5 19.5H17.8L16 28L25 16.2H18.6L20 8Z"
            fill="#ffffff"
            stroke="#ffffff"
            stroke-width="0.9"
            stroke-linejoin="round"
          />
          <path
            d="M26.5 8.5L27.2 10.4L29.1 11.1L27.2 11.8L26.5 13.7L25.8 11.8L23.9 11.1L25.8 10.4L26.5 8.5Z"
            fill="#e0f2fe"
          />
        </svg>
      </div>
      <div class="assistant-content-wrap">
        <div class="assistant-sender">Snappy</div>
        <div class="assistant-body"></div>
        <div class="message-actions" hidden></div>
      </div>
    `;
    return {
      row,
      avatar: row.querySelector(".assistant-avatar"),
      body: row.querySelector(".assistant-body"),
      actions: row.querySelector(".message-actions"),
    };
  }

  function markdownToSpeechText(rawText) {
    return rawText
      .replace(/```[\s\S]*?```/g, " code snippet ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[#>*_~|-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function stopSpeaking() {
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    if (state.activeSpeakBtn) {
      state.activeSpeakBtn.classList.remove("speaking");
      const labelEl = state.activeSpeakBtn.querySelector("span");
      if (labelEl) labelEl.textContent = "Listen";
      state.activeSpeakBtn = null;
    }
  }

  function toggleSpeakResponse(rawContent, speakBtn) {
    if (!("speechSynthesis" in window)) {
      showToast("Voice output is not supported in this browser.", true);
      return;
    }

    if (state.activeSpeakBtn === speakBtn) {
      stopSpeaking();
      return;
    }

    stopSpeaking();
    const spokenText = markdownToSpeechText(rawContent);
    if (!spokenText) return;

    const utterance = new SpeechSynthesisUtterance(spokenText);
    utterance.lang = "en-IN";
    utterance.rate = 1.0;

    state.activeSpeakBtn = speakBtn;
    speakBtn.classList.add("speaking");
    const labelEl = speakBtn.querySelector("span");
    if (labelEl) labelEl.textContent = "Stop";

    utterance.onend = () => {
      if (state.activeSpeakBtn === speakBtn) {
        stopSpeaking();
      }
    };
    utterance.onerror = () => {
      if (state.activeSpeakBtn === speakBtn) {
        stopSpeaking();
      }
    };

    window.speechSynthesis.speak(utterance);
  }

  function attachAssistantActions(actionsEl, rawContent) {
    actionsEl.innerHTML = "";
    actionsEl.hidden = false;

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action-btn";
    copyBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <rect x="9" y="9" width="13" height="13" rx="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </svg>
      <span>Copy</span>
    `;
    copyBtn.addEventListener("click", () => {
      const labelEl = copyBtn.querySelector("span");
      copyTextToClipboard(rawContent, labelEl, "Copy");
    });

    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.className = "msg-action-btn";
    speakBtn.title = "Listen to response";
    speakBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" stroke-linejoin="round" />
        <path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" stroke-linecap="round" />
      </svg>
      <span>Listen</span>
    `;
    speakBtn.addEventListener("click", () => {
      toggleSpeakResponse(rawContent, speakBtn);
    });

    actionsEl.appendChild(copyBtn);
    actionsEl.appendChild(speakBtn);
  }

  function renderErrorCard(container, message, retryable, onRetry) {
    const card = document.createElement("div");
    card.className = "error-card";
    card.innerHTML = `
      <div class="error-card-header">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 8v4m0 4h.01" stroke-linecap="round" />
        </svg>
        <span class="error-card-text"></span>
      </div>
    `;
    card.querySelector(".error-card-text").textContent = message;

    if (retryable && typeof onRetry === "function") {
      const actions = document.createElement("div");
      actions.className = "error-card-actions";
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "retry-btn";
      retryBtn.textContent = "Retry response";
      retryBtn.addEventListener("click", () => {
        onRetry();
      });
      actions.appendChild(retryBtn);
      card.appendChild(actions);
    }

    container.innerHTML = "";
    container.appendChild(card);
  }

  function renderMessages() {
    const hasMessages = state.messages.length > 0;
    els.welcomeView.hidden = hasMessages;
    els.messagesContainer.hidden = !hasMessages;
    els.messagesContainer.innerHTML = "";

    if (!hasMessages) {
      updateScrollButtonVisibility();
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const msg of state.messages) {
      if (msg.role === "user") {
        fragment.appendChild(createUserMessageElement(msg.content, msg.image_data));
      } else {
        const shell = createAssistantMessageShell();
        shell.body.className = "assistant-body markdown-body";
        shell.body.innerHTML = renderMarkdown(msg.content);
        attachAssistantActions(shell.actions, msg.content);
        fragment.appendChild(shell.row);
      }
    }

    els.messagesContainer.appendChild(fragment);

    // If a stored conversation ended on a user turn (e.g. previous reply failed),
    // offer a quick retry action.
    const lastMessage = state.messages[state.messages.length - 1];
    if (lastMessage && lastMessage.role === "user" && !state.isStreaming) {
      const shell = createAssistantMessageShell();
      renderErrorCard(
        shell.body,
        "The previous response did not complete.",
        true,
        () => regenerateLastResponse()
      );
      els.messagesContainer.appendChild(shell.row);
    }

    state.autoScroll = true;
    scrollToBottom(true);
    updateScrollButtonVisibility();
  }

  function upsertChatSummary(chatSummary, moveToTop = true) {
    if (!chatSummary) return;
    const index = state.chats.findIndex((c) => c.id === chatSummary.id);
    if (index !== -1) {
      state.chats.splice(index, 1);
    }
    if (moveToTop) {
      state.chats.unshift(chatSummary);
    } else if (index !== -1) {
      state.chats.splice(index, 0, chatSummary);
    } else {
      state.chats.push(chatSummary);
    }
    renderSidebar();
    updateHeaderTitle();
  }

  async function fetchJSON(url, options = {}) {
    const response = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      const detail = (data && (data.detail || data.error)) || `Request failed (${response.status})`;
      const err = new Error(detail);
      err.status = response.status;
      throw err;
    }
    return data;
  }

  async function loadChats() {
    try {
      const chats = await fetchJSON("/api/chats");
      state.chats = Array.isArray(chats) ? chats : [];
      renderSidebar();
      updateHeaderTitle();
    } catch (error) {
      showToast(error.message || "Failed to load saved chats.", true);
    }
  }

  async function checkHealth() {
    try {
      const health = await fetchJSON("/api/health");
      state.geminiConfigured = Boolean(health.gemini_configured);
      updateApiStatusUI();
    } catch {
      // Ignore transient health check failure on load
    }
  }

  async function createNewChat() {
    abortActiveStream();

    // Reuse existing empty New Chat if already selected
    const current = state.chats.find((c) => c.id === state.activeChatId);
    if (current && state.messages.length === 0 && current.title === "New Chat") {
      closeMobileSidebarIfNeeded();
      els.messageInput.focus();
      return current;
    }

    try {
      const created = await fetchJSON("/api/chats", {
        method: "POST",
        body: JSON.stringify({}),
      });
      state.activeChatId = created.id;
      state.messages = [];
      upsertChatSummary(created, true);
      renderMessages();
      closeMobileSidebarIfNeeded();
      els.messageInput.focus();
      return created;
    } catch (error) {
      showToast(error.message || "Could not create a new chat.", true);
      return null;
    }
  }

  async function openChat(chatId) {
    if (chatId === state.activeChatId && !state.isStreaming) {
      return;
    }
    abortActiveStream();
    try {
      const detail = await fetchJSON(`/api/chats/${encodeURIComponent(chatId)}`);
      state.activeChatId = detail.id;
      state.messages = Array.isArray(detail.messages) ? detail.messages : [];
      renderSidebar();
      updateHeaderTitle();
      renderMessages();
      els.messageInput.focus();
    } catch (error) {
      showToast(error.message || "Could not open that chat.", true);
    }
  }

  function openDeleteModal(chat) {
    state.pendingDeleteChatId = chat.id;
    els.deleteChatName.textContent = `"${chat.title}"`;
    els.deleteModal.hidden = false;
    els.confirmDeleteBtn.focus();
  }

  function closeDeleteModal() {
    state.pendingDeleteChatId = null;
    els.deleteModal.hidden = true;
  }

  async function confirmDeleteChat() {
    const chatId = state.pendingDeleteChatId;
    if (!chatId) return;
    closeDeleteModal();

    if (state.activeChatId === chatId) {
      abortActiveStream();
    }

    try {
      await fetchJSON(`/api/chats/${encodeURIComponent(chatId)}`, {
        method: "DELETE",
      });
      state.chats = state.chats.filter((c) => c.id !== chatId);
      if (state.activeChatId === chatId) {
        state.activeChatId = null;
        state.messages = [];
        renderMessages();
      }
      renderSidebar();
      updateHeaderTitle();
      showToast("Chat deleted.");
    } catch (error) {
      showToast(error.message || "Could not delete chat.", true);
    }
  }

  function abortActiveStream() {
    if (state.abortController) {
      state.abortController.abort();
      state.abortController = null;
    }
    setStreamingUI(false);
  }

  function createTypewriter(onRender, onComplete) {
    const queue = [];
    let displayed = "";
    let streamFinished = false;
    let rafId = null;
    let stopped = false;

    function tick() {
      rafId = null;
      if (stopped) return;

      if (queue.length > 0) {
        let take = 1;
        if (queue.length > 260) {
          take = Math.ceil(queue.length / 8);
        } else if (queue.length > 90) {
          take = Math.ceil(queue.length / 12);
        } else if (queue.length > 28) {
          take = 3;
        } else if (queue.length > 10) {
          take = 2;
        }

        const slice = queue.splice(0, take).join("");
        displayed += slice;
        onRender(displayed, true);
      }

      if (queue.length > 0) {
        rafId = window.requestAnimationFrame(tick);
      } else if (streamFinished) {
        onRender(displayed, false);
        onComplete(displayed);
      }
    }

    return {
      enqueue(chunkText) {
        if (stopped || !chunkText) return;
        const graphemes = splitGraphemes(chunkText);
        for (const g of graphemes) {
          queue.push(g);
        }
        if (rafId === null) {
          rafId = window.requestAnimationFrame(tick);
        }
      },
      finish() {
        streamFinished = true;
        if (queue.length === 0 && rafId === null) {
          onRender(displayed, false);
          onComplete(displayed);
        } else if (rafId === null) {
          rafId = window.requestAnimationFrame(tick);
        }
      },
      stopNow() {
        stopped = true;
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (queue.length > 0) {
          displayed += queue.splice(0, queue.length).join("");
        }
        return displayed;
      },
      getDisplayed() {
        return displayed;
      },
    };
  }

  async function consumeSSEStream(endpoint, payload, assistantShell, onRetry) {
    const controller = new AbortController();
    state.abortController = controller;
    setStreamingUI(true);

    assistantShell.avatar.classList.add("thinking");
    assistantShell.body.innerHTML = `
      <div class="typing-indicator">
        <div class="typing-dots" aria-hidden="true">
          <span></span><span></span><span></span>
        </div>
        <span>Snappy is thinking...</span>
      </div>
    `;
    scrollToBottom(true);

    let donePayload = null;
    let streamError = null;
    let receivedFirstChunk = false;

    const typewriter = createTypewriter(
      (text, isTyping) => {
        assistantShell.body.className = "assistant-body markdown-body";
        assistantShell.body.innerHTML =
          renderMarkdown(text) +
          (isTyping ? '<span class="streaming-cursor" aria-hidden="true"></span>' : "");
        scrollToBottom(false);
      },
      (finalText) => {
        const persistedText =
          (donePayload && donePayload.assistant_message && donePayload.assistant_message.content) ||
          finalText;
        assistantShell.avatar.classList.remove("thinking");
        assistantShell.body.className = "assistant-body markdown-body";
        assistantShell.body.innerHTML = renderMarkdown(persistedText);
        attachAssistantActions(assistantShell.actions, persistedText);

        if (donePayload && donePayload.assistant_message) {
          state.messages.push(donePayload.assistant_message);
        } else if (persistedText) {
          state.messages.push({ role: "assistant", content: persistedText });
        }
        if (donePayload && donePayload.chat) {
          upsertChatSummary(donePayload.chat, true);
        }

        state.abortController = null;
        setStreamingUI(false);
        scrollToBottom(false);
        updateScrollButtonVisibility();
      }
    );

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload ? JSON.stringify(payload) : null,
        signal: controller.signal,
      });

      if (!response.ok) {
        let errorMessage = `Request failed (${response.status})`;
        try {
          const errJson = await response.json();
          if (errJson && (errJson.detail || errJson.error)) {
            errorMessage = errJson.detail || errJson.error;
          }
        } catch {
          // Ignore non-JSON error body
        }
        throw new Error(errorMessage);
      }

      if (!response.body) {
        throw new Error("Streaming is not supported by this browser.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundaryIndex;
        while ((boundaryIndex = buffer.indexOf("\n\n")) !== -1) {
          const rawEvent = buffer.slice(0, boundaryIndex);
          buffer = buffer.slice(boundaryIndex + 2);

          const dataLines = rawEvent
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart());

          if (dataLines.length === 0) continue;

          let evt;
          try {
            evt = JSON.parse(dataLines.join("\n"));
          } catch {
            continue;
          }

          if (evt.type === "start") {
            if (evt.chat) {
              upsertChatSummary(evt.chat, true);
            }
            if (evt.user_message) {
              const lastMsg = state.messages[state.messages.length - 1];
              if (lastMsg && !lastMsg.id) {
                Object.assign(lastMsg, evt.user_message);
              }
            }
          } else if (evt.type === "chunk" && evt.text) {
            if (!receivedFirstChunk) {
              receivedFirstChunk = true;
              assistantShell.body.innerHTML = "";
            }
            typewriter.enqueue(evt.text);
          } else if (evt.type === "done") {
            donePayload = evt;
          } else if (evt.type === "error") {
            streamError = {
              message: evt.error || "Snappy could not complete this response.",
              retryable: evt.retryable !== false,
            };
          }
        }
      }

      if (streamError) {
        typewriter.stopNow();
        assistantShell.avatar.classList.remove("thinking");
        renderErrorCard(
          assistantShell.body,
          streamError.message,
          streamError.retryable,
          onRetry
        );
        state.abortController = null;
        setStreamingUI(false);
        scrollToBottom(false);
        return;
      }

      typewriter.finish();
    } catch (error) {
      assistantShell.avatar.classList.remove("thinking");
      if (error && error.name === "AbortError") {
        const partial = typewriter.stopNow();
        if (partial.trim()) {
          assistantShell.body.className = "assistant-body markdown-body";
          assistantShell.body.innerHTML = renderMarkdown(partial);
          attachAssistantActions(assistantShell.actions, partial);
        } else {
          renderErrorCard(
            assistantShell.body,
            "Response generation was stopped.",
            true,
            onRetry
          );
        }
      } else {
        typewriter.stopNow();
        renderErrorCard(
          assistantShell.body,
          (error && error.message) || "Unable to reach Snappy server. Please try again.",
          true,
          onRetry
        );
      }
      state.abortController = null;
      setStreamingUI(false);
      updateScrollButtonVisibility();
    }
  }

  function formatFileSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function clearPendingImage() {
    state.pendingImage = null;
    if (els.imageInput) els.imageInput.value = "";
    if (els.imagePreviewBar) els.imagePreviewBar.hidden = true;
    if (els.imagePreviewThumb) els.imagePreviewThumb.src = "";
    updateSendButtonState();
  }

  function handleImageSelected(file) {
    if (!file) return;
    if (!file.type || !file.type.startsWith("image/")) {
      showToast("Please select a valid image file (PNG, JPEG, WEBP, GIF).", true);
      clearPendingImage();
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      showToast("Image must be 5 MB or smaller.", true);
      clearPendingImage();
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      state.pendingImage = {
        dataUrl: String(reader.result || ""),
        name: file.name,
        size: file.size,
      };
      els.imagePreviewThumb.src = state.pendingImage.dataUrl;
      els.imagePreviewName.textContent = file.name;
      els.imagePreviewSize.textContent = formatFileSize(file.size);
      els.imagePreviewBar.hidden = false;
      updateSendButtonState();
      els.messageInput.focus();
    };
    reader.onerror = () => {
      showToast("Could not read the selected image.", true);
      clearPendingImage();
    };
    reader.readAsDataURL(file);
  }

  function stopVoiceRecognition() {
    if (state.recognition && state.isListening) {
      try {
        state.recognition.stop();
      } catch {
        // Ignore stop errors
      }
    }
    state.isListening = false;
    if (els.micBtn) els.micBtn.classList.remove("listening");
  }

  function toggleVoiceRecognition() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      showToast("Voice input is not supported in this browser. Try Chrome or Edge.", true);
      return;
    }

    if (state.isListening) {
      stopVoiceRecognition();
      return;
    }

    const recognition = new SpeechRec();
    recognition.lang = "en-IN";
    recognition.interimResults = true;
    recognition.continuous = false;

    const baseText = els.messageInput.value.trim();
    state.recognition = recognition;
    state.isListening = true;
    els.micBtn.classList.add("listening");

    recognition.onresult = (event) => {
      let transcript = "";
      for (let i = 0; i < event.results.length; i += 1) {
        transcript += event.results[i][0].transcript;
      }
      const cleanTranscript = transcript.trim();
      els.messageInput.value = baseText
        ? `${baseText} ${cleanTranscript}`
        : cleanTranscript;
      resizeTextarea();
    };

    recognition.onerror = (event) => {
      if (event.error !== "aborted" && event.error !== "no-speech") {
        showToast("Microphone error. Please check mic permissions.", true);
      }
      stopVoiceRecognition();
    };

    recognition.onend = () => {
      state.isListening = false;
      if (els.micBtn) els.micBtn.classList.remove("listening");
      els.messageInput.focus();
    };

    try {
      recognition.start();
    } catch {
      stopVoiceRecognition();
    }
  }

  function loadUserName() {
    try {
      state.userName = (localStorage.getItem("snappy_user_name") || "").trim();
    } catch {
      state.userName = "";
    }
  }

  function openSettingsModal() {
    if (!els.settingsModal) return;
    els.userNameInput.value = state.userName || "";
    els.settingsModal.hidden = false;
    els.userNameInput.focus();
  }

  function closeSettingsModal() {
    if (els.settingsModal) els.settingsModal.hidden = true;
  }

  function saveSettings() {
    const cleaned = (els.userNameInput.value || "").trim().slice(0, 60);
    state.userName = cleaned;
    try {
      if (cleaned) {
        localStorage.setItem("snappy_user_name", cleaned);
      } else {
        localStorage.removeItem("snappy_user_name");
      }
    } catch {
      // Ignore storage errors
    }
    closeSettingsModal();
    showToast(cleaned ? `Saved! Snappy will call you ${cleaned}.` : "Name cleared.");
  }

  async function sendMessage(rawText) {
    const content = rawText.trim();
    const attached = state.pendingImage;
    if ((!content && !attached) || state.isStreaming) return;

    stopVoiceRecognition();
    stopSpeaking();

    if (!state.activeChatId) {
      const created = await createNewChat();
      if (!created) return;
    }

    const targetChatId = state.activeChatId;

    els.messageInput.value = "";
    clearPendingImage();
    resizeTextarea();

    els.welcomeView.hidden = true;
    els.messagesContainer.hidden = false;

    const imageData = attached ? attached.dataUrl : null;
    const userMsg = { role: "user", content, image_data: imageData };
    state.messages.push(userMsg);
    els.messagesContainer.appendChild(createUserMessageElement(content, imageData));

    const assistantShell = createAssistantMessageShell();
    els.messagesContainer.appendChild(assistantShell.row);

    state.autoScroll = true;
    scrollToBottom(true);

    const requestBody = {
      content,
      image_data: imageData,
      user_name: state.userName || null,
    };

    await consumeSSEStream(
      `/api/chats/${encodeURIComponent(targetChatId)}/messages`,
      requestBody,
      assistantShell,
      () => regenerateLastResponse()
    );
  }

  async function regenerateLastResponse() {
    if (!state.activeChatId || state.isStreaming) return;
    stopSpeaking();

    // Remove the trailing assistant message or trailing error row from DOM
    if (
      state.messages.length > 0 &&
      state.messages[state.messages.length - 1].role === "assistant"
    ) {
      state.messages.pop();
    }
    renderMessages();

    // Remove the auto-added retry row created by renderMessages() before streaming
    const rows = els.messagesContainer.querySelectorAll(".message-row.assistant");
    if (rows.length > 0) {
      const lastRow = rows[rows.length - 1];
      if (lastRow.querySelector(".error-card")) {
        lastRow.remove();
      }
    }

    const assistantShell = createAssistantMessageShell();
    els.messagesContainer.appendChild(assistantShell.row);
    state.autoScroll = true;
    scrollToBottom(true);

    await consumeSSEStream(
      `/api/chats/${encodeURIComponent(state.activeChatId)}/regenerate`,
      { user_name: state.userName || null },
      assistantShell,
      () => regenerateLastResponse()
    );
  }

  const THEME_CONFIG = {
    "milky-way": {
      label: "Milky Way",
      stops: ["#8b5cf6", "#6366f1", "#06b6d4"],
    },
    "arc-reactor": {
      label: "Arc Reactor",
      stops: ["#dc2626", "#f59e0b", "#fde047"],
    },
    thunder: {
      label: "Thunder",
      stops: ["#0ea5e9", "#38bdf8", "#e2e8f0"],
    },
  };

  let currentTheme =
    THEME_CONFIG[document.documentElement.dataset.theme] ? document.documentElement.dataset.theme : "milky-way";
  let onThemeSceneChange = null;

  function applyTheme(themeName, save = true) {
    const validTheme = THEME_CONFIG[themeName] ? themeName : "milky-way";
    currentTheme = validTheme;
    document.documentElement.dataset.theme = validTheme;

    if (save) {
      try {
        localStorage.setItem("snappy_theme", validTheme);
      } catch {
        // Ignore storage errors in restricted browsing modes
      }
    }

    const cfg = THEME_CONFIG[validTheme];
    if (els.themeCurrentLabel) {
      els.themeCurrentLabel.textContent = cfg.label;
    }

    const grad = document.getElementById("snappy-tile-grad");
    if (grad) {
      const stopEls = grad.querySelectorAll("stop");
      cfg.stops.forEach((color, idx) => {
        if (stopEls[idx]) stopEls[idx].setAttribute("stop-color", color);
      });
    }

    document.querySelectorAll(".theme-option").forEach((opt) => {
      const active = opt.dataset.themeValue === validTheme;
      opt.classList.toggle("active", active);
      opt.setAttribute("aria-checked", active ? "true" : "false");
    });

    if (typeof onThemeSceneChange === "function") {
      onThemeSceneChange(validTheme);
    }
  }

  function setThemeMenuOpen(open) {
    if (!els.themeMenu || !els.themeToggleBtn) return;
    els.themeMenu.hidden = !open;
    els.themeToggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function bindEvents() {
    els.sidebarOpenBtn.addEventListener("click", () => setSidebarOpen(true));
    els.sidebarCloseBtn.addEventListener("click", () => setSidebarOpen(false));
    els.sidebarBackdrop.addEventListener("click", () => setSidebarOpen(false));

    els.brandHomeBtn.addEventListener("click", () => {
      abortActiveStream();
      state.activeChatId = null;
      state.messages = [];
      renderSidebar();
      updateHeaderTitle();
      renderMessages();
      closeMobileSidebarIfNeeded();
      els.messageInput.focus();
    });

    els.newChatBtn.addEventListener("click", () => createNewChat());
    els.mobileNewChatBtn.addEventListener("click", () => createNewChat());

    els.chatSearchInput.addEventListener("input", (event) => {
      state.searchQuery = event.target.value;
      renderSidebar();
    });

    els.messageInput.addEventListener("input", resizeTextarea);
    els.messageInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!els.sendBtn.disabled) {
          sendMessage(els.messageInput.value);
        }
      }
    });

    els.chatForm.addEventListener("submit", (event) => {
      event.preventDefault();
      sendMessage(els.messageInput.value);
    });

    els.stopBtn.addEventListener("click", () => {
      abortActiveStream();
    });

    // Theme switcher dropdown
    if (els.themeToggleBtn && els.themeMenu) {
      els.themeToggleBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        setThemeMenuOpen(els.themeMenu.hidden);
      });

      els.themeMenu.querySelectorAll(".theme-option").forEach((opt) => {
        opt.addEventListener("click", () => {
          applyTheme(opt.dataset.themeValue, true);
          setThemeMenuOpen(false);
        });
      });

      document.addEventListener("click", (event) => {
        if (!els.themeMenu.hidden && els.themeSwitcher && !els.themeSwitcher.contains(event.target)) {
          setThemeMenuOpen(false);
        }
      });

      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !els.themeMenu.hidden) {
          setThemeMenuOpen(false);
        }
      });
    }

    els.chatScrollArea.addEventListener("scroll", updateScrollButtonVisibility);
    els.scrollBottomBtn.addEventListener("click", () => {
      state.autoScroll = true;
      scrollToBottom(true);
    });

    // Event delegation for code block copy buttons
    els.messagesContainer.addEventListener("click", (event) => {
      const copyBtn = event.target.closest(".copy-code-btn");
      if (!copyBtn) return;
      const codeBlock = copyBtn.closest(".code-block");
      const codeEl = codeBlock && codeBlock.querySelector("pre code");
      if (codeEl) {
        copyTextToClipboard(codeEl.textContent || "", copyBtn, "Copy");
      }
    });

    // Image attach & voice input
    if (els.attachBtn && els.imageInput) {
      els.attachBtn.addEventListener("click", () => els.imageInput.click());
      els.imageInput.addEventListener("change", (event) => {
        const file = event.target.files && event.target.files[0];
        handleImageSelected(file);
      });
    }
    if (els.removeImageBtn) {
      els.removeImageBtn.addEventListener("click", clearPendingImage);
    }
    if (els.micBtn) {
      els.micBtn.addEventListener("click", toggleVoiceRecognition);
    }

    // Settings / User Name modal
    if (els.settingsBtn && els.settingsModal) {
      els.settingsBtn.addEventListener("click", openSettingsModal);
      els.cancelSettingsBtn.addEventListener("click", closeSettingsModal);
      els.saveSettingsBtn.addEventListener("click", saveSettings);
      els.settingsModal.addEventListener("click", (event) => {
        if (event.target === els.settingsModal) {
          closeSettingsModal();
        }
      });
      els.userNameInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          saveSettings();
        }
      });
    }

    // Delete confirmation modal
    els.cancelDeleteBtn.addEventListener("click", closeDeleteModal);
    els.confirmDeleteBtn.addEventListener("click", confirmDeleteChat);
    els.deleteModal.addEventListener("click", (event) => {
      if (event.target === els.deleteModal) {
        closeDeleteModal();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        if (!els.deleteModal.hidden) closeDeleteModal();
        if (els.settingsModal && !els.settingsModal.hidden) closeSettingsModal();
      }
    });

    window.addEventListener("resize", () => {
      if (!isMobileViewport()) {
        document.body.classList.remove("sidebar-open-mobile");
        els.sidebarBackdrop.hidden = true;
      }
    });
  }

  function initBackgroundScene() {
    const canvas = document.getElementById("bg-particles");
    if (!canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const prefersReducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let stars = [];
    let twinkleStars = [];
    let embers = [];
    let raindrops = [];
    let lightningBolts = [];
    let nextLightningAt = 0;
    let stormFlashAlpha = 0;
    let nebulaCanvas = null;
    let rafId = null;
    let startTime = performance.now();
    let targetMouseX = 0;
    let targetMouseY = 0;
    let currentMouseX = 0;
    let currentMouseY = 0;

    // Gaussian-like random helper for natural Milky Way band concentration
    function randNormal() {
      return (Math.random() + Math.random() + Math.random() - 1.5) * 0.66;
    }

    function buildNebulaLayer() {
      nebulaCanvas = document.createElement("canvas");
      nebulaCanvas.width = Math.max(1, Math.floor(width));
      nebulaCanvas.height = Math.max(1, Math.floor(height));
      const nctx = nebulaCanvas.getContext("2d");
      if (!nctx) return;

      nctx.save();
      // Rotate diagonally across the viewport (bottom-left to top-right)
      nctx.translate(width * 0.5, height * 0.5);
      nctx.rotate(-Math.PI / 5.2);

      const bandLength = Math.hypot(width, height) * 1.25;
      const bandThickness = Math.max(width, height) * 0.34;

      // Base soft galactic band glow
      const bandGrad = nctx.createLinearGradient(0, -bandThickness, 0, bandThickness);
      bandGrad.addColorStop(0, "rgba(15, 23, 42, 0)");
      bandGrad.addColorStop(0.28, "rgba(59, 130, 246, 0.11)");
      bandGrad.addColorStop(0.45, "rgba(139, 92, 246, 0.2)");
      bandGrad.addColorStop(0.55, "rgba(236, 72, 153, 0.14)");
      bandGrad.addColorStop(0.72, "rgba(56, 189, 248, 0.09)");
      bandGrad.addColorStop(1, "rgba(15, 23, 42, 0)");

      nctx.fillStyle = bandGrad;
      nctx.fillRect(-bandLength * 0.5, -bandThickness, bandLength, bandThickness * 2);

      // Soft overlapping violet, blue, and pink nebula clouds
      const cloudDefs = [
        { x: -0.32, y: -0.04, r: 0.32, color: "rgba(139, 92, 246, 0.24)" },
        { x: -0.14, y: 0.05, r: 0.28, color: "rgba(59, 130, 246, 0.22)" },
        { x: 0.02, y: -0.02, r: 0.34, color: "rgba(236, 72, 153, 0.18)" },
        { x: 0.18, y: 0.04, r: 0.3, color: "rgba(99, 102, 241, 0.22)" },
        { x: 0.34, y: -0.03, r: 0.27, color: "rgba(34, 211, 238, 0.16)" },
        { x: -0.04, y: 0.08, r: 0.22, color: "rgba(168, 85, 247, 0.18)" },
      ];

      for (const cloud of cloudDefs) {
        const cx = cloud.x * bandLength;
        const cy = cloud.y * bandThickness * 2;
        const radius = cloud.r * Math.max(width, height);
        const radGrad = nctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        radGrad.addColorStop(0, cloud.color);
        radGrad.addColorStop(0.5, cloud.color.replace(/[\d.]+\)$/, "0.07)"));
        radGrad.addColorStop(1, "rgba(0, 0, 0, 0)");
        nctx.fillStyle = radGrad;
        nctx.beginPath();
        nctx.arc(cx, cy, radius, 0, Math.PI * 2);
        nctx.fill();
      }

      // Subtle dark cosmic dust lane along the core of the band
      const dustGrad = nctx.createLinearGradient(0, -bandThickness * 0.24, 0, bandThickness * 0.24);
      dustGrad.addColorStop(0, "rgba(2, 4, 12, 0)");
      dustGrad.addColorStop(0.5, "rgba(2, 4, 12, 0.28)");
      dustGrad.addColorStop(1, "rgba(2, 4, 12, 0)");
      nctx.fillStyle = dustGrad;
      nctx.fillRect(-bandLength * 0.5, -bandThickness * 0.24, bandLength, bandThickness * 0.48);

      nctx.restore();
    }

    function buildStars() {
      const isMobile = window.innerWidth <= 768;
      const totalStars = isMobile ? 650 : 1850;
      const totalTwinkle = isMobile ? 26 : 64;
      const angle = -Math.PI / 5.2;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const diag = Math.hypot(width, height);

      const starTints = [
        "248, 250, 252",
        "224, 242, 254",
        "221, 214, 254",
        "251, 207, 232",
        "254, 243, 199",
      ];

      stars = Array.from({ length: totalStars }, (_, idx) => {
        const inBand = idx < totalStars * 0.62;
        let sx;
        let sy;

        if (inBand) {
          const along = (Math.random() - 0.5) * diag * 1.25;
          const across = randNormal() * Math.min(width, height) * 0.24;
          sx = width * 0.5 + along * cosA - across * sinA;
          sy = height * 0.5 + along * sinA + across * cosA;
        } else {
          sx = Math.random() * (width + 60) - 30;
          sy = Math.random() * (height + 60) - 30;
        }

        const depth = 0.18 + Math.random() * 0.82;
        return {
          x: sx,
          y: sy,
          z: depth,
          radius: inBand ? 0.45 + Math.random() * 1.05 : 0.4 + Math.random() * 0.9,
          alpha: (inBand ? 0.35 + Math.random() * 0.58 : 0.2 + Math.random() * 0.52) * (0.55 + depth * 0.45),
          vx: (0.015 + Math.random() * 0.03) * depth,
          vy: (-0.008 - Math.random() * 0.018) * depth,
          rgb: starTints[idx % starTints.length],
        };
      });

      twinkleStars = Array.from({ length: totalTwinkle }, (_, idx) => {
        const along = (Math.random() - 0.5) * diag * 1.15;
        const across = randNormal() * Math.min(width, height) * 0.34;
        return {
          x: width * 0.5 + along * cosA - across * sinA,
          y: height * 0.5 + along * sinA + across * cosA,
          z: 0.45 + Math.random() * 0.7,
          radius: 1.35 + Math.random() * 1.35,
          phase: Math.random() * Math.PI * 2,
          speed: 0.9 + Math.random() * 1.6,
          spike: idx % 3 === 0,
          rgb: starTints[idx % starTints.length],
        };
      });
    }

    function buildArcEmbers() {
      const count = window.innerWidth <= 768 ? 45 : 95;
      const arcColors = ["251, 191, 36", "239, 68, 68", "245, 158, 11", "125, 211, 252"];
      embers = Array.from({ length: count }, (_, idx) => ({
        x: Math.random() * width,
        y: Math.random() * height,
        z: 0.25 + Math.random() * 0.85,
        r: 1.0 + Math.random() * 2.0,
        vx: (Math.random() - 0.5) * 0.14,
        vy: -0.12 - Math.random() * 0.25,
        alpha: 0.25 + Math.random() * 0.5,
        rgb: arcColors[idx % arcColors.length],
      }));
    }

    function buildThunderStorm() {
      const count = window.innerWidth <= 768 ? 55 : 120;
      raindrops = Array.from({ length: count }, () => ({
        x: Math.random() * (width + 120),
        y: Math.random() * height,
        len: 12 + Math.random() * 22,
        speed: 4.5 + Math.random() * 4.5,
        alpha: 0.08 + Math.random() * 0.14,
        z: 0.4 + Math.random() * 0.6,
      }));
      lightningBolts = [];
      nextLightningAt = performance.now() + 900;
    }

    function spawnEdgeLightning(now) {
      // Keep lightning along screen edges so center chat remains crisp & readable
      const isLeft = Math.random() < 0.5;
      const edgeBand = Math.max(80, width * 0.16);
      const startX = isLeft
        ? 18 + Math.random() * edgeBand
        : width - 18 - Math.random() * edgeBand;
      const startY = 0;
      const endY = height * (0.45 + Math.random() * 0.42);
      const segments = [];
      let cx = startX;
      let cy = startY;
      const steps = 9 + Math.floor(Math.random() * 6);
      const stepY = (endY - startY) / steps;

      for (let i = 0; i < steps; i += 1) {
        const nx = cx + (Math.random() - 0.5) * 44;
        const ny = cy + stepY;
        segments.push([cx, cy, nx, ny, 2.0]);
        // Optional small fork branch
        if (i > 1 && i < steps - 2 && Math.random() < 0.35) {
          const bx = nx + (isLeft ? 1 : -1) * (18 + Math.random() * 34);
          const by = ny + stepY * (0.9 + Math.random() * 0.7);
          segments.push([nx, ny, bx, by, 1.0]);
        }
        cx = nx;
        cy = ny;
      }

      lightningBolts.push({ segments, life: 1.0 });
      stormFlashAlpha = 0.12;
      nextLightningAt = now + 2600 + Math.random() * 4200;
    }

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      buildNebulaLayer();
      buildStars();
      buildArcEmbers();
      buildThunderStorm();
      if (prefersReducedMotion) {
        drawFrame(false, performance.now());
      }
    }

    function drawFrame(advance, now) {
      const elapsed = (now - startTime) * 0.001;
      ctx.clearRect(0, 0, width, height);

      currentMouseX += (targetMouseX - currentMouseX) * 0.035;
      currentMouseY += (targetMouseY - currentMouseY) * 0.035;

      document.documentElement.style.setProperty(
        "--parallax-x",
        `${(currentMouseX * 16).toFixed(2)}px`
      );
      document.documentElement.style.setProperty(
        "--parallax-y",
        `${(currentMouseY * 12).toFixed(2)}px`
      );

      if (currentTheme === "arc-reactor") {
        // Subtle radial HUD grid in deep red-gold space
        const cx = width * 0.5 + currentMouseX * 14;
        const cy = height * 0.5 + currentMouseY * 10;
        const maxR = Math.min(width, height) * 0.44;
        ctx.save();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.06)";
        ctx.lineWidth = 1;
        for (let r = maxR * 0.45; r <= maxR; r += maxR * 0.25) {
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();

        for (let i = 0; i < embers.length; i += 1) {
          const e = embers[i];
          if (advance) {
            e.x += e.vx;
            e.y += e.vy * e.z;
            if (e.y < -12) {
              e.y = height + 12;
              e.x = Math.random() * width;
            }
          }
          const px = e.x + currentMouseX * 22 * e.z;
          const py = e.y + currentMouseY * 16 * e.z;
          ctx.beginPath();
          ctx.arc(px, py, e.r * e.z, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${e.rgb}, ${(e.alpha * e.z).toFixed(2)})`;
          ctx.fill();
        }
        return;
      }

      if (currentTheme === "thunder") {
        // Ambient storm rain
        ctx.save();
        ctx.lineWidth = 1;
        for (let i = 0; i < raindrops.length; i += 1) {
          const drop = raindrops[i];
          if (advance) {
            drop.x -= drop.speed * 0.28;
            drop.y += drop.speed;
            if (drop.y > height + 24 || drop.x < -24) {
              drop.y = -24;
              drop.x = Math.random() * (width + 120);
            }
          }
          const px = drop.x + currentMouseX * 14 * drop.z;
          const py = drop.y + currentMouseY * 10 * drop.z;
          ctx.strokeStyle = `rgba(186, 230, 253, ${drop.alpha.toFixed(2)})`;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px - drop.len * 0.28, py + drop.len);
          ctx.stroke();
        }
        ctx.restore();

        // Occasional edge lightning flashes
        if (advance && now >= nextLightningAt) {
          spawnEdgeLightning(now);
        }

        if (stormFlashAlpha > 0.005) {
          ctx.fillStyle = `rgba(125, 211, 252, ${stormFlashAlpha.toFixed(3)})`;
          ctx.fillRect(0, 0, width, height);
          if (advance) stormFlashAlpha *= 0.86;
        }

        for (let i = lightningBolts.length - 1; i >= 0; i -= 1) {
          const bolt = lightningBolts[i];
          ctx.save();
          ctx.shadowBlur = 16;
          ctx.shadowColor = "rgba(56, 189, 248, 0.9)";
          for (const [x1, y1, x2, y2, lw] of bolt.segments) {
            ctx.strokeStyle = `rgba(224, 242, 254, ${(bolt.life * 0.85).toFixed(2)})`;
            ctx.lineWidth = lw;
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();
          }
          ctx.restore();
          if (advance) {
            bolt.life -= 0.07;
            if (bolt.life <= 0) lightningBolts.splice(i, 1);
          }
        }
        return;
      }

      // 1. Draw gently pulsing diagonal Milky Way nebula clouds
      if (nebulaCanvas) {
        const pulseAlpha = 0.82 + Math.sin(elapsed * 0.45) * 0.14;
        const pulseScale = 1 + Math.sin(elapsed * 0.3) * 0.018;
        ctx.save();
        ctx.globalAlpha = pulseAlpha;
        ctx.translate(
          width * 0.5 + currentMouseX * 10,
          height * 0.5 + currentMouseY * 8
        );
        ctx.scale(pulseScale, pulseScale);
        ctx.drawImage(nebulaCanvas, -width * 0.5, -height * 0.5, width, height);
        ctx.restore();
      }

      // 2. Draw thousands of drifting stars with subtle 3D depth parallax
      for (let i = 0; i < stars.length; i += 1) {
        const s = stars[i];
        if (advance) {
          s.x += s.vx;
          s.y += s.vy;
          if (s.x > width + 30) s.x = -30;
          if (s.y < -30) s.y = height + 30;
        }

        const px = s.x + currentMouseX * 24 * s.z;
        const py = s.y + currentMouseY * 18 * s.z;
        if (px < -4 || px > width + 4 || py < -4 || py > height + 4) continue;

        ctx.fillStyle = `rgba(${s.rgb}, ${s.alpha.toFixed(2)})`;
        ctx.fillRect(px, py, s.radius * 1.45, s.radius * 1.45);
      }

      // 3. Draw brighter twinkling stars
      for (let i = 0; i < twinkleStars.length; i += 1) {
        const ts = twinkleStars[i];
        if (advance) {
          ts.x += 0.025 * ts.z;
          ts.y -= 0.014 * ts.z;
          if (ts.x > width + 30) ts.x = -30;
          if (ts.y < -30) ts.y = height + 30;
        }

        const px = ts.x + currentMouseX * 32 * ts.z;
        const py = ts.y + currentMouseY * 24 * ts.z;
        const twinkle = 0.48 + 0.52 * Math.sin(elapsed * ts.speed + ts.phase);
        const r = ts.radius * (0.85 + twinkle * 0.35);

        // Soft star halo
        ctx.beginPath();
        ctx.arc(px, py, r * 3.2, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${ts.rgb}, ${(twinkle * 0.16).toFixed(2)})`;
        ctx.fill();

        // Core point
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${ts.rgb}, ${(0.45 + twinkle * 0.55).toFixed(2)})`;
        ctx.fill();

        // Subtle 4-point diffraction sparkle on select bright stars
        if (ts.spike && twinkle > 0.65) {
          const spikeLen = r * 4.2 * twinkle;
          ctx.strokeStyle = `rgba(${ts.rgb}, ${(twinkle * 0.42).toFixed(2)})`;
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(px - spikeLen, py);
          ctx.lineTo(px + spikeLen, py);
          ctx.moveTo(px, py - spikeLen);
          ctx.lineTo(px, py + spikeLen);
          ctx.stroke();
        }
      }
    }

    function loop(now) {
      if (document.hidden || prefersReducedMotion) {
        rafId = null;
        return;
      }
      drawFrame(true, now);
      rafId = window.requestAnimationFrame(loop);
    }

    function startLoop() {
      if (!prefersReducedMotion && rafId === null && !document.hidden) {
        rafId = window.requestAnimationFrame(loop);
      }
    }

    window.addEventListener("pointermove", (event) => {
      if (prefersReducedMotion || window.innerWidth <= 768) return;
      targetMouseX = (event.clientX / Math.max(width, 1) - 0.5) * 2;
      targetMouseY = (event.clientY / Math.max(height, 1) - 0.5) * 2;
    });

    document.addEventListener("visibilitychange", () => {
      if (document.hidden && rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      } else {
        startLoop();
      }
    });

    window.addEventListener("resize", resize);
    onThemeSceneChange = () => {
      if (prefersReducedMotion) {
        drawFrame(false, performance.now());
      }
    };
    resize();
    startLoop();
  }

  async function init() {
    loadUserName();
    applyTheme(currentTheme, false);
    initBackgroundScene();
    updateApiStatusUI();
    bindEvents();
    resizeTextarea();
    await Promise.all([loadChats(), checkHealth()]);
    els.messageInput.focus();
  }

  init();
})();
