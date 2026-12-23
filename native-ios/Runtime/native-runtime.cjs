'use strict';

const { createAgentServer } = require('./server.cjs');

async function main() {
  const app = await createAgentServer({
    port: 0,
    dataDir: process.env.CODEX_PHONE_DATA_DIR || '/opt/codex-phone/data'
  });
  const { url, port } = await app.listen();
  const token = new URL(url).searchParams.get('token');
  // This private pipe is consumed by the native host. It is never copied to
  // the UI, a shell history, a log file, or the model conversation.
  process.stdout.write(`CODEX_PHONE_READY ${JSON.stringify({ port, token })}\n`);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write('CODEX_PHONE_START_FAILED\n');
    process.exitCode = 1;
  });
}

module.exports = { main };
