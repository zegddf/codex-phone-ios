'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// This probes the protocol only. It never creates a thread or calls a model.
function probeCodex({ spawnImpl = spawn, command = 'codex',
  args = ['app-server', '--listen', 'stdio://'], timeoutMs = 25000,
  graceMs = 800, killMs = 500 } = {}) {
  return new Promise((resolve, reject) => {
    let child, lines, watchdog, grace, force, settled = false, closed = false;
    const safeCode = e => ['ENOENT', 'EACCES', 'ENOMEM', 'EPIPE'].includes(e?.code)
      ? ` (${e.code})` : '';
    const fail = (message) => finish(new Error(message));
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      lines?.close();
      if (child && !closed) {
        try { child.stdin.end(); } catch {}
        grace = setTimeout(() => {
          if (closed) return;
          try { child.kill('SIGTERM'); } catch {}
          force = setTimeout(() => {
            if (closed) return;
            try { child.kill('SIGKILL'); } catch {}
            child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
            child.unref?.();
          }, killMs);
        }, graceMs);
      }
      error ? reject(error) : resolve();
    }
    watchdog = setTimeout(() => fail(`APP_SERVER_TIMEOUT after=${timeoutMs}ms`), timeoutMs);
    try {
      child = spawnImpl(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) { fail(`APP_SERVER_SPAWN_ERROR${safeCode(e)}`); return; }
    child.on('error', e => fail(`APP_SERVER_SPAWN_ERROR${safeCode(e)}`));
    child.stdin.on('error', e => fail(`APP_SERVER_STDIN_ERROR${safeCode(e)}`));
    child.stdout.on('error', () => fail('APP_SERVER_STDOUT_ERROR'));
    child.stderr.on('error', () => {});
    child.stderr.resume(); // Discard potentially private startup diagnostics.
    child.on('close', (code, signal) => {
      closed = true;
      clearTimeout(grace); clearTimeout(force);
      const safeSignal = ['SIGABRT', 'SIGSEGV', 'SIGILL', 'SIGBUS', 'SIGKILL', 'SIGTERM', 'SIGPIPE']
        .includes(signal) ? signal : signal ? 'other' : 'none';
      if (!settled) fail(`APP_SERVER_EXIT code=${Number.isInteger(code) ? code : 'none'} signal=${safeSignal}`);
    });
    lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', () => fail('APP_SERVER_STDOUT_ERROR'));
    lines.on('line', line => {
      if (settled || !line.trim()) return;
      let response;
      try { response = JSON.parse(line); } catch { fail('APP_SERVER_PROTOCOL_ERROR'); return; }
      if (response?.id !== 1) return;
      if (response.error) {
        const code = Number.isInteger(response.error.code) ? ` code=${response.error.code}` : '';
        fail(`APP_SERVER_INIT_ERROR${code}`); return;
      }
      if (!response.result || typeof response.result !== 'object' || Array.isArray(response.result)) {
        fail('APP_SERVER_BAD_RESPONSE'); return;
      }
      try {
        child.stdin.write('{"method":"initialized"}\n', e => {
          e ? fail(`APP_SERVER_STDIN_ERROR${safeCode(e)}`) : finish();
        });
      } catch (e) { fail(`APP_SERVER_STDIN_ERROR${safeCode(e)}`); }
    });
    const request = { id: 1, method: 'initialize',
      params: { clientInfo: { name: 'openminis_probe', version: '1.0.0' } } };
    try {
      child.stdin.write(JSON.stringify(request) + '\n', e => {
        if (e) fail(`APP_SERVER_STDIN_ERROR${safeCode(e)}`);
      });
    } catch (e) { fail(`APP_SERVER_STDIN_ERROR${safeCode(e)}`); }
  });
}

module.exports = { probeCodex };
if (require.main === module) {
  probeCodex().then(() => console.log('APP_SERVER_OK'), error => {
    console.error(error.message); process.exitCode = 1;
  });
}
