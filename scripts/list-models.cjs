'use strict';

const DEFAULT_BASE_URL = 'https://api.zheguang.xyz/v1';
const MAX_BYTES = 1024 * 1024;
const MAX_ID_LENGTH = 512;
const UNSAFE_ID = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

class ModelListError extends Error {
  constructor(message) { super(message); this.name = 'ModelListError'; }
}
const fail = message => { throw new ModelListError(message); };

function modelsUrl(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch { fail('MODEL_LIST_INVALID_BASE_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    fail('MODEL_LIST_INVALID_BASE_URL');
  }
  let path = url.pathname.replace(/\/+$/, '');
  path = path.replace(/\/(?:responses|models|chat\/completions)$/, '');
  url.pathname = (path || '/v1') + '/models';
  return url.href;
}

async function readLimited(response, controller) {
  const declared = response.headers?.get('content-length');
  if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_BYTES) {
    controller.abort();
    response.body?.cancel().catch(() => {});
    fail('MODEL_LIST_RESPONSE_TOO_LARGE');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        controller.abort();
        reader.cancel().catch(() => {});
        fail('MODEL_LIST_RESPONSE_TOO_LARGE');
      }
      try { text += decoder.decode(value, { stream: true }); }
      catch { fail('MODEL_LIST_INVALID_JSON'); }
    }
    try { return text + decoder.decode(); }
    catch { fail('MODEL_LIST_INVALID_JSON'); }
  } finally { reader.releaseLock(); }
}

async function listModels({ baseUrl = DEFAULT_BASE_URL, apiKey,
  fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    fail('MODEL_LIST_MISSING_KEY：请先在手机本地设置 ZHEGUANG_API_KEY；本次未发起网络请求。');
  }
  const key = apiKey.trim();
  if (/[\p{Cc}\p{Cf}]/u.test(key) || key.length > 8192) fail('MODEL_LIST_INVALID_KEY');
  const url = modelsUrl(baseUrl);
  if (typeof fetchImpl !== 'function') fail('MODEL_LIST_FETCH_UNAVAILABLE');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('MODEL_LIST_INVALID_TIMEOUT');
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: controller.signal
    });
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      const status = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
        ? `_${response.status}` : '';
      fail(`MODEL_LIST_HTTP_ERROR${status}`);
    }
    const text = await readLimited(response, controller);
    let data;
    try { data = JSON.parse(text); }
    catch { fail('MODEL_LIST_INVALID_JSON'); }
    if (!data || !Array.isArray(data.data) || data.data.some(item => !item || typeof item.id !== 'string')) {
      fail('MODEL_LIST_INVALID_RESPONSE');
    }
    return [...new Set(data.data.map(item => item.id).filter(id =>
      id.trim() && id.length <= MAX_ID_LENGTH && !UNSAFE_ID.test(id)))].sort();
  } catch (error) {
    if (error instanceof ModelListError) throw error;
    fail(timedOut ? 'MODEL_LIST_TIMEOUT' : 'MODEL_LIST_NETWORK_ERROR');
  } finally { clearTimeout(timer); }
}

module.exports = { listModels };
if (require.main === module) {
  listModels({ baseUrl: process.argv[2] || DEFAULT_BASE_URL,
    apiKey: process.env.ZHEGUANG_API_KEY }).then(ids => {
    for (const id of ids) console.log(JSON.stringify(id));
    console.error('模型列表不代表Responses/工具调用已验证');
  }, error => { console.error(error.message); process.exitCode = 1; });
}
