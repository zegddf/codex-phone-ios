'use strict';

// Optional integration check. Requires a real `codex` on PATH, but never uses
// the user's CODEX_HOME, provider, API key, workspace, or a remote model server.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { CodexClient } = require('../lib/codex-client.cjs');

const KEY = 'protocol-only-fake-key';
const MARKER = 'CODEX_DYNAMIC_TOOL_ROUNDTRIP_OK';
const FILE_TEXT = 'Written through the official Codex agent loop.\n';

function isolatedEnvironment(home) {
  const environment = {};
  for (const name of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec',
    'TEMP', 'TMP', 'LANG', 'LC_ALL', 'TERM', 'LOCALAPPDATA', 'APPDATA']) {
    if (process.env[name]) environment[name] = process.env[name];
  }
  return Object.assign(environment, {
    CODEX_HOME: path.join(home, 'codex'), HOME: home, USERPROFILE: home,
    CODEX_TEST_API_KEY: KEY,
    // Explicitly avoid inheriting proxy and authentication configuration.
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost'
  });
}

function event(response, type, fields) {
  response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
}

function streamResponse(response, index, item) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const base = { id: `resp_local_${index}`, object: 'response', created_at: 1700000000,
    model: 'gpt-5.3-codex', status: 'in_progress', output: [] };
  event(response, 'response.created', { response: base });
  event(response, 'response.output_item.added', { output_index: 0,
    item: item.type === 'function_call' ? { ...item, arguments: '' }
      : { ...item, status: 'in_progress', content: [] } });
  if (item.type === 'function_call') {
    event(response, 'response.function_call_arguments.delta', {
      output_index: 0, item_id: item.id, delta: item.arguments });
    event(response, 'response.function_call_arguments.done', {
      output_index: 0, item_id: item.id, arguments: item.arguments });
  } else {
    const part = item.content[0];
    event(response, 'response.content_part.added', {
      output_index: 0, content_index: 0, item_id: item.id, part: { ...part, text: '' } });
    event(response, 'response.output_text.delta', {
      output_index: 0, content_index: 0, item_id: item.id, delta: part.text });
    event(response, 'response.output_text.done', {
      output_index: 0, content_index: 0, item_id: item.id, text: part.text });
    event(response, 'response.content_part.done', {
      output_index: 0, content_index: 0, item_id: item.id, part });
  }
  event(response, 'response.output_item.done', { output_index: 0, item });
  event(response, 'response.completed', { response: { ...base, status: 'completed',
    output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
  response.end();
}

function flattenTools(tools) {
  return (tools || []).flatMap(tool => tool.type === 'namespace'
    ? (tool.tools || []).map(nested => ({ ...nested, namespace: tool.name })) : [tool]);
}

async function run() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-phone-protocol-'));
  const workspace = path.join(temp, 'workspace');
  const home = path.join(temp, 'codex');
  await fs.mkdir(workspace); await fs.mkdir(home);
  let client, calls = 0, toolCalls = 0, seenOutputs = 0;
  let serviceError;
  const service = http.createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST', 'Unexpected local API method');
      assert.equal(request.url, '/v1/responses', 'Unexpected local API route');
      assert.equal(request.headers.authorization, `Bearer ${KEY}`);
      let bytes = 0; const chunks = [];
      for await (const chunk of request) {
        bytes += chunk.length;
        assert.ok(bytes <= 2 * 1024 * 1024, 'Local request exceeds integration-test limit');
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks));
      assert.equal(input.model, 'gpt-5.3-codex');
      calls++;
      assert.ok(calls <= 4, 'Agent made an unexpected extra model request');
      if (calls % 2 === 1) {
        const registered = flattenTools(input.tools).find(tool => tool.name === 'phone_files');
        assert.ok(registered, 'Dynamic tool missing from the real Responses request');
        const item = { id: `fc_local_${calls}`, type: 'function_call', call_id: `call_local_${calls}`,
          name: registered.namespace ? `${registered.namespace}.${registered.name}` : registered.name,
          arguments: JSON.stringify({ action: 'write', path: 'roundtrip.txt', content: FILE_TEXT }) };
        streamResponse(response, calls, item);
      } else {
        const output = (input.input || []).find(item =>
          item.type === 'function_call_output' && item.call_id === `call_local_${calls - 1}`);
        assert.ok(output, 'Client tool output was not sent back to Responses');
        assert.match(JSON.stringify(output.output), /FILE_WRITTEN/);
        seenOutputs++;
        streamResponse(response, calls, {
          id: `msg_local_${calls}`, type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: MARKER, annotations: [] }]
        });
      }
    } catch (error) {
      serviceError = error;
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Local protocol fixture failed' } }));
    }
  });
  try {
    await new Promise((resolve, reject) => {
      service.once('error', reject); service.listen(0, '127.0.0.1', resolve);
    });
    const baseURL = `http://127.0.0.1:${service.address().port}/v1`;
    await fs.writeFile(path.join(home, 'config.toml'), [
      'model = "gpt-5.3-codex"', 'model_provider = "protocol_mock"',
      'approval_policy = "on-request"', 'sandbox_mode = "workspace-write"',
      '[features]', 'shell_tool = false', '[analytics]', 'enabled = false',
      '[model_providers.protocol_mock]', 'name = "Local Protocol Fixture"',
      `base_url = "${baseURL}"`, 'wire_api = "responses"',
      'env_key = "CODEX_TEST_API_KEY"', 'requires_openai_auth = false',
      'request_max_retries = 0', 'stream_max_retries = 0', ''
    ].join('\n'));
    const definition = { name: 'phone_files', description: 'Write a local integration fixture file.',
      inputSchema: { type: 'object', additionalProperties: false,
        properties: { action: { type: 'string', enum: ['write'] }, path: { type: 'string' },
          content: { type: 'string' } }, required: ['action', 'path', 'content'] } };
    const clientOptions = { cwd: workspace, env: isolatedEnvironment(temp), tools: [definition],
      configOverrides: { model_provider: 'protocol_mock',
        'model_providers.protocol_mock': { name: 'Local Protocol Fixture', base_url: baseURL,
          wire_api: 'responses', env_key: 'CODEX_TEST_API_KEY', requires_openai_auth: false,
          request_max_retries: 0, stream_max_retries: 0 } },
      executeTool: async params => {
        assert.equal(params.tool, 'phone_files');
        assert.deepEqual(params.arguments, { action: 'write', path: 'roundtrip.txt', content: FILE_TEXT });
        toolCalls++;
        await fs.writeFile(path.join(workspace, 'roundtrip.txt'), params.arguments.content);
        return { contentItems: [{ type: 'inputText', text: 'FILE_WRITTEN' }], success: true };
      }
    };
    async function runFixtureTurn(threadId) {
      let receivedText = '';
      let rejectCompleted;
      const completed = new Promise((resolve, reject) => {
        rejectCompleted = reject;
        client.on('event', ({ method, params }) => {
          if (method === 'item/agentMessage/delta') receivedText += params.delta || '';
          if (method === 'turn/completed') resolve(params.turn);
        });
        client.on('status', status => {
          if (status.state === 'failed') reject(new Error(status.message));
        });
      });
      completed.catch(() => {});
      const watchdog = setTimeout(() => rejectCompleted(new Error('PROTOCOL_INTEGRATION_TIMEOUT')), 30000);
      try {
        await client.startTurn(threadId,
          'Use phone_files to write roundtrip.txt with the requested fixture content, then report completion.');
        const turn = await completed;
        if (serviceError) throw serviceError;
        assert.equal(turn.status, 'completed');
        assert.equal(await fs.readFile(path.join(workspace, 'roundtrip.txt'), 'utf8'), FILE_TEXT);
        assert.equal(receivedText, MARKER);
      } finally { clearTimeout(watchdog); }
    }
    client = new CodexClient(clientOptions);
    await client.start();
    console.log('REAL_CODEX_INITIALIZE_OK');
    const started = await client.createThread({ model: 'gpt-5.3-codex' });
    assert.ok(started.thread?.id, 'thread/start did not return a real thread ID');
    console.log('REAL_CODEX_DYNAMIC_TOOLS_REGISTERED');
    await runFixtureTurn(started.thread.id);
    assert.equal(calls, 2); assert.equal(toolCalls, 1); assert.equal(seenOutputs, 1);
    console.log('REAL_CODEX_DYNAMIC_TOOL_FILE_WRITTEN');
    await client.close();
    client = new CodexClient(clientOptions);
    const resumed = await client.resumeThread(started.thread.id, { model: 'gpt-5.3-codex' });
    assert.equal(resumed.thread.id, started.thread.id);
    await runFixtureTurn(started.thread.id);
    assert.equal(calls, 4); assert.equal(toolCalls, 2); assert.equal(seenOutputs, 2);
    console.log('REAL_CODEX_RESTART_RESUME_TOOLS_OK');
    console.log(MARKER);
    return { calls, toolCalls };
  } finally {
    await client?.close();
    await new Promise(resolve => { service.closeAllConnections(); service.close(resolve); });
    await fs.rm(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  run().catch(error => {
    // Only this script's fixture assertions and already-redacted client errors
    // are surfaced. Real provider/CLI stderr is never forwarded.
    console.error(`PROTOCOL_INTEGRATION_FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { run };
