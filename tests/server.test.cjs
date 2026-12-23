'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createAgentServer, normalizeBaseUrl, readCodexDefaults } = require('../server.cjs');

async function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-server-'));
  const configDir = path.join(directory, 'config');
  fs.mkdirSync(configDir);
  const records = { clients: [], approvals: [], executions: [] };
  class FakeClient extends EventEmitter {
    constructor(config) { super(); this.config = config; this.turn = 0; this.resumes = 0; records.clients.push(this); this.index = records.clients.length; }
    async start() {}
    async createThread() { return { thread: { id: 'thread-1' } }; }
    async resumeThread() { this.resumes++; return { thread: { id: 'thread-1' } }; }
    async startTurn(threadId, text) {
      const id = `turn-${this.index}-${++this.turn}`;
      this.last = { threadId, text, id };
      return { turn: { id } };
    }
    async interrupt(threadId, turnId) {
      this.emit('event', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    }
    async close() { this.closed = true; }
    reply(text) {
      this.emit('event', { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: this.last.id, itemId: 'message-1', delta: text } });
      this.emit('event', { method: 'item/completed', params: { threadId: 'thread-1', turnId: this.last.id, item: { id: 'message-1', type: 'agentMessage', text } } });
      this.emit('event', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: this.last.id, status: 'completed' } } });
    }
  }
  const app = await createAgentServer({
    rootDir: path.join(__dirname, '..'), dataDir: path.join(directory, 'data'), port: 0,
    env: { CODEX_HOME: configDir }, clientFactory: config => new FakeClient(config),
    toolsFactory: ({ requestApproval }) => ({
      definitions: [{ name: 'phone_files', description: 'test', inputSchema: { type: 'object' } }],
      capabilities: () => ({ files: true }),
      execute: async params => {
        const approved = await requestApproval({ kind: 'command', title: '运行测试', command: 'echo ok' });
        records.executions.push(approved);
        return { success: approved, contentItems: [{ type: 'inputText', text: approved ? 'ok' : 'denied' }] };
      }
    }),
    ...overrides
  });
  const address = await app.listen();
  const base = `http://127.0.0.1:${address.port}`;
  const bootstrap = await fetch(address.url, { redirect: 'manual' });
  const cookie = bootstrap.headers.get('set-cookie')?.split(';')[0];
  const request = async (url, { method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(base + url, {
      method, headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Phone-Agent': '1' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = (response.headers.get('content-type') || '').includes('json') ? await response.json() : await response.text();
    return { status: response.status, data, headers: response.headers };
  };
  t.after(async () => {
    await app.close();
    assert.equal(path.dirname(directory), os.tmpdir());
    assert.ok(path.basename(directory).startsWith('phone-server-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { app, records, request, base, directory, cookie, address };
}
async function waitFor(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition timeout');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function configureAndSend(f) {
  await f.request('/api/settings', { method: 'POST', body: { apiKey: 'test-only-secret-key', model: 'test-model', baseUrl: 'https://relay.example/v1/responses' } });
  const { data } = await f.request('/api/sessions', { method: 'POST', body: {} });
  const sent = await f.request(`/api/sessions/${data.session.id}/messages`, { method: 'POST', body: { text: '你好' } });
  assert.equal(sent.status, 202);
  await waitFor(() => f.records.clients[0]?.last);
  return data.session.id;
}

test('requires bootstrap cookie, validates host and cross-site mutation, sets restrictive headers', async t => {
  const f = await fixture(t);
  const unauthorized = await fetch(f.base + '/api/state');
  assert.equal(unauthorized.status, 401);
  assert.equal((await f.request('/api/state')).status, 200);
  const hostileHost = await new Promise((resolve, reject) => {
    const request = http.get(f.base + '/api/state', { headers: { Host: 'malicious.example', Cookie: f.cookie } }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
  });
  assert.equal(hostileHost, 421);
  assert.equal((await f.request('/api/sessions', { method: 'POST', body: {}, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.request('/api/sessions', { method: 'POST', body: {}, headers: { 'X-Phone-Agent': '' } })).status, 403);
  const page = await f.request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
});

test('settings never echo or persist key and use per-process provider config without editing Codex config', async t => {
  const f = await fixture(t);
  const sessionId = await configureAndSend(f);
  const client = f.records.clients[0];
  assert.equal(client.config.env.PHONE_CODEX_API_KEY, 'test-only-secret-key');
  assert.equal(client.config.configOverrides['model_providers.phone_relay'].base_url, 'https://relay.example/v1');
  assert.equal(client.config.tools[0].name, 'phone_files');
  client.reply('你好，手机智能体已就绪');
  const state = await f.request('/api/state');
  assert.equal(state.data.status.state, 'ready');
  assert.equal(state.data.configured, true);
  assert.ok(!JSON.stringify(state.data).includes('test-only-secret-key'));
  const messages = (await f.request(`/api/sessions/${sessionId}`)).data.session.messages;
  assert.equal(messages.at(-1).text, '你好，手机智能体已就绪');
  await f.app.close();
  const saved = fs.readFileSync(path.join(f.directory, 'data', 'sessions.json'), 'utf8');
  assert.ok(!saved.includes('test-only-secret-key'));
  assert.ok(saved.includes('你好，手机智能体已就绪'));
});

test('dynamic tool waits for specific UI approval and denial reaches Codex as tool result', async t => {
  const f = await fixture(t);
  await configureAndSend(f);
  const promise = f.records.clients[0].config.executeTool({ tool: 'phone_terminal', arguments: { command: 'echo ok' } });
  await waitFor(() => f.app.snapshot().pendingApprovals.length === 1);
  assert.deepEqual(f.records.executions, []);
  const approval = f.app.snapshot().pendingApprovals[0];
  assert.equal(approval.command, 'echo ok');
  const approved = await f.request(`/api/approvals/${approval.id}`, { method: 'POST', body: { approved: false } });
  assert.equal(approved.status, 200);
  const result = await promise;
  assert.equal(result.success, false);
  assert.deepEqual(f.records.executions, [false]);
});

test('stop rejects pending approvals and interrupts Codex turn', async t => {
  const f = await fixture(t);
  const id = await configureAndSend(f);
  const tool = f.records.clients[0].config.executeTool({ tool: 'phone_terminal', arguments: {} });
  await waitFor(() => f.app.snapshot().pendingApprovals.length === 1);
  const response = await f.request(`/api/sessions/${id}/stop`, { method: 'POST', body: {} });
  assert.equal(response.status, 200);
  assert.equal((await tool).success, false);
  assert.equal(f.app.snapshot().pendingApprovals.length, 0);
  assert.equal(f.app.snapshot().status.state, 'ready');
});

test('busy turn blocks reconfiguration, invalid model and URL are rejected, messages cannot include key', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/settings', { method: 'POST', body: { model: '', baseUrl: 'https://x.example/v1' } })).status, 400);
  assert.equal((await f.request('/api/settings', { method: 'POST', body: { model: 'test', baseUrl: 'http://x.example/v1' } })).status, 400);
  const id = await configureAndSend(f);
  assert.equal((await f.request('/api/settings', { method: 'POST', body: { model: 'other' } })).status, 409);
  f.records.clients[0].reply('done');
  assert.equal((await f.request(`/api/sessions/${id}/messages`, { method: 'POST', body: { text: 'test-only-secret-key' } })).status, 400);
});

test('reads existing custom-provider defaults without including credentials in returned values', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-defaults-'));
  t.after(() => { assert.equal(path.dirname(directory), os.tmpdir()); fs.rmSync(directory, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(directory, 'config.toml'), 'model = "mine"\nmodel_provider = "relay"\n[model_providers.relay]\nname = "Custom"\nbase_url = "https://mine.example/v1/responses"\nenv_key = "MY_PHONE_KEY"\nwire_api = "responses"\n[other]\nx = 1\n');
  assert.deepEqual(readCodexDefaults({ CODEX_HOME: directory }), { model: 'mine', baseUrl: 'https://mine.example/v1', envKey: 'MY_PHONE_KEY' });
  assert.equal(normalizeBaseUrl('https://relay.example/v1/chat/completions'), 'https://relay.example/v1');
});

test('reuses loaded thread and ignores delayed notifications from a completed turn', async t => {
  const f = await fixture(t);
  const id = await configureAndSend(f);
  const client = f.records.clients[0];
  const oldTurn = client.last.id;
  client.reply('第一轮完成');
  await f.request(`/api/sessions/${id}/messages`, { method: 'POST', body: { text: '第二轮' } });
  await waitFor(() => client.last.id !== oldTurn);
  assert.equal(client.resumes, 0);
  client.emit('event', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: oldTurn, status: 'completed' } } });
  client.emit('event', { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: oldTurn, itemId: 'old-item', delta: '迟到内容' } });
  assert.equal(f.app.snapshot().status.state, 'running');
  assert.ok(!JSON.stringify(f.app.snapshot()).includes('迟到内容'));
  client.reply('第二轮完成');
  assert.equal(f.app.snapshot().status.state, 'ready');
});

test('failed app-server releases running state and next message restarts and resumes the thread', async t => {
  const f = await fixture(t);
  const id = await configureAndSend(f);
  const first = f.records.clients[0];
  first.emit('status', { state: 'failed', message: 'CODEX_PROCESS_EXIT' });
  assert.equal(f.app.snapshot().status.state, 'error');
  const response = await f.request(`/api/sessions/${id}/messages`, { method: 'POST', body: { text: '重试' } });
  assert.equal(response.status, 202);
  await waitFor(() => f.records.clients[1]?.last);
  const second = f.records.clients[1];
  assert.equal(second.resumes, 1);
  first.reply('旧进程消息');
  assert.equal(f.app.snapshot().status.state, 'running');
  assert.ok(!JSON.stringify(f.app.snapshot()).includes('旧进程消息'));
  second.reply('已恢复');
  assert.equal(f.app.snapshot().status.state, 'ready');
});

test('stop has a bounded fallback when Codex does not notify completion', async t => {
  const f = await fixture(t, { stopTimeoutMs: 30 });
  const id = await configureAndSend(f);
  const client = f.records.clients[0];
  client.interrupt = async () => {};
  const response = await f.request(`/api/sessions/${id}/stop`, { method: 'POST', body: {} });
  assert.equal(response.status, 200);
  await waitFor(() => f.app.snapshot().status.state === 'ready');
  assert.equal(client.closed, true);
  const tool = await client.config.executeTool({ tool: 'phone_files', arguments: {} });
  assert.equal(tool.success, false);
  assert.deepEqual(f.records.executions, []);
  assert.equal((await f.request(`/api/sessions/${id}/messages`, { method: 'POST', body: { text: '继续' } })).status, 202);
  await waitFor(() => f.records.clients[1]?.last);
  f.records.clients[1].reply('下一次正常');
  assert.equal(f.app.snapshot().status.state, 'ready');
});
