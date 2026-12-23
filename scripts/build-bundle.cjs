'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const FILES = Object.freeze([
  'server.cjs', 'package.json', 'README.md',
  'lib/state-store.cjs', 'lib/codex-client.cjs', 'lib/phone-tools.cjs',
  'scripts/list-models.cjs', 'public/index.html', 'public/app.js', 'public/style.css'
]);

// This function is serialized into the shell file. Keep it self-contained.
async function launchBundle(encoded, expectedFiles) {
  const fs = require('node:fs');
  const path = require('node:path');
  const zlib = require('node:zlib');
  const { randomBytes } = require('node:crypto');
  const MAX_FILE_BYTES = 4 * 1024 * 1024;
  const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

  function fail(message) {
    const error = new Error(message);
    error.bundleMessage = true;
    throw error;
  }
  function statIfPresent(filename) {
    try { return fs.lstatSync(filename); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function checkDirectory(directory, create) {
    const root = path.parse(directory).root;
    let current = root;
    const parts = path.relative(root, directory).split(path.sep).filter(Boolean);
    for (const part of ['', ...parts]) {
      if (part) current = path.join(current, part);
      let stat = statIfPresent(current);
      if (!stat) {
        if (!create) return false;
        fs.mkdirSync(current, { mode: 0o700 });
        stat = fs.lstatSync(current);
      }
      if (stat.isSymbolicLink()) fail('安装路径含符号链接，请换一个普通目录。');
      if (!stat.isDirectory()) fail('安装路径被同名文件占用，请换一个目录。');
    }
    return true;
  }
  function checkDestination(destination) {
    const stat = statIfPresent(destination);
    if (!stat) return;
    if (stat.isSymbolicLink()) fail('目标程序文件是符号链接，已停止覆盖。');
    if (!stat.isFile()) fail('目标程序文件被目录或特殊文件占用，已停止覆盖。');
    if (stat.nlink !== 1) fail('目标程序文件存在硬链接，已停止覆盖。');
  }
  function replaceFile(destination, content) {
    const directory = path.dirname(destination);
    checkDirectory(directory, true);
    checkDestination(destination);
    const temporary = path.join(directory, '.' + path.basename(destination) + '.codex-phone-' + randomBytes(12).toString('hex') + '.tmp');
    let temporaryCreated = false;
    try {
      const descriptor = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0), 0o600);
      temporaryCreated = true;
      try { fs.writeFileSync(descriptor, content); } finally { fs.closeSync(descriptor); }
      checkDirectory(directory, false);
      checkDestination(destination);
      fs.renameSync(temporary, destination);
      temporaryCreated = false;
    } finally {
      if (temporaryCreated) { try { fs.unlinkSync(temporary); } catch {} }
    }
  }
  function unpack() {
    let manifest;
    try {
      if (typeof encoded !== 'string' || encoded.length > MAX_BUNDLE_BYTES) fail('安装包无效或过大，请重新导入。');
      const json = zlib.gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: MAX_BUNDLE_BYTES });
      manifest = JSON.parse(json.toString('utf8'));
    } catch (error) {
      if (error.bundleMessage) throw error;
      fail('安装包损坏，请重新导入 codex-phone.sh。');
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('安装包清单无效。');
    const entries = Object.entries(manifest);
    const expected = new Set(expectedFiles);
    if (entries.length !== expected.size) fail('安装包文件清单不完整。');
    let total = 0;
    return entries.map(([name, encodedContent]) => {
      if (!expected.has(name) || name.includes('\\') || name.includes(':') || /[\x00-\x1f\x7f]/.test(name) || path.posix.isAbsolute(name) || name.split('/').some(part => !part || part === '.' || part === '..')) fail('安装包含无效的文件路径。');
      if (typeof encodedContent !== 'string' || encodedContent.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 || encodedContent.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedContent)) fail('安装包文件内容无效。');
      const content = Buffer.from(encodedContent, 'base64');
      total += content.length;
      if (content.length > MAX_FILE_BYTES || total > MAX_BUNDLE_BYTES || content.toString('base64') !== encodedContent) fail('安装包文件内容无效或过大。');
      return { name, content };
    });
  }

  try {
    if (!Number.isInteger(Number(process.versions.node.split('.')[0])) || Number(process.versions.node.split('.')[0]) < 22) fail('需要 Node.js 22 或更新版本，请先更新 OpenMinis 中的 Node.js。');
    const requested = process.env.PHONE_AGENT_INSTALL_DIR || '/var/minis/workspace/codex-phone';
    if (!path.isAbsolute(requested) || /[\x00-\x1f\x7f]/.test(requested)) fail('安装目录必须是有效的绝对路径。');
    const target = path.resolve(requested);
    if (target === path.parse(target).root) fail('不能直接安装到文件系统根目录。');
    const bundle = unpack();
    checkDirectory(target, true);
    const destinations = bundle.map(entry => {
      const destination = path.resolve(target, entry.name);
      const relative = path.relative(target, destination);
      if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) fail('安装包含无效的文件路径。');
      checkDirectory(path.dirname(destination), false);
      checkDestination(destination);
      return { destination, content: entry.content };
    });
    for (const entry of destinations) replaceFile(entry.destination, entry.content);
    // StateStore reads and writes below this directory. Refuse a pre-existing
    // data link so the app cannot silently persist personal data elsewhere.
    checkDirectory(path.join(target, 'data'), false);
    console.log('Codex 手机程序文件已准备好，正在启动……');
    const application = require(path.join(target, 'server.cjs'));
    if (typeof application.main !== 'function') fail('安装包缺少启动入口，请重新导入。');
    await application.main();
  } catch (error) {
    const messages = {
      EADDRINUSE: '端口已被占用。若已经启动过程序，请打开原来的本地链接；否则请更换 PHONE_AGENT_PORT。',
      EACCES: '安装或启动失败：没有目录访问权限，请换一个可写的安装目录。',
      EPERM: '安装或启动失败：系统拒绝访问，请检查安装目录权限。',
      ENOSPC: '安装或启动失败：手机存储空间不足，请清理后重试。',
      EDQUOT: '安装或启动失败：存储配额已用完，请清理后重试。',
      EROFS: '安装或启动失败：安装目录只读，请换一个可写的目录。'
    };
    console.error(error.bundleMessage ? error.message : messages[error.code] || '安装或启动失败，请重新运行；若仍然失败，请重新导入 codex-phone.sh。');
    process.exitCode = 1;
  }
}

function createBundleScript(payload) {
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload)), { level: 9 }).toString('base64');
  return `#!/bin/sh
# Codex Phone: import this file into OpenMinis, then run it once.
set -eu
if ! command -v node >/dev/null 2>&1; then
  printf '%s\\n' '未找到 Node.js。请先在 OpenMinis 中安装 Node.js 22 或更新版本。' >&2
  exit 1
fi
exec node - <<'CODEX_PHONE_BUNDLE_JS'
'use strict';
(${launchBundle.toString()})('${compressed}', ${JSON.stringify(FILES)});
CODEX_PHONE_BUNDLE_JS
`.replace(/\r\n?/g, '\n');
}

function buildBundle(options = {}) {
  const rootDir = path.resolve(options.rootDir || path.join(__dirname, '..'));
  const outputFile = path.resolve(options.outputFile || path.join(rootDir, 'dist', 'codex-phone.sh'));
  const payload = Object.fromEntries(FILES.map(name => [name, fs.readFileSync(path.join(rootDir, name)).toString('base64')]));
  const script = createBundleScript(payload);
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, script, { mode: 0o700 });
  return { outputFile, bytes: Buffer.byteLength(script), fileCount: FILES.length };
}

module.exports = { FILES, buildBundle, createBundleScript, launchBundle };
if (require.main === module) {
  try {
    const result = buildBundle();
    console.log(`已生成 dist/codex-phone.sh（${result.bytes} 字节，${result.fileCount} 个程序文件，无第三方 npm 依赖）`);
  } catch {
    console.error('生成安装包失败，请检查项目文件是否完整及 dist 目录是否可写。');
    process.exitCode = 1;
  }
}
