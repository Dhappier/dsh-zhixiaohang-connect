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

/** 上游没给上下文窗口时的兜底。 */
const DEFAULT_CONTEXT_WINDOW = 128000;
/** 上游没给输出上限时的兜底。 */
const DEFAULT_MAX_TOKENS = 8192;

/**
 * 智小航上游接受的推理强度取值。
 *
 * 必须显式声明：宿主会在任何网络 I/O 之前，把请求的 reasoningEffort 对照模型的
 * efforts 列表校验（DSH 的 resolveCallWithInfo），列表里没有就抛
 * UNSUPPORTED_REASONING_EFFORT；完全不声明 reasoning 而宿主又带了 effort，
 * 同样抛这个错 —— desktop profile 的默认模型就带 reasoningEffort: max。
 *
 * 取值与 PI-Desktop 版插件的 provider 声明一致：off 表示不发该字段，其余原样送给上游。
 */
const REASONING_EFFORTS = [
  { id: 'off', name: '关闭' },
  { id: 'low', name: '低' },
  { id: 'medium', name: '中' },
  { id: 'high', name: '高' },
  { id: 'xhigh', name: '极高' },
  { id: 'max', name: '最大' },
];

/**
 * 把网关的一条模型条目翻译成 DSH 的 LlmResolvedModelInfo。
 *
 * 形状要严格照 DSH 的 normalizeModelInfo 校验，少一样就整条被拒：
 *   - provider 必须等于注册的 provider id；
 *   - id 必须等于被请求的模型 id，name 必须是非空字符串；
 *   - 上下文窗口在 context.contextWindow（正整数），不是顶层 contextWindow；
 *   - 输出上限在 defaultMaxTokens（正安全整数），不是顶层 maxTokens；
 *   - inputModalities 只允许 'text' / 'image'。
 * 漏掉 provider 会抛 INVALID_MODEL_INFO —— 这正是桩测试抓不到、只有真实宿主才暴露的。
 */
function toResolvedModel(provider, id, source) {
  const src = source ?? {};
  const window = Number.isInteger(src.context_window)
    ? src.context_window
    : Number.isInteger(src.contextWindow)
      ? src.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  const cap = Number.isSafeInteger(src.max_tokens)
    ? src.max_tokens
    : Number.isSafeInteger(src.maxTokens)
      ? src.maxTokens
      : DEFAULT_MAX_TOKENS;
  return {
    provider,
    id,
    name: typeof src.name === 'string' && src.name.length > 0 ? src.name : id,
    // 本插件只做文本翻译：toOpenAiMessages 会把内容块拍平成字符串，声明 image 会骗人。
    inputModalities: ['text'],
    context: { contextWindow: window > 0 ? window : DEFAULT_CONTEXT_WINDOW },
    defaultMaxTokens: cap > 0 ? cap : DEFAULT_MAX_TOKENS,
    reasoning: { efforts: REASONING_EFFORTS },
  };
}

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
  /**
   * @param {{
   *   baseUrl: string,
   *   apiKey?: string,
   *   timeoutMs?: number,
   *   modelCacheTtlMs?: number,
   *   modelFetchTimeoutMs?: number,
   * }} options
   */
  constructor(options) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.apiKey = options.apiKey || 'local';
    this.timeoutMs = options.timeoutMs ?? 600_000;
    /**
     * 模型列表缓存。
     *
     * 为什么必须有：网关的 28 RPM 滑动限速对**每个**转发请求扣配额，`/v1/models` 也不例外，
     * 满额后会一直睡到最老的一次过期（整整一个 60s 窗口）。而宿主会反复询问模型信息
     * （模型发现、resolveModel、每次通话前的 prepareCall），如果每次都真去上游取一次，
     * 元数据调用就会把配额吃光，连真正的对话也得排队 —— 表现为设置页「正在加载模型…」转圈。
     *
     * 实测过：162 次请求里 124 次被限速扣住，单次 /v1/models 耗时 111–180 秒。
     */
    this.modelCacheTtlMs = Number.isFinite(options.modelCacheTtlMs) ? options.modelCacheTtlMs : 60_000;
    /** 元数据请求自己的超时：上游慢时宁可给旧列表，也不要让宿主等一个限速窗口。 */
    this.modelFetchTimeoutMs = Number.isFinite(options.modelFetchTimeoutMs) ? options.modelFetchTimeoutMs : 8_000;
    this.cachedModels = null;
    this.inflightModels = null;
    /**
     * 只暴露这些模型 id（空 = 上游全部）。
     *
     * 上游 /v1/models 会报一长串（实测 19 个），但人通常只用其中几个；
     * 白名单同时决定「留哪些」和「显示顺序」；不在上游清单里的 id 也给一份兜底元数据。
     */
    this.modelAllowlist = Array.isArray(options.models)
      ? options.models.map((value) => String(value).trim()).filter((value) => value.length > 0)
      : [];
  }

  /**
   * 运行期改白名单（面板「选模型」保存时调用）。
   *
   * 只动 allowlist 与缓存：底层 /v1/models 的请求地址、超时、单飞状态都不用碰。
   * 清掉 cachedModels 是必须的，否则宿主还会拿到旧的过滤结果，
   * 直到 TTL（默认 60 秒）过期才生效。
   */
  setModels(models) {
    this.modelAllowlist = Array.isArray(models)
      ? models.map((value) => String(value).trim()).filter((value) => value.length > 0)
      : [];
    this.cachedModels = null;
  }

  providerInfo() {
    return { id: PROVIDER_ID, name: PROVIDER_NAME };
  }

  /** 网关自己会做 429 冷却与重试，宿主不要重复重放。 */
  providerRetryPolicy() {
    return { maxRetries: 0 };
  }

  /**
   * 模型列表：带 TTL 缓存 + 单飞（并发调用共享同一次上游请求）+ 失败时回退旧列表。
   *
   * 语义：TTL 内直接返回缓存；TTL 过期时最多发一次上游请求；上游超时/报错时，
   * 只要手上还有旧列表就继续用旧的（宁可数据陈旧，也不能让宿主的模型列表转圈）。
   */
  async listModels(provider) {
    const cached = this.cachedModels;
    if (cached && Date.now() - cached.at < this.modelCacheTtlMs) return cached.list;
    if (this.inflightModels) return this.inflightModels;

    this.inflightModels = this.#fetchModels(provider)
      .then((list) => {
        this.cachedModels = { at: Date.now(), list };
        return list;
      })
      .catch((error) => {
        if (cached) return cached.list;
        throw error;
      })
      .finally(() => {
        this.inflightModels = null;
      });

    return this.inflightModels;
  }

  /** 真正打一次上游 /v1/models，并翻译成宿主要的精确模型元数据。 */
  async #fetchModels(provider) {
    const res = await this.#fetch('/v1/models', { method: 'GET', timeoutMs: this.modelFetchTimeoutMs });
    if (!res.ok) throw new Error(upstreamFailure(res.status, await res.text()));
    const payload = await res.json();
    const list = Array.isArray(payload?.data) ? payload.data : [];
    const mapped = list.map((m) => toResolvedModel(provider ?? PROVIDER_ID, String(m.id), m));
    if (mapped.length === 0) throw new Error('上游 /v1/models 返回空列表');
    return this.#applyAllowlist(provider, mapped);
  }

  /** 按 models 白名单过滤（空白名单 = 原样返回全部）。 */
  #applyAllowlist(provider, mapped) {
    if (this.modelAllowlist.length === 0) return mapped;
    return this.modelAllowlist.map(
      (id) => mapped.find((m) => m.id === id) ?? toResolvedModel(provider ?? PROVIDER_ID, id, {}),
    );
  }

  /**
   * 宿主按 provider + id 要精确模型信息，这里必须回同一个 id、同一个 provider。
   * 上游列表里没有的 id 也要作答（用户可能手填），所以给一份保守的兜底元数据。
   */
  async resolveModel(provider, id) {
    const models = await this.listModels(provider);
    return models.find((m) => m.id === id) ?? toResolvedModel(provider ?? PROVIDER_ID, id, {});
  }

  async prepareCall(provider, id) {
    const model = await this.resolveModel(provider, id);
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
    // 推理强度原样透给上游；'off' 等价于不发该字段（与 PI 版插件的 off: null 映射一致）。
    if (typeof options.reasoningEffort === 'string' && options.reasoningEffort !== 'off') {
      body.reasoning_effort = options.reasoningEffort;
    }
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

    /**
     * 块编号：先出现的先编号。
     *
     * 上游的推理模型会先吐 `reasoning_content`（思考），再吐 `content`（正文）；
     * 也可能思考完就把 max_tokens 用光、一个字的正文都没有。两种情况都要如实转出去：
     *   - 思考 → blockType 'reasoning' + reasoning-delta（DSH 原生会显示成思考块）
     *   - 正文 → blockType 'text' + text-delta
     * 宿主的 block-end.block 才是权威内容：只发 delta、block-end 给空文本会得到空回复。
     */
    let nextIndex = 0;
    let reasoning = null;
    let textBlock = null;

    try {
      for await (const delta of readOpenAiSse(res.body, signal)) {
        const piece = extractReasoning(delta);
        if (piece) {
          if (!reasoning) {
            reasoning = { index: nextIndex++, text: '' };
            yield { type: 'block-start', index: reasoning.index, blockType: 'reasoning' };
          }
          reasoning.text += piece;
          yield { type: 'reasoning-delta', index: reasoning.index, text: piece };
        }

        const text = extractText(delta);
        if (text) {
          if (!textBlock) {
            textBlock = { index: nextIndex++, text: '' };
            yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
          }
          textBlock.text += text;
          yield { type: 'text-delta', index: textBlock.index, text };
        }

        if (delta?.finish_reason) {
          if (reasoning) {
            yield { type: 'block-end', index: reasoning.index, block: { type: 'reasoning', text: reasoning.text } };
          }
          if (textBlock) {
            yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } };
          }
          yield finishChunk(mapFinishReason(delta.finish_reason));
          return;
        }
      }
    } catch (error) {
      if (!signal?.aborted) yield finishChunk('error', String(error?.message ?? error));
      return;
    }

    // 上游没给 finish_reason 就断流：也要把块收干净，否则宿主会一直等。
    if (reasoning) {
      yield { type: 'block-end', index: reasoning.index, block: { type: 'reasoning', text: reasoning.text } };
    }
    if (!textBlock) {
      // 一个正文字符都没有（例如思考就把预算用光）：仍然给一个空文本块，
      // 保持 block-start → block-end 的配对，并让宿主明确看到它是空的。
      textBlock = { index: nextIndex++, text: '' };
      yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
    }
    yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } };
    yield finishChunk('stop');
  }

  async #fetch(path, init) {
    // 允许单次调用覆盖超时（元数据请求不该按对话的 10 分钟超时来等）。
    const { timeoutMs = this.timeoutMs, ...rest } = init;
    const url = `${this.baseUrl}${path}`;
    const headers = { Authorization: `Bearer ${this.apiKey}`, ...(rest.headers || {}) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const external = rest.signal;
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', () => controller.abort(), { once: true });
    }
    try {
      return await fetch(url, { ...rest, headers, signal: controller.signal });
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

/**
 * 上游推理模型把「思考」放在 `reasoning_content`（有的网关写 `reasoning`），与正文
 * `content` 分开。DSH 有原生的 reasoning 块，所以这里转成 reasoning-delta 而不是丢掉：
 * 实测会出现「思考把 max_tokens 用光、正文一个字都没有」的回复，丢掉 reasoning 的话
 * 用户屏幕上什么都没有。
 */
function extractReasoning(delta) {
  const choice = delta?.choices?.[0];
  if (!choice) return '';
  const value = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  }
  return '';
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
