'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

// Protocol: https://developers.openai.com/codex/app-server/
// dynamicTools requires initialize.capabilities.experimentalApi. It is a
// thread/start field, not a thread/resume field; Codex persists it with a thread.
const PHONE_INSTRUCTIONS = [
  '使用简体中文与用户交流。你是运行在 iPhone OpenMinis 本地 Linux 中的官方 Codex。',
  '本环境的内建命令和 apply_patch 执行路径存在兼容性问题。',
  '操作文件只能调用客户端提供的 phone_files；执行命令只能调用 phone_terminal；',
  '调用手机原生功能只能调用 phone_native（实际可用能力以工具返回为准）。',
  '不得调用内建 shell、exec_command、apply_patch 或通过它们反复请求提权。',
  'phone_terminal 和 phone_native 的每次执行都由用户在手机界面确认，等待确认结果。',
  '不得读取、输出或要求用户在对话中提供 API Key、认证令牌或环境变量。',
  '若客户端工具不可用，直接说明具体问题；不要声称文件已保存或命令已成功。'
].join('\n');

function clientError(code, message, extra = {}) {
  return Object.assign(new Error(message || code), { code, ...extra });
}

class CodexClient extends EventEmitter {
  constructor({ cwd, env = process.env, spawnImpl = spawn, tools = [], executeTool,
    onApproval, configOverrides = {}, timeoutMs = 25000, maxFrameBytes = 8 * 1024 * 1024,
    stopGraceMs = 800, killGraceMs = 500, platform = process.platform } = {}) {
    super();
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('INVALID_TIMEOUT');
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 128) throw new TypeError('INVALID_FRAME_LIMIT');
    if (!Array.isArray(tools)) throw new TypeError('INVALID_TOOLS');
    this.cwd = cwd;
    this.env = { ...env };
    this.tools = tools;
    this.executeTool = executeTool;
    this.onApproval = onApproval;
    this.configOverrides = { ...configOverrides };
    this.timeoutMs = timeoutMs;
    this.maxFrameBytes = maxFrameBytes;
    this._spawn = spawnImpl;
    this._platform = platform;
    this._stopGraceMs = stopGraceMs;
    this._killGraceMs = killGraceMs;
    this._nextId = 1;
    this._pending = new Map();
    this._incoming = new Map();
    this._decoder = new StringDecoder('utf8');
    this._buffer = '';
    this._state = 'idle';
    this._closing = false;
    this._ended = false;
    this._secrets = [...new Set(Object.entries(this.env)
      .filter(([key, value]) => /key|token|secret|password|credential/i.test(key) &&
        typeof value === 'string' && value.length >= 6)
      .map(([, value]) => value))].sort((a, b) => b.length - a.length);
  }

  get state() { return this._state; }

  _redact(value) {
    let text = String(value || '');
    for (const secret of this._secrets) text = text.split(secret).join('[REDACTED]');
    return text.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]').slice(0, 2000);
  }

  _status(state, message) {
    this._state = state;
    this.emit('status', { state, ...(message ? { message: this._redact(message) } : {}) });
  }

  start() {
    if (this._startPromise) return this._startPromise;
    if (this._closing) return Promise.reject(clientError('CODEX_CLIENT_CLOSED'));
    this._startPromise = this._start();
    return this._startPromise;
  }

  async _start() {
    this._status('starting');
    try {
      // A .cmd shim cannot be executed directly by child_process.spawn on Windows.
      // This command is static: no prompt, model name, key or path enters cmd /c.
      const command = this._platform === 'win32' ? (this.env.ComSpec || 'cmd.exe') : 'codex';
      const args = this._platform === 'win32'
        ? ['/d', '/s', '/c', 'codex app-server --listen stdio://']
        : ['app-server', '--listen', 'stdio://'];
      this._child = this._spawn(command, args, {
        cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      });
      const proc = this._child;
      proc.on('error', error => this._fail(clientError('CODEX_SPAWN_FAILED',
        `CODEX_SPAWN_FAILED${safeOsCode(error)}`)));
      proc.on('close', (code, signal) => this._processClosed(code, signal));
      proc.stdin.on('error', error => this._fail(clientError('CODEX_STDIN_FAILED',
        `CODEX_STDIN_FAILED${safeOsCode(error)}`)));
      proc.stdout.on('data', chunk => this._receive(chunk));
      proc.stdout.on('end', () => {
        if (!this._closing && this._buffer.trim()) this._fail(clientError('CODEX_TRUNCATED_FRAME'));
      });
      proc.stdout.on('error', () => this._fail(clientError('CODEX_STDOUT_FAILED')));
      // Codex can write private paths and provider diagnostics to stderr. Drain it
      // without forwarding it to the browser or application logs.
      proc.stderr.on('error', () => {});
      proc.stderr.resume();

      const result = await this.request('initialize', {
        clientInfo: { name: 'openminis_phone', title: 'OpenMinis Codex', version: '1.0.0' },
        capabilities: { experimentalApi: true }
      });
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw clientError('CODEX_BAD_INITIALIZE_RESPONSE');
      }
      await this._write({ method: 'initialized' });
      this._status('ready');
      return result;
    } catch (error) {
      const safe = typeof error?.code === 'string' && error.code.startsWith('CODEX_')
        ? error : clientError('CODEX_START_FAILED', `CODEX_START_FAILED${safeOsCode(error)}`);
      this._fail(safe);
      throw safe;
    }
  }

  request(method, params = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (this._closing || !this._child) return Promise.reject(clientError('CODEX_NOT_RUNNING'));
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(clientError('INVALID_TIMEOUT'));
    if (this._pending.size >= 64) return Promise.reject(clientError('CODEX_TOO_MANY_REQUESTS'));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._fail(clientError('CODEX_REQUEST_TIMEOUT', `CODEX_REQUEST_TIMEOUT (${method})`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this._write({ id, method, params }).catch(error => this._fail(error));
    });
  }

  _threadParams({ model } = {}) {
    const config = { ...this.configOverrides, 'features.shell_tool': false };
    const params = {
      ...(this.cwd ? { cwd: this.cwd } : {}),
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      config,
      developerInstructions: PHONE_INSTRUCTIONS
    };
    if (model) params.model = model;
    if (typeof config.model_provider === 'string' && config.model_provider) {
      params.modelProvider = config.model_provider;
    }
    return params;
  }

  async createThread(options = {}) {
    await this.start();
    try {
      return await this.request('thread/start', {
        ...this._threadParams(options), dynamicTools: this.tools,
        experimentalRawEvents: false
      });
    } catch (error) {
      if (error.rpcCode === -32602 && /dynamic.?tools|experimental/i.test(error.message)) {
        throw clientError('CODEX_DYNAMIC_TOOLS_UNAVAILABLE',
          'CODEX_DYNAMIC_TOOLS_UNAVAILABLE: 当前 Codex 不支持所需的客户端动态工具，请核对版本。');
      }
      throw error;
    }
  }

  async resumeThread(threadId, options = {}) {
    if (typeof threadId !== 'string' || !threadId) throw clientError('INVALID_THREAD_ID');
    await this.start();
    // dynamicTools is deliberately omitted: thread/resume does not accept it.
    return this.request('thread/resume', { threadId, ...this._threadParams(options) });
  }

  async startTurn(threadId, text, { model } = {}) {
    if (typeof threadId !== 'string' || !threadId) throw clientError('INVALID_THREAD_ID');
    if (typeof text !== 'string' || !text.trim()) throw clientError('EMPTY_MESSAGE');
    await this.start();
    return this.request('turn/start', {
      threadId, input: [{ type: 'text', text, text_elements: [] }], ...(model ? { model } : {})
    });
  }

  async interrupt(threadId, turnId) {
    if (typeof threadId !== 'string' || !threadId || typeof turnId !== 'string' || !turnId) {
      throw clientError('INVALID_TURN_ID');
    }
    return this.request('turn/interrupt', { threadId, turnId });
  }

  _receive(chunk) {
    if (this._closing) return;
    this._buffer += this._decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    let newline;
    while ((newline = this._buffer.indexOf('\n')) !== -1) {
      const line = this._buffer.slice(0, newline).replace(/\r$/, '');
      this._buffer = this._buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > this.maxFrameBytes) {
        this._fail(clientError('CODEX_FRAME_TOO_LARGE')); return;
      }
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch {
        this._fail(clientError('CODEX_INVALID_JSON')); return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        this._fail(clientError('CODEX_INVALID_FRAME')); return;
      }
      this._dispatch(message);
      if (this._closing) return;
    }
    if (Buffer.byteLength(this._buffer) > this.maxFrameBytes) {
      this._fail(clientError('CODEX_FRAME_TOO_LARGE'));
    }
  }

  _dispatch(message) {
    const hasId = Object.hasOwn(message, 'id');
    if (typeof message.method === 'string') {
      if (hasId) {
        if (!['number', 'string'].includes(typeof message.id)) {
          this._fail(clientError('CODEX_INVALID_REQUEST_ID')); return;
        }
        void this._serverRequest(message);
      } else this.emit('event', { method: message.method, params: message.params || {} });
      return;
    }
    if (!hasId) { this._fail(clientError('CODEX_INVALID_FRAME')); return; }
    const pending = this._pending.get(message.id);
    if (!pending) return;
    this._pending.delete(message.id); clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(clientError('CODEX_RPC_ERROR', this._redact(message.error.message || 'CODEX_RPC_ERROR'), {
        rpcCode: Number.isInteger(message.error.code) ? message.error.code : undefined
      }));
    } else if (Object.hasOwn(message, 'result')) pending.resolve(message.result);
    else pending.reject(clientError('CODEX_BAD_RESPONSE'));
  }

  async _serverRequest({ id, method, params = {} }) {
    if (this._incoming.has(id)) {
      this._fail(clientError('CODEX_DUPLICATE_SERVER_REQUEST')); return;
    }
    if (this._incoming.size >= 32) {
      await this._write({ id, error: { code: -32000, message: 'Too many pending client requests' } }).catch(() => {});
      return;
    }
    const controller = new AbortController();
    this._incoming.set(id, controller);
    let response;
    try {
      if (method === 'item/tool/call') {
        if (!this.tools.some(tool => tool.name === params.tool) || typeof this.executeTool !== 'function') {
          response = { result: toolFailure('PHONE_TOOL_UNAVAILABLE') };
        } else {
          let result;
          try { result = await this.executeTool(params, { signal: controller.signal }); }
          catch { result = toolFailure('PHONE_TOOL_FAILED'); }
          response = { result: validToolResult(result) ? result : toolFailure('PHONE_TOOL_INVALID_RESULT') };
        }
      } else if (method === 'item/commandExecution/requestApproval' ||
                 method === 'item/fileChange/requestApproval') {
        let allowed = false;
        try {
          allowed = typeof this.onApproval === 'function' &&
            await this.onApproval({ id, method, params }, { signal: controller.signal }) === true;
        } catch {}
        response = { result: { decision: allowed ? 'accept' : 'decline' } };
      } else {
        response = { error: { code: -32601, message: 'Unsupported client request' } };
      }
    } catch {
      response = { error: { code: -32603, message: 'Client request failed' } };
    } finally {
      this._incoming.delete(id);
    }
    if (!this._closing && !controller.signal.aborted) {
      await this._write({ id, ...response }).catch(error => this._fail(error));
    }
  }

  _write(message) {
    if (this._closing || !this._child?.stdin?.writable) return Promise.reject(clientError('CODEX_STDIN_CLOSED'));
    let frame;
    try { frame = JSON.stringify(message) + '\n'; } catch {
      return Promise.reject(clientError('CODEX_INVALID_REQUEST'));
    }
    if (Buffer.byteLength(frame) > this.maxFrameBytes) return Promise.reject(clientError('CODEX_FRAME_TOO_LARGE'));
    return new Promise((resolve, reject) => {
      try {
        this._child.stdin.write(frame, error => error
          ? reject(clientError('CODEX_STDIN_FAILED', `CODEX_STDIN_FAILED${safeOsCode(error)}`)) : resolve());
      } catch (error) {
        reject(clientError('CODEX_STDIN_FAILED', `CODEX_STDIN_FAILED${safeOsCode(error)}`));
      }
    });
  }

  _rejectPending(error) {
    for (const pending of this._pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this._pending.clear();
    for (const controller of this._incoming.values()) controller.abort();
    this._incoming.clear();
  }

  _fail(error) {
    if (this._closing) return;
    this._terminalError = error;
    this._rejectPending(error);
    this._status('failed', error.message);
    void this._stop();
  }

  _processClosed(code, signal) {
    if (!this._closing) {
      const safeSignal = ['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGSEGV', 'SIGILL', 'SIGBUS', 'SIGPIPE'].includes(signal)
        ? signal : signal ? 'other' : 'none';
      this._fail(clientError('CODEX_PROCESS_EXIT',
        `CODEX_PROCESS_EXIT code=${Number.isInteger(code) ? code : 'none'} signal=${safeSignal}`));
    }
    this._finishStop();
  }

  close() {
    if (!this._closing) this._rejectPending(clientError('CODEX_CLIENT_CLOSED'));
    return this._stop();
  }

  _stop() {
    if (this._closePromise) return this._closePromise;
    this._closing = true;
    this._closePromise = new Promise(resolve => { this._resolveClose = resolve; });
    if (!this._child || this._ended) { this._finishStop(); return this._closePromise; }
    try { this._child.stdin.end(); } catch {}
    if (this._ended) return this._closePromise;
    this._grace = setTimeout(() => {
      if (this._ended) return;
      try { this._child.kill('SIGTERM'); } catch {}
      if (this._ended) return;
      this._force = setTimeout(() => {
        if (this._ended) return;
        try { this._child.kill('SIGKILL'); } catch {}
        this._child.stdin.destroy(); this._child.stdout.destroy(); this._child.stderr.destroy();
        this._child.unref?.();
        this._finishStop();
      }, this._killGraceMs);
    }, this._stopGraceMs);
    return this._closePromise;
  }

  _finishStop() {
    if (this._ended) return;
    this._ended = true;
    clearTimeout(this._grace); clearTimeout(this._force);
    if (!this._terminalError) this._status('closed');
    this._resolveClose?.();
  }
}

function safeOsCode(error) {
  return ['ENOENT', 'EACCES', 'EPIPE', 'ENOMEM', 'EMFILE', 'ENFILE'].includes(error?.code) ? ` (${error.code})` : '';
}
function toolFailure(text) { return { contentItems: [{ type: 'inputText', text }], success: false }; }
function validToolResult(value) {
  return value && typeof value.success === 'boolean' && Array.isArray(value.contentItems) &&
    value.contentItems.every(item => item && (item.type === 'inputText' && typeof item.text === 'string' ||
      item.type === 'inputImage' && typeof item.imageUrl === 'string'));
}

module.exports = { CodexClient, PHONE_INSTRUCTIONS };
