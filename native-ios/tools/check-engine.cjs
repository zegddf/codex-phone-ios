'use strict';

// Run in a fresh Alpine container with --network none and no system Node.js.
const assert = require('node:assert/strict');
const { CodexClient } = require('../../lib/codex-client.cjs');
const { createAgentServer } = require('../../server.cjs');

async function main() {
  const client = new CodexClient({ cwd: '/tmp', timeoutMs: 15000 });
  let app;
  try {
    await client.start();
    assert.equal(client.state, 'ready');
    app = await createAgentServer({ port: 0, dataDir: '/tmp/codex-phone-check' });
    const { url, port } = await app.listen();
    const token = new URL(url).searchParams.get('token');
    const response = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: { Cookie: `phone_agent=${token}` },
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).configured, false);
    console.log('Bundled Node.js, Codex handshake, and local server passed with networking disabled.');
  } finally {
    await client.close();
    if (app) await app.close();
  }
}

main().catch(error => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
