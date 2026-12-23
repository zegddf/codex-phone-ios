'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { CodexClient, PHONE_INSTRUCTIONS } = require('../lib/codex-client.cjs');

function fakeServer(onMessage, { ignoreEnd = false, failWrite = false, ignoreKill = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.messages = []; child.signals = []; child.unref = () => { child.unreferenced = true; };
  let ended = false;
  child.send = message => child.stdout.write(JSON.stringify(message) + '\n');
  child.finish = (code = 0, signal = null) => {
    if (ended) return;
    ended = true; child.stdout.end(); child.stderr.end();
    setImmediate(() => child.emit('close', code, signal));
  };
  child.stdin = new Writable({
    write(data, encoding, callback) {
      if (failWrite) { callback(Object.assign(new Error('private-key'), { code: 'EPIPE' })); return; }
      for (const line of data.toString().trim().split('\n')) {
        const message = JSON.parse(line); child.messages.push(message);
        child.emit('received', message);
        if (message.method === 'initialize') {
          setImmediate(() => child.send({ id: message.id, result: { userAgent: 'codex/mock' } }));
        } else onMessage?.(message, child);
      }
      callback();
    },
    final(callback) { callback(); if (!ignoreEnd) child.finish(); }
  });
  child.kill = signal => {
    child.signals.push(signal);
    if (!ignoreKill) child.finish(null, signal);
    return true;
  };
  return child;
}
function setup(onMessage, options = {}, serverOptions = {}) {
  const server = fakeServer(onMessage, serverOptions);
  let spawned;
  const client = new CodexClient({
    cwd: '/phone/workspace', env: {}, timeoutMs: 1000, stopGraceMs: 5, killGraceMs: 5,
    platform: 'linux',
    spawnImpl: (...args) => { spawned = args; return server; }, ...options
  });
  return { client, server, get spawned() { return spawned; } };
}
function responseFor(server, id) {
  const existing = server.messages.find(message => message.id === id && !message.method);
  if (existing) return Promise.resolve(existing);
  return new Promise(resolve => {
    const listener = message => {
      if (message.id === id && !message.method) { server.off('received', listener); resolve(message); }
    };
    server.on('received', listener);
  });
}

test('starts stdio, enables experimental protocol and keeps it alive after initialized', async t => {
  const fixture = setup(); const { client, server } = fixture;
  t.after(() => client.close());
  const result = await client.start();
  assert.equal(result.userAgent, 'codex/mock');
  assert.deepEqual(fixture.spawned.slice(0, 2), ['codex', ['app-server', '--listen', 'stdio://']]);
  assert.equal(server.messages[0].params.capabilities.experimentalApi, true);
  assert.equal(server.messages[1].method, 'initialized');
  assert.equal(server.stdin.writableEnded, false);
  assert.equal(client.state, 'ready');
  assert.equal(await client.start(), result);
});

test('Windows uses cmd to execute the static codex shim command', async t => {
  const fixture = setup(null, { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
  t.after(() => fixture.client.close());
  await fixture.client.start();
  assert.deepEqual(fixture.spawned.slice(0, 2), ['C:\\Windows\\System32\\cmd.exe',
    ['/d', '/s', '/c', 'codex app-server --listen stdio://']]);
  assert.equal(fixture.spawned[2].windowsHide, true);
});

test('thread starts with registered tools, safe policies and runtime provider overrides', async t => {
  const tools = [{ name: 'phone_files', description: 'Files', inputSchema: { type: 'object' } }];
  const configOverrides = {
    model_provider: 'phone_relay',
    'model_providers.phone_relay': { name: 'Phone Relay', wire_api: 'responses', env_key: 'ZHEGUANG_API_KEY' },
    'features.shell_tool': true
  };
  let params;
  const { client } = setup((message, proc) => {
    if (message.method === 'thread/start') {
      params = message.params; proc.send({ id: message.id, result: { thread: { id: 'thread-1' } } });
    }
  }, { tools, configOverrides });
  t.after(() => client.close());
  assert.equal((await client.createThread({ model: 'relay-model' })).thread.id, 'thread-1');
  assert.deepEqual(params.dynamicTools, tools);
  assert.equal(params.modelProvider, 'phone_relay'); assert.equal(params.model, 'relay-model');
  assert.equal(params.config['model_providers.phone_relay'].env_key, 'ZHEGUANG_API_KEY');
  assert.equal(params.config['features.shell_tool'], false);
  assert.equal(configOverrides['features.shell_tool'], true);
  assert.equal(params.approvalPolicy, 'on-request'); assert.equal(params.sandbox, 'workspace-write');
  assert.equal(params.developerInstructions, PHONE_INSTRUCTIONS);
  assert.match(PHONE_INSTRUCTIONS, /phone_files/);
  assert.equal(Object.hasOwn(params.config, 'features.apply_patch_freeform'), false);
});

test('resumes using persisted tools, and sends turn input/interrupt in protocol form', async t => {
  const { client, server } = setup((message, proc) => {
    if (message.method && message.id) proc.send({ id: message.id, result: { ok: true } });
  });
  t.after(() => client.close());
  await client.resumeThread('persisted', { model: 'm1' });
  await client.startTurn('persisted', '你好', { model: 'm2' });
  await client.interrupt('persisted', 'turn-3');
  const resume = server.messages.find(message => message.method === 'thread/resume').params;
  assert.equal(resume.threadId, 'persisted'); assert.equal(resume.model, 'm1');
  assert.equal(Object.hasOwn(resume, 'dynamicTools'), false);
  assert.deepEqual(server.messages.find(message => message.method === 'turn/start').params, {
    threadId: 'persisted', input: [{ type: 'text', text: '你好', text_elements: [] }], model: 'm2'
  });
  assert.deepEqual(server.messages.find(message => message.method === 'turn/interrupt').params,
    { threadId: 'persisted', turnId: 'turn-3' });
});

test('routes dynamic tool calls and reports their output back to the official agent loop', async t => {
  let actual, signal;
  const output = { contentItems: [{ type: 'inputText', text: 'FILE_WRITTEN' }], success: true };
  const { client, server } = setup(null, {
    tools: [{ name: 'phone_files' }],
    executeTool: async (params, context) => { actual = params; signal = context.signal; return output; }
  });
  t.after(() => client.close()); await client.start();
  const params = { threadId: 't', turnId: 'r', callId: 'c', namespace: null,
    tool: 'phone_files', arguments: { operation: 'write', path: 'notes.md' } };
  server.send({ id: 'call-1', method: 'item/tool/call', params });
  assert.deepEqual(await responseFor(server, 'call-1'), { id: 'call-1', result: output });
  assert.deepEqual(actual, params); assert.equal(signal.aborted, false);
});

test('unregistered tools, thrown executor errors and invalid outputs fail closed', async t => {
  let calls = 0;
  const { client, server } = setup(null, {
    tools: [{ name: 'phone_files' }], executeTool: () => { calls++; throw new Error('private-key'); }
  });
  t.after(() => client.close()); await client.start();
  for (const [id, tool, expected] of [['a', 'unknown', 'PHONE_TOOL_UNAVAILABLE'],
    ['b', 'phone_files', 'PHONE_TOOL_FAILED']]) {
    server.send({ id, method: 'item/tool/call', params: { tool } });
    const response = await responseFor(server, id);
    assert.equal(response.result.success, false);
    assert.equal(response.result.contentItems[0].text, expected);
  }
  assert.equal(calls, 1);
  client.executeTool = () => ({ success: 'yes', contentItems: [] });
  server.send({ id: 'c', method: 'item/tool/call', params: { tool: 'phone_files' } });
  assert.equal((await responseFor(server, 'c')).result.contentItems[0].text, 'PHONE_TOOL_INVALID_RESULT');
});

test('translates only explicit true approvals and rejects unknown server requests', async t => {
  let allowed = true;
  const { client, server } = setup(null, { onApproval: async () => allowed });
  t.after(() => client.close()); await client.start();
  server.send({ id: 'cmd', method: 'item/commandExecution/requestApproval', params: { command: 'pwd' } });
  assert.deepEqual((await responseFor(server, 'cmd')).result, { decision: 'accept' });
  allowed = { decision: 'accept' }; // A truthy object must not grant access.
  server.send({ id: 'file', method: 'item/fileChange/requestApproval', params: {} });
  assert.deepEqual((await responseFor(server, 'file')).result, { decision: 'decline' });
  server.send({ id: 'unknown', method: 'account/chatgptAuthTokens/refresh', params: {} });
  assert.equal((await responseFor(server, 'unknown')).error.code, -32601);
});

test('denies command approvals when the frontend rejects or has no handler', async t => {
  const { client, server } = setup(); t.after(() => client.close()); await client.start();
  server.send({ id: 'none', method: 'item/commandExecution/requestApproval', params: {} });
  assert.equal((await responseFor(server, 'none')).result.decision, 'decline');
  client.onApproval = () => { throw Error('private'); };
  server.send({ id: 'throw', method: 'item/fileChange/requestApproval', params: {} });
  assert.equal((await responseFor(server, 'throw')).result.decision, 'decline');
});

test('handles split UTF-8 notifications and multiple JSONL frames', async t => {
  const { client, server } = setup(); t.after(() => client.close()); await client.start();
  const events = []; client.on('event', event => events.push(event));
  const bytes = Buffer.from(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: '你好' } }) + '\n');
  const split = bytes.indexOf(Buffer.from('你好')) + 1;
  server.stdout.write(bytes.subarray(0, split)); server.stdout.write(bytes.subarray(split));
  server.stdout.write('{"method":"turn/completed","params":{}}\n\n');
  assert.deepEqual(events, [
    { method: 'item/agentMessage/delta', params: { delta: '你好' } }, { method: 'turn/completed', params: {} }
  ]);
});

test('redacts provider error messages without exposing stderr', async t => {
  const secret = 'unit-test-provider-secret';
  const { client, server } = setup((message, proc) => {
    if (message.method === 'thread/start') proc.send({ id: message.id,
      error: { code: -32000, message: `Invalid ${secret}; Bearer ABCDEFGHIJ` } });
  }, { env: { ZHEGUANG_API_KEY: secret } });
  t.after(() => client.close()); await client.start();
  server.stderr.write(`private startup ${secret}`);
  await assert.rejects(client.createThread(), error => {
    assert.equal(error.code, 'CODEX_RPC_ERROR'); assert.equal(error.rpcCode, -32000);
    assert.doesNotMatch(error.message, /unit-test-provider-secret|ABCDEFGHIJ/); return true;
  });
});

test('reports unsupported experimental dynamic tools explicitly', async t => {
  const { client } = setup((message, proc) => {
    if (message.method === 'thread/start') proc.send({ id: message.id,
      error: { code: -32602, message: 'dynamicTools requires experimental capability' } });
  });
  t.after(() => client.close());
  await assert.rejects(client.createThread(), { code: 'CODEX_DYNAMIC_TOOLS_UNAVAILABLE' });
});

test('request timeout rejects pending work and closes the process', async () => {
  const { client, server } = setup(null, { timeoutMs: 25 }); await client.start();
  await assert.rejects(client.request('thread/start'), { code: 'CODEX_REQUEST_TIMEOUT' });
  await client.close();
  assert.equal(server.stdin.writableEnded, true); assert.equal(client.state, 'failed');
});

test('invalid JSON and oversized unterminated frames terminate safely', async () => {
  for (const [payload, expected] of [['not json\n', 'CODEX_INVALID_JSON'],
    ['x'.repeat(501), 'CODEX_FRAME_TOO_LARGE']]) {
    const { client, server } = setup(null, { maxFrameBytes: 500 }); await client.start();
    const pending = client.request('thread/start');
    server.stdout.write(payload);
    await assert.rejects(pending, { code: expected }); await client.close();
  }
});

test('abnormal process exit rejects pending requests with sanitized status', async () => {
  const { client, server } = setup(); await client.start();
  const pending = client.request('thread/start'); server.finish(9, 'PRIVATE_SIGNAL');
  await assert.rejects(pending, { code: 'CODEX_PROCESS_EXIT',
    message: 'CODEX_PROCESS_EXIT code=9 signal=other' });
  await client.close();
});

test('close aborts client tools and does not respond after the connection closes', async () => {
  let signal;
  const { client, server } = setup(null, {
    tools: [{ name: 'phone_files' }],
    executeTool: (params, context) => new Promise(resolve => {
      signal = context.signal;
      signal.addEventListener('abort', () => resolve({ contentItems: [], success: false }), { once: true });
    })
  });
  await client.start();
  server.send({ id: 'tool', method: 'item/tool/call', params: { tool: 'phone_files' } });
  await client.close();
  assert.equal(signal.aborted, true);
  assert.equal(server.messages.some(message => message.id === 'tool'), false);
  await assert.rejects(client.request('thread/start'), { code: 'CODEX_NOT_RUNNING' });
});

test('forces down an unresponsive process instead of leaking it', async () => {
  const { client, server } = setup(null, {}, { ignoreEnd: true, ignoreKill: true });
  await client.start(); await client.close();
  assert.deepEqual(server.signals, ['SIGTERM', 'SIGKILL']); assert.equal(server.unreferenced, true);
  assert.equal(client.state, 'closed');
});

test('synchronous spawn failure is sanitized and close remains usable', async () => {
  const client = new CodexClient({ env: {}, spawnImpl() {
    throw Object.assign(Error('private user path'), { code: 'ENOENT' });
  } });
  await assert.rejects(client.start(), { code: 'CODEX_START_FAILED', message: 'CODEX_START_FAILED (ENOENT)' });
  await client.close();
});

test('bad helper inputs fail before creating requests', async t => {
  const { client, server } = setup(); t.after(() => client.close());
  await assert.rejects(client.startTurn('t', ' '), { code: 'EMPTY_MESSAGE' });
  await assert.rejects(client.resumeThread(''), { code: 'INVALID_THREAD_ID' });
  await assert.rejects(client.interrupt('t', ''), { code: 'INVALID_TURN_ID' });
  assert.equal(server.messages.length, 0);
});
