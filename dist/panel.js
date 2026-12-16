/**
 * 智小航 Connect —— 账号 / 额度面板服务（插件自带的本地回环服务）。
 *
 * 浏览器里的 DSH 界面不能直接读各个网关的 /health 与 /v1/me（跨端口没有 CORS），
 * 所以这里起一个只监听 127.0.0.1 的小服务，同时也把同一套路由挂到 DSH 自己的
 * HTTP 服务上（/plugins/dsh-zhixiaohang-connect/*），这样设置页里是**同源**请求，
 * 连 CORS 都不需要。
 *
 *   GET  /                  账号面板网页（不依赖 DSH，浏览器直接开也能看）
 *   GET  /api/status        面板数据（JSON）：每个账号的额度、限速窗口、网关状态
 *   GET  /api/config        可编辑配置：账号列表（Key 已掩码）、模型白名单、上游可选模型
 *   POST /api/config        保存可编辑配置（{ accounts?, models?, reset? }）
 *   GET  /healthz           存活探针
 *
 * 边界：面板**不持有 Key 的明文出口** —— GET 只回掩码，POST 里留空表示「沿用原来的」。
 * 写操作只接受本机来源（Origin 是 127.0.0.1 / localhost，或没有 Origin 的本机请求）。
 */

import http from 'node:http';

/** 面板默认端口：避开网关的 41930 段，冲突时顺延。 */
export const DEFAULT_PANEL_PORT = 41939;
const PANEL_PORT_CANDIDATES = 6;

/** 挂到 DSH 宿主 HTTP 服务上的路径前缀。 */
export const PANEL_ROUTE_PREFIX = '/plugins/dsh-zhixiaohang-connect';

/** 账号网关的默认起始端口（宿主没给 basePort 时兜底）。 */
const DEFAULT_ACCOUNT_PORT = 41930;

/** 健康检查超时：网关在本机，慢了就当它没起来。 */
const HEALTH_TIMEOUT_MS = 2_000;
/** 额度查询超时：要过一次公网。 */
const QUOTA_TIMEOUT_MS = 10_000;
/** 上游模型列表超时：/v1/models 也要过队列，给宽一点。 */
const MODELS_TIMEOUT_MS = 15_000;
/** 额度缓存：额度变化慢，别每 10 秒刷新都打上游。 */
// 额度缓存时长：查额度要走网关的 /v1/me，会占用该账号 28 RPM 窗口里的一个名额，
// 所以拉长到 60 秒（页面刷新时的倒计时是前端算的，不受影响）。
const QUOTA_TTL_MS = 60_000;
/** 上游模型列表缓存：一次 /v1/models 同样占一个名额。 */
const MODELS_TTL_MS = 5 * 60_000;
/** 请求体上限：账号列表 + 模型白名单，64KB 绰绰有余。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 按端口缓存额度（每个账号一把 Key、一份额度）。 */
const quotaCache = new Map();
/** 上游模型列表缓存（全局一份，所有账号同一个上游）。 */
let modelsCache = { at: 0, models: [], error: null };

/** 清空所有缓存：账号增删、端口变化后调用，避免把旧端口的数据当新账号的。 */
export function resetPanelCaches() {
  quotaCache.clear();
  modelsCache = { at: 0, models: [], error: null };
}

/** fetch + JSON，永不抛错：失败返回 { ok:false, error }。 */
async function fetchJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!response.ok) {
      // 上游 4xx 的正文里通常有原因，尽量带上。
      let detail = '';
      try {
        detail = (await response.text()).slice(0, 300);
      } catch {
        /* 正文读不出来就只留状态码 */
      }
      return { ok: false, status: response.status, error: `HTTP ${response.status}${detail ? `: ${detail}` : ''}` };
    }
    return { ok: true, body: await response.json() };
  } catch (error) {
    const name = error && error.name;
    const message = name === 'AbortError' ? `超时（${timeoutMs}ms）` : String((error && error.message) || error);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

/** 上游 /v1/me 的字段 → 面板用的额度视图。 */
function quotaView(body) {
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const budgetMax = num(body.budget_max);
  const budgetSpent = num(body.budget_spent);
  const walletGranted = num(body.wallet_granted);
  const walletSpent = num(body.wallet_spent);
  const walletBalance = num(body.wallet_balance);
  const totalRemaining = num(body.total_remaining);
  return {
    budgetMax,
    budgetSpent,
    budgetRemaining: budgetMax === null || budgetSpent === null ? null : round(budgetMax - budgetSpent),
    walletGranted,
    walletSpent,
    walletBalance,
    totalRemaining,
    period: typeof body.budget_period === 'string' ? body.budget_period : null,
    resetAt: typeof body.budget_reset_at === 'string' ? body.budget_reset_at : null,
    currency: typeof body.billing_currency === 'string' ? body.billing_currency : null,
  };
}

function round(value) {
  return Math.round(value * 10000) / 10000;
}

/** Key 掩码：只留头 6 位与尾 4 位，够人认出「哪一把」但抄不走。 */
export function maskKey(key) {
  if (typeof key !== 'string' || key.length === 0) return '';
  if (key.length <= 12) return `${key.slice(0, 2)}…${key.slice(-2)}`;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

/** 写操作来源校验：只认本机页面，或没有 Origin 的本机请求（curl / 测试）。 */
function writeAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const { hostname } = new URL(String(origin));
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') return true;
    // 同源请求（宿主把面板挂在 /plugins/... 前缀下时，Origin 就是 DSH 自己的地址）：
    // 只要和 Host 头是同一个主机名就放行 —— 外站页面伪造不了 Host。
    const hostHeader = String(req.headers.host || '');
    const hostName = hostHeader.replace(/:\d+$/, '');
    return hostName !== '' && hostName === hostname;
  } catch {
    return false;
  }
}

/** 读 JSON 请求体（带大小上限）。 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${(error && error.message) || error}`));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 建面板服务。
 * @param options.listAccounts 返回 [{ name, id, port }]（插件当前跑着的账号网关）
 * @param options.describe 返回 { baseUrl, rpm, version } 之类的全局信息
 * @param options.control 可编辑后端：{ snapshot(), save(input), reset(section) }
 *   不传则面板只读（GET 正常，POST 返回 503）。
 * @param options.log 日志函数
 */
export function createAccountsPanel(options) {
  const log = options.log || (() => {});
  const control = options.control || null;
  let server = null;
  let port = null;

  const basePort = () => {
    const value = options.basePort;
    return Number.isFinite(value) ? Math.round(value) : DEFAULT_ACCOUNT_PORT;
  };

  /** 「设置 → 模型」里指向本机网关的提供商：id → { port, baseURL, displayName }。 */
  const routes = () => {
    const table = typeof options.providerRoutes === 'function' ? options.providerRoutes() : null;
    return table && typeof table === 'object' ? table : {};
  };

  /** 端口 → 提供商 id（同一个端口被多条提供商占用时取第一条，够用且可预期）。 */
  const providerIdForPort = (port) => {
    const table = routes();
    for (const [id, info] of Object.entries(table)) {
      if (info && Number.isFinite(info.port) && info.port === port) return id;
    }
    return '';
  };

  const accounts = async () => {
    const list = typeof options.listAccounts === 'function' ? options.listAccounts() : [];
    return Promise.all(
      list.map(async (instance) => {
        const health = await fetchJson(`http://127.0.0.1:${instance.port}/health`, HEALTH_TIMEOUT_MS);
        const status = health.ok && health.body ? health.body : null;
        const account = {
          name: instance.name || instance.id || `端口 ${instance.port}`,
          id: instance.id || null,
          port: instance.port,
          gatewayPort: Number.isFinite(instance.gatewayPort) ? instance.gatewayPort : null,
          providerId: typeof instance.providerId === 'string' ? instance.providerId : '',
          online: Boolean(status && status.listening !== false),
          keyPresent: status ? Boolean(status.apiKeyPresent) : null,
          rpm: status
            ? {
                limit: status.rateLimit && typeof status.rateLimit.rpm === 'number' ? status.rateLimit.rpm : null,
                windowMs: status.rateLimit && typeof status.rateLimit.windowMs === 'number' ? status.rateLimit.windowMs : 60_000,
                admitted: status.rateLimit && typeof status.rateLimit.admitted === 'number' ? status.rateLimit.admitted : null,
                waiting: status.rateLimit && typeof status.rateLimit.waiting === 'number' ? status.rateLimit.waiting : null,
              }
            : null,
          requests: status && status.counters ? status.counters.requests ?? null : null,
          retries429: status && status.counters ? status.counters.retries429 ?? null : null,
          failovers: status && status.apiPool ? status.apiPool.failovers ?? null : null,
          route: status ? status.lastRoute ?? null : null,
          tunnel: status && status.tunnel ? status.tunnel.state ?? null : null,
          circuitOpen: status && status.circuitBreaker ? Boolean(status.circuitBreaker.open) : null,
          lastError: status ? status.lastError ?? null : null,
          lastRequest: status ? status.lastRequest ?? null : null,
          healthError: health.ok ? null : health.error || '网关无响应',
          quota: null,
          quotaError: null,
          quotaFetchedAt: null,
        };

        // 额度：网关用自己那把 Key 换 /v1/me，本服务看不到 Key。
        const cacheKey = String(instance.port);
        const cached = quotaCache.get(cacheKey);
        if (cached && Date.now() - cached.at < QUOTA_TTL_MS) {
          account.quota = cached.quota;
          account.quotaError = cached.error;
          account.quotaFetchedAt = new Date(cached.at).toISOString();
          return account;
        }
        const me = await fetchJson(`http://127.0.0.1:${instance.port}/v1/me`, QUOTA_TIMEOUT_MS);
        const value = me.ok && me.body ? quotaView(me.body) : null;
        const error = me.ok ? null : me.error || '额度查询失败';
        quotaCache.set(cacheKey, { at: Date.now(), quota: value, error });
        account.quota = value;
        account.quotaError = error;
        account.quotaFetchedAt = new Date().toISOString();
        return account;
      }),
    );
  };

  /** 上游模型 id 列表（带 5 分钟缓存；force 用于界面上的「重新获取」）。 */
  const upstreamModels = async (force = false) => {
    if (!force && modelsCache.at && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache;
    const list = typeof options.listAccounts === 'function' ? options.listAccounts() : [];
    const target = list.find((instance) => Number.isFinite(instance.port));
    if (!target) {
      modelsCache = { at: Date.now(), models: [], error: '没有正在运行的账号网关' };
      return modelsCache;
    }
    const response = await fetchJson(`http://127.0.0.1:${target.port}/v1/models`, MODELS_TIMEOUT_MS);
    if (!response.ok) {
      modelsCache = { at: Date.now(), models: modelsCache.models || [], error: response.error || '上游模型列表获取失败' };
      return modelsCache;
    }
    const data = response.body && Array.isArray(response.body.data) ? response.body.data : [];
    const models = data.map((entry) => (entry && typeof entry.id === 'string' ? entry.id : null)).filter(Boolean);
    modelsCache = { at: Date.now(), models, error: models.length > 0 ? null : '上游没有报任何模型' };
    return modelsCache;
  };

  const status = async () => {
    const describe = typeof options.describe === 'function' ? options.describe() : {};
    const list = await accounts();
    const first = list[0] || null;
    return {
      ok: true,
      plugin: {
        name: 'dsh-zhixiaohang-connect',
        version: describe.version ?? null,
        baseUrl: describe.baseUrl ?? null,
        rpm: describe.rpm ?? null,
        panelPort: port,
      },
      tunnel: first ? first.tunnel : null,
      updatedAt: new Date().toISOString(),
      accounts: list,
      // 「设置 → 模型」里指向本机网关的提供商：客户端拿它按端口认号（额度条用）。
      providers: routes(),
    };
  };

  const configView = async (forceModels = false) => {
    if (!control || typeof control.snapshot !== 'function') {
      return { ok: false, readOnly: true, error: '面板没有接到可编辑后端' };
    }
    const snapshot = (await control.snapshot()) || {};
    const upstream = await upstreamModels(forceModels);
    return {
      ok: true,
      accounts: (Array.isArray(snapshot.accounts) ? snapshot.accounts : []).map((account) => {
        const saved = typeof account.savedProviderId === 'string'
          ? account.savedProviderId
          : typeof account.providerId === 'string' ? account.providerId : '';
        const detected = typeof account.detectedProviderId === 'string'
          ? account.detectedProviderId
          : providerIdForPort(account.gatewayPort);
        return {
          id: account.id,
          name: account.name,
          gatewayPort: account.gatewayPort,
          providerId: typeof account.providerId === 'string' && account.providerId ? account.providerId : saved || detected,
          savedProviderId: saved,
          detectedProviderId: detected,
          enabled: account.enabled !== false,
          keyMasked: maskKey(account.apiKey),
          keyPresent: typeof account.apiKey === 'string' && account.apiKey.length > 0,
          running: Boolean(account.running),
          port: account.port ?? null,
        };
      }),
      models: Array.isArray(snapshot.models) ? snapshot.models : [],
      modelsExplicit: Boolean(snapshot.modelsExplicit),
      basePort: Number.isFinite(snapshot.basePort) ? snapshot.basePort : basePort(),
      rpm: snapshot.rpm ?? null,
      availableModels: upstream.models || [],
      availableError: upstream.error || null,
      configSource: snapshot.configSource || null,
      storeFile: snapshot.storeFile || null,
      // 「设置 → 模型」里能选的提供商（只有指向本机网关的才有端口，也就是「南航的号」）。
      providers: Object.entries(routes()).map(([id, info]) => ({
        id,
        port: info && Number.isFinite(info.port) ? info.port : null,
        baseURL: (info && info.baseURL) || '',
        displayName: (info && info.displayName) || id,
      })),
      updatedAt: new Date().toISOString(),
    };
  };

  const sendJson = (res, code, body) => {
    const payload = JSON.stringify(body);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
  };

  /**
   * 路由处理。同一个函数同时服务两处：
   *   - 独立回环服务（basePath = ''）
   *   - DSH 宿主的 /plugins/dsh-zhixiaohang-connect 前缀（同源，无 CORS）
   */
  const handle = async (req, res, basePath = '') => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port ?? DEFAULT_PANEL_PORT}`);
    let pathname = url.pathname;
    if (basePath && pathname.startsWith(basePath)) pathname = pathname.slice(basePath.length) || '/';
    const method = req.method || 'GET';

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }

    try {
      if (pathname === '/api/status' || pathname === '/status.json') {
        sendJson(res, 200, await status());
        return;
      }
      if (pathname === '/api/config') {
        if (method === 'GET' || method === 'HEAD') {
          sendJson(res, 200, await configView(url.searchParams.get('refresh') === '1'));
          return;
        }
        if (method === 'POST') {
          if (!control || typeof control.save !== 'function') {
            sendJson(res, 503, { ok: false, error: '这套面板是只读的' });
            return;
          }
          if (!writeAllowed(req)) {
            sendJson(res, 403, { ok: false, error: '只接受本机页面发起的写入' });
            return;
          }
          const body = await readJsonBody(req);
          const result = await control.save(body);
          log(`配置已保存：${JSON.stringify(result && result.summary ? result.summary : {})}`);
          sendJson(res, 200, { ok: true, result: result || null, config: await configView(true) });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      if (pathname === '/healthz') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === '/' || pathname === '/index.html') {
        const html = renderHtml();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      const message = String((error && error.message) || error);
      sendJson(res, 400, { ok: false, error: message });
    }
  };

  return {
    get port() {
      return port;
    },
    /** 给宿主挂同源路由用。 */
    handle,
    async listen(preferredPort = DEFAULT_PANEL_PORT) {
      if (server) return port;
      const base = Number.isFinite(preferredPort) ? Math.round(preferredPort) : DEFAULT_PANEL_PORT;
      for (let i = 0; i < PANEL_PORT_CANDIDATES; i += 1) {
        const candidate = base + i;
        const created = http.createServer((req, res) => {
          void handle(req, res);
        });
        const bound = await new Promise((resolve) => {
          created.once('error', (error) => {
            log(`端口 ${candidate} 不可用：${error && error.message ? error.message : error}`);
            resolve(false);
          });
          created.listen(candidate, '127.0.0.1', () => resolve(true));
        });
        if (bound) {
          server = created;
          port = candidate;
          log(`账号面板已监听 http://127.0.0.1:${candidate}/`);
          return candidate;
        }
      }
      log('账号面板没有可用端口，界面将只能看网关 /health');
      return null;
    },
    async close() {
      if (!server) return;
      const closing = server;
      server = null;
      port = null;
      await new Promise((resolve) => closing.close(() => resolve()));
    },
  };
}

/** 面板网页：纯静态，数据由 /api/status 拉取。 */
function renderHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>智小航账号 · 额度面板</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0b0d10;
    --card: #14171c;
    --card-2: #1a1e25;
    --line: #262b33;
    --text: #e7e9ee;
    --muted: #8b93a1;
    --accent: #4c9aff;
    --good: #3ecf8e;
    --warn: #f2b34b;
    --bad: #f16a6a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 28px 24px 48px;
    background: var(--bg); color: var(--text);
    font: 14px/1.55 "Segoe UI", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
  }
  header { max-width: 1080px; margin: 0 auto 20px; display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px 16px; }
  h1 { font-size: 19px; margin: 0; font-weight: 600; letter-spacing: .2px; }
  .meta { color: var(--muted); font-size: 12.5px; }
  .meta code { color: #b9c2d0; }
  .spacer { flex: 1; }
  button {
    background: #1d222b; color: var(--text); border: 1px solid var(--line);
    border-radius: 8px; padding: 6px 12px; font-size: 13px; cursor: pointer;
  }
  button:hover { border-color: #3a4250; background: #222833; }
  main { max-width: 1080px; margin: 0 auto; display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 18px 18px 16px; }
  .card.offline { opacity: .78; }
  .row { display: flex; align-items: center; gap: 10px; }
  .name { font-size: 16px; font-weight: 600; }
  .chip { font-size: 11.5px; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 2px 9px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--bad); display: inline-block; }
  .dot.on { background: var(--good); box-shadow: 0 0 0 3px rgba(62,207,142,.14); }
  .status { margin-left: auto; font-size: 12px; color: var(--muted); }
  .label { color: var(--muted); font-size: 12px; margin: 16px 0 6px; letter-spacing: .3px; }
  .big { font-size: 24px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .big small { font-size: 13px; color: var(--muted); font-weight: 400; margin-left: 6px; }
  .bar { height: 7px; border-radius: 999px; background: #232833; overflow: hidden; margin-top: 9px; }
  .bar > i { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #4c9aff, #6ad0ff); }
  .bar.warn > i { background: linear-gradient(90deg, #f2b34b, #f1904f); }
  .bar.bad > i { background: linear-gradient(90deg, #f16a6a, #e05656); }
  .kv { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; font-size: 13px; margin-top: 12px; }
  .kv dt { color: var(--muted); }
  .kv dd { margin: 0; font-variant-numeric: tabular-nums; }
  .err { margin-top: 12px; font-size: 12.5px; color: #f1a0a0; background: rgba(241,106,106,.08);
         border: 1px solid rgba(241,106,106,.25); border-radius: 8px; padding: 7px 10px; word-break: break-all; }
  .skeleton { color: var(--muted); padding: 24px; text-align: center; }
  footer { max-width: 1080px; margin: 18px auto 0; color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<header>
  <h1>智小航账号 · 额度面板</h1>
  <span class="meta" id="env"></span>
  <span class="spacer"></span>
  <span class="meta" id="updated"></span>
  <button id="refresh" type="button">刷新</button>
</header>
<main id="cards"><p class="skeleton">正在读取账号与额度…</p></main>
<footer>额度来自上游 <code>/v1/me</code>（每日周期额度 + 永久额度），限速与请求数来自各账号网关的 <code>/health</code>；本页每 10 秒自动刷新。增删账号、改昵称、选模型在 DSH「设置 → 智小航」里做。</footer>
<script>
const yuan = value => value === null || value === undefined ? '—'
  : (Math.abs(value) >= 1000 ? (value / 1000).toFixed(1) + 'k' : String(Math.round(value * 100) / 100));
const esc = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function resetText(iso) {
  if (!iso) return '—';
  // 上游给的是 "2026-12-13 15:59:29.593+00"：空格换成 T，再补齐 "+00" → "+00:00"，
  // 否则 Date.parse 在 Chromium 里直接 NaN，只能回退成原始字符串。
  const at = Date.parse(String(iso).replace(' ', 'T').replace(/([+-]\\d{2})$/, '$1:00'));
  if (!Number.isFinite(at)) return String(iso);
  const left = at - Date.now();
  if (left <= 0) return '已到重置时间';
  const hours = Math.floor(left / 3600000), minutes = Math.floor((left % 3600000) / 60000);
  const when = new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return when + '（' + (hours > 0 ? hours + ' 小时 ' : '') + minutes + ' 分后）';
}

function card(account) {
  const quota = account.quota;
  const limit = account.rpm && account.rpm.limit ? account.rpm.limit : 28;
  const admitted = account.rpm && account.rpm.admitted !== null ? account.rpm.admitted : 0;
  const usedRatio = quota && quota.budgetMax ? Math.min(1, (quota.budgetSpent || 0) / quota.budgetMax) : 0;
  const barClass = usedRatio >= 1 ? 'bar bad' : usedRatio >= 0.8 ? 'bar warn' : 'bar';

  const quotaBlock = quota
    ? '<div class="label">今日周期额度</div>' +
      '<div class="big">' + yuan(quota.budgetSpent) + ' <small>/ ' + yuan(quota.budgetMax) + ' 已用</small></div>' +
      '<div class="' + barClass + '"><i style="width:' + Math.round(usedRatio * 100) + '%"></i></div>' +
      '<dl class="kv">' +
        '<dt>周期剩余</dt><dd>' + yuan(quota.budgetRemaining) + ' ' + (quota.currency || '') + '</dd>' +
        '<dt>下次重置</dt><dd>' + esc(resetText(quota.resetAt)) + '</dd>' +
        '<dt>永久额度余额</dt><dd>' + yuan(quota.walletBalance) + ' <span style="color:var(--muted)">/ 赠 ' + yuan(quota.walletGranted) + '</span></dd>' +
        '<dt>可用合计</dt><dd>' + yuan(quota.totalRemaining) + ' ' + (quota.currency || '') + '</dd>' +
      '</dl>'
    : '<div class="label">今日周期额度</div><div class="big">—</div>';

  const err = account.quotaError || account.healthError || account.lastError;
  return '<section class="card' + (account.online ? '' : ' offline') + '">' +
    '<div class="row">' +
      '<span class="dot' + (account.online ? ' on' : '') + '"></span>' +
      '<span class="name">' + esc(account.name) + '</span>' +
      '<span class="chip">:' + account.port + '</span>' +
      '<span class="status">' + (account.online ? '网关在线' : '网关离线') + '</span>' +
    '</div>' +
    quotaBlock +
    '<div class="label">限速窗口</div>' +
    '<div class="big">' + admitted + ' <small>/ ' + limit + ' RPM</small></div>' +
    '<dl class="kv">' +
      '<dt>排队中</dt><dd>' + (account.rpm ? account.rpm.waiting : '—') + '</dd>' +
      '<dt>累计请求</dt><dd>' + (account.requests ?? '—') + '</dd>' +
      '<dt>429 重试</dt><dd>' + (account.retries429 ?? '—') + '</dd>' +
      '<dt>最近路由</dt><dd>' + esc(account.route || '—') + '</dd>' +
      '<dt>隧道</dt><dd>' + esc(account.tunnel || '—') + '</dd>' +
    '</dl>' +
    (err ? '<div class="err">' + esc(err) + '</div>' : '') +
  '</section>';
}

async function load() {
  document.getElementById('updated').textContent = '刷新中…';
  try {
    const response = await fetch('/api/status', { cache: 'no-store' });
    const data = await response.json();
    document.getElementById('env').innerHTML = '上游 <code>' + esc(data.plugin.baseUrl || '—') + '</code> · 隧道 ' + esc(data.tunnel || '—');
    const cards = document.getElementById('cards');
    cards.innerHTML = (data.accounts || []).map(card).join('') || '<p class="skeleton">插件没有在跑任何账号网关。</p>';
    document.getElementById('updated').textContent = '更新于 ' + new Date(data.updatedAt).toLocaleTimeString('zh-CN');
  } catch (error) {
    document.getElementById('updated').textContent = '读取失败';
    document.getElementById('cards').innerHTML = '<p class="skeleton">读取面板数据失败：' + esc(error.message || error) + '</p>';
  }
}

document.getElementById('refresh').addEventListener('click', load);
load();
setInterval(load, 10000);
</script>
</body>
</html>`;
}
