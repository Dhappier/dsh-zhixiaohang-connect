/**
 * 智小航 provider 适配器。
 *
 * 职责边界：
 *   本文件只做「DSH 协议 ↔ OpenAI 兼容 HTTP」的翻译。
 *   限流、429 冷却重试、出站脱敏、熔断、校园网隧道全部由本地守护网关负责，
 *   这里不重复实现，避免两套策略互相干扰。
 *
 * 协议来源：dsh-doubao-dock 的 dist/adapter.d.ts（DSH 0.2.2-rc.5）。
 */

const PROVIDER_ID = 'zhixiaohang';
const PROVIDER_NAME = '智小航';

/** 网关不可达时给用户的可执行提示，而不是一句 "fetch failed"。 */
function unreachableMessage(baseUrl, cause) {
  const reason = cause && cause.message ? cause.message : String(cause);
  return (
    `连不上插件的进程内智小航网关（${baseUrl}）：${reason}。` +
    `网关与插件同进程，应当随 DSH 一起启动；请查看 DSH 日志里 [zhixiaohang] 开头的行，` +
    `或打开数据目录（默认 %APPDATA%\\dsh-zhixiaohang-connect）里的 gateway.log。`
  );
}

/** 把网关返回的 OpenAI 风格错误体压成一句人话。 */
function upstreamFailure(status, bodyText) {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail =
      parsed?.error?.message ??
      parsed?.message ??
      parsed?.error ??
      '';
  } catch {
    detail = (bodyText || '').slice(0, 200);
  }
  const base = `智小航网关返回 HTTP ${status}`;
  return detail ? `${base}：${detail}` : base;
}

export class ZhixiaohangAdapter {
  /** @param {{ baseUrl: string, apiKey?: string, timeoutMs?: number }} options */
  constructor(options) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.apiKey = options.apiKey || 'local';
    this.timeoutMs = options.timeoutMs ?? 600_000;
  }

  providerInfo() {
    return { id: PROVIDER_ID, name: PROVIDER_NAME };
  }

  /** 网关自己会做 429 冷却与重试，宿主不要重复重放。 */
  providerRetryPolicy() {
    return { maxRetries: 0 };
  }

  /** 网关 /v1/models 原样透出，这里只补上宿主需要的字段。 */
  async listModels() {
    const res = await this.#fetch('/v1/models', { method: 'GET' });
    if (!res.ok) throw new Error(upstreamFailure(res.status, await res.text()));
    const payload = await res.json();
    const list = Array.isArray(payload?.data) ? payload.data : [];
    return list.map((m) => ({
      id: String(m.id),
      name: String(m.id),
      contextWindow: m.context_window ?? m.contextWindow ?? 128000,
      maxTokens: m.max_tokens ?? m.maxTokens ?? 8192,
      inputModalities: ['text'],
    }));
  }

  async resolveModel(_provider, id) {
    const models = await this.listModels();
    const hit = models.find((m) => m.id === id);
    return hit ?? { id, name: id, contextWindow: 128000, maxTokens: 8192, inputModalities: ['text'] };
  }

  async prepareCall(_provider, id) {
    const model = await this.resolveModel(_provider, id);
    return { model, stream: (options) => this.stream(options) };
  }

  /**
   * 调用网关 /v1/chat/completions，并把 OpenAI SSE 翻译成 DSH 的 HostChunk 序列。
   *
   * HostChunk 顺序约定：
   *   block-start → (text-delta*) → block-end → finish
   * 即使上游一个字符都没产出，也要发 block-end 和 finish，否则宿主会一直等。
   */
  async *stream(options) {
    const model = options.model;
    const signal = options.signal;

    const body = {
      model,
      messages: toOpenAiMessages(options),
      stream: true,
    };
    if (options.maxTokens) body.max_tokens = options.maxTokens;
    if (typeof options.temperature === 'number') body.temperature = options.temperature;
    if (Array.isArray(options.stop) && options.stop.length) body.stop = options.stop;
    if (Array.isArray(options.tools) && options.tools.length) {
      body.tools = options.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    let res;
    try {
      res = await this.#fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal?.aborted) return;
      yield finishChunk('error', unreachableMessage(this.baseUrl, error));
      return;
    }

    if (!res.ok) {
      yield finishChunk('error', upstreamFailure(res.status, await safeText(res)));
      return;
    }

    const blockIndex = 0;
    let started = false;
    let finished = false;

    try {
      for await (const delta of readOpenAiSse(res.body, signal)) {
        if (!started) {
          yield { type: 'block-start', index: blockIndex, blockType: 'text' };
          started = true;
        }
        const text = extractText(delta);
        if (text) yield { type: 'text-delta', index: blockIndex, text };
        if (delta?.finish_reason) {
          yield {
            type: 'block-end',
            index: blockIndex,
            block: { type: 'text', text: '' },
          };
          yield finishChunk(mapFinishReason(delta.finish_reason));
          finished = true;
          return;
        }
      }
    } catch (error) {
      if (!signal?.aborted) yield finishChunk('error', String(error?.message ?? error));
      return;
    }

    if (!started) yield { type: 'block-start', index: blockIndex, blockType: 'text' };
    if (!finished) {
      yield { type: 'block-end', index: blockIndex, block: { type: 'text', text: '' } };
      yield finishChunk('stop');
    }
  }

  async #fetch(path, init) {
    const url = `${this.baseUrl}${path}`;
    const headers = { Authorization: `Bearer ${this.apiKey}`, ...(init.headers || {}) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const external = init.signal;
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', () => controller.abort(), { once: true });
    }
    try {
      return await fetch(url, { ...init, headers, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}

function finishChunk(kind, message) {
  if (message) {
    return { type: 'finish', reason: { kind, failure: { message, code: kind } } };
  }
  return { type: 'finish', reason: { kind } };
}

function mapFinishReason(reason) {
  switch (reason) {
    case 'stop':
    case 'length':
      return 'stop';
    case 'tool_calls':
      return 'tool-calls';
    case 'content_filter':
      return 'content-filter';
    default:
      return 'stop';
  }
}

function extractText(delta) {
  const choice = delta?.choices?.[0];
  if (!choice) return '';
  const content = choice.delta?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  }
  return '';
}

/** DSH 的 messages 是 Block 数组，OpenAI 要的是字符串 content。 */
function toOpenAiMessages(options) {
  const out = [];
  if (options.system) out.push({ role: 'system', content: String(options.system) });
  for (const m of options.messages ?? []) {
    const content =
      typeof m.content === 'string'
        ? m.content
        : (Array.isArray(m.content) ? m.content : [])
            .map((b) => (typeof b === 'string' ? b : b?.text ?? ''))
            .join('');
    out.push({ role: m.role, content });
  }
  return out;
}

async function safeText(res) {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

/** 逐条产出 OpenAI SSE 的 choices[0].delta；非流式或 [DONE] 时结束。 */
async function* readOpenAiSse(stream, signal) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        for (const line of raw.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') return;
          try {
            yield JSON.parse(payload);
          } catch {
            /* 网关偶尔会在流里插入非 JSON 行，跳过即可 */
          }
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 已关闭 */
    }
  }
}

export function createZhixiaohangAdapter(options) {
  return new ZhixiaohangAdapter(options);
}

export { PROVIDER_ID, PROVIDER_NAME };
