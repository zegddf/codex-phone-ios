'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listModels } = require('../scripts/list-models.cjs');

const KEY = 'unit-test-not-a-real-key';
const options = fetchImpl => ({ baseUrl: 'https://example.invalid/v1', apiKey: KEY, fetchImpl });
const json = data => new Response(JSON.stringify(data), { status: 200 });

test('deduplicates and sorts all model types without filtering by model family', async () => {
  const ids = ['z-custom', 'gpt-5-codex', 'claude-family', 'embedding-model', 'gpt-5-codex', '中文模型'];
  const result = await listModels(options(async (url, init) => {
    assert.equal(url, 'https://example.invalid/v1/models');
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit'); assert.equal(init.cache, 'no-store');
    assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
    return json({ data: ids.map(id => ({ id })) });
  }));
  assert.deepEqual(result, [...new Set(ids)].sort());
});

test('normalizes a complete responses endpoint without doubling /v1', async () => {
  await listModels({ ...options(async url => {
    assert.equal(url, 'https://example.invalid/v1/models');
    return json({ data: [] });
  }), baseUrl: 'https://example.invalid/v1/responses/' });
});

test('filters empty, control, bidi, newline and overlong IDs while preserving exact valid IDs', async () => {
  const result = await listModels(options(async () => json({ data: [
    '', ' ', 'bad\nline', 'bad\u0085line', 'bad\u202eline', 'bad\u2028line', 'x'.repeat(513),
    'valid-model', 'custom alias'
  ].map(id => ({ id })) })));
  assert.deepEqual(result, ['custom alias', 'valid-model']);
});

test('missing key rejects before making any request', async () => {
  let called = false;
  await assert.rejects(listModels({ fetchImpl: () => { called = true; } }), /MODEL_LIST_MISSING_KEY/);
  assert.equal(called, false);
});

test('a key containing an internal newline rejects without request or echo', async () => {
  let called = false;
  await assert.rejects(listModels({ apiKey: 'private\nsecret', fetchImpl: () => { called = true; } }), {
    message: 'MODEL_LIST_INVALID_KEY'
  });
  assert.equal(called, false);
});

for (const baseUrl of ['http://example.invalid/v1', 'https://name:secret@example.invalid/v1',
  'https://example.invalid/v1?key=private', 'https://example.invalid/v1#private']) {
  test(`rejects unsafe base URL type ${new URL(baseUrl).protocol} without networking`, async () => {
    let called = false;
    await assert.rejects(listModels({ apiKey: KEY, baseUrl, fetchImpl: () => { called = true; } }), {
      message: 'MODEL_LIST_INVALID_BASE_URL'
    });
    assert.equal(called, false);
  });
}

for (const status of [401, 404]) {
  test(`HTTP ${status} exposes no response body or secret`, async () => {
    await assert.rejects(listModels(options(async () => new Response(`private ${KEY}`, { status }))), {
      message: `MODEL_LIST_HTTP_ERROR_${status}`
    });
  });
}

test('malformed JSON is not echoed', async () => {
  await assert.rejects(listModels(options(async () => new Response(`private ${KEY}`))), {
    message: 'MODEL_LIST_INVALID_JSON'
  });
});

for (const payload of [null, [], {}, { data: {} }, { data: [{ id: 123 }] }, { data: [null] }]) {
  test('rejects malformed models response structure', async () => {
    await assert.rejects(listModels(options(async () => json(payload))), {
      message: 'MODEL_LIST_INVALID_RESPONSE'
    });
  });
}

test('rejects an oversized declared body without reading it', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    cancel() { cancelled = true; }
  }), { headers: { 'content-length': String(1024 * 1024 + 1) } });
  await assert.rejects(listModels(options(async () => response)), {
    message: 'MODEL_LIST_RESPONSE_TOO_LARGE'
  });
  assert.equal(cancelled, true);
});

test('enforces the streamed byte limit even without Content-Length', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(600000));
      controller.enqueue(new Uint8Array(600000));
    },
    cancel() { cancelled = true; }
  });
  await assert.rejects(listModels(options(async () => new Response(body))), {
    message: 'MODEL_LIST_RESPONSE_TOO_LARGE'
  });
  assert.equal(cancelled, true);
});

test('network errors are sanitized rather than exposing their message or cause', async () => {
  await assert.rejects(listModels(options(async () => {
    throw new Error(`private ${KEY}`);
  })), error => {
    assert.equal(error.message, 'MODEL_LIST_NETWORK_ERROR');
    assert.equal(error.cause, undefined);
    assert.equal(String(error).includes(KEY), false);
    return true;
  });
});

test('body transport failure is reported as a network error without raw details', async () => {
  const body = new ReadableStream({ start(controller) { controller.error(new Error(KEY)); } });
  await assert.rejects(listModels(options(async () => new Response(body))), {
    message: 'MODEL_LIST_NETWORK_ERROR'
  });
});

test('invalid UTF-8 is rejected safely', async () => {
  await assert.rejects(listModels(options(async () => new Response(new Uint8Array([0xff])))), {
    message: 'MODEL_LIST_INVALID_JSON'
  });
});

test('timeout aborts the request and returns a fixed diagnostic', async () => {
  let aborted = false;
  await assert.rejects(listModels({ ...options((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true; reject(new Error(`private ${KEY}`));
    }, { once: true });
  })), timeoutMs: 5 }), { message: 'MODEL_LIST_TIMEOUT' });
  assert.equal(aborted, true);
});
