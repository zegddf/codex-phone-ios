'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { StateStore } = require('./lib/state-store.cjs');
const { listModels } = require('./scripts/list-models.cjs');

function normalizeBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请输入有效的 HTTPS 中转地址。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('中转地址需要使用 HTTPS，且不能包含密钥、查询参数或片段。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(responses|models|chat\/completions)$/, '') || '/v1';
  return url.href.replace(/\/$/, '');
}

function readCodexDefaults(env = process.env) {
  const result = { model: 'gpt-6.1-sol', baseUrl: 'https://api.zheguang.xyz/v1', envKey: 'ZHEGUANG_API_KEY' };
  try {
    const file = path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
    const text = fs.readFileSync(file, 'utf8');
    const top = text.split(/^\s*\[/m)[0];
    const quoted = (block, key) => {
      const match = block.match(new RegExp('^\\s*' + key + '\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|\'[^\']*\')', 'm'));
      if (!match) return undefined;
      return match[1][0] === '"' ? JSON.parse(match[1]) : match[1].slice(1, -1);
    };
    result.model = quoted(top, 'model') || result.model;
    const provider = quoted(top, 'model_provider');
    if (provider && /^[a-zA-Z0-9_-]+$/.test(provider)) {
      const section = text.match(new RegExp('^\\s*\\[model_providers\\.' + provider + '\\]([^]*?)(?=^\\s*\\[|(?![\\s\\S]))', 'm'));
      if (section) {
        result.baseUrl = normalizeBaseUrl(quoted(section[1], 'base_url') || result.baseUrl);
        const name = quoted(section[1], 'env_key');
        if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) result.envKey = name;
      }
    }
  } catch {}
  return result;
}

function safeText(value, secrets = []) {
  let text = typeof value === 'string' ? value : String(value ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) text = text.split(secret).join('[已隐藏密钥]');
  }
  return text.replace(/Bearer\s+[A-Za-z0-9_.~+\/-]{8,}/gi, 'Bearer [已隐藏密钥]');
}

async function createAgentServer(options = {}) {
  const rootDir = options.rootDir || __dirname;
  const env = options.env || process.env;
  const directory = options.dataDir || path.join(rootDir, 'data');
  const workspace = options.workspace || path.join(directory, 'workspace');
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const store = new StateStore(directory);
  const defaults = readCodexDefaults(env);
  const settings = {
    model: store.settings.model || defaults.model,
    baseUrl: store.settings.baseUrl || defaults.baseUrl,
    provider: 'phone_relay'
  };
  let apiKey = (env[defaults.envKey] || env.ZHEGUANG_API_KEY || '').trim();
  const token = randomBytes(32).toString('hex');
  let status = { state: 'idle', message: store.loadWarning || '准备好了，发一条消息开始。' };
  let client = null, clientStarting = null, running = null, activeSessionId = store.sessions[0]?.id || null;
  let closed = false;
  const clients = new Set();
  const approvals = new Map();
  const loadedThreads = new Set();
  const retiredTurns = new Set();
  const closingClients = new Set();
  const port = options.port ?? Number(env.PHONE_AGENT_PORT || 8765);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口设置无效。');
  const secrets = () => [apiKey, token, ...Object.entries(env).filter(([k]) => /key|token|secret|password/i.test(k)).map(([, v]) => v)];
  const clean = value => safeText(value, secrets());
  const sanitize = value => JSON.parse(JSON.stringify(value), (_key, item) => typeof item === 'string' ? clean(item) : item);
  const toolsFactory = options.toolsFactory || require('./lib/phone-tools.cjs').createPhoneTools;
  const tools = toolsFactory({ workspace, env, requestApproval });
  let capabilities = { files: true };
  try { capabilities = await tools.capabilities(); } catch {}

  function sessionById(id) { return store.sessions.find(s => s.id === id); }
  function publicSession(session) {
    if (!session) return undefined;
    return { id: session.id, title: session.title, updatedAt: session.updatedAt, messages: session.messages };
  }
  function snapshot() {
    return sanitize({
      status, configured: Boolean(apiKey), settings,
      sessions: store.sessions.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      session: publicSession(sessionById(activeSessionId)), capabilities,
      pendingApprovals: [...approvals.values()].map(a => a.public)
    });
  }
  function publish(event) {
    const data = `data: ${JSON.stringify(sanitize(event))}\n\n`;
    for (const response of clients) {
      if (response.destroyed || response.writableLength > 1024 * 1024) { response.destroy(); clients.delete(response); continue; }
      response.write(data);
    }
  }
  function stateChanged() { store.scheduleSave(); publish({ type: 'state', state: snapshot() }); }
  function setStatus(state, message) { status = { state, message: clean(message) }; publish({ type: 'status', status }); }
  function changedMessage(session, message, delta) {
    session.updatedAt = new Date().toISOString();
    store.scheduleSave();
    if (delta !== undefined) publish({ type: 'delta', sessionId: session.id, messageId: message.id, text: delta });
    else publish({ type: 'message', sessionId: session.id, message });
  }
  function addMessage(session, role, text, extra = {}) {
    const message = { id: randomUUID(), role, text: clean(text), ...extra };
    session.messages.push(message);
    if (session.messages.length > 500) session.messages.splice(0, session.messages.length - 500);
    changedMessage(session, message);
    return message;
  }

  async function requestApproval(details) {
    if (closed || !running || running.cancelled) return false;
    const id = randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(false), options.approvalTimeoutMs || 5 * 60 * 1000);
      timer.unref?.();
      function finish(approved) {
        if (!approvals.has(id)) return;
        clearTimeout(timer);
        approvals.delete(id);
        publish({ type: 'approval-resolved', id, approved });
        resolve(approved);
        stateChanged();
      }
      const entry = { public: sanitize({ ...details, id }), finish, sessionId: running?.sessionId };
      approvals.set(id, entry);
      publish({ type: 'approval', approval: entry.public });
    });
  }

  function retireTurn(current) {
    clearTimeout(current.stopTimer);
    if (current.turnId) retiredTurns.add(current.turnId);
    if (retiredTurns.size > 500) retiredTurns.delete(retiredTurns.values().next().value);
  }
  function dropClient(previous = client) {
    if (!previous) return;
    if (client === previous) {
      client = null;
      clientStarting = null;
      loadedThreads.clear();
    }
    const closing = Promise.resolve().then(() => previous.close()).catch(() => {});
    closingClients.add(closing);
    void closing.finally(() => closingClients.delete(closing));
  }

  function failRunning(message) {
    if (!running) return;
    const current = running;
    retireTurn(current);
    current.controller.abort();
    for (const approval of [...approvals.values()]) if (approval.sessionId === current.sessionId) approval.finish(false);
    const session = sessionById(current.sessionId);
    for (const id of current.itemMessages.values()) {
      const entry = session?.messages.find(m => m.id === id);
      if (entry?.status === 'running') { entry.status = 'failed'; changedMessage(session, entry); }
    }
    if (session) addMessage(session, 'assistant', clean(message), { status: 'failed' });
    running = null;
    dropClient();
    setStatus('error', message);
    stateChanged();
  }

  function handleEvent({ method, params = {} }) {
    const current = running;
    if (!current || !current.turnRequested || !current.threadId) return;
    if (params.threadId && params.threadId !== current.threadId) return;
    const eventTurnId = params.turnId || params.turn?.id;
    if (eventTurnId && (retiredTurns.has(eventTurnId) || (current.turnId && eventTurnId !== current.turnId))) return;
    const session = sessionById(current.sessionId);
    if (!session) return;
    if (method === 'turn/started') current.turnId = params.turn?.id || current.turnId;
    const ensureAssistant = id => {
      const key = id || 'default';
      let message = session.messages.find(m => m.id === current.itemMessages.get(key));
      if (!message) {
        message = addMessage(session, 'assistant', '', { status: 'running' });
        current.itemMessages.set(key, message.id);
      }
      return message;
    };
    if (method === 'item/agentMessage/delta') {
      const message = ensureAssistant(params.itemId);
      const delta = clean(params.delta || '');
      if (message.text.length + delta.length < 1024 * 1024) {
        message.text += delta;
        changedMessage(session, message, delta);
      }
    } else if (method === 'item/completed' && params.item?.type === 'agentMessage') {
      const message = ensureAssistant(params.item.id);
      if (typeof params.item.text === 'string') message.text = clean(params.item.text).slice(0, 1024 * 1024);
      message.status = 'completed';
      changedMessage(session, message);
    } else if (method === 'turn/completed') {
      const turn = params.turn || {};
      if (!current.turnId && turn.id) current.turnId = turn.id;
      retireTurn(current);
      current.controller.abort();
      for (const id of current.itemMessages.values()) {
        const message = session.messages.find(m => m.id === id);
        if (message?.status === 'running') {
          message.status = turn.status === 'interrupted' ? 'interrupted' : turn.status === 'failed' ? 'failed' : 'completed';
          changedMessage(session, message);
        }
      }
      for (const approval of [...approvals.values()]) if (approval.sessionId === current.sessionId) approval.finish(false);
      if (turn.error) addMessage(session, 'assistant', clean(turn.error.message || '这次请求未完成，请稍后重试。'), { status: 'failed' });
      running = null;
      setStatus(turn.status === 'failed' ? 'error' : 'ready', turn.status === 'interrupted' ? '已停止。' : turn.status === 'failed' ? '这次请求未完成。' : '可以继续发消息。');
      stateChanged();
    } else if (method === 'error' && params.willRetry !== true) {
      failRunning(params.error?.message || 'Codex 返回了错误。');
    }
  }

  async function ensureClient() {
    if (clientStarting) return clientStarting;
    if (client) return client;
    if (!apiKey) throw new Error('请先在设置中填写中转 API Key。');
    setStatus('starting', '正在启动手机里的 Codex…');
    const starting = (async () => {
      const factory = options.clientFactory || (config => new (require('./lib/codex-client.cjs').CodexClient)(config));
      const candidate = factory({
        cwd: workspace, env: { ...env, PHONE_CODEX_API_KEY: apiKey }, tools: tools.definitions,
        configOverrides: {
          model_provider: 'phone_relay',
          'model_providers.phone_relay': {
            name: 'Phone Relay', base_url: settings.baseUrl, wire_api: 'responses',
            env_key: 'PHONE_CODEX_API_KEY', requires_openai_auth: false
          }
        },
        executeTool: async (params, context = {}) => {
          const current = running;
          if (client !== candidate || !current || current.cancelled ||
              (params.threadId && params.threadId !== current.threadId) ||
              (params.turnId && (retiredTurns.has(params.turnId) || (current.turnId && params.turnId !== current.turnId)))) {
            return { success: false, contentItems: [{ type: 'inputText', text: '这个任务已经结束，工具未执行。' }] };
          }
          const session = sessionById(current.sessionId);
          const message = session ? addMessage(session, 'tool', `${params.tool} · 执行中`, { status: 'running' }) : null;
          if (message) current.itemMessages.set(`tool:${params.callId || message.id}`, message.id);
          const signals = [context.signal, current.controller.signal].filter(Boolean);
          const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
          let result;
          try { result = await tools.execute({ ...params, signal }); }
          catch { result = { success: false, contentItems: [{ type: 'inputText', text: '手机工具执行失败。' }] }; }
          if (message) {
            message.text = clean(`${params.tool}\n${result.contentItems?.filter(i => i.type === 'inputText').map(i => i.text).join('\n') || ''}`).slice(0, 16000);
            message.status = result.success ? 'completed' : 'failed';
            changedMessage(session, message);
          }
          return sanitize(result);
        },
        onApproval: async ({ method, params }) => client === candidate && running && !running.cancelled &&
          (!params.threadId || params.threadId === running.threadId) &&
          (!params.turnId || (!retiredTurns.has(params.turnId) && (!running.turnId || params.turnId === running.turnId))) && requestApproval({
          kind: 'codex', title: method.includes('fileChange') ? 'Codex 请求修改文件' : 'Codex 请求运行命令',
          command: params.command, cwd: params.cwd,
          details: clean(JSON.stringify(params)).slice(0, 12000)
        })
      });
      candidate.on('event', event => { if (client === candidate) handleEvent(event); });
      candidate.on('error', error => {
        if (client !== candidate) return;
        const message = clean(error.message || 'Codex 连接已断开。');
        if (running) failRunning(message);
        else { dropClient(candidate); setStatus('error', message); }
      });
      candidate.on('status', next => {
        if (!['error', 'failed', 'closed'].includes(next.state) || client !== candidate) return;
        const message = next.message || 'Codex 已退出，发送下一条消息时会重新启动。';
        if (running) failRunning(message);
        else { dropClient(candidate); setStatus('error', message); }
      });
      client = candidate;
      try { await candidate.start(); }
      catch (error) { dropClient(candidate); throw error; }
      if (closed || client !== candidate) { dropClient(candidate); throw new Error('本次启动已停止。'); }
      return candidate;
    })();
    clientStarting = starting;
    try { return await starting; }
    finally { if (clientStarting === starting) clientStarting = null; }
  }

  async function runMessage(session, text, current) {
    try {
      const codex = await ensureClient();
      if (current.cancelled || running !== current) return finishCancelled(current);
      let thread;
      if (session.codexThreadId) {
        if (!loadedThreads.has(session.codexThreadId)) {
          try { thread = await codex.resumeThread(session.codexThreadId, { model: settings.model }); }
          catch { throw new Error('原 Codex 会话暂时无法恢复，请新建会话后重试。'); }
        }
      } else {
        thread = await codex.createThread({ model: settings.model });
        if (current.cancelled || running !== current) return finishCancelled(current);
        session.codexThreadId = thread.thread?.id || thread.id;
        if (!session.codexThreadId) throw new Error('Codex 没有返回会话 ID。');
        store.scheduleSave();
      }
      if (current.cancelled || running !== current) return finishCancelled(current);
      loadedThreads.add(session.codexThreadId);
      current.threadId = session.codexThreadId;
      if (current.cancelled || running !== current) return finishCancelled(current);
      setStatus('running', 'Codex 正在处理…');
      current.turnRequested = true;
      const result = await codex.startTurn(current.threadId, text, { model: settings.model });
      current.turnId = result.turn?.id || result.id || current.turnId;
      if (running !== current) { retireTurn(current); return; }
      if (current.cancelled && current.turnId) await codex.interrupt(current.threadId, current.turnId);
    } catch (error) {
      if (running === current) {
        if (current.cancelled) finishCancelled(current);
        else failRunning(clean(error.message || '无法启动 Codex。'));
      }
    }
  }
  function finishCancelled(current) {
    if (running !== current) return;
    retireTurn(current);
    const session = sessionById(current.sessionId);
    for (const id of current.itemMessages.values()) {
      const message = session?.messages.find(m => m.id === id);
      if (message?.status === 'running') { message.status = 'interrupted'; changedMessage(session, message); }
    }
    running = null;
    setStatus('ready', '已停止。');
    stateChanged();
  }

  function sendJson(response, code, object) {
    response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(sanitize(object)));
  }
  async function readJson(request) {
    if (!(request.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('请使用 JSON 请求。'), { statusCode: 415 });
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 256 * 1024) throw Object.assign(new Error('请求内容过大。'), { statusCode: 413 });
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
      return body;
    } catch { throw Object.assign(new Error('请求格式有误。'), { statusCode: 400 }); }
  }
  function equal(value) {
    if (typeof value !== 'string' || value.length !== token.length) return false;
    return timingSafeEqual(Buffer.from(value), Buffer.from(token));
  }
  function authorized(request) {
    const cookie = (request.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('phone_agent='));
    return cookie && equal(cookie.slice('phone_agent='.length));
  }
  function validHost(host) {
    const actualPort = server.address()?.port;
    return host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}`;
  }
  const assets = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['app.js', 'application/javascript; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']]
  ]);
  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    try {
      if (!validHost(request.headers.host)) return sendJson(response, 421, { error: '仅允许通过手机本机地址访问。' });
      let origin;
      if (request.headers.origin) {
        try { origin = new URL(request.headers.origin); } catch { return sendJson(response, 403, { error: '来源无效。' }); }
        if (origin.protocol !== 'http:' || !validHost(origin.host)) return sendJson(response, 403, { error: '不允许此来源访问。' });
      }
      const url = new URL(request.url, `http://${request.headers.host}`);
      if (request.method === 'GET' && url.pathname === '/' && equal(url.searchParams.get('token'))) {
        response.writeHead(303, { Location: '/', 'Set-Cookie': `phone_agent=${token}; HttpOnly; SameSite=Strict; Path=/` });
        return response.end();
      }
      if (!authorized(request)) {
        if (request.method === 'GET' && url.pathname === '/') {
          response.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          return response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codex 手机智能体</title><p>请从启动程序显示的完整本地链接打开。</p></html>');
        }
        return sendJson(response, 401, { error: '请重新打开启动程序提供的完整链接。' });
      }
      if (request.method !== 'GET' && request.headers['x-phone-agent'] !== '1') return sendJson(response, 403, { error: '请求验证失败。' });
      if (request.method === 'GET' && assets.has(url.pathname)) {
        const [name, contentType] = assets.get(url.pathname);
        const content = await fs.promises.readFile(path.join(rootDir, 'public', name));
        response.writeHead(200, { 'Content-Type': contentType });
        return response.end(content);
      }
      if (request.method === 'GET' && url.pathname === '/api/state') return sendJson(response, 200, snapshot());
      if (request.method === 'GET' && url.pathname === '/api/events') {
        if (clients.size >= 8) return sendJson(response, 429, { error: '打开的页面过多，请关闭其他页面。' });
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        response.write(`data: ${JSON.stringify({ type: 'state', state: snapshot() })}\n\n`);
        clients.add(response);
        request.on('close', () => clients.delete(response));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/models') {
        const ids = await (options.modelsFetcher || listModels)({ baseUrl: settings.baseUrl, apiKey });
        return sendJson(response, 200, { models: ids.map(id => ({ id })) });
      }
      if (request.method === 'POST' && url.pathname === '/api/settings') {
        if (running) return sendJson(response, 409, { error: '请先停止当前任务，再修改连接设置。' });
        const body = await readJson(request);
        const model = body.model === undefined ? settings.model : body.model;
        if (typeof model !== 'string' || !model.trim() || model.length > 512 || /[\p{Cc}\p{Cf}]/u.test(model)) return sendJson(response, 400, { error: '请输入完整的模型名称。' });
        const baseUrl = normalizeBaseUrl(body.baseUrl ?? settings.baseUrl);
        if (body.apiKey !== undefined) {
          if (typeof body.apiKey !== 'string' || body.apiKey.length > 8192 || /[\p{Cc}\p{Cf}]/u.test(body.apiKey)) return sendJson(response, 400, { error: '密钥包含无效字符，请重新复制。' });
          if (body.apiKey.trim()) apiKey = body.apiKey.trim();
        }
        settings.model = model.trim(); settings.baseUrl = baseUrl;
        store.settings = { model: settings.model, baseUrl: settings.baseUrl };
        dropClient();
        setStatus('idle', apiKey ? '连接设置已保存，发消息即可开始。' : '请填写中转 API Key。');
        stateChanged();
        return sendJson(response, 200, { configured: Boolean(apiKey), settings });
      }
      if (request.method === 'POST' && url.pathname === '/api/sessions') {
        await readJson(request);
        if (store.sessions.length >= 100) return sendJson(response, 409, { error: '会话数量已达上限，请先备份并整理历史记录。' });
        const session = { id: randomUUID(), title: '新对话', updatedAt: new Date().toISOString(), messages: [] };
        store.sessions.unshift(session); activeSessionId = session.id;
        stateChanged();
        return sendJson(response, 201, { session: publicSession(session) });
      }
      const sessionRoute = /^\/api\/sessions\/([a-f0-9-]+)(?:\/(messages|stop))?$/.exec(url.pathname);
      if (sessionRoute) {
        const session = sessionById(sessionRoute[1]);
        if (!session) return sendJson(response, 404, { error: '找不到这个会话。' });
        if (request.method === 'GET' && !sessionRoute[2]) return sendJson(response, 200, { session: publicSession(session) });
        if (request.method === 'POST' && sessionRoute[2] === 'messages') {
          const body = await readJson(request);
          if (!apiKey) return sendJson(response, 409, { error: '请先在设置中填写 API Key。' });
          if (running) return sendJson(response, 409, { error: '当前还有任务在执行，请先停止或等待完成。' });
          if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 64000) return sendJson(response, 400, { error: '消息需要为 1 到 64000 个字符。' });
          if (apiKey.length >= 8 && body.text.includes(apiKey)) return sendJson(response, 400, { error: '密钥请填写在设置中，不要发送到对话里。' });
          activeSessionId = session.id;
          addMessage(session, 'user', body.text);
          if (session.title === '新对话') session.title = body.text.trim().replace(/\s+/g, ' ').slice(0, 28);
          const current = { sessionId: session.id, controller: new AbortController(), cancelled: false, itemMessages: new Map() };
          running = current;
          setStatus('starting', '正在准备对话…'); stateChanged();
          sendJson(response, 202, { accepted: true });
          void runMessage(session, body.text, current);
          return;
        }
        if (request.method === 'POST' && sessionRoute[2] === 'stop') {
          await readJson(request);
          if (running?.sessionId === session.id) {
            const current = running;
            current.cancelled = true; current.controller.abort();
            for (const approval of [...approvals.values()]) if (approval.sessionId === session.id) approval.finish(false);
            setStatus('stopping', '正在停止…');
            current.stopTimer ||= setTimeout(() => {
              if (running !== current) return;
              dropClient();
              finishCancelled(current);
            }, options.stopTimeoutMs || 2500);
            current.stopTimer.unref?.();
            if (client && current.threadId && current.turnId) {
              void client.interrupt(current.threadId, current.turnId).catch(() => {
                if (running !== current) return;
                dropClient();
                finishCancelled(current);
              });
            }
          }
          return sendJson(response, 200, { stopped: true });
        }
      }
      const approvalRoute = /^\/api\/approvals\/([a-f0-9-]+)$/.exec(url.pathname);
      if (request.method === 'POST' && approvalRoute) {
        const body = await readJson(request);
        const approval = approvals.get(approvalRoute[1]);
        if (!approval) return sendJson(response, 404, { error: '这个确认请求已结束。' });
        if (typeof body.approved !== 'boolean') return sendJson(response, 400, { error: '请选择允许或拒绝。' });
        approval.finish(body.approved);
        return sendJson(response, 200, { accepted: true });
      }
      sendJson(response, 404, { error: '找不到这个页面。' });
    } catch (error) {
      if (!response.headersSent) sendJson(response, error.statusCode || 400, { error: clean(error.message || '请求失败，请重试。') });
      else response.destroy();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  const heartbeat = setInterval(() => { for (const response of clients) response.write(': keep-alive\n\n'); }, 15000);
  heartbeat.unref?.();

  async function listen() {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    return { url: `http://127.0.0.1:${server.address().port}/?token=${token}`, port: server.address().port };
  }
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    if (running) { running.cancelled = true; running.controller.abort(); retireTurn(running); }
    for (const approval of [...approvals.values()]) approval.finish(false);
    for (const response of clients) response.end();
    clients.clear();
    if (clientStarting) { try { await clientStarting; } catch {} }
    if (client) { try { await client.close(); } catch {} client = null; }
    await Promise.allSettled([...closingClients]);
    store.close();
    if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeIdleConnections?.(); });
  }
  return { server, listen, close, snapshot, workspace };
}

async function main() {
  const app = await createAgentServer();
  const { url } = await app.listen();
  console.log('\nCodex 手机智能体已启动。');
  console.log('请在 OpenMinis 内置浏览器打开这个完整链接：\n');
  console.log(url);
  console.log('\n在页面设置中填写 API Key，模型请求需要联网。');
  console.log('保持 OpenMinis 在前台；iOS 切换应用或锁屏后可能暂停任务。\n');
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; await app.close(); process.exitCode = 0; };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  return app;
}

module.exports = { createAgentServer, normalizeBaseUrl, readCodexDefaults, safeText, main };
if (require.main === module) main().catch(error => { console.error(safeText(error.code === 'EADDRINUSE' ? '端口已占用，请先停止上一次启动的程序。' : '启动失败：' + error.message)); process.exitCode = 1; });
