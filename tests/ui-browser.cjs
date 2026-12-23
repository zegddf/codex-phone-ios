'use strict';

// Optional real-browser check: node tests/ui-browser.cjs
// Uses only a temporary profile, a fake Codex client, and Node's built-in CDP WebSocket.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { createAgentServer } = require('../server.cjs');

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const artifactDir = path.join(__dirname, '..', 'artifacts');
const fakeKey = 'ui-browser-dummy-key-not-a-real-credential';

class MockCodex extends EventEmitter {
  constructor(options) { super(); this.options = options; this.sequence = 0; this.timers = new Set(); this.active = null; }
  async start() {}
  async createThread() { return { thread: { id: `ui-thread-${++this.sequence}` } }; }
  async resumeThread(id) { return { thread: { id } }; }
  later(action, milliseconds) {
    const timer = setTimeout(() => { this.timers.delete(timer); action(); }, milliseconds);
    this.timers.add(timer);
  }
  emitEvent(method, params) { this.emit('event', { method, params }); }
  complete(threadId, turnId, output) {
    if (this.active?.turnId !== turnId) return;
    this.emitEvent('item/completed', { threadId, item: { id: `message-${turnId}`, type: 'agentMessage', text: output } });
    this.emitEvent('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    this.active = null;
  }
  async startTurn(threadId, input) {
    const turnId = `ui-turn-${++this.sequence}`;
    this.active = { threadId, turnId };
    this.later(async () => {
      this.emitEvent('turn/started', { threadId, turn: { id: turnId } });
      if (/批准|拒绝/.test(input)) {
        const result = await this.options.executeTool({ threadId, turnId, callId: `call-${turnId}`, tool: 'phone_terminal', arguments: { command: 'printf "手机工具正常"' } });
        if (this.active?.turnId !== turnId) return;
        this.complete(threadId, turnId, result.success ? '命令已批准，执行完成。' : '命令已拒绝，没有执行。');
      } else if (/停止/.test(input)) {
        this.emitEvent('item/agentMessage/delta', { threadId, itemId: `message-${turnId}`, delta: '这是一条等待停止的回复。' });
      } else {
        this.emitEvent('item/agentMessage/delta', { threadId, itemId: `message-${turnId}`, delta: '手机界面' });
        this.later(() => {
          if (this.active?.turnId === turnId) this.emitEvent('item/agentMessage/delta', { threadId, itemId: `message-${turnId}`, delta: '流式回复正常。' });
        }, 180);
        this.later(() => this.complete(threadId, turnId, '手机界面流式回复正常。\n\n```js\nconsole.log("测试通过");\n```\n\n<img src=x onerror="window.__uiInjected=1">'), 650);
      }
    }, 50);
    return { turn: { id: turnId } };
  }
  async interrupt(threadId, turnId) {
    this.emitEvent('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } }); this.active = null;
  }
  async close() { for (const timer of this.timers) clearTimeout(timer); this.timers.clear(); this.active = null; }
}

class CDP {
  constructor(url) {
    this.socket = new WebSocket(url); this.nextId = 1; this.pending = new Map(); this.events = new EventEmitter();
    this.socket.addEventListener('message', event => {
      let item; try { item = JSON.parse(event.data); } catch { return; }
      if (item.id) {
        const request = this.pending.get(item.id); if (!request) return;
        this.pending.delete(item.id); clearTimeout(request.timer);
        if (item.error) request.reject(new Error(item.error.message)); else request.resolve(item.result);
      } else if (item.method) this.events.emit(item.method, item.params);
    });
    this.socket.addEventListener('close', () => {
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error('Browser connection closed')); }
      this.pending.clear();
    });
  }
  async ready() {
    if (this.socket.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => { this.socket.addEventListener('open', resolve, { once: true }); this.socket.addEventListener('error', () => reject(new Error('Browser connection failed')), { once: true }); });
  }
  request(method, params = {}, timeout = 10000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer }); this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.request('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async wait(expression, label, timeout = 10000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await this.evaluate(expression)) return; await delay(35); }
    throw new Error(`UI wait failed: ${label}`);
  }
  async screenshot(name) {
    fs.mkdirSync(artifactDir, { recursive: true });
    const result = await this.request('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(artifactDir, name), Buffer.from(result.data, 'base64'));
  }
}

async function main() {
  const candidates = [process.env.EDGE_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'];
  const browserPath = candidates.find(file => file && fs.existsSync(file));
  if (!browserPath) throw new Error('Edge was not found; set EDGE_PATH to run this optional browser check.');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-ui-browser-'));
  const profile = path.join(temporary, 'edge-profile');
  let app, browser, cdp;
  const consoleErrors = [], notes = [];
  let approvedCommands = 0, deniedCommands = 0;
  try {
    app = await createAgentServer({
      port: 0, dataDir: path.join(temporary, 'data'), env: { CODEX_HOME: path.join(temporary, 'empty-codex') },
      clientFactory: options => new MockCodex(options), modelsFetcher: async () => ['gpt-6.1-sol', 'ui-alternative-model'],
      toolsFactory: ({ requestApproval }) => ({
        definitions: [], capabilities: async () => ({ files: true, terminal: true }),
        execute: async params => {
          const approved = await requestApproval({ kind: 'command', title: '允许运行这条命令？', command: params.arguments.command, cwd: '手机工作区', threadId: params.threadId, turnId: params.turnId });
          if (approved) approvedCommands++; else deniedCommands++;
          return { success: approved, contentItems: [{ type: 'inputText', text: approved ? '手机工具正常' : '用户拒绝执行' }] };
        }
      })
    });
    const { url } = await app.listen();
    browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
    let browserError;
    browser.once('error', error => { browserError = error; });
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) { if (browserError) throw browserError; await delay(50); }
    if (!fs.existsSync(portFile)) throw new Error('Edge debugging did not start.');
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
    const page = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    cdp = new CDP(page.webSocketDebuggerUrl); await cdp.ready();
    await cdp.request('Runtime.enable'); await cdp.request('Page.enable'); await cdp.request('Log.enable');
    cdp.events.on('Runtime.exceptionThrown', params => consoleErrors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text));
    cdp.events.on('Log.entryAdded', params => { if (params.entry.level === 'error') consoleErrors.push(params.entry.text); });
    cdp.events.on('Runtime.consoleAPICalled', params => { if (params.type === 'error') consoleErrors.push(params.args.map(item => item.value || item.description).join(' ')); });
    await cdp.request('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 1, mobile: true });
    await cdp.request('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await cdp.request('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await cdp.request('Page.navigate', { url });
    await cdp.wait('document.querySelector("#settings-dialog")?.open === true', 'initial setup');
    assert.equal(await cdp.evaluate('document.querySelector("#api-key-input").type'), 'password');
    await cdp.screenshot('ui-settings-360.png'); notes.push('首次打开设置与密码输入');

    await cdp.evaluate(`document.querySelector('#api-key-input').value = ${JSON.stringify(fakeKey)}; document.querySelector('#settings-form').requestSubmit();`);
    await cdp.wait('!document.querySelector("#settings-dialog").open && document.querySelector("#api-key-input").value === ""', 'save settings');
    assert.equal(await cdp.evaluate('localStorage.length + sessionStorage.length'), 0);
    assert.equal(await cdp.evaluate(`document.body.innerText.includes(${JSON.stringify(fakeKey)})`), false);
    await cdp.screenshot('ui-welcome-360.png'); notes.push('保存配置并清空密钥，不使用浏览器存储');

    await cdp.evaluate('document.querySelector("#model-button").click(); document.querySelector("#load-models-button").click();');
    await cdp.wait('document.querySelectorAll("#model-list option").length === 2', 'model list');
    await cdp.evaluate('document.querySelector("#model-input").value = "ui-alternative-model"; document.querySelector("#settings-form").requestSubmit();');
    await cdp.wait('!document.querySelector("#settings-dialog").open && document.querySelector("#model-button").textContent.includes("ui-alternative-model")', 'model save');
    notes.push('读取模型列表和切换模型');

    async function sendMessage(value) {
      await cdp.evaluate(`document.querySelector('#message-input').value = ${JSON.stringify(value)}; document.querySelector('#message-input').dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#composer').requestSubmit();`);
    }
    await sendMessage('流式验证');
    await cdp.wait('document.querySelector("#messages").innerText.includes("手机界面") && !document.querySelector("#stop-button").hidden', 'stream delta');
    await cdp.evaluate('document.querySelector("#message-input").value = "保留输入草稿"; document.querySelector("#message-input").focus(); document.querySelector("#message-input").dispatchEvent(new Event("input",{bubbles:true}));');
    await cdp.wait('document.querySelector("#stop-button").hidden && document.querySelector("#messages").innerText.includes("流式回复正常")', 'stream complete');
    assert.equal(await cdp.evaluate('document.querySelector("#message-input").value'), '保留输入草稿');
    assert.equal(await cdp.evaluate('document.activeElement.id'), 'message-input');
    assert.equal(await cdp.evaluate('Boolean(window.__uiInjected)'), false);
    assert.equal(await cdp.evaluate('document.querySelectorAll("#messages img").length'), 0);
    assert.equal(await cdp.evaluate('document.querySelectorAll("#messages pre code").length'), 1);
    await cdp.screenshot('ui-chat-360.png'); notes.push('消息发送、真实SSE流式增量、草稿与焦点保留、代码块和文本转义');

    await sendMessage('停止验证');
    await cdp.wait('document.querySelector("#messages").innerText.includes("等待停止") && !document.querySelector("#stop-button").hidden', 'stoppable turn');
    await cdp.evaluate('document.querySelector("#stop-button").click();');
    await cdp.wait('document.querySelector("#stop-button").hidden && document.querySelector("#messages").innerText.includes("已停止")', 'stop response');
    notes.push('停止正在生成的回复');

    await sendMessage('批准验证');
    await cdp.wait('!document.querySelector("#approval-panel").hidden', 'approval visible');
    assert.match(await cdp.evaluate('document.querySelector("#approval-command").innerText'), /printf/);
    await cdp.screenshot('ui-approval-360.png');
    await cdp.evaluate('document.querySelector("#allow-button").click();');
    await cdp.wait('document.querySelector("#approval-panel").hidden && document.querySelector("#messages").innerText.includes("命令已批准")', 'approval accepted');
    assert.equal(approvedCommands, 1);

    await sendMessage('拒绝验证');
    await cdp.wait('!document.querySelector("#approval-panel").hidden', 'second approval visible');
    await cdp.evaluate('document.querySelector("#deny-button").click();');
    await cdp.wait('document.querySelector("#approval-panel").hidden && document.querySelector("#messages").innerText.includes("命令已拒绝")', 'approval denied');
    assert.equal(deniedCommands, 1); notes.push('逐次命令允许和拒绝，工具记录完成');

    const firstSessionText = await cdp.evaluate('document.querySelector("#messages").innerText');
    await cdp.evaluate('document.querySelector("#new-button").click();');
    await cdp.wait('!document.querySelector("#welcome").hidden', 'new session');
    await cdp.evaluate('document.querySelector("#history-button").click();');
    await cdp.wait('document.querySelectorAll(".session-button").length === 2', 'session history');
    await cdp.evaluate('document.querySelectorAll(".session-button")[1].click();');
    await cdp.wait('!document.querySelector("#history-dialog").open && document.querySelector("#messages").innerText.includes("流式验证")', 'session restore');
    assert.equal(await cdp.evaluate('document.querySelector("#messages").innerText'), firstSessionText);
    notes.push('新建会话、历史抽屉与会话恢复');

    const layout = await cdp.evaluate('({ viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth, composer: document.querySelector("#composer").getBoundingClientRect().toJSON(), send: document.querySelector("#send-button").getBoundingClientRect().toJSON() })');
    assert.equal(layout.viewport, 360); assert.ok(layout.document <= 360); assert.ok(layout.body <= 360);
    assert.ok(layout.composer.left >= 0 && layout.composer.right <= 360); assert.ok(layout.send.right <= 360);
    await cdp.request('Emulation.setDeviceMetricsOverride', { width: 360, height: 460, deviceScaleFactor: 1, mobile: true });
    await cdp.wait('parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-height")) <= 460', 'reduced visual viewport');
    const bottom = await cdp.evaluate('document.querySelector("#composer").getBoundingClientRect().bottom'); assert.ok(bottom <= 460);
    notes.push('360px 无横向溢出，缩短视口后输入栏仍可见');
    await cdp.request('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 1, mobile: true });
    await cdp.request('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await delay(100); await cdp.screenshot('ui-chat-dark-360.png'); notes.push('深色模式截图');
    assert.deepEqual(consoleErrors, []);
    console.log(JSON.stringify({ result: 'UI_BROWSER_OK', viewport: '360 × 780', checked: notes, consoleErrors, artifacts: fs.readdirSync(artifactDir).filter(file => file.startsWith('ui-')) }, null, 2));
  } finally {
    if (cdp) { try { await cdp.request('Browser.close', {}, 3000); } catch {} cdp.socket.close(); }
    if (browser && browser.exitCode === null) {
      const exited = once(browser, 'exit').catch(() => {});
      browser.kill(); await Promise.race([exited, delay(3000)]);
      if (browser.exitCode === null && process.platform === 'win32') await new Promise(resolve => { const killer = spawn('taskkill.exe', ['/PID', String(browser.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); killer.once('exit', resolve); killer.once('error', resolve); });
    }
    if (app) await app.close();
    const target = path.resolve(temporary), base = path.resolve(os.tmpdir());
    if (path.dirname(target) === base && path.basename(target).startsWith('phone-ui-browser-')) {
      try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
    }
  }
}

main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
