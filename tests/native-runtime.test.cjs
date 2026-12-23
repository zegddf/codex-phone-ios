'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function settlesWithin(promise, milliseconds) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), milliseconds); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('native runtime announces a private endpoint and serves authenticated APIs', { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-phone-native-'));
  let child;
  let closed;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      if (!await settlesWithin(closed, 1500)) {
        child.kill('SIGKILL');
        assert.ok(await settlesWithin(closed, 1500), 'native runtime process did not stop');
      }
    } else if (closed) {
      await settlesWithin(closed, 1500);
    }
    const resolvedRoot = path.resolve(root);
    assert.equal(path.dirname(resolvedRoot), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolvedRoot).startsWith('codex-phone-native-'));
    fs.rmSync(resolvedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const files = ['server.cjs', 'lib/codex-client.cjs', 'lib/phone-tools.cjs',
    'lib/state-store.cjs', 'scripts/list-models.cjs'];
  for (const relative of files) {
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', relative), destination);
  }
  fs.copyFileSync(path.join(__dirname, '../native-ios/Runtime/native-runtime.cjs'), path.join(root, 'native-runtime.cjs'));
  const env = {
    ...process.env,
    CODEX_PHONE_DATA_DIR: path.join(root, 'data'),
    ZHEGUANG_API_KEY: ''
  };
  for (const name of Object.keys(env)) {
    if (/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name)) delete env[name];
  }
  child = spawn(process.execPath, [path.join(root, 'native-runtime.cjs')], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  closed = new Promise(resolve => child.once('close', resolve));
  const endpoint = await new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('native startup timeout')), 8000);
    child.once('error', error => finish(error));
    child.once('exit', code => finish(new Error(`native runtime exited during startup (${code})`)));
    child.stdout.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('CODEX_PHONE_READY ')) continue;
        try {
          finish(null, JSON.parse(line.slice('CODEX_PHONE_READY '.length)));
        } catch (error) {
          finish(error);
        }
      }
    });
    child.stderr.resume();
  });
  assert.match(endpoint.token, /^[a-f0-9]{64}$/);
  assert.ok(Number.isInteger(endpoint.port) && endpoint.port > 0);
  const origin = `http://127.0.0.1:${endpoint.port}`;
  assert.equal((await fetch(`${origin}/api/state`, { signal: AbortSignal.timeout(3000) })).status, 401);
  const headers = { Cookie: `phone_agent=${endpoint.token}` };
  const state = await (await fetch(`${origin}/api/state`, { headers, signal: AbortSignal.timeout(3000) })).json();
  assert.equal(state.configured, false);
  assert.equal(state.capabilities.files, true);
  const create = await fetch(`${origin}/api/sessions`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', 'X-Phone-Agent': '1' },
    body: '{}',
    signal: AbortSignal.timeout(3000)
  });
  assert.equal(create.status, 201);
  const created = await create.json();
  assert.ok(created.session.id);
  const unsafeWrite = await fetch(`${origin}/api/sessions`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(3000)
  });
  assert.equal(unsafeWrite.status, 403);
});
