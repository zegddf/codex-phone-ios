'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const zlib = require('node:zlib');
const { FILES } = require('../scripts/build-bundle.cjs');

function fixture(t) {
  // macOS exposes its temporary directory through /var -> /private/var.
  // Use the canonical directory so the installer can reject actual symlinks.
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temporaryRoot, 'codex-phone-bundle-'));
  const target = path.join(base, 'install');
  fs.mkdirSync(target);
  t.after(() => {
    assert.equal(path.dirname(base), temporaryRoot);
    assert.ok(path.basename(base).startsWith('codex-phone-bundle-'));
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, target };
}

function invoke(target, overrides = {}) {
  const manifest = Object.fromEntries(FILES.map(name => [name,
    Buffer.from(name === 'server.cjs'
      ? "module.exports.main = async () => require('node:fs').writeFileSync(require('node:path').join(__dirname, 'started.txt'), 'started');\n"
      : `fixture: ${name}\n`).toString('base64')]));
  const modulePath = path.resolve(__dirname, '../scripts/build-bundle.cjs');
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(manifest))).toString('base64');
  const source = `require(${JSON.stringify(modulePath)}).launchBundle(${JSON.stringify(compressed)}, ${JSON.stringify(FILES)});`;
  return spawnSync(process.execPath, ['-e', source], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PHONE_AGENT_INSTALL_DIR: target, ...overrides }
  });
}

test('single-file installer extracts files, preserves data and invokes the bundled server', t => {
  const { target } = fixture(t);
  fs.mkdirSync(path.join(target, 'data'));
  fs.writeFileSync(path.join(target, 'data', 'keep.json'), '{"keep":true}');
  fs.writeFileSync(path.join(target, 'server.cjs'), 'old contents');

  const result = invoke(target);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /正在启动/);
  assert.equal(fs.readFileSync(path.join(target, 'data', 'keep.json'), 'utf8'), '{"keep":true}');
  assert.equal(fs.readFileSync(path.join(target, 'started.txt'), 'utf8'), 'started');
  for (const file of FILES) assert.ok(fs.statSync(path.join(target, file)).isFile(), file);
});

test('single-file installer stops before changing a linked program file', t => {
  const { base, target } = fixture(t);
  const outside = path.join(base, 'outside.cjs');
  fs.writeFileSync(outside, 'outside data');
  try { fs.linkSync(outside, path.join(target, 'server.cjs')); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip('hard link creation is unavailable'); throw error; }

  const result = invoke(target);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /硬链接/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside data');
  assert.equal(fs.existsSync(path.join(target, 'started.txt')), false);
});

test('single-file installer rejects a non-directory data destination before startup', t => {
  const { target } = fixture(t);
  const destination = path.join(target, 'data');
  fs.writeFileSync(destination, 'keep this file');

  const result = invoke(target);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /目录/);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'keep this file');
  assert.equal(fs.existsSync(path.join(target, 'started.txt')), false);
});
