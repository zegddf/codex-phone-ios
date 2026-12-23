'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

const FILE_LIMIT_BYTES = 64 * 1024;
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const LIST_LIMIT = 200;
const NATIVE_COMMANDS = Object.freeze([
  'apple-reminders', 'apple-calendar', 'apple-photos', 'minis-browser-use'
]);
const BLOCKED_NAMES = new Set(['.codex', '.ssh', '.aws', '.gnupg']);
const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;

class ToolFailure extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const definitions = [
  {
    name: 'phone_files',
    description: '在手机专用工作区列出、读取、写入 UTF-8 文件或创建目录。路径必须为工作区内的相对路径；不支持删除或读取凭据目录，单个文件最多 64 KiB。优先用本工具处理文件，避免不兼容的内建 apply_patch。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write', 'mkdir'] },
        path: { type: 'string', description: '相对工作区的路径；列出根目录可用 .' },
        content: { type: 'string', description: 'write 时必需的完整 UTF-8 文件内容' }
      }, required: ['action', 'path']
    }
  },
  {
    name: 'phone_terminal',
    description: '在手机的 Node 客户端运行一条 shell 命令。每次执行前都会向用户展示命令并请求批准，执行位置默认为专用工作区。该命令在客户端环境运行，不是 Codex 的系统沙箱。不要输出密钥或凭据。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        command: { type: 'string', description: '交给 /bin/sh -c 的完整命令' },
        cwd: { type: 'string', description: '工作区内已有目录的相对路径，默认 .' }
      }, required: ['command']
    }
  },
  {
    name: 'phone_native',
    description: '通过 OpenMinis 已安装的原生 CLI 访问手机功能。每次调用前请求用户批准，并受 iOS 权限约束；仅支持指定的四个 CLI。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        command: { type: 'string', enum: NATIVE_COMMANDS.slice() },
        args: { type: 'array', items: { type: 'string' }, maxItems: 64 }
      }, required: ['command', 'args']
    }
  }
];

function createPhoneTools({ workspace, requestApproval, env = process.env, spawnImpl = spawn, timeoutMs = 30000 } = {}) {
  if (typeof workspace !== 'string' || !workspace.trim()) throw new TypeError('workspace is required');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new TypeError('timeoutMs must be positive');
  const configuredRoot = path.resolve(workspace);
  const approve = typeof requestApproval === 'function' ? requestApproval : async () => false;
  const safeEnv = childEnvironment(env);
  // Values are only used for redaction. Neither the values nor the source environment are returned.
  const sensitiveValues = Object.entries(env)
    .filter(([key, value]) => /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key) && typeof value === 'string' && value.length >= 4)
    .map(([, value]) => value).sort((a, b) => b.length - a.length);
  const redact = value => {
    let output = String(value).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    for (const secret of sensitiveValues) output = output.split(secret).join('[REDACTED]');
    return output;
  };
  let canonicalRoot;

  function root() {
    if (!canonicalRoot) {
      fs.mkdirSync(configuredRoot, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(configuredRoot);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail('UNSAFE_WORKSPACE', '工作区必须为真实目录。');
      canonicalRoot = fs.realpathSync(configuredRoot);
    }
    return canonicalRoot;
  }

  function validateParts(value, allowRoot = true) {
    if (typeof value !== 'string' || value.length > 2048 || /[\\:\u0000-\u001f\u007f]/.test(value) || value.startsWith('/')) {
      fail('INVALID_PATH', '请使用工作区内的相对路径。');
    }
    const parts = value.split('/').filter(part => part && part !== '.');
    if (parts.some(part => part === '..' || part.trim() !== part || part.endsWith('.') || blockedName(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      fail('INVALID_PATH', '该路径不在允许的工作区范围内。');
    }
    if (!allowRoot && !parts.length) fail('INVALID_PATH', '请指定文件路径。');
    return parts;
  }

  function resolveChecked(value, { createParents = false, allowMissingLeaf = false, allowRoot = true } = {}) {
    const parts = validateParts(value, allowRoot);
    let current = root();
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index]);
      const leaf = index === parts.length - 1;
      let stat;
      try { stat = fs.lstatSync(current); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (!leaf && createParents) {
          fs.mkdirSync(current, { mode: 0o700 });
          stat = fs.lstatSync(current);
        } else if (leaf && allowMissingLeaf) return { absolute: current, relative: parts.join('/'), missing: true };
        else throw error;
      }
      if (stat.isSymbolicLink()) fail('SYMLINK_REFUSED', '不允许通过符号链接访问文件。');
      if (!leaf && !stat.isDirectory()) fail('NOT_DIRECTORY', '路径中的上级项目不是目录。');
      if (leaf) return { absolute: current, relative: parts.join('/'), stat };
    }
    return { absolute: current, relative: '.', stat: fs.lstatSync(current) };
  }

  function files(args) {
    if (!['list', 'read', 'write', 'mkdir'].includes(args.action)) fail('INVALID_ARGUMENTS', '不支持的文件操作。');
    const destination = resolveChecked(args.path, {
      createParents: args.action === 'write' || args.action === 'mkdir',
      allowMissingLeaf: args.action === 'write' || args.action === 'mkdir',
      allowRoot: args.action === 'list' || args.action === 'mkdir'
    });
    if (args.action === 'mkdir') {
      if (!destination.missing && !destination.stat.isDirectory()) fail('NOT_DIRECTORY', '目标已存在且不是目录。');
      if (destination.missing) fs.mkdirSync(destination.absolute, { mode: 0o700 });
      return { path: destination.relative, created: Boolean(destination.missing) };
    }
    if (args.action === 'list') {
      if (!destination.stat.isDirectory()) fail('NOT_DIRECTORY', '目标不是目录。');
      const entries = [];
      const directory = fs.opendirSync(destination.absolute);
      try {
        let entry;
        while (entries.length <= LIST_LIMIT && (entry = directory.readSync())) {
          if (!blockedName(entry.name) && !entry.name.startsWith('.phone-write-')) entries.push(entry);
        }
      } finally { directory.closeSync(); }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      return {
        path: destination.relative,
        entries: entries.slice(0, LIST_LIMIT).map(entry => ({
          name: entry.name,
          type: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other'
        })),
        truncated: entries.length > LIST_LIMIT
      };
    }
    if (args.action === 'write') {
      if (typeof args.content !== 'string') fail('INVALID_ARGUMENTS', 'write 必须提供 content 字符串。');
      const content = Buffer.from(args.content, 'utf8');
      if (content.length > FILE_LIMIT_BYTES) fail('FILE_TOO_LARGE', '单个文件不能超过 64 KiB。');
      if (!destination.missing && !destination.stat.isFile()) fail('NOT_FILE', '写入目标不是普通文件。');
      const temporary = path.join(path.dirname(destination.absolute), `.phone-write-${randomUUID()}`);
      let descriptor;
      try {
        descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW, 0o600);
        fs.writeFileSync(descriptor, content);
        fs.closeSync(descriptor); descriptor = undefined;
        // Rename replaces the entry itself; it never follows a newly created target symlink.
        fs.renameSync(temporary, destination.absolute);
      } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return { path: destination.relative, bytes: content.length };
    }
    let descriptor;
    try {
      if (!destination.stat.isFile()) fail('NOT_FILE', '目标不是普通文件。');
      descriptor = fs.openSync(destination.absolute, fs.constants.O_RDONLY | NO_FOLLOW | (fs.constants.O_NONBLOCK || 0));
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile()) fail('NOT_FILE', '目标不是普通文件。');
      if (stat.nlink > 1) fail('HARDLINK_REFUSED', '不允许读取具有多个硬链接的文件。');
      if (stat.size > FILE_LIMIT_BYTES) fail('FILE_TOO_LARGE', '单个文件不能超过 64 KiB。');
      const buffer = Buffer.alloc(FILE_LIMIT_BYTES + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const count = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
        if (!count) break;
        bytes += count;
      }
      if (bytes > FILE_LIMIT_BYTES) fail('FILE_TOO_LARGE', '单个文件不能超过 64 KiB。');
      let content;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)); }
      catch { fail('NOT_UTF8', '仅支持读取 UTF-8 文本文件。'); }
      if (content.includes('\0')) fail('NOT_UTF8', '仅支持读取 UTF-8 文本文件。');
      return { path: destination.relative, content, bytes };
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  }

  async function runApproved(params, args, native = false) {
    let executable, commandArgs, display, cwd;
    if (native) {
      if (!NATIVE_COMMANDS.includes(args.command) || !Array.isArray(args.args) || args.args.length > 64 ||
          args.args.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0'))) {
        fail('INVALID_ARGUMENTS', '不支持的原生命令或参数。');
      }
      executable = findExecutable(args.command, safeEnv.PATH);
      if (!executable) fail('NATIVE_UNAVAILABLE', '当前 OpenMinis 中未找到此原生命令。');
      commandArgs = args.args;
      display = [args.command, ...args.args.map(arg => JSON.stringify(arg))].join(' ');
      cwd = root();
    } else {
      if (typeof args.command !== 'string' || !args.command.trim() || Buffer.byteLength(args.command) > 16384 || args.command.includes('\0')) {
        fail('INVALID_ARGUMENTS', '请提供不超过 16 KiB 的命令。');
      }
      const destination = resolveChecked(args.cwd === undefined ? '.' : args.cwd);
      if (!destination.stat.isDirectory()) fail('NOT_DIRECTORY', '命令工作目录不存在。');
      cwd = destination.absolute;
      executable = '/bin/sh'; commandArgs = ['-c', args.command]; display = args.command;
    }
    const allowed = await approve({
      kind: native ? 'native' : 'command',
      title: native ? '允许运行手机原生命令？' : '允许运行终端命令？',
      command: redact(display), cwd,
      threadId: params.threadId, turnId: params.turnId, callId: params.callId
    });
    if (params.signal?.aborted) fail('COMMAND_CANCELLED', '任务已取消。');
    if (allowed !== true) fail('APPROVAL_DENIED', '用户未批准执行此命令。');
    return runProcess(executable, commandArgs, cwd, params.signal);
  }

  function runProcess(executable, args, cwd, signal) {
    return new Promise(resolve => {
      let child, completed = false, outputBytes = 0, timer, killTimer;
      let stdout = [], stderr = [];
      const grouped = process.platform !== 'win32';
      const stop = () => {
        if (!child) return;
        sendSignal('SIGTERM');
        killTimer = setTimeout(() => sendSignal('SIGKILL'), 250);
        killTimer.unref?.();
      };
      const sendSignal = name => {
        if (grouped && Number.isInteger(child?.pid) && child.pid > 1) {
          try { process.kill(-child.pid, name); return; } catch { /* Try the child handle below. */ }
        }
        try { child?.kill(name); } catch { /* Already exited or unsupported signal. */ }
      };
      const finish = result => {
        if (completed) return;
        completed = true; clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const cleanOut = Buffer.from(redact(Buffer.concat(stdout).toString('utf8')));
        const cleanErr = Buffer.from(redact(Buffer.concat(stderr).toString('utf8')));
        const keptOut = cleanOut.subarray(0, OUTPUT_LIMIT_BYTES);
        const keptErr = cleanErr.subarray(0, Math.max(0, OUTPUT_LIMIT_BYTES - keptOut.length));
        resolve({ ...result,
          ...(cleanOut.length + cleanErr.length > OUTPUT_LIMIT_BYTES ? { truncated: true } : {}),
          stdout: keptOut.toString('utf8'), stderr: keptErr.toString('utf8') });
        stdout = []; stderr = [];
      };
      const onAbort = () => {
        finish({ ok: false, error: 'COMMAND_CANCELLED', message: '任务已取消，已请求停止命令。' }); stop();
      };
      const collect = (target, value) => {
        if (completed) return;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        const remaining = OUTPUT_LIMIT_BYTES - outputBytes;
        target.push(chunk.subarray(0, Math.max(remaining, 0)));
        outputBytes += Math.min(chunk.length, Math.max(remaining, 0));
        if (chunk.length > remaining) {
          finish({ ok: false, error: 'OUTPUT_LIMIT', message: '命令输出超过 64 KiB，已请求停止。', truncated: true }); stop();
        }
      };
      if (signal?.aborted) { finish({ ok: false, error: 'COMMAND_CANCELLED', message: '任务已取消。' }); return; }
      try {
        child = spawnImpl(executable, args, {
          cwd, env: { ...safeEnv }, shell: false, windowsHide: true,
          detached: grouped, stdio: ['ignore', 'pipe', 'pipe']
        });
        child.stdout?.on('data', chunk => collect(stdout, chunk));
        child.stderr?.on('data', chunk => collect(stderr, chunk));
        child.on('error', error => finish({ ok: false, error: 'COMMAND_START_FAILED', code: safeErrorCode(error) }));
        child.on('close', (code, signalName) => {
          finish({ ok: code === 0, exitCode: code, signal: signalName || null });
        });
        if (completed) return;
        timer = setTimeout(() => {
          finish({ ok: false, error: 'COMMAND_TIMEOUT', message: '命令执行超时，已请求停止。' }); stop();
        }, timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      } catch (error) { finish({ ok: false, error: 'COMMAND_START_FAILED', code: safeErrorCode(error) }); }
    });
  }

  async function execute(params = {}) {
    try {
      if (params.signal?.aborted) fail('COMMAND_CANCELLED', '任务已取消。');
      let args = params.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { fail('INVALID_ARGUMENTS', '工具参数必须为 JSON 对象。'); } }
      if (!args || typeof args !== 'object' || Array.isArray(args)) fail('INVALID_ARGUMENTS', '工具参数必须为对象。');
      let output;
      if (params.tool === 'phone_files') output = files(args);
      else if (params.tool === 'phone_terminal') output = await runApproved(params, args);
      else if (params.tool === 'phone_native') output = await runApproved(params, args, true);
      else fail('UNKNOWN_TOOL', '未知的手机工具。');
      return { contentItems: [{ type: 'inputText', text: redact(JSON.stringify(output)) }], success: output.ok !== false };
    } catch (error) {
      return {
        contentItems: [{ type: 'inputText', text: JSON.stringify({
          error: error instanceof ToolFailure ? error.code : 'TOOL_FAILED',
          message: error instanceof ToolFailure ? error.message : '工具执行失败。',
          ...(error instanceof ToolFailure ? {} : { code: safeErrorCode(error) })
        }) }], success: false
      };
    }
  }

  function capabilities() {
    return {
      files: true,
      terminal: { available: process.platform !== 'win32' && executableExists('/bin/sh') },
      native: NATIVE_COMMANDS.map(command => ({ command, available: Boolean(findExecutable(command, safeEnv.PATH)) }))
    };
  }

  return { definitions, execute, capabilities };
}

function blockedName(name) {
  const normalized = name.toLowerCase();
  return BLOCKED_NAMES.has(normalized) || normalized === '.env' || normalized.startsWith('.env.');
}
function childEnvironment(source) {
  const result = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USER', 'LOGNAME', 'SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (typeof source[name] === 'string') result[name] = source[name];
  }
  if (!result.PATH) result.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  result.TERM = 'dumb';
  return result;
}
function executableExists(filename) {
  try { fs.accessSync(filename, fs.constants.X_OK); return fs.statSync(filename).isFile(); } catch { return false; }
}
function findExecutable(command, searchPath) {
  for (const directory of String(searchPath || '').split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, command);
    if (executableExists(candidate)) return candidate;
  }
  return null;
}
function safeErrorCode(error) { return /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'UNKNOWN'; }
function fail(code, message) { throw new ToolFailure(code, message); }

module.exports = { createPhoneTools, FILE_LIMIT_BYTES, OUTPUT_LIMIT_BYTES };
