'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const el = {
    scroll: $('chat-scroll'), messages: $('messages'), welcome: $('welcome'),
    input: $('message-input'), composer: $('composer'), send: $('send-button'), stop: $('stop-button'),
    model: $('model-button'), status: $('connection-status'), thinking: $('thinking'),
    thinkingText: $('thinking-text'), bottom: $('scroll-bottom'), history: $('history-dialog'),
    sessions: $('session-list'), emptyHistory: $('empty-history'), settings: $('settings-dialog'),
    settingsForm: $('settings-form'), baseUrl: $('base-url-input'), modelInput: $('model-input'),
    apiKey: $('api-key-input'), keyStatus: $('key-status'), setupNote: $('setup-note'),
    settingsError: $('settings-error'), save: $('save-settings-button'), loadModels: $('load-models-button'),
    modelList: $('model-list'), keyToggle: $('toggle-key-button'), approval: $('approval-panel'),
    approvalTitle: $('approval-description'), approvalCount: $('approval-count'),
    approvalCommand: $('approval-command'), approvalCwd: $('approval-cwd'),
    allow: $('allow-button'), deny: $('deny-button'), toast: $('toast')
  };
  const state = {
    data: { status: { state: 'starting', message: '正在连接' }, configured: false, settings: {}, sessions: [], pendingApprovals: [] },
    sessionId: null, messages: [], connected: false, sending: false, stopping: false,
    switching: false, saving: false, approvalBusy: false, started: false, setupShown: false,
    messageNodes: new Map(), sessionSignature: '', approvalSignature: '', toastTimer: null,
    eventSource: null, refreshPromise: null
  };

  function text(value) { return value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2); }
  function friendlyError(error) { return error?.message ? String(error.message).slice(0, 1200) : '操作未完成，请重试。'; }
  function notify(message) {
    el.toast.textContent = text(message);
    el.toast.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { el.toast.hidden = true; }, 4200);
  }

  async function api(path, options = {}) {
    const headers = { Accept: 'application/json', ...options.headers };
    if (options.method && options.method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      headers['X-Phone-Agent'] = '1';
    }
    const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
    let data;
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok) {
      const reason = typeof data.error === 'string' ? data.error : data.error?.message || data.message;
      throw new Error(reason || `请求未完成（${response.status}）`);
    }
    return data;
  }
  const post = (path, body = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });
  const sessionPath = id => `/api/sessions/${encodeURIComponent(id)}`;

  function busy() {
    return state.sending || ['running', 'busy', 'thinking', 'working', 'generating', 'stopping'].includes(state.data.status?.state);
  }
  function nearBottom() { return el.scroll.scrollHeight - el.scroll.scrollTop - el.scroll.clientHeight < 100; }
  function scrollToBottom(force = false) {
    if (force || nearBottom()) requestAnimationFrame(() => { el.scroll.scrollTop = el.scroll.scrollHeight; updateScrollButton(); });
  }
  function updateScrollButton() { el.bottom.hidden = nearBottom() || !state.messages.length; }
  function resizeInput() { el.input.style.height = 'auto'; el.input.style.height = `${Math.min(el.input.scrollHeight, 150)}px`; }

  function renderHeader() {
    const name = document.createElement('span');
    name.className = 'model-name';
    name.textContent = state.data.settings?.model || '选择模型';
    const arrow = document.createElement('span'); arrow.textContent = '⌄'; arrow.setAttribute('aria-hidden', 'true');
    el.model.replaceChildren(name, arrow);
    el.model.title = state.data.settings?.model || '连接与模型';
    const current = state.data.status || {};
    const labels = { idle: '已就绪', ready: '已就绪', starting: '正在启动', connecting: '正在连接', running: '正在处理', busy: '正在处理', thinking: '正在思考', working: '正在处理', stopping: '正在停止', error: '需要处理', stopped: '服务已停止' };
    const label = !state.connected ? '正在重连' : !state.data.configured ? '等待连接' : labels[current.state] || '已连接';
    el.status.querySelector('span').textContent = label;
    el.status.dataset.state = current.state === 'error' ? 'error' : !state.connected || ['starting', 'connecting'].includes(current.state) ? 'connecting' : 'ready';
    el.status.title = text(current.message);
    el.send.hidden = busy();
    el.stop.hidden = !busy();
    el.send.disabled = !el.input.value.trim() || state.switching || state.saving || !state.connected;
    el.stop.disabled = state.stopping || !state.sessionId;
    const awaitingApproval = (state.data.pendingApprovals || []).length > 0;
    const lastMessage = state.messages[state.messages.length - 1];
    el.thinking.hidden = !busy() || awaitingApproval || (lastMessage?.role === 'assistant' && lastMessage.text);
    el.thinkingText.textContent = state.stopping ? '正在停止' : 'Codex 正在处理';
  }

  function inlineText(target, value) {
    const pattern = /(\*\*([^*\n]+)\*\*|`([^`\n]+)`)/g;
    let index = 0, match;
    while ((match = pattern.exec(value))) {
      target.append(document.createTextNode(value.slice(index, match.index)));
      const node = document.createElement(match[2] ? 'strong' : 'code');
      node.textContent = match[2] || match[3]; target.append(node);
      index = match.index + match[0].length;
    }
    target.append(document.createTextNode(value.slice(index)));
  }
  function prose(fragment, value) {
    for (const block of value.split(/\n{2,}/)) {
      if (!block) continue;
      const p = document.createElement('p'); inlineText(p, block); fragment.append(p);
    }
  }
  async function copy(value) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(value); notify('已复制');
    } catch { notify('暂时无法自动复制，可以长按文字进行复制。'); }
  }
  function renderRichText(target, value) {
    const fragment = document.createDocumentFragment();
    const pattern = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g;
    let index = 0, match;
    while ((match = pattern.exec(value))) {
      prose(fragment, value.slice(index, match.index));
      const block = document.createElement('div'); block.className = 'code-block';
      const heading = document.createElement('div'); heading.className = 'code-heading';
      const language = document.createElement('span'); language.textContent = match[1].trim() || '代码';
      const button = document.createElement('button'); button.type = 'button'; button.textContent = '复制';
      const codeText = match[2]; button.addEventListener('click', () => copy(codeText));
      heading.append(language, button);
      const pre = document.createElement('pre'); const code = document.createElement('code'); code.textContent = codeText;
      pre.append(code); block.append(heading, pre); fragment.append(block);
      index = match.index + match[0].length;
    }
    prose(fragment, value.slice(index)); target.replaceChildren(fragment);
  }

  function makeMessage(message, key) {
    const article = document.createElement('article'); article.dataset.messageId = key;
    const role = ['user', 'assistant', 'tool'].includes(message.role) ? message.role : 'assistant';
    article.className = `message message-${role}`;
    const record = { article, role, value: null, status: null };
    if (role === 'tool') {
      const details = document.createElement('details'); details.className = 'tool-card';
      record.summary = document.createElement('summary'); record.body = document.createElement('pre');
      details.append(record.summary, record.body); article.append(details);
    } else {
      if (role === 'assistant') {
        const header = document.createElement('div'); header.className = 'message-header';
        const mark = document.createElement('span'); mark.className = 'assistant-mark'; mark.textContent = '✳'; mark.setAttribute('aria-hidden', 'true');
        header.append(mark, document.createTextNode('Codex')); article.append(header);
      }
      record.body = document.createElement('div'); record.body.className = 'message-text'; article.append(record.body);
      if (role === 'assistant') {
        record.footer = document.createElement('div'); record.footer.className = 'message-footer';
        const button = document.createElement('button'); button.type = 'button'; button.className = 'message-copy'; button.textContent = '复制';
        button.addEventListener('click', () => copy(record.value || ''));
        record.note = document.createElement('span'); record.footer.append(button, record.note); article.append(record.footer);
      }
    }
    return record;
  }
  function renderMessages(forceBottom = false) {
    const shouldScroll = forceBottom || nearBottom();
    const alive = new Set();
    const ordered = [];
    state.messages.forEach((message, index) => {
      const key = String(message.id || `${message.role}-${index}`); alive.add(key);
      let record = state.messageNodes.get(key);
      if (!record || record.role !== message.role) {
        record?.article.remove(); record = makeMessage(message, key); state.messageNodes.set(key, record);
      }
      const value = text(message.text);
      if (record.value !== value) {
        record.value = value;
        if (record.role === 'user' || record.role === 'tool') record.body.textContent = value;
        else renderRichText(record.body, value);
      }
      if (record.role === 'tool') {
        const firstLine = value.split('\n').find(Boolean) || '工具操作';
        const title = text(message.title || firstLine).slice(0, 100);
        record.summary.textContent = `${message.status === 'failed' || message.status === 'error' ? '操作未完成' : message.status === 'running' ? '正在执行' : '工具记录'} · ${title}`;
      }
      if (record.footer) {
        const failed = ['error', 'failed'].includes(message.status);
        record.note.textContent = failed ? '本次回复未完成' : message.status === 'interrupted' ? '已停止' : '';
        record.note.className = failed ? 'message-failed' : '';
        record.footer.hidden = ['running', 'streaming', 'in_progress'].includes(message.status);
        record.body.classList.toggle('busy-cursor', ['running', 'streaming', 'in_progress'].includes(message.status));
      }
      ordered.push(record.article);
    });
    for (const [key, record] of state.messageNodes) {
      if (!alive.has(key)) { record.article.remove(); state.messageNodes.delete(key); }
    }
    let cursor = el.messages.firstChild;
    for (const article of ordered) {
      if (article === cursor) cursor = cursor.nextSibling;
      else el.messages.insertBefore(article, cursor);
    }
    el.welcome.hidden = state.messages.length > 0;
    renderHeader();
    if (shouldScroll) scrollToBottom(true); else updateScrollButton();
  }

  function dateLabel(value) {
    if (!value) return '';
    const date = new Date(value); if (!Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
  }
  function renderSessions() {
    const sessions = Array.isArray(state.data.sessions) ? state.data.sessions : [];
    const signature = JSON.stringify([state.sessionId, sessions]);
    if (signature === state.sessionSignature) return;
    state.sessionSignature = signature;
    const fragment = document.createDocumentFragment();
    for (const session of sessions) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = `session-button${session.id === state.sessionId ? ' active' : ''}`;
      button.setAttribute('aria-current', session.id === state.sessionId ? 'true' : 'false');
      const title = document.createElement('span'); title.className = 'session-title'; title.textContent = session.title || '新会话';
      const date = document.createElement('span'); date.className = 'session-date'; date.textContent = dateLabel(session.updatedAt);
      button.append(title, date); button.addEventListener('click', () => openSession(session.id)); fragment.append(button);
    }
    el.sessions.replaceChildren(fragment); el.emptyHistory.hidden = sessions.length > 0;
  }

  function renderApproval() {
    const approvals = state.data.pendingApprovals || [];
    const approval = approvals[0];
    el.approval.hidden = !approval;
    if (!approval) { state.approvalSignature = ''; return; }
    const signature = JSON.stringify(approval);
    if (signature !== state.approvalSignature) {
      state.approvalSignature = signature;
      el.approvalTitle.textContent = approval.title || (approval.kind === 'command' ? '允许运行这条命令？' : '允许执行这项操作？');
      el.approvalCommand.textContent = text(approval.command || approval.details || '');
      el.approvalCommand.hidden = !el.approvalCommand.textContent;
      el.approvalCwd.textContent = approval.cwd ? `工作目录：${approval.cwd}` : '';
      el.approvalCwd.hidden = !approval.cwd;
    }
    el.approvalCount.textContent = approvals.length > 1 ? `另有 ${approvals.length - 1} 项` : '';
    el.allow.disabled = state.approvalBusy; el.deny.disabled = state.approvalBusy;
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    state.data = { ...state.data, ...next, settings: { ...state.data.settings, ...next.settings } };
    const session = next.session;
    if (session && (!state.sessionId || session.id === state.sessionId)) {
      state.sessionId = session.id;
      if (Array.isArray(session.messages)) state.messages = session.messages;
    }
    if (!busy()) state.stopping = false;
    renderMessages(); renderSessions(); renderApproval();
    if (!state.setupShown && state.started && !state.data.configured) {
      state.setupShown = true; openSettings();
    }
  }
  async function refresh() {
    if (state.refreshPromise) return state.refreshPromise;
    state.refreshPromise = api('/api/state').then(next => {
      state.connected = true; state.started = true; applyState(next); return next;
    }).finally(() => { state.refreshPromise = null; });
    return state.refreshPromise;
  }
  function adoptSession(session, forceBottom = true) {
    if (!session?.id) throw new Error('暂时无法打开会话，请重试。');
    state.sessionId = session.id; state.messages = Array.isArray(session.messages) ? session.messages : [];
    renderMessages(forceBottom); renderSessions();
  }
  async function newSession() {
    if (state.switching || state.sending) return;
    state.switching = true; renderHeader();
    try {
      const result = await post('/api/sessions'); adoptSession(result.session);
      el.history.close(); el.input.value = ''; resizeInput();
      if (state.data.configured) el.input.focus(); else openSettings();
      await refresh();
    } catch (error) { notify(friendlyError(error)); }
    finally { state.switching = false; renderHeader(); }
  }
  async function openSession(id) {
    if (state.switching || id === state.sessionId) { el.history.close(); return; }
    state.switching = true; renderHeader();
    try { const result = await api(sessionPath(id)); adoptSession(result.session); el.history.close(); }
    catch (error) { notify(friendlyError(error)); }
    finally { state.switching = false; renderHeader(); }
  }

  async function send(event) {
    event?.preventDefault();
    const value = el.input.value.trim();
    if (!value || busy() || state.switching) return;
    if (!state.data.configured) { openSettings(); return; }
    state.sending = true; renderHeader();
    try {
      if (!state.sessionId) { const result = await post('/api/sessions'); adoptSession(result.session); }
      await post(`${sessionPath(state.sessionId)}/messages`, { text: value });
      el.input.value = ''; resizeInput(); await refresh(); scrollToBottom(true);
    } catch (error) { notify(friendlyError(error)); }
    finally { state.sending = false; renderHeader(); }
  }
  async function stop() {
    if (!state.sessionId || state.stopping) return;
    state.stopping = true; renderHeader();
    try { await post(`${sessionPath(state.sessionId)}/stop`); await refresh(); }
    catch (error) { state.stopping = false; notify(friendlyError(error)); renderHeader(); }
  }
  async function approve(approved) {
    const item = state.data.pendingApprovals?.[0];
    if (!item || state.approvalBusy) return;
    state.approvalBusy = true; renderApproval();
    try {
      await post(`/api/approvals/${encodeURIComponent(item.id)}`, { approved });
      state.data.pendingApprovals = state.data.pendingApprovals.filter(approval => approval.id !== item.id);
      await refresh();
    } catch (error) { notify(friendlyError(error)); }
    finally { state.approvalBusy = false; renderApproval(); renderHeader(); }
  }

  function openSettings() {
    if (el.settings.open) return;
    el.baseUrl.value = state.data.settings?.baseUrl || 'https://api.zheguang.xyz/v1';
    el.modelInput.value = state.data.settings?.model || 'gpt-6.1-sol';
    el.apiKey.value = ''; el.apiKey.type = 'password'; el.keyToggle.textContent = '显示';
    el.keyToggle.setAttribute('aria-label', '显示密钥');
    el.apiKey.placeholder = state.data.configured ? '留空以继续使用当前密钥' : '仅在这台手机上输入';
    el.keyStatus.textContent = state.data.configured ? '本次运行已配置' : '';
    el.setupNote.hidden = !!state.data.configured;
    el.settingsError.hidden = true;
    el.settings.showModal();
    requestAnimationFrame(() => (state.data.configured ? el.modelInput : el.apiKey).focus({ preventScroll: true }));
  }
  async function saveSettings(closeAfter = true) {
    if (state.saving) return false;
    if (!el.settingsForm.reportValidity()) return false;
    const body = { baseUrl: el.baseUrl.value.trim(), model: el.modelInput.value.trim() };
    if (el.apiKey.value.trim()) body.apiKey = el.apiKey.value.trim();
    if (!state.data.configured && !body.apiKey) {
      el.settingsError.textContent = '请在本机输入 API Key。'; el.settingsError.hidden = false; el.apiKey.focus(); return false;
    }
    state.saving = true; el.save.disabled = true; el.loadModels.disabled = true; el.save.textContent = '正在保存…';
    el.settingsError.hidden = true;
    try {
      await post('/api/settings', body);
      delete body.apiKey; el.apiKey.value = '';
      await refresh();
      el.keyStatus.textContent = '本次运行已配置'; el.apiKey.placeholder = '留空以继续使用当前密钥'; el.setupNote.hidden = true;
      if (closeAfter) { el.settings.close(); notify('连接设置已保存'); }
      return true;
    } catch (error) {
      el.settingsError.textContent = friendlyError(error); el.settingsError.hidden = false; return false;
    } finally {
      delete body.apiKey; state.saving = false; el.save.disabled = false; el.loadModels.disabled = false;
      el.save.textContent = '保存并开始'; renderHeader();
    }
  }
  async function loadModels() {
    if (state.saving) return;
    const settingsChanged = el.apiKey.value.trim() || el.baseUrl.value.trim() !== state.data.settings?.baseUrl;
    if ((settingsChanged || !state.data.configured) && !await saveSettings(false)) return;
    el.loadModels.disabled = true; el.loadModels.textContent = '读取中…'; el.settingsError.hidden = true;
    try {
      const result = await api('/api/models');
      const models = Array.isArray(result.models) ? result.models : [];
      const fragment = document.createDocumentFragment();
      for (const model of models) {
        const id = typeof model === 'string' ? model : model.id;
        if (!id) continue;
        const option = document.createElement('option'); option.value = id; fragment.append(option);
      }
      el.modelList.replaceChildren(fragment);
      if (models.length) { notify(`已读取 ${models.length} 个模型，点模型输入框选择`); el.modelInput.focus(); }
      else { el.settingsError.textContent = '中转站未返回模型列表，可直接填写完整模型名。'; el.settingsError.hidden = false; }
    } catch (error) { el.settingsError.textContent = friendlyError(error); el.settingsError.hidden = false; }
    finally { el.loadModels.disabled = false; el.loadModels.textContent = '读取列表'; }
  }

  function handleEvent(event) {
    let item;
    try { item = JSON.parse(event.data); } catch { return; }
    if (item.type === 'state') { applyState(item.state); return; }
    if (item.type === 'status') {
      state.data.status = item.status || {}; if (!busy()) state.stopping = false; renderHeader(); return;
    }
    if (item.type === 'error') { notify(item.message || '处理遇到问题，请重试。'); refresh().catch(() => {}); return; }
    if (item.type === 'approval') {
      if (item.approval && !(state.data.pendingApprovals || []).some(approval => approval.id === item.approval.id)) {
        state.data.pendingApprovals = [...(state.data.pendingApprovals || []), item.approval];
      }
      renderApproval(); renderHeader(); return;
    }
    if (item.sessionId !== state.sessionId) return;
    if (item.type === 'message' && item.message) {
      const index = state.messages.findIndex(message => message.id === item.message.id);
      if (index >= 0) state.messages[index] = { ...state.messages[index], ...item.message };
      else state.messages.push(item.message);
      renderMessages();
    } else if (item.type === 'delta') {
      let message = state.messages.find(message => message.id === item.messageId);
      if (!message) { message = { id: item.messageId, role: 'assistant', text: '', status: 'streaming' }; state.messages.push(message); }
      message.text = text(message.text) + text(item.text); renderMessages();
    }
  }
  function connectEvents() {
    state.eventSource?.close();
    const source = new EventSource('/api/events'); state.eventSource = source;
    source.onmessage = handleEvent;
    source.onopen = () => { state.connected = true; renderHeader(); refresh().catch(error => notify(friendlyError(error))); };
    source.onerror = () => { state.connected = false; renderHeader(); };
  }

  el.composer.addEventListener('submit', send);
  el.input.addEventListener('input', () => { resizeInput(); renderHeader(); });
  el.input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
    if (event.metaKey || event.ctrlKey || (!coarsePointer && !event.shiftKey)) { event.preventDefault(); send(); }
  });
  el.stop.addEventListener('click', stop);
  el.bottom.addEventListener('click', () => scrollToBottom(true));
  el.scroll.addEventListener('scroll', updateScrollButton, { passive: true });
  $('history-button').addEventListener('click', () => { renderSessions(); el.history.showModal(); });
  $('settings-button').addEventListener('click', openSettings); el.model.addEventListener('click', openSettings);
  $('new-button').addEventListener('click', newSession); $('drawer-new-button').addEventListener('click', newSession);
  el.settingsForm.addEventListener('submit', event => { event.preventDefault(); saveSettings(true); });
  el.loadModels.addEventListener('click', loadModels);
  el.allow.addEventListener('click', () => approve(true)); el.deny.addEventListener('click', () => approve(false));
  el.keyToggle.addEventListener('click', () => {
    const reveal = el.apiKey.type === 'password'; el.apiKey.type = reveal ? 'text' : 'password';
    el.keyToggle.textContent = reveal ? '隐藏' : '显示'; el.keyToggle.setAttribute('aria-label', reveal ? '隐藏密钥' : '显示密钥');
  });
  el.settings.addEventListener('close', () => { el.apiKey.value = ''; el.apiKey.type = 'password'; });
  document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => $(button.dataset.close).close()));
  document.querySelectorAll('[data-prompt]').forEach(button => button.addEventListener('click', () => {
    el.input.value = button.dataset.prompt; resizeInput(); renderHeader(); el.input.focus();
  }));
  for (const dialog of [el.history, el.settings]) dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  function resizeViewport() {
    if (window.visualViewport) document.documentElement.style.setProperty('--app-height', `${Math.round(window.visualViewport.height)}px`);
    resizeInput(); updateScrollButton();
  }
  window.visualViewport?.addEventListener('resize', resizeViewport, { passive: true });
  window.addEventListener('resize', resizeViewport, { passive: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh().catch(() => {}); });
  window.addEventListener('pagehide', () => { el.apiKey.value = ''; });
  resizeViewport(); renderHeader();
  refresh().catch(error => { state.started = true; state.connected = false; renderHeader(); notify(friendlyError(error)); });
  connectEvents();
})();
