'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { probeCodex } = require('../scripts/check-codex.cjs');

function fakeProcess(onRequest, { ignoreEnd = false, failWrite = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.requests = []; child.signals = []; child.unref = () => {};
  let closed = false;
  child.close = (code = 0, signal = null) => {
    if (closed) return;
    closed = true; child.stdout.end(); child.stderr.end();
    setImmediate(() => child.emit('close', code, signal));
  };
  child.stdin = new Writable({
    write(data, encoding, callback) {
      if (failWrite) { callback(Object.assign(new Error('private'), { code: 'EPIPE' })); return; }
      for (const line of data.toString().trim().split('\n')) {
        const request = JSON.parse(line); child.requests.push(request);
        onRequest?.(request, child);
      }
      callback();
    },
    final(callback) { callback(); if (!ignoreEnd) child.close(); }
  });
  child.kill = signal => { child.signals.push(signal); child.close(null, signal); return true; };
  return child;
}
const start = child => probeCodex({ spawnImpl: () => child, timeoutMs: 100, graceMs: 5, killMs: 5 });

test('keeps stdin open for initialize response, handles fragmented JSON, sends initialized', async () => {
  const child = fakeProcess((request, proc) => {
    if (request.method !== 'initialize') return;
    assert.equal(proc.stdin.writableEnded, false);
    setImmediate(() => {
      assert.equal(proc.stdin.writableEnded, false);
      proc.stdout.write('{"method":"notification","params":{}}\n{"id":');
      proc.stdout.write('1,"result":{"userAgent":"private-path-and-key"}}\n');
    });
  });
  await start(child);
  assert.deepEqual(child.requests.map(x => x.method), ['initialize', 'initialized']);
  assert.equal(child.requests[0].params.clientInfo.name, 'openminis_probe');
  assert.equal(child.stdin.writableEnded, true);
});

test('initialization errors expose only the numeric code', async () => {
  const child = fakeProcess((r, p) => {
    if (r.method === 'initialize') setImmediate(() => p.stdout.write(
      '{"id":1,"error":{"code":-32602,"message":"SECRET /private/path"}}\n'));
  });
  await assert.rejects(start(child), { message: 'APP_SERVER_INIT_ERROR code=-32602' });
});

test('spawn errors do not expose executable, path or raw error text', async () => {
  await assert.rejects(probeCodex({ spawnImpl() {
    throw Object.assign(new Error('SECRET /private/path'), { code: 'ENOENT' });
  } }), { message: 'APP_SERVER_SPAWN_ERROR (ENOENT)' });
});

test('asynchronous spawn failure is reported without raw diagnostics', async () => {
  const child = fakeProcess();
  setImmediate(() => child.emit('error', Object.assign(new Error('SECRET'), { code: 'EACCES' })));
  await assert.rejects(start(child), { message: 'APP_SERVER_SPAWN_ERROR (EACCES)' });
});

test('EPIPE is reported and cleaned up without an unhandled stream error', async () => {
  await assert.rejects(start(fakeProcess(null, { failWrite: true })), {
    message: 'APP_SERVER_STDIN_ERROR (EPIPE)'
  });
});

test('early process close without a response reports exit status', async () => {
  const child = fakeProcess((r, p) => setImmediate(() => p.close(134, 'SIGABRT')));
  await assert.rejects(start(child), { message: 'APP_SERVER_EXIT code=134 signal=SIGABRT' });
});

test('malformed protocol output is reported without echoing it', async () => {
  const child = fakeProcess((r, p) => setImmediate(() => p.stdout.write('SECRET /private/path\n')));
  await assert.rejects(start(child), { message: 'APP_SERVER_PROTOCOL_ERROR' });
});

test('no response times out and terminates an uncooperative process', async () => {
  const child = fakeProcess(null, { ignoreEnd: true });
  await assert.rejects(probeCodex({ spawnImpl: () => child, timeoutMs: 10, graceMs: 5, killMs: 5 }), {
    message: 'APP_SERVER_TIMEOUT after=10ms'
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('own SIGTERM cleanup after a successful handshake remains successful', async () => {
  const child = fakeProcess((r, p) => {
    if (r.method === 'initialize') setImmediate(() => p.stdout.write('{"id":1,"result":{}}\n'));
  }, { ignoreEnd: true });
  await start(child);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(child.signals, ['SIGTERM']);
});
