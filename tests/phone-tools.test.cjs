'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');
const { createPhoneTools, FILE_LIMIT_BYTES, OUTPUT_LIMIT_BYTES } = require('../lib/phone-tools.cjs');

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-tools-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const tools = createPhoneTools({ workspace, env: { PATH: '', HOME: directory }, ...options });
  return { directory, workspace, ...tools };
}
const call = (tools, tool, args, extra = {}) => tools.execute({ tool, arguments: args, threadId: 'thread-1', turnId: 'turn-1', callId: 'call-1', ...extra });
const contents = result => JSON.parse(result.contentItems[0].text);
const file = (tools, action, filename, content) => call(tools, 'phone_files', { action, path: filename, ...(content === undefined ? {} : { content }) });

function fakeProcess(run) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.signals = [];
  child.kill = signal => { child.signals.push(signal); return true; };
  setImmediate(() => run?.(child));
  return child;
}

test('registers three dynamic tools with explicit object schemas', t => {
  const tools = fixture(t);
  assert.deepEqual(tools.definitions.map(item => item.name), ['phone_files', 'phone_terminal', 'phone_native']);
  for (const item of tools.definitions) {
    assert.equal(item.inputSchema.type, 'object');
    assert.equal(item.inputSchema.additionalProperties, false);
  }
});

test('creates a workspace, writes nested UTF-8 files and reads exact contents', async t => {
  const tools = fixture(t);
  const write = await file(tools, 'write', '项目/notes.md', '我的任务\n');
  assert.equal(write.success, true);
  assert.equal(contents(write).bytes, Buffer.byteLength('我的任务\n'));
  const read = await file(tools, 'read', '项目/notes.md');
  assert.equal(read.success, true);
  assert.equal(contents(read).content, '我的任务\n');
  assert.equal(fs.readFileSync(path.join(tools.workspace, '项目/notes.md'), 'utf8'), '我的任务\n');
});

test('writes replace existing contents without appending', async t => {
  const tools = fixture(t);
  await file(tools, 'write', 'data.txt', 'old content');
  await file(tools, 'write', 'data.txt', 'new');
  assert.equal(contents(await file(tools, 'read', 'data.txt')).content, 'new');
  assert.deepEqual(fs.readdirSync(tools.workspace), ['data.txt']);
});

test('mkdir and list report normal entries while omitting credential directories', async t => {
  const tools = fixture(t);
  await file(tools, 'mkdir', 'folder/sub');
  await file(tools, 'write', 'hello.txt', 'hello');
  fs.mkdirSync(path.join(tools.workspace, '.codex'));
  fs.writeFileSync(path.join(tools.workspace, '.env'), 'PRIVATE');
  const listed = contents(await file(tools, 'list', '.'));
  assert.deepEqual(listed.entries, [{ name: 'folder', type: 'directory' }, { name: 'hello.txt', type: 'file' }]);
  assert.equal(listed.truncated, false);
});

test('refuses absolute paths, traversal, ADS, credential paths and Windows aliases', async t => {
  const tools = fixture(t);
  for (const filename of ['/etc/passwd', 'C:/private.txt', 'C:\\private.txt', '\\server\\share', '../private', 'a/../../private',
    'file.txt:stream', 'x\0y', 'x\ny', '.codex/config.toml', 'a/.CoDeX/auth.json', '.env', '.env.production', 'file.', 'folder /name', 'NUL', 'con.txt']) {
    const result = await file(tools, 'write', filename, 'forbidden');
    assert.equal(result.success, false, filename);
    assert.equal(contents(result).error, 'INVALID_PATH', filename);
  }
  assert.equal(fs.existsSync(tools.workspace), false);
});

test('root paths are allowed only for directory operations', async t => {
  const tools = fixture(t);
  assert.equal((await file(tools, 'mkdir', '.')).success, true);
  assert.equal((await file(tools, 'list', '')).success, true);
  assert.equal(contents(await file(tools, 'write', '.', 'bad')).error, 'INVALID_PATH');
  assert.equal(contents(await file(tools, 'read', '')).error, 'INVALID_PATH');
});

test('refuses symlink directory traversal', async t => {
  const tools = fixture(t);
  await file(tools, 'mkdir', '.');
  const outside = path.join(tools.directory, 'outside');
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-data');
  try {
    fs.symlinkSync(outside, path.join(tools.workspace, 'link'), 'junction');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('directory symlink creation is unavailable'); return; }
    throw error;
  }
  for (const [action, filename, content] of [['read', 'link/secret.txt'], ['write', 'link/new.txt', 'x'], ['list', 'link'], ['mkdir', 'link/new']]) {
    assert.equal(contents(await file(tools, action, filename, content)).error, 'SYMLINK_REFUSED');
  }
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'outside-data');
  assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
});

test('refuses symlink file leaves', async t => {
  const tools = fixture(t);
  await file(tools, 'mkdir', '.');
  const outside = path.join(tools.directory, 'outside.txt'); fs.writeFileSync(outside, 'private');
  try { fs.symlinkSync(outside, path.join(tools.workspace, 'linked'), 'file'); }
  catch (error) { if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('file symlink creation is unavailable'); return; } throw error; }
  assert.equal(contents(await file(tools, 'read', 'linked')).error, 'SYMLINK_REFUSED');
  assert.equal(contents(await file(tools, 'write', 'linked', 'bad')).error, 'SYMLINK_REFUSED');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'private');
});

test('refuses a symlink workspace itself', async t => {
  const tools = fixture(t);
  const outside = path.join(tools.directory, 'outside'); fs.mkdirSync(outside);
  try { fs.symlinkSync(outside, tools.workspace, 'junction'); }
  catch (error) { if (error.code === 'EPERM') { t.skip('symlinks unavailable'); return; } throw error; }
  assert.equal(contents(await file(tools, 'list', '.')).error, 'UNSAFE_WORKSPACE');
});

test('reads reject hardlinks, while atomic writes do not mutate another hardlink', async t => {
  const tools = fixture(t);
  await file(tools, 'mkdir', '.');
  const outside = path.join(tools.directory, 'outside.txt'); fs.writeFileSync(outside, 'private');
  fs.linkSync(outside, path.join(tools.workspace, 'linked.txt'));
  assert.equal(contents(await file(tools, 'read', 'linked.txt')).error, 'HARDLINK_REFUSED');
  assert.equal((await file(tools, 'write', 'linked.txt', 'workspace')).success, true);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'private');
  assert.equal(contents(await file(tools, 'read', 'linked.txt')).content, 'workspace');
});

test('bounds file reads and writes and refuses binary contents', async t => {
  const tools = fixture(t);
  assert.equal(contents(await file(tools, 'write', 'huge', 'x'.repeat(FILE_LIMIT_BYTES + 1))).error, 'FILE_TOO_LARGE');
  fs.writeFileSync(path.join(tools.workspace, 'huge'), Buffer.alloc(FILE_LIMIT_BYTES + 1));
  assert.equal(contents(await file(tools, 'read', 'huge')).error, 'FILE_TOO_LARGE');
  fs.writeFileSync(path.join(tools.workspace, 'invalid'), Buffer.from([0xff, 0xfe]));
  assert.equal(contents(await file(tools, 'read', 'invalid')).error, 'NOT_UTF8');
  fs.writeFileSync(path.join(tools.workspace, 'null-byte.bin'), 'a\0b');
  assert.equal(contents(await file(tools, 'read', 'null-byte.bin')).error, 'NOT_UTF8');
});

test('directory results stop at 200 entries', async t => {
  const tools = fixture(t);
  await file(tools, 'mkdir', '.');
  for (let index = 0; index < 205; index++) fs.writeFileSync(path.join(tools.workspace, `file-${index}`), '');
  const result = contents(await file(tools, 'list', '.'));
  assert.equal(result.entries.length, 200); assert.equal(result.truncated, true);
});

test('raw filesystem errors do not expose private absolute paths', async t => {
  const tools = fixture(t);
  const result = await file(tools, 'read', 'missing');
  assert.equal(result.success, false);
  assert.equal(contents(result).code, 'ENOENT');
  assert.equal(result.contentItems[0].text.includes(tools.directory), false);
});

test('rejects malformed arguments and unknown tools', async t => {
  const tools = fixture(t);
  for (const args of ['not-json', null, [], '5']) {
    assert.equal(contents(await call(tools, 'phone_files', args)).error, 'INVALID_ARGUMENTS');
  }
  assert.equal(contents(await call(tools, 'unknown', {})).error, 'UNKNOWN_TOOL');
  assert.equal((await call(tools, 'phone_files', JSON.stringify({ action: 'list', path: '.' }))).success, true);
});

test('denied terminal approvals never spawn a child process', async t => {
  let calls = 0, approval;
  const tools = fixture(t, { spawnImpl() { calls++; }, requestApproval: async value => { approval = value; return false; } });
  const result = await call(tools, 'phone_terminal', { command: 'echo hello' });
  assert.equal(contents(result).error, 'APPROVAL_DENIED'); assert.equal(calls, 0);
  assert.equal(approval.command, 'echo hello'); assert.equal(approval.threadId, 'thread-1');
  assert.equal(approval.kind, 'command');
});

test('approval requires literal true and defaults to rejection', async t => {
  let calls = 0;
  const first = fixture(t, { spawnImpl() { calls++; } });
  const second = fixture(t, { spawnImpl() { calls++; }, requestApproval: async () => ({ allowed: true }) });
  assert.equal(contents(await call(first, 'phone_terminal', { command: 'echo x' })).error, 'APPROVAL_DENIED');
  assert.equal(contents(await call(second, 'phone_terminal', { command: 'echo x' })).error, 'APPROVAL_DENIED');
  assert.equal(calls, 0);
});

test('approved commands use an argument array, scoped cwd and a cleaned environment', async t => {
  let invocation;
  const tools = fixture(t, {
    env: { PATH: '/bin', HOME: '/home/test', LANG: 'zh_CN.UTF-8', ZHEGUANG_API_KEY: 'fake-key-never-print', SOME_TOKEN: 'fake-token-never-print', CUSTOM: 'unneeded' },
    requestApproval: async () => true,
    spawnImpl(executable, args, options) {
      invocation = { executable, args, options };
      return fakeProcess(child => { child.stdout.write('\u001b[31mhello fake-key-never-print\u001b[0m'); child.emit('close', 0, null); });
    }
  });
  await file(tools, 'mkdir', 'project');
  const result = await call(tools, 'phone_terminal', { command: 'printf hello', cwd: 'project' });
  assert.equal(result.success, true);
  assert.equal(invocation.executable, '/bin/sh'); assert.deepEqual(invocation.args, ['-c', 'printf hello']);
  assert.equal(invocation.options.cwd, path.join(fs.realpathSync(tools.workspace), 'project'));
  assert.equal(invocation.options.shell, false);
  assert.deepEqual(Object.keys(invocation.options.env).sort(), ['HOME', 'LANG', 'PATH', 'TERM']);
  assert.equal(contents(result).stdout, 'hello [REDACTED]');
});

test('terminal cwd traversal and invalid commands are rejected before approval', async t => {
  let approvals = 0;
  const tools = fixture(t, { requestApproval: async () => { approvals++; return true; } });
  assert.equal(contents(await call(tools, 'phone_terminal', { command: 'pwd', cwd: '../' })).error, 'INVALID_PATH');
  for (const command of ['', 'x\0y', 'x'.repeat(16385)]) {
    assert.equal(contents(await call(tools, 'phone_terminal', { command })).error, 'INVALID_ARGUMENTS');
  }
  assert.equal(approvals, 0);
});

test('native tools reject arbitrary executables and unavailable commands', async t => {
  let approvals = 0, spawns = 0;
  const tools = fixture(t, { requestApproval: async () => { approvals++; return true; }, spawnImpl() { spawns++; }, env: { PATH: '' } });
  assert.equal(contents(await call(tools, 'phone_native', { command: 'sh', args: ['-c', 'echo x'] })).error, 'INVALID_ARGUMENTS');
  assert.equal(contents(await call(tools, 'phone_native', { command: 'apple-photos', args: [] })).error, 'NATIVE_UNAVAILABLE');
  assert.equal(approvals, 0); assert.equal(spawns, 0);
});

test('available native tools run without shell interpolation after approval', async t => {
  const binaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-native-test-'));
  t.after(() => fs.rmSync(binaryDirectory, { recursive: true, force: true }));
  const executable = path.join(binaryDirectory, 'apple-reminders'); fs.writeFileSync(executable, '', { mode: 0o700 });
  let invocation, approval;
  const tools = fixture(t, {
    env: { PATH: binaryDirectory }, requestApproval: async value => { approval = value; return true; },
    spawnImpl(command, args, options) {
      invocation = { command, args, options };
      return fakeProcess(child => { child.stdout.write('[]'); child.emit('close', 0, null); });
    }
  });
  assert.equal(tools.capabilities().native.find(item => item.command === 'apple-reminders').available, true);
  assert.equal(tools.capabilities().native.find(item => item.command === 'apple-calendar').available, false);
  const result = await call(tools, 'phone_native', { command: 'apple-reminders', args: ['list', '$(do-not-execute)'] });
  assert.equal(result.success, true); assert.equal(approval.kind, 'native');
  assert.equal(invocation.command, executable);
  assert.deepEqual(invocation.args, ['list', '$(do-not-execute)']); assert.equal(invocation.options.shell, false);
});

test('excess process output is bounded and triggers process termination', async t => {
  let child;
  const tools = fixture(t, { requestApproval: async () => true, spawnImpl() {
    child = fakeProcess(proc => proc.stdout.write(Buffer.alloc(OUTPUT_LIMIT_BYTES + 1, 120))); return child;
  } });
  const result = await call(tools, 'phone_terminal', { command: 'large-output' });
  const output = contents(result);
  assert.equal(output.error, 'OUTPUT_LIMIT'); assert.equal(output.truncated, true);
  assert.ok(Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) <= OUTPUT_LIMIT_BYTES);
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('timeouts return a controlled failure and request termination', async t => {
  let child;
  const tools = fixture(t, { timeoutMs: 10, requestApproval: async () => true, spawnImpl() { child = fakeProcess(); return child; } });
  const result = await call(tools, 'phone_terminal', { command: 'hang' });
  assert.equal(contents(result).error, 'COMMAND_TIMEOUT'); assert.equal(result.success, false);
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('spawn errors are returned as error codes without raw messages', async t => {
  const tools = fixture(t, { requestApproval: async () => true, spawnImpl() {
    throw Object.assign(new Error('private-path and secret'), { code: 'ENOENT' });
  } });
  const output = contents(await call(tools, 'phone_terminal', { command: 'missing' }));
  assert.equal(output.error, 'COMMAND_START_FAILED'); assert.equal(output.code, 'ENOENT');
  assert.equal(JSON.stringify(output).includes('private-path'), false);
});

test('already aborted requests neither ask for approval nor spawn', async t => {
  const controller = new AbortController(); controller.abort();
  let calls = 0;
  const tools = fixture(t, { requestApproval: async () => { calls++; return true; }, spawnImpl() { calls++; } });
  const result = await call(tools, 'phone_terminal', { command: 'pwd' }, { signal: controller.signal });
  assert.equal(contents(result).error, 'COMMAND_CANCELLED'); assert.equal(calls, 0);
  assert.equal(fs.existsSync(tools.workspace), false);
});

test('an abort while awaiting approval prevents the eventual approved command from starting', async t => {
  const controller = new AbortController(); let spawns = 0;
  const tools = fixture(t, {
    requestApproval: async () => { controller.abort(); return true; },
    spawnImpl() { spawns++; }
  });
  const result = await call(tools, 'phone_terminal', { command: 'pwd' }, { signal: controller.signal });
  assert.equal(contents(result).error, 'COMMAND_CANCELLED'); assert.equal(spawns, 0);
});

test('aborting a running mocked command requests termination', async t => {
  const controller = new AbortController(); let child;
  const tools = fixture(t, { requestApproval: async () => true, spawnImpl() {
    child = fakeProcess(() => controller.abort()); return child;
  } });
  const result = await call(tools, 'phone_terminal', { command: 'hang' }, { signal: controller.signal });
  assert.equal(contents(result).error, 'COMMAND_CANCELLED');
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('a real child process is terminated after its timeout', { timeout: 10000 }, async t => {
  let child, closed;
  const tools = fixture(t, { timeoutMs: 150, requestApproval: async () => true, spawnImpl(_command, _args, options) {
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
    closed = once(child, 'close'); return child;
  } });
  const result = await call(tools, 'phone_terminal', { command: 'real-timeout-test' });
  assert.equal(contents(result).error, 'COMMAND_TIMEOUT');
  await closed; assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test('a real running child process is terminated on cancellation', { timeout: 10000 }, async t => {
  const controller = new AbortController(); let child, closed;
  const tools = fixture(t, { requestApproval: async () => true, spawnImpl(_command, _args, options) {
    child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], options);
    closed = once(child, 'close'); child.stdout.once('data', () => controller.abort()); return child;
  } });
  const result = await call(tools, 'phone_terminal', { command: 'real-abort-test' }, { signal: controller.signal });
  assert.equal(contents(result).error, 'COMMAND_CANCELLED');
  await closed; assert.ok(child.exitCode !== null || child.signalCode !== null);
});
