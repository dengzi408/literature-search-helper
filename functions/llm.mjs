/* OpenAI 兼容的对话补全客户端。
   站点不绑定具体厂商:只要接口符合 /chat/completions,填上 base URL、模型名和 key 就能用。
   默认值是硅基流动的 DeepSeek Flash;换服务商时改这两个环境变量 LLM_BASE_URL 与 LLM_MODEL 即可。 */

export const DEFAULT_BASE_URL = 'https://api.siliconflow.cn/v1';
export const DEFAULT_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash';

/* 瞬时故障(限流 429、网关 5xx、超时)自动重试的上限与退避节奏。
   永久故障(401/403/402/404)不重试;退避带抖动,避免多批同时重试再次撞上限流。 */
const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 700;
const RETRY_MAX_MS = 5000;
const MIN_ATTEMPT_MS = 1500;

export class LlmError extends Error {
  constructor(code, status = 503, outcome = 'unknown') {
    super(code);
    this.name = 'LlmError';
    this.code = code;
    this.status = status;
    this.outcome = outcome;
    this.retryable = false;
    this.retryAfterMs = 0;
  }
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/* key 只在服务端读;base 去掉末尾斜杠,容许用户填成 .../v4/ 这种形式 */
export function readLlmConfig(readEnv) {
  const base = (clean(readEnv('LLM_BASE_URL')) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  return {
    key: clean(readEnv('LLM_API_KEY')),
    base,
    model: clean(readEnv('LLM_MODEL')) || DEFAULT_MODEL,
  };
}

async function failure(response) {
  try { await response.body?.cancel(); } catch { /* 丢掉响应体 */ }
  const status = response.status;
  const code = status === 401 || status === 403 ? 'llm_unauthorized'
    : status === 402 ? 'ai_quota_exhausted'
    : status === 429 ? 'ai_rate_limited'
    : status === 404 ? 'llm_model_not_found'
    : 'llm_request_failed';
  const error = new LlmError(code, status === 429 ? 429 : 502, 'rejected');
  error.retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
  const retryAfter = Number(response.headers.get('retry-after'));
  error.retryAfterMs = isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0;
  return error;
}

/* options 允许按动作收紧输出:responseFormat='json_object' 强制合法 JSON,
   temperature/maxTokens 覆盖默认值。不传时保持原行为(0.2 / 4096),不影响 screen 等动作。 */
function requestBody(config, system, prompt, stream, options = {}) {
  const body = {
    model: config.model,
    stream,
    temperature: typeof options.temperature === 'number' ? options.temperature : 0.2,
    // 显式给足输出预算:推理型模型会把一部分额度花在思考上,不给上限时容易把 JSON 截断
    max_tokens: typeof options.maxTokens === 'number' ? options.maxTokens : 4096,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
  };
  if (options.responseFormat === 'json_object') body.response_format = { type: 'json_object' };
  return JSON.stringify(body);
}

function headers(config, stream) {
  return {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + config.key,
    Accept: stream ? 'text/event-stream' : 'application/json',
  };
}

function isRetryable(error) {
  return !!(error && error.retryable === true);
}

function backoffMs(attempt, retryAfterMs) {
  if (retryAfterMs && retryAfterMs > 0) return Math.min(retryAfterMs, RETRY_MAX_MS);
  const exponential = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, attempt));
  return exponential + Math.floor(Math.random() * 300);
}

/* 可被外部信号打断的退避等待:取消时立刻抛出,不再空等 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new LlmError('ai_timeout', 504, 'rejected')); return; }
    const onAbort = () => { clearTimeout(timer); reject(new LlmError('ai_timeout', 504, 'rejected')); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/* 单次非流式补全;超时与网络故障标记为可重试,外部信号取消则不重试 */
async function completeOnce(config, system, prompt, signal, timeoutMs, options) {
  const controller = new AbortController();
  const relay = () => controller.abort();
  if (signal) signal.addEventListener('abort', relay, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    const response = await fetch(config.base + '/chat/completions', {
      method: 'POST',
      headers: headers(config, false),
      body: requestBody(config, system, prompt, false, options),
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) throw await failure(response);
    const data = await response.json().catch(() => null);
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) {
      const error = new LlmError('llm_empty_answer', 502, 'rejected');
      error.retryable = true;
      throw error;
    }
    return text;
  } catch (error) {
    if (error instanceof LlmError) throw error;
    if (error && error.name === 'AbortError') {
      const timeout = new LlmError('ai_timeout', 504, 'rejected');
      timeout.retryable = !(signal && signal.aborted);
      throw timeout;
    }
    const failed = new LlmError('llm_request_failed', 502, 'unknown');
    failed.retryable = true;
    throw failed;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
}

/* 一次完整的非流式回答;resolve / translate / clue 这类"返回一个 JSON"的动作走这里。
   瞬时故障在总预算内退避重试,永久故障与预算耗尽直接抛出。 */
export async function llmComplete({ config, system, prompt, signal, deadlineMs, options }) {
  const deadlineAt = Date.now() + Math.max(1000, deadlineMs);
  let last = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal && signal.aborted) throw new LlmError('ai_timeout', 504, 'rejected');
    const remaining = deadlineAt - Date.now();
    if (remaining < MIN_ATTEMPT_MS) break;
    try {
      return await completeOnce(config, system, prompt, signal, remaining, options);
    } catch (error) {
      last = error;
      if (!isRetryable(error) || attempt === MAX_ATTEMPTS - 1) throw error;
      const delay = backoffMs(attempt, error.retryAfterMs);
      if (Date.now() + delay + MIN_ATTEMPT_MS > deadlineAt) throw error;
      await sleep(delay, signal);
    }
  }
  throw last || new LlmError('ai_timeout', 504, 'rejected');
}

/* 单次流式补全;每个增量交给 onDelta,返回拼接后的全文。
   少数服务商会忽略 stream 直接回整段 JSON,这里按 content-type 兜住。 */
async function streamOnce(config, system, prompt, signal, timeoutMs, onDelta, options) {
  const controller = new AbortController();
  const relay = () => controller.abort();
  if (signal) signal.addEventListener('abort', relay, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    const response = await fetch(config.base + '/chat/completions', {
      method: 'POST',
      headers: headers(config, true),
      body: requestBody(config, system, prompt, true, options),
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) throw await failure(response);

    const type = response.headers.get('content-type') || '';
    if (type.indexOf('application/json') >= 0) {
      const data = await response.json().catch(() => null);
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) {
        const error = new LlmError('llm_empty_answer', 502, 'rejected');
        error.retryable = true;
        throw error;
      }
      onDelta(text);
      return text;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      buffer += decoder.decode(step.value, { stream: true });
      let cut = buffer.indexOf('\n');
      while (cut >= 0) {
        const line = buffer.slice(0, cut).trim();
        buffer = buffer.slice(cut + 1);
        cut = buffer.indexOf('\n');
        if (!line || line.charAt(0) === ':' || line.indexOf('data:') !== 0) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') return full;
        let frame = null;
        try { frame = JSON.parse(payload); } catch { continue; }
        const choice = frame?.choices?.[0];
        const delta = choice?.delta?.content ?? choice?.message?.content;
        if (typeof delta === 'string' && delta) {
          full += delta;
          onDelta(delta);
        }
      }
    }
    if (!full.trim()) {
      const error = new LlmError('llm_empty_answer', 502, 'rejected');
      error.retryable = true;
      throw error;
    }
    return full;
  } catch (error) {
    if (error instanceof LlmError) throw error;
    if (error && error.name === 'AbortError') {
      const timeout = new LlmError('ai_timeout', 504, 'rejected');
      timeout.retryable = !(signal && signal.aborted);
      throw timeout;
    }
    const failed = new LlmError('llm_request_failed', 502, 'unknown');
    failed.retryable = true;
    throw failed;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
}

/* 流式回答:瞬时故障在总预算内退避重试。
   关键约束:一旦已经吐出任何增量就不再重试,否则前端会收到重复内容;
   未产出增量时上游 collected 仍为空,重试从干净状态开始,不会拼到上一轮的残段。 */
export async function llmStream({ config, system, prompt, signal, deadlineMs, onDelta, options }) {
  const deadlineAt = Date.now() + Math.max(1000, deadlineMs);
  let last = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal && signal.aborted) throw new LlmError('ai_timeout', 504, 'rejected');
    const remaining = deadlineAt - Date.now();
    if (remaining < MIN_ATTEMPT_MS) break;
    let emitted = false;
    const guarded = (chunk) => { if (chunk) emitted = true; onDelta(chunk); };
    try {
      return await streamOnce(config, system, prompt, signal, remaining, guarded, options);
    } catch (error) {
      last = error;
      if (emitted || !isRetryable(error) || attempt === MAX_ATTEMPTS - 1) throw error;
      const delay = backoffMs(attempt, error.retryAfterMs);
      if (Date.now() + delay + MIN_ATTEMPT_MS > deadlineAt) throw error;
      await sleep(delay, signal);
    }
  }
  throw last || new LlmError('ai_timeout', 504, 'rejected');
}