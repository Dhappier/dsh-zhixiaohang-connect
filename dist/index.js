/**
 * 智小航 Connect —— DeepSeek Harness 插件入口（自包含）。
 *
 * 功能与 PI-Desktop 的 local.zhixiaohang-guard 插件同源：网关代码逐字节内嵌在
 * vendor/gateway/（CommonJS、零第三方依赖），在 DSH 自己的进程里启动并监听
 * 127.0.0.1 的一个回环端口，adapter 只负责「DSH 协议 ↔ OpenAI 兼容 HTTP」翻译。
 *
 * 因此本插件：
 *   - 不需要 PI-Desktop，也不需要单独的网关进程或开机自启；
 *   - 28 RPM 排队、429 冷却重试、熔断、出站脱敏、校园网隧道全部沿用同一份实现。
 *
 * 数据目录（日志、requests.jsonl、可选的迁移用 config.json、隧道引擎）：
 *   %APPDATA%\dsh-zhixiaohang-connect   （可用 ZXH_DSH_HOME 覆盖）
 *
 * 协议来源：dsh-doubao-dock 的 dist/index.d.ts（DSH 0.2.2-rc.5）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { createZhixiaohangAdapter, PROVIDER_ID } from './adapter.js';
import { createAccountsPanel, DEFAULT_PANEL_PORT, PANEL_ROUTE_PREFIX, resetPanelCaches } from './panel.js';
import {
  MAX_ACCOUNTS,
  MAX_NAME_LENGTH,
  STORE_FILENAME,
  readPanelState,
  sanitizeModels,
  writePanelState,
} from './store.js';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 包根目录：dist/ 的上一层。隧道引擎与迁移用配置都按它解析。 */
export const PACKAGE_ROOT = path.resolve(HERE, '..');

/** 面板页脚显示的版本号；读不到就留空，界面不该因此起不来。 */
const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
})();

/**
 * 从一个 baseURL 里抠出「本机回环端口」，不是回环地址就返回 null。
 *
 * 只有指向 127.0.0.1 / localhost 的 provider 才可能是「某个号的网关」；
 * 直连上游（token.nuaa.edu.cn）的 provider 一律不算，否则会认错号。
 */
function loopbackPort(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1' || host.endsWith('.localhost');
  if (!loopback) return null;
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return Number.isFinite(port) && port > 0 ? port : null;
}

/**
 * 「设置 → 模型」里那些指向本机网关的提供商：`id → { port, baseURL, displayName }`。
 *
 * 真源是 loader 条目配置：用户在哪条提供商里填 `http://127.0.0.1:41930/v1`，
 * 那条就被算作「41930 这个号的提供商」。`ctx.llm.listProviders()` 不够用 ——
 * 它只给 id/name，不带 baseURL，所以从它那边推不出端口。
 *
 * 读不到 loader（极简内核 / 测试夹具）时返回空对象，调用方按「没绑定」处理。
 */
/**
 * 拿 loader 服务：cordis 的隔离作用域会让严格取法抛「without inject」，
 * 所以逐个姿势试（严格 → 反射宽松 → 根上下文 → 属性），顺带记下每步结果，
 * 好让面板的 `/api/status` 直接告诉我们运行时到底是哪一种失败。
 */
export function resolveLoader(ctx, notes) {
  const record = (label, detail) => { if (notes) notes.push(`${label}: ${detail}`); };
  if (!ctx) { record('ctx', 'missing'); return null; }
  const attempts = [
    ['ctx.get(loader)', () => (typeof ctx.get === 'function' ? ctx.get('loader') : undefined)],
    ['ctx.reflect.get(loader)', () => (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('loader') : undefined)],
    ['ctx.reflect.get(loader,false)', () => (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('loader', false) : undefined)],
    ['ctx.root.reflect.get(loader,false)', () => {
      const root = ctx.root;
      return root && root.reflect && typeof root.reflect.get === 'function' ? root.reflect.get('loader', false) : undefined;
    }],
    ['ctx.loader', () => ctx.loader],
  ];
  for (const [label, run] of attempts) {
    try {
      const value = run();
      if (value && typeof value.entries === 'function') return value;
      record(label, value === undefined ? 'undefined' : 'not a loader');
    } catch (error) {
      record(label, (error && error.message) ? error.message : String(error));
    }
  }
  return null;
}

/**
 * 一个条目的配置里那张 `providers` 表：effectiveConfig 优先，缺的条目用声明值补齐。
 *
 * 读的是宿主的活对象（`fiber.effectiveConfig` 是 getter、条目上可能有隔离代理），
 * 任何一步抛错都只跳过那一步 —— 认号表坏掉不该让接口 500。
 */
function providersOfEntry(row) {
  let options = {};
  let fiber = {};
  try { options = (row && row.options) || {}; } catch { options = {}; }
  try { fiber = (row && row.fiber) || {}; } catch { fiber = {}; }
  const read = (label, get) => {
    try { return [label, get()]; } catch { return [label, undefined]; }
  };
  const candidates = [
    read('fiber.effectiveConfig', () => fiber.effectiveConfig),
    ['options.config', options.config],
    read('fiber.config', () => fiber.config),
    read('entry.config', () => row && row.config),
  ];
  const table = {};
  let source = null;
  for (const [label, candidate] of candidates) {
    let bag = null;
    try {
      bag = candidate && typeof candidate === 'object' ? candidate.providers : null;
    } catch { bag = null; }
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) continue;
    if (source === null) source = label;
    for (const [id, profile] of Object.entries(bag)) if (!(id in table)) table[id] = profile;
  }
  return source === null ? null : { source, table };
}

/**
 * 扫 loader 树，把「指向本机回环端口的提供商」挑出来，并带上诊断信息。
 *
 * 先只认 pi-ai 这类适配器（按包名筛）；真实运行时若一个都没筛到（包名写法不同、
 * 服务取不到），就退化成全树扫描 —— 判据只剩「baseURL 是本机回环」，而最终是否
 * 绑定某个号还要端口相等，所以退化扫描也不会把别的模型误认成智小航。
 */
export function scanProviderRoutes(ctx) {
  const notes = [];
  const loader = resolveLoader(ctx, notes);
  const scan = { loaderAccess: loader ? 'ok' : 'failed', loaderNotes: notes, entries: 0, mode: 'none', matched: [], routes: [], rowErrors: [] };
  if (!loader) return { routes: {}, scan };
  let rows = [];
  try {
    rows = [...loader.entries()];
  } catch (error) {
    scan.loaderAccess = 'entries-failed';
    scan.loaderNotes.push(`entries(): ${(error && error.message) ? error.message : String(error)}`);
    return { routes: {}, scan };
  }
  scan.entries = rows.length;
  const found = [];
  const seenProviders = [];
  for (const row of rows) {
    // 宿主条目是活对象：任何一条读不动就跳过它，别让整张表跟着报错。
    try {
      const options = (row && row.options) || {};
      const id = typeof options.id === 'string' ? options.id : '';
      const moduleName = typeof options.name === 'string' ? options.name : '';
      const entry = providersOfEntry(row);
      if (!entry) continue;
      const isPiAi = /llm-pi-ai/.test(moduleName) || /llm-pi-ai/.test(id);
      const ports = [];
      for (const profile of Object.values(entry.table)) {
        const baseURL = profile && typeof profile.baseURL === 'string' ? profile.baseURL : '';
        if (baseURL) ports.push(baseURL);
      }
      seenProviders.push({ id, name: moduleName, source: entry.source, baseURLs: ports });
      if (isPiAi) found.push({ id, name: moduleName, source: entry.source, table: entry.table });
    } catch (error) {
      if (scan.rowErrors.length < 5) scan.rowErrors.push((error && error.message) ? error.message : String(error));
    }
  }
  scan.providersSeen = seenProviders.slice(0, 12);
  const target = found.length > 0 ? found : [];
  scan.mode = found.length > 0 ? 'pi-ai' : 'none';
  const routes = {};
  for (const entry of target) {
    for (const [id, profile] of Object.entries(entry.table)) {
      if (!id) continue;
      const baseURL = profile && typeof profile.baseURL === 'string' ? profile.baseURL : '';
      const port = loopbackPort(baseURL);
      if (!port) continue;
      routes[id] = {
        port,
        baseURL,
        displayName: (profile && typeof profile.displayName === 'string' && profile.displayName) || id,
      };
    }
  }
  scan.matched = target.map((entry) => ({ id: entry.id, name: entry.name, source: entry.source }));
  scan.routes = Object.entries(routes).map(([id, info]) => `${id} -> 127.0.0.1:${info.port}`);
  // pi-ai 一个都没筛到、但树上确实有别的 providers 表时，把它们的回环端口也收下：
  // 绑定还要端口相等，所以宁可多收一个候选，也不要让额度条一直空着。
  if (Object.keys(routes).length === 0 && seenProviders.length > 0) {
    for (const row of rows) {
      try {
        const entry = providersOfEntry(row);
        if (!entry) continue;
        for (const [id, profile] of Object.entries(entry.table)) {
          const baseURL = profile && typeof profile.baseURL === 'string' ? profile.baseURL : '';
          const port = loopbackPort(baseURL);
          if (!id || !port) continue;
          routes[id] = {
            port,
            baseURL,
            displayName: (profile && typeof profile.displayName === 'string' && profile.displayName) || id,
          };
          scan.mode = 'scan-all';
        }
      } catch {
        // 退化扫描本来就是「尽力而为」，读不动的条目直接跳过。
      }
    }
    scan.routes = Object.entries(routes).map(([id, info]) => `${id} -> 127.0.0.1:${info.port}`);
  }
  return { routes, scan };
}

/** 对外只需要那张表（含 patch 文件兜底）；诊断信息走 `findProviderRoutes()`。 */
export function detectProviderRoutes(ctx) {
  return findProviderRoutes(ctx).routes;
}

/**
 * 从 `cordis.patch.yml` 的文本里抽 pi-ai 的 provider 表（纯函数，便于测试）。
 *
 * 只认两种写法：块式（`zxh:` 换行后缩进写 `baseURL:`）和流式（`zxh: { baseURL: ... }`）。
 * 返回 `{ routes, notes }`，`routes[id] = { port, baseURL, displayName }`。
 */
export function parsePiAiProvidersYaml(text) {
  const routes = {};
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*-\s*id:\s*["']?llm-pi-ai\b/.test(line));
  if (start < 0) return { routes, notes: ['没找到 llm-pi-ai 条目'] };
  const startIndent = (lines[start].match(/^(\s*)/) || ['', ''])[1].length;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    // 下一个「同级」条目才算结束：provider 里的 models 列表也是 `- id:`，但缩进更深。
    const match = lines[index].match(/^(\s*)-\s*id:/);
    if (match && match[1].length === startIndent) { end = index; break; }
  }
  const block = lines.slice(start, end);
  const tableAt = block.findIndex((line) => /^\s*providers:\s*$/.test(line));
  if (tableAt < 0) return { routes, notes: ['llm-pi-ai 块里没有 providers:'] };
  const tableIndent = (block[tableAt].match(/^(\s*)/) || ['', ''])[1].length;
  let current = null;
  for (let index = tableAt + 1; index < block.length; index += 1) {
    const line = block[index];
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = (line.match(/^(\s*)/) || ['', ''])[1].length;
    if (indent <= tableIndent) break;
    if (indent === tableIndent + 2) {
      const id = (line.match(/^\s*([A-Za-z0-9_.-]+):/) || [])[1];
      if (id) current = id;
      // 流式写法：zxh: { api: ..., baseURL: http://127.0.0.1:41930/v1 }
      const inline = (line.match(/baseURL:\s*([^,}\s]+)/) || [])[1];
      if (id && inline) {
        const port = loopbackPort(inline.replace(/^["']|["']$/g, ''));
        if (port) routes[id] = { port, baseURL: inline.replace(/^["']|["']$/g, ''), displayName: id };
      }
      continue;
    }
    if (!current) continue;
    const baseURL = (line.match(/^\s*baseURL:\s*(.+?)\s*$/) || [])[1];
    if (baseURL !== undefined) {
      const value = baseURL.replace(/^["']|["']$/g, '');
      const port = loopbackPort(value);
      if (!port) continue;
      if (!routes[current]) routes[current] = { port, baseURL: value, displayName: current };
      continue;
    }
    const displayName = (line.match(/^\s*displayName:\s*(.+?)\s*$/) || [])[1];
    if (displayName !== undefined && routes[current]) {
      routes[current].displayName = displayName.replace(/^["']|["']$/g, '');
    } else if (displayName !== undefined) {
      routes[current] = { port: null, baseURL: '', displayName: displayName.replace(/^["']|["']$/g, '') };
    }
  }
  for (const [id, info] of Object.entries(routes)) if (info.port === null) delete routes[id];
  return { routes, notes: [] };
}

/**
 * 最后一道兜底：loader 完全取不到时，直接读 profile 的 `cordis.patch.yml`。
 *
 * 这个文件是宿主写配置的地方（用户在「设置 → 模型」里改 baseURL 也落在这里），
 * 所以它和运行时的 providers 基本同步。解析失败就当没有，不影响别的功能。
 */
export function scanPatchFileProviders(env = process.env) {
  const dir = env.DSH_PROFILE_DIR
    || (env.DSH_HOME ? path.join(env.DSH_HOME, 'profiles', env.DSH_PROFILE || 'desktop') : '');
  if (!dir) return { routes: {}, file: null, notes: ['DSH_PROFILE_DIR 未设置'] };
  const file = path.join(dir, 'cordis.patch.yml');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { routes: {}, file, notes: [(error && error.message) ? error.message : String(error)] };
  }
  let parsed = { routes: {}, notes: [] };
  try {
    parsed = parsePiAiProvidersYaml(text);
  } catch (error) {
    parsed = { routes: {}, notes: [`解析失败：${(error && error.message) ? error.message : String(error)}`] };
  }
  return { routes: parsed.routes, file, notes: parsed.notes };
}

/** 三路取 provider 表：loader 的 pi-ai 条目 → loader 全树 → profile 的 patch 文件。 */
export function findProviderRoutes(ctx, env = process.env) {
  const scanned = scanProviderRoutes(ctx);
  if (Object.keys(scanned.routes).length > 0) return scanned;
  const fallback = scanPatchFileProviders(env);
  scanned.scan.patchFile = fallback.file;
  scanned.scan.patchNotes = fallback.notes;
  if (Object.keys(fallback.routes).length === 0) return scanned;
  scanned.routes = fallback.routes;
  scanned.scan.mode = 'patch-file';
  scanned.scan.routes = Object.entries(fallback.routes).map(([id, info]) => `${id} -> 127.0.0.1:${info.port}`);
  return scanned;
}

/** 账号对应的提供商 id：手填的优先，没填就按「网关端口 == provider 的端口」自动认。 */
export function providerIdForAccount(account, routes) {
  const explicit = account && typeof account.providerId === 'string' ? account.providerId.trim() : '';
  if (explicit) return explicit;
  const port = account && Number.isFinite(account.gatewayPort) ? account.gatewayPort : null;
  if (!port) return '';
  const table = routes || {};
  for (const [id, info] of Object.entries(table)) {
    if (info && info.port === port) return id;
  }
  return '';
}

/* 内嵌网关：与 PI 插件、独立网关是同一份文件，零第三方依赖。 */
const { DEFAULTS, merge, loadConfig } = require('../vendor/gateway/config.js');
const { createGateway } = require('../vendor/gateway/gateway.js');
const { TunnelManager } = require('../vendor/gateway/tunnel.js');

export const name = 'dsh-zhixiaohang-connect';

/** 声明依赖的宿主服务；没有 llm 就无法注册 provider。 */
export const inject = ['llm'];

/** 默认端口避开 41900（PI 插件网关）与 41920（旧的独立网关）。 */
const DEFAULT_GATEWAY_PORT = 41930;
/** 端口被占用时向后顺延的次数。 */
const PORT_CANDIDATE_COUNT = 5;

export const Config = z.object({
  enabled: z.boolean().default(true).description('启用智小航模型服务'),
  exposeProvider: z
    .boolean()
    .default(true)
    .description('是否在模型列表里注册「智小航」这组 provider；关掉则只跑网关，供你自己配的 provider 指向本机端口'),
  studentId: z
    .string()
    .default('')
    .role('secret')
    .description('南航统一身份认证学号（校园网隧道登录用；留在校内网时可不填）'),
  password: z.string().default('').role('secret').description('南航统一身份认证密码'),
  apiKey: z.string().default('').role('secret').description('智小航 API Key，从 token.nuaa.edu.cn 获取'),
  apiKeys: z
    .array(
      z.object({
        apiKey: z.string().default('').role('secret').description('后端 API Key'),
        label: z.string().default('').description('备注（可选）'),
        enabled: z.boolean().default(true).description('是否启用'),
      }),
    )
    .default([])
    .description('多后端 API Key 优先级列表：越靠前越优先，上游额度耗尽时自动切到下一个'),
  accounts: z
    .array(
      z.object({
        name: z.string().default('').description('备注名（如「我」「室友」），只用于日志'),
        apiKey: z.string().default('').role('secret').description('这个号的智小航 API Key'),
        gatewayPort: z.number().default(41930).description('这个号专属的本地网关端口'),
        providerId: z
          .string()
          .default('')
          .description('这个号在「设置 → 模型」里对应的提供商 id（如 zxh）；填了才会在对话框显示它的额度'),
        enabled: z.boolean().default(true).description('是否启用这个号'),
      }),
    )
    .default([])
    .description('多账号：每个号一个独立网关、独立 28 RPM 排队、独立 Key；留空则沿用上面的单账号配置'),
  baseUrl: z.string().default(DEFAULTS.baseUrl).description('智小航 API 根地址'),
  gatewayPort: z
    .number()
    .default(DEFAULT_GATEWAY_PORT)
    .description('进程内网关口令端口（被占用时自动顺延，日志会写明实际端口）'),
  rpm: z.number().default(DEFAULTS.rateLimit.rpm).description('每分钟上游请求上限'),
  quotaEnabled: z
    .boolean()
    .default(true)
    .description('按上游实时额度（GET /v1/me）主动选号；关掉退回纯无状态的优先级轮询'),
  quotaStrategy: z
    .string()
    .default('daily_first')
    .description('额度调度策略：daily_first（先看每日周期额度）/ priority（只看临时、永久额度）'),
  quotaAutoPriorityByReset: z
    .boolean()
    .default(false)
    .description('自动优先级：按各号额度重置时间的先后自动编排选号顺序，不改动你手填的顺序'),
  quotaOverflowOnRpm: z
    .boolean()
    .default(false)
    .description('某个号的 28 RPM 窗口挤满时，在同一优先级层级里分流到还有额度的号'),
  quotaCacheMs: z
    .number()
    .default(60000)
    .description('额度快照缓存时长（毫秒）：越短越准，每次刷新都要占一次上游请求'),
  quotaAutoRefresh: z
    .boolean()
    .default(true)
    .description('后台按额度重置时间自动刷新快照（只在同一个网关挂多把 Key 时才会真的触发）'),
  upstreamTimeoutMs: z.number().default(DEFAULTS.upstreamTimeoutMs).description('单次上游请求超时（毫秒）'),
  tunnelEnabled: z.boolean().default(true).description('校外时自动拉起校园网 EasyConnect 隧道'),
  tunnelServer: z.string().default(DEFAULTS.tunnel.server).description('VPN 服务器地址'),
  tunnelProxyPort: z.number().default(11081).description('隧道本地 HTTP 代理端口'),
  tunnelSocksPort: z.number().default(11080).description('隧道本地 SOCKS5 代理端口'),
  tunnelDirectFirst: z.boolean().default(true).description('选路时优先直连，连不通再拉起隧道'),
  sanitizeOutbound: z.boolean().default(true).description('出站关键字与上游提示信息脱敏'),
  modelCacheTtlMs: z
    .number()
    .default(60000)
    .description('模型列表缓存时长（毫秒）：宿主反复询问模型信息时不再每次打上游，避免吃掉 28 RPM 配额'),
  logLevel: z.string().default('info').description('日志级别：silent / error / info / debug'),
  models: z
    .array(z.string())
    .default([])
    .description('只暴露这些模型 id，按此顺序显示（留空 = 上游报什么就显示什么）'),
  panelEnabled: z
    .boolean()
    .default(true)
    .description('附带「账号 / 额度面板」：只监听 127.0.0.1 的只读网页与 JSON 接口，DSH 设置页的「智小航」标签也读它'),
  panelPort: z
    .number()
    .default(DEFAULT_PANEL_PORT)
    .description(`账号面板端口（被占用时自动顺延，默认 ${DEFAULT_PANEL_PORT}）`),
});

/* ------------------------------------------------------------------ 数据目录 */

/** DSH 侧的数据目录；沿用 doubao-dock 的 %APPDATA% 约定。 */
export function resolveDataDir(env = process.env) {
  const override = env.ZXH_DSH_HOME;
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override.trim());
  const base = env.APPDATA || env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'dsh-zhixiaohang-connect');
}

/* --------------------------------------------------------------------- 日志 */

const LEVEL_RANK = { silent: 0, error: 1, info: 2, debug: 3 };

function createLogger(dataDir, level, secrets) {
  const min = LEVEL_RANK[String(level || 'info').toLowerCase()] ?? LEVEL_RANK.info;
  const logFile = path.join(dataDir, 'gateway.log');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {
    /* 只写控制台：数据目录不可写不该让插件起不来。 */
  }
  /** 日志绝不落凭据：把已配置的密钥值替换掉再写。 */
  const redact = (text) => {
    let out = String(text);
    for (const value of secrets) {
      if (typeof value === 'string' && value.length >= 4) out = out.split(value).join('***');
    }
    return out;
  };
  return (kind, message) => {
    const rank = LEVEL_RANK[kind] ?? LEVEL_RANK.info;
    if (rank > min) return;
    const line = redact(`[${new Date().toISOString()}] [${kind}] ${message}`);
    if (kind === 'error') console.error(`[zhixiaohang] ${message}`);
    else if (rank <= LEVEL_RANK.info) console.log(`[zhixiaohang] ${message}`);
    try {
      // 逐行 append，而不是常开的写入流：外部工具（tail / 编辑器）能读到日志，
      // 也不会因为流上的 error 事件没人接而升级成未捕获异常。
      fs.appendFileSync(logFile, `${line}\n`, 'utf8');
    } catch {
      /* 磁盘满或被占用时忽略 */
    }
  };
}

/* --------------------------------------------------------- 配置装载与迁移 */

function readJsonIfExists(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 把 DSH 设置页填的值叠到「数据目录里的 config.json」（如果存在）之上。
 *
 * 语义（不猜、不含糊）：
 *   - 非空字符串才覆盖 —— 设置页留空视为「没填」，回退到 config.json；
 *   - 布尔与数字永远是显式值，直接覆盖；
 *   - 空白的 config.json 会被丢弃。
 *
 * 归一化仍交给网关自己的 loader（loadConfig），与 PI 插件、独立网关同一套校验，
 * 所以这里不重复实现任何默认值与范围钳制。
 */
export function buildEffectiveConfig(pluginConfig, dataDir, effectiveDir, log) {
  const fileRaw = readJsonIfExists(path.join(dataDir, 'config.json')) || {};

  const overlay = {};
  const putString = (key, value, { trim = true } = {}) => {
    if (typeof value !== 'string') return;
    if (value.trim() === '') return;
    overlay[key] = trim ? value.trim() : value;
  };
  const putNumber = (key, value) => {
    if (typeof value === 'number' && Number.isFinite(value)) overlay[key] = value;
  };
  const putBool = (key, value) => {
    if (typeof value === 'boolean') overlay[key] = value;
  };

  putString('studentId', pluginConfig.studentId);
  putString('password', pluginConfig.password, { trim: false });
  putString('apiKey', pluginConfig.apiKey);
  putString('baseUrl', pluginConfig.baseUrl);
  putNumber('gatewayPort', pluginConfig.gatewayPort);
  putNumber('upstreamTimeoutMs', pluginConfig.upstreamTimeoutMs);
  if (typeof pluginConfig.rpm === 'number') overlay.rateLimit = { rpm: pluginConfig.rpm };

  /**
   * 多后端 API Key（v1.7.0 起）：只在设置页真的填了 key 时才覆盖 config.json 里的列表。
   * 官方 normalizeApiKeys 接受 { id?, label, apiKey, enabled }，id 交给它统一生成，避免撞名。
   */
  if (Array.isArray(pluginConfig.apiKeys)) {
    const list = pluginConfig.apiKeys
      .filter((entry) => entry && typeof entry.apiKey === 'string' && entry.apiKey.trim() !== '')
      .map((entry) => ({
        apiKey: entry.apiKey.trim(),
        label: typeof entry.label === 'string' ? entry.label : '',
        enabled: entry.enabled !== false,
      }));
    if (list.length > 0) overlay.apiKeys = list;
  }

  const tunnel = {};
  if (typeof pluginConfig.tunnelProxyPort === 'number') tunnel.httpBind = `127.0.0.1:${pluginConfig.tunnelProxyPort}`;
  if (typeof pluginConfig.tunnelSocksPort === 'number') tunnel.socksBind = `127.0.0.1:${pluginConfig.tunnelSocksPort}`;
  if (typeof pluginConfig.tunnelEnabled === 'boolean') tunnel.enabled = pluginConfig.tunnelEnabled;
  if (typeof pluginConfig.tunnelDirectFirst === 'boolean') tunnel.directFirst = pluginConfig.tunnelDirectFirst;
  if (typeof pluginConfig.tunnelServer === 'string' && pluginConfig.tunnelServer.trim() !== '') {
    tunnel.server = pluginConfig.tunnelServer.trim();
  }
  if (Object.keys(tunnel).length > 0) overlay.tunnel = tunnel;

  if (typeof pluginConfig.sanitizeOutbound === 'boolean') {
    overlay.sanitize = { outboundEnabled: pluginConfig.sanitizeOutbound };
  }

  /**
   * 实时额度调度（上游网关 v1.8.0–v1.9.2）。语义和 rpm / tunnel 开关一样：
   * 设置页的布尔与数字永远是显式值，直接覆盖 config.json；字符串只认得出 priority 才当 priority，
   * 其余（含留空、写错的词）一律回落到上游默认的 daily_first。
   */
  const quota = {};
  if (typeof pluginConfig.quotaEnabled === 'boolean') quota.enabled = pluginConfig.quotaEnabled;
  if (typeof pluginConfig.quotaStrategy === 'string' && pluginConfig.quotaStrategy.trim() !== '') {
    quota.strategy = pluginConfig.quotaStrategy.trim().toLowerCase() === 'priority' ? 'priority' : 'daily_first';
  }
  if (typeof pluginConfig.quotaAutoPriorityByReset === 'boolean') {
    quota.autoPriorityByReset = pluginConfig.quotaAutoPriorityByReset;
  }
  if (typeof pluginConfig.quotaOverflowOnRpm === 'boolean') quota.overflowOnRpm = pluginConfig.quotaOverflowOnRpm;
  if (typeof pluginConfig.quotaCacheMs === 'number' && Number.isFinite(pluginConfig.quotaCacheMs)) {
    quota.cacheMs = pluginConfig.quotaCacheMs;
  }
  if (typeof pluginConfig.quotaAutoRefresh === 'boolean') quota.autoRefresh = pluginConfig.quotaAutoRefresh;
  if (Object.keys(quota).length > 0) overlay.quota = quota;

  const merged = merge(merge({}, fileRaw), overlay);

  // 交给 loadConfig 时必须落一个文件；放在独立子目录，避免和用户的 config.json 打架。
  fs.mkdirSync(effectiveDir, { recursive: true });
  fs.writeFileSync(path.join(effectiveDir, 'config.json'), JSON.stringify(merged, null, 2), 'utf8');

  return loadConfig({
    packageRoot: PACKAGE_ROOT,
    dataPath: effectiveDir,
    logger: (message) => log('debug', `[config] ${message}`),
  });
}

/* --------------------------------------------------------- /vpn/* 适配层 */

/** 与独立网关同款：隧道的手动开关与 PAC 规则。 */
function createVpnAdapter(getTunnel, getConfig) {
  return {
    status: () => {
      const tunnel = getTunnel();
      return tunnel ? tunnel.status() : { phase: 'no-tunnel' };
    },
    start: async () => {
      const tunnel = getTunnel();
      if (!tunnel) throw new Error('隧道未初始化');
      await tunnel.start('manual');
      return { ok: true };
    },
    stop: async () => {
      const tunnel = getTunnel();
      if (!tunnel) return { ok: true };
      await tunnel.stop('manual');
      return { ok: true };
    },
    stopApiTunnel: async () => {
      const tunnel = getTunnel();
      if (!tunnel) return { ok: true };
      await tunnel.stop('api tunnel stop');
      return { ok: true };
    },
    pac: () => {
      const cfg = getConfig() || {};
      const domains =
        cfg.campusClient && Array.isArray(cfg.campusClient.domains) && cfg.campusClient.domains.length > 0
          ? cfg.campusClient.domains
          : ['nuaa.edu.cn'];
      const http = (cfg.tunnel && cfg.tunnel.httpBind) || '127.0.0.1:11081';
      const socks = (cfg.tunnel && cfg.tunnel.socksBind) || '127.0.0.1:11080';
      const rules = domains
        .map(
          (d) =>
            `  if (dnsDomainIs(host, ".${d}") || host === "${d}") return "PROXY ${http}; SOCKS5 ${socks}; DIRECT";`,
        )
        .join('\n');
      return [
        'function FindProxyForURL(url, host) {',
        '  if (isPlainHostName(host) || host === "localhost" || host === "127.0.0.1") return "DIRECT";',
        rules,
        '  return "DIRECT";',
        '}',
      ].join('\n');
    },
  };
}

/**
 * 把配置拆成「一个账号一份网关」的清单。
 *
 * - `accounts` 非空：每个启用的账号一份，各自带自己的 Key 与端口 —— 每个号都有
 *   独立的 28 RPM 排队窗口，既不会互相挤，也不会让上游看到同一把 Key 被超发；
 * - `accounts` 为空：退回单账号（顶层 apiKey + gatewayPort），行为与旧版一致。
 */
export function resolveAccountSpecs(config, basePort) {
  const list = Array.isArray(config.accounts) ? config.accounts : [];
  const usable = list.filter(
    (entry) => entry && entry.enabled !== false && typeof entry.apiKey === 'string' && entry.apiKey.trim() !== '',
  );
  if (usable.length === 0) {
    return [
      {
        id: 'legacy-primary',
        name: '默认',
        apiKey: typeof config.apiKey === 'string' ? config.apiKey.trim() : '',
        gatewayPort: basePort,
        providerId: '',
      },
    ];
  }
  return usable.map((entry, index) => ({
    id: `account_${index + 1}`,
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `账号 ${index + 1}`,
    apiKey: entry.apiKey.trim(),
    gatewayPort: Number.isFinite(entry.gatewayPort) ? Math.round(entry.gatewayPort) : basePort + index,
    providerId: typeof entry.providerId === 'string' ? entry.providerId.trim() : '',
  }));
}

/* --------------------------------------------------------------- 插件入口 */

export function apply(ctx, config = {}) {
  if (config.enabled === false) return;

  const dataDir = resolveDataDir();
  const effectiveDir = path.join(dataDir, '.effective');
  // 日志脱敏要覆盖所有后端 Key（不只是设置页那一个），否则列表里的 key 会漏进日志。
  const secrets = [
    config.password,
    config.apiKey,
    config.studentId,
    ...(Array.isArray(config.apiKeys) ? config.apiKeys.map((entry) => entry && entry.apiKey) : []),
    ...(Array.isArray(config.accounts) ? config.accounts.map((entry) => entry && entry.apiKey) : []),
  ];
  const log = createLogger(dataDir, config.logLevel, secrets);

  const configuredPort =
    typeof config.gatewayPort === 'number' && Number.isFinite(config.gatewayPort)
      ? Math.round(config.gatewayPort)
      : DEFAULT_GATEWAY_PORT;
  // adapter 每次请求都读 this.baseUrl，所以可以先给一个占位，listen 之后再改成真实端口。
  const adapter = createZhixiaohangAdapter({
    baseUrl: `http://127.0.0.1:${configuredPort}`,
    apiKey: 'local',
    timeoutMs:
      typeof config.upstreamTimeoutMs === 'number' && Number.isFinite(config.upstreamTimeoutMs)
        ? config.upstreamTimeoutMs
        : DEFAULTS.upstreamTimeoutMs,
    modelCacheTtlMs:
      typeof config.modelCacheTtlMs === 'number' && Number.isFinite(config.modelCacheTtlMs)
        ? config.modelCacheTtlMs
        : 60000,
    models: Array.isArray(config.models) ? config.models : [],
  });

  /**
   * 插件的运行状态。
   *
   * accounts / models 是「可编辑配置」——面板（设置 → 智小航）改的就是这两个，
   * 落盘在 dataDir/accounts.json；没有这个文件时才回退到插件 config 里的
   * accounts / models。instances 是「这些配置真的起了什么」：每个启用账号一个网关。
   */
  const state = {
    config: null,
    tunnel: null,
    port: null,
    instances: [],
    panel: null,
    /** 可编辑账号清单：[{ id, name, apiKey, gatewayPort, enabled }] */
    accounts: [],
    /** 可编辑模型白名单（空 = 透出上游全部） */
    models: [],
    /** accounts 的来源：'store'（面板保存过）或 'config'（插件设置页） */
    configSource: 'config',
    /** 插件 config 推出来的账号，供「恢复为配置里的账号」用 */
    configAccounts: [],
    storeFile: path.join(dataDir, STORE_FILENAME),
  };

  /** 起一个账号的网关。 */
  const spawnInstance = async (spec) => {
    // 空 Key 表示沿用配置文件里的那一个（旧用法），否则强制改用本账号的 Key。
    const accountConfig = spec.apiKey
      ? {
          ...state.config,
          apiKey: spec.apiKey,
          apiKeys: [{ id: spec.id, label: spec.name, apiKey: spec.apiKey, enabled: true }],
          activeApiKeys: [{ id: spec.id, label: spec.name, apiKey: spec.apiKey, priority: 1 }],
        }
      : state.config;

    const gateway = createGateway({
      getConfig: () => accountConfig,
      log: (message) => log('info', `[gateway:${spec.name}] ${message}`),
      tunnel: state.tunnel,
      vpn: createVpnAdapter(() => state.tunnel, () => accountConfig),
      dataPath: dataDir,
    });

    const candidates = Array.from({ length: PORT_CANDIDATE_COUNT }, (_, i) => spec.gatewayPort + i);
    const port = await gateway.listen(candidates);
    if (port !== spec.gatewayPort) {
      log('info', `账号「${spec.name}」的端口 ${spec.gatewayPort} 被占用，实际监听 ${port}`);
    }
    const instance = {
      id: spec.id,
      name: spec.name,
      apiKey: spec.apiKey || '',
      gatewayPort: spec.gatewayPort,
      providerId: spec.providerId || '',
      port,
      gateway,
    };
    state.instances.push(instance);
    log(
      'info',
      `账号「${spec.name}」就绪 → http://127.0.0.1:${port}/v1 ｜ 独立限速 ${accountConfig.rateLimit.rpm} RPM`,
    );
    return instance;
  };

  const closeInstance = (instance) => {
    try {
      instance.gateway.close();
    } catch (error) {
      log('debug', `关网关失败：${error && error.message ? error.message : error}`);
    }
  };

  /**
   * 把「正在跑的网关」对齐到 state.accounts。
   *
   * 增删账号、改 Key、改端口都会走到这里：
   *   - Key 或端口变了的、不再需要的实例 → 关掉；
   *   - 缺的 → 新起；
   *   - 只改了昵称的 → 就地改名，不动进程（没必要为一个名字断开在跑的请求）。
   * 全程按 id 比对，所以账号顺序调整不会引起不必要的重启。
   */
  const reconcileAccounts = async () => {
    const specs = state.accounts
      .filter((account) => account.enabled !== false)
      .map((account) => ({
        id: account.id,
        name: account.name,
        apiKey: typeof account.apiKey === 'string' ? account.apiKey : '',
        gatewayPort: account.gatewayPort,
        providerId: typeof account.providerId === 'string' ? account.providerId : '',
      }));
    const wanted = new Map(specs.map((spec) => [spec.id, spec]));

    for (const instance of [...state.instances]) {
      const spec = wanted.get(instance.id);
      const stale = !spec || spec.apiKey !== instance.apiKey || spec.gatewayPort !== instance.gatewayPort;
      if (!stale) continue;
      closeInstance(instance);
      state.instances = state.instances.filter((entry) => entry !== instance);
    }

    for (const spec of specs) {
      const existing = state.instances.find((instance) => instance.id === spec.id);
      if (existing) {
        existing.name = spec.name;
        existing.providerId = spec.providerId;
        continue;
      }
      await spawnInstance(spec);
    }

    state.port = state.instances[0] ? state.instances[0].port : configuredPort;
    adapter.baseUrl = `http://127.0.0.1:${state.port}`;
    // 端口/账号变了，面板的额度与模型缓存都失效了。
    resetPanelCaches();
  };

  /** 把面板提交的账号列表校验成规范形状；空 Key 表示沿用原账号的 Key。 */
  const validateAccounts = (input, previous) => {
    const prevById = new Map(previous.map((account) => [account.id, account]));
    const usedIds = new Set();
    const usedPorts = new Set();
    const out = [];
    const list = Array.isArray(input) ? input.slice(0, MAX_ACCOUNTS) : [];

    list.forEach((entry, index) => {
      const source = entry && typeof entry === 'object' ? entry : {};
      const givenId = typeof source.id === 'string' ? source.id.trim() : '';
      let id = givenId;
      if (!id) {
        let n = index + 1;
        while (usedIds.has(`account_${n}`) || prevById.has(`account_${n}`)) n += 1;
        id = `account_${n}`;
      }
      if (usedIds.has(id)) {
        let n = index + 1;
        while (usedIds.has(`account_${n}`)) n += 1;
        id = `account_${n}`;
      }
      usedIds.add(id);

      const prev = prevById.get(id);
      const entered = typeof source.apiKey === 'string' ? source.apiKey.trim() : '';
      const apiKey = entered || (prev ? prev.apiKey : '');
      const name = (typeof source.name === 'string' ? source.name.trim() : '').slice(0, MAX_NAME_LENGTH) || `账号 ${index + 1}`;
      if (!apiKey) throw new Error(`「${name}」没有填 API Key`);

      let gatewayPort = Number.isFinite(source.gatewayPort)
        ? Math.round(source.gatewayPort)
        : prev
          ? prev.gatewayPort
          : configuredPort + index;
      if (gatewayPort < 1024 || gatewayPort > 65535) gatewayPort = configuredPort + index;
      while (usedPorts.has(gatewayPort)) gatewayPort += 1;
      usedPorts.add(gatewayPort);

      out.push({
        id,
        name,
        apiKey,
        gatewayPort,
        providerId: (typeof source.providerId === 'string' ? source.providerId.trim() : prev && typeof prev.providerId === 'string' ? prev.providerId : '').slice(0, 60),
        enabled: source.enabled !== false,
      });
    });

    if (out.length === 0) throw new Error('至少要保留一个账号');
    return out;
  };

  /**
   * 面板的保存入口：校验 → 落盘 → 让网关对齐 → 让适配器换白名单。
   * 任何一步抛错都会原样冒到面板（HTTP 400 + 人话错误），不改内存状态。
   */
  const savePanelConfig = async (input) => {
    const patch = input && typeof input === 'object' ? input : {};
    const summary = {};
    let accountsChanged = false;
    let modelsChanged = false;

    if (patch.reset === 'accounts' || patch.reset === 'all') {
      state.accounts = state.configAccounts.map((account) => ({ ...account, enabled: true }));
      state.configSource = 'config';
      accountsChanged = true;
      summary.accounts = `恢复为配置里的 ${state.accounts.length} 个账号`;
    } else if (Array.isArray(patch.accounts)) {
      state.accounts = validateAccounts(patch.accounts, state.accounts);
      state.configSource = 'store';
      accountsChanged = true;
      summary.accounts = `${state.accounts.length} 个账号`;
      // 新填的 Key 同样要进脱敏表。
      for (const account of state.accounts) {
        if (typeof account.apiKey === 'string' && account.apiKey.length >= 4 && !secrets.includes(account.apiKey)) {
          secrets.push(account.apiKey);
        }
      }
    }

    if (patch.reset === 'models' || patch.reset === 'all') {
      state.models = Array.isArray(config.models) ? config.models.filter((id) => typeof id === 'string' && id.trim()) : [];
      modelsChanged = true;
      summary.models = state.models.length > 0 ? `恢复为配置里的 ${state.models.length} 个模型` : '恢复为透出上游全部';
    } else if (Array.isArray(patch.models)) {
      state.models = sanitizeModels(patch.models);
      modelsChanged = true;
      summary.models = state.models.length > 0 ? `${state.models.length} 个模型` : '透出上游全部';
    }

    if (accountsChanged || modelsChanged) {
      try {
        writePanelState(state.storeFile, { accounts: state.accounts, models: state.models }, (message) => log('debug', message));
      } catch (error) {
        log('error', `写 accounts.json 失败：${error && error.message ? error.message : error}`);
        throw new Error(`保存失败：${error && error.message ? error.message : error}`);
      }
    }
    if (modelsChanged) {
      adapter.setModels(state.models);
      log('info', `模型白名单已更新：${state.models.length > 0 ? state.models.join(', ') : '（留空，透出上游全部）'}`);
    }
    if (accountsChanged) {
      await reconcileAccounts();
      log('info', `账号配置已生效：${state.instances.map((instance) => `${instance.name}:${instance.port}`).join(' / ') || '没有在跑的网关'}`);
    }
    return { ok: true, summary };
  };

  const start = async () => {
    log('info', `启动进程内网关：packageRoot=${PACKAGE_ROOT} dataDir=${dataDir}`);
    state.config = buildEffectiveConfig(config, dataDir, effectiveDir, log);

    for (const warning of state.config.warnings || []) log('info', `[config] ${warning}`);

    /**
     * 校园网隧道只解决「能不能连到 token.nuaa.edu.cn」，与用哪个号、哪把 Key 无关，
     * 所以多账号共用一条隧道（凭据用顶层的 studentId / password）。
     */
    state.tunnel = new TunnelManager({
      packageRoot: PACKAGE_ROOT,
      dataPath: dataDir,
      getConfig: () => state.config,
      log: (message) => log('info', `[tunnel] ${message}`),
      onPidChange: () => {},
    });

    /**
     * 账号来源：面板保存过的 accounts.json 优先，没有才用插件 config 里的 accounts。
     * 模型白名单同理（store 里的优先，其次 config.models）。
     */
    state.configAccounts = resolveAccountSpecs(config, configuredPort).map((spec) => ({ ...spec, enabled: true }));
    const stored = readPanelState(state.storeFile);
    if (stored && Array.isArray(stored.accounts) && stored.accounts.length > 0) {
      state.accounts = stored.accounts;
      state.configSource = 'store';
      log('info', `账号来自 ${state.storeFile}（面板保存过 ${stored.accounts.length} 个）`);
    } else {
      state.accounts = state.configAccounts;
      state.configSource = 'config';
    }
    // 面板保存过的 Key 也要进脱敏表，否则它会以明文出现在日志里。
    for (const account of state.accounts) {
      if (typeof account.apiKey === 'string' && account.apiKey.length >= 4) secrets.push(account.apiKey);
    }
    state.models = stored && Array.isArray(stored.models)
      ? stored.models
      : Array.isArray(config.models)
        ? sanitizeModels(config.models)
        : [];
    adapter.setModels(state.models);

    await reconcileAccounts();

    /**
     * 账号 / 额度面板：给「设置 → 插件 → 智小航」这个标签页供数，
     * 也能直接用浏览器打开 http://127.0.0.1:<panelPort>/ 看。
     * 面板只读：它转发 /v1/me 与 /health，Key 一直留在网关里。
     */
    if (config.panelEnabled !== false) {
      state.panel = createAccountsPanel({
        listAccounts: () =>
          state.instances.map((instance) => ({
            name: instance.name,
            id: instance.id,
            port: instance.port,
            gatewayPort: instance.gatewayPort,
            providerId: providerIdForAccount(instance, detectProviderRoutes(ctx)),
          })),
        /** 「设置 → 模型」里指向本机网关的提供商（id → 端口），面板与额度条共用。 */
        providerRoutes: () => detectProviderRoutes(ctx),
        describe: () => ({
          baseUrl: state.config ? state.config.baseUrl : null,
          rpm: state.config && state.config.rateLimit ? state.config.rateLimit.rpm : null,
          version: PACKAGE_VERSION,
        }),
        /**
         * 面板的「可编辑后端」：读快照 / 保存 / 恢复。
         * Key 明文只在这条链路里出现一次（宿主 → 面板 → 掩码），不会进浏览器响应。
         */
        control: {
          snapshot: () => {
            const scanned = findProviderRoutes(ctx);
            const routes = scanned.routes;
            return {
              accounts: state.accounts.map((account) => {
                const saved = typeof account.providerId === 'string' ? account.providerId.trim() : '';
                const detected = providerIdForAccount({ ...account, providerId: '' }, routes);
                return {
                  id: account.id,
                  name: account.name,
                  gatewayPort: account.gatewayPort,
                  providerId: providerIdForAccount(account, routes),
                  savedProviderId: saved,
                  detectedProviderId: detected,
                  enabled: account.enabled !== false,
                  apiKey: account.apiKey,
                  running: state.instances.some((instance) => instance.id === account.id),
                  port: (state.instances.find((instance) => instance.id === account.id) || {}).port ?? null,
                };
              }),
              models: state.models.slice(),
              modelsExplicit: state.models.length > 0,
              basePort: configuredPort,
              rpm: state.config && state.config.rateLimit ? state.config.rateLimit.rpm : null,
              configSource: state.configSource,
              storeFile: state.storeFile,
              providers: routes,
              /** 为什么认不出提供商：loader 取法、条目数、筛到的 providers 表（排障用）。 */
              providerScan: scanned.scan,
            };
          },
          save: savePanelConfig,
        },
        log: (message) => log('info', `[panel] ${message}`),
      });
      const panelPort = await state.panel.listen(
        typeof config.panelPort === 'number' && Number.isFinite(config.panelPort)
          ? Math.round(config.panelPort)
          : DEFAULT_PANEL_PORT,
      );
      if (panelPort !== null) {
        log('info', `账号面板：http://127.0.0.1:${panelPort}/ ｜ DSH 设置 → 智小航`);
      }
    }

    log(
      'info',
      `网关全部就绪：${state.instances.length} 个账号 ｜ 上游 ${state.config.baseUrl} ｜ ` +
        `限速 ${state.config.rateLimit.rpm} RPM/账号 ｜ 隧道 ${state.config.tunnel.enabled ? '开' : '关'} ｜ ` +
        `学号 ${state.config.studentId ? '已配置' : '缺失'} ｜ ` +
        `模型白名单 ${state.models.length > 0 ? `${state.models.length} 项（${state.models.join(', ')}）` : '未设置（透出上游全部）'}`,
    );

    /**
     * 认号表诊断：对话框额度条的归属全靠这张表（哪个 provider 指向哪个号的网关）。
     * 以前这张表空掉时只能靠重启+看接口猜原因，现在启动日志就直接写明来源与结果，
     * 而且整段兜住异常 —— 诊断失败绝不能影响网关本身。
     */
    try {
      const scanned = findProviderRoutes(ctx);
      const routes = scanned.routes;
      const rows = state.instances.map((instance) => {
        const id = providerIdForAccount(instance, routes);
        const saved = typeof instance.providerId === 'string' ? instance.providerId.trim() : '';
        const detected = providerIdForAccount({ ...instance, providerId: '' }, routes);
        const how = saved ? `手填 ${saved}` : detected ? `按端口认成 ${detected}` : '未绑定';
        return `${instance.name}[${instance.gatewayPort}] → ${id || '（无）'}（${how}）`;
      });
      const routeText = scanned.scan.routes && scanned.scan.routes.length > 0
        ? scanned.scan.routes.join(' ｜ ')
        : '没有指向本机回环端口的 provider';
      log('info', `认号表（来源 ${scanned.scan.mode}）：${routeText} ｜ 账号：${rows.join(' / ') || '无'}`);
      if (scanned.scan.loaderNotes && scanned.scan.loaderNotes.length > 0) {
        log('debug', `读 loader 的尝试：${scanned.scan.loaderNotes.join(' ｜ ')}`);
      }
      if (scanned.scan.patchNotes && scanned.scan.patchNotes.length > 0) {
        log('debug', `读 profile 配置的尝试：${scanned.scan.patchNotes.join(' ｜ ')}`);
      }
      if (scanned.scan.rowErrors && scanned.scan.rowErrors.length > 0) {
        log('debug', `跳过的宿主条目：${scanned.scan.rowErrors.join(' ｜ ')}`);
      }
      const unbound = state.instances.filter((instance) => !providerIdForAccount(instance, routes));
      if (unbound.length > 0) {
        log('info', `还有 ${unbound.length} 个账号没挂上 provider：在「设置 → 模型」加一条 baseURL 为 http://127.0.0.1:<该号端口>/v1 的提供商即可，端口对上会自动认号`);
      }
    } catch (error) {
      log('error', `认号表诊断失败（网关不受影响）：${error && error.message ? error.message : error}`);
    }
    return state.port;
  };

  const stop = async () => {
    if (state.panel) {
      try {
        await state.panel.close();
      } catch (error) {
        log('debug', `关面板失败：${error && error.message ? error.message : error}`);
      }
      state.panel = null;
    }
    if (state.tunnel) {
      // 先停隧道：zju-connect 是子进程，不主动收会留在后台。
      try {
        await state.tunnel.stop('plugin-unload');
      } catch (error) {
        log('debug', `停隧道失败：${error && error.message ? error.message : error}`);
      }
    }
    for (const instance of state.instances) {
      try {
        instance.gateway.close();
      } catch (error) {
        log('debug', `关网关失败：${error && error.message ? error.message : error}`);
      }
    }
    state.instances = [];
    state.tunnel = null;
    state.port = null;
    log('info', '进程内网关已停止');
  };

  /** 首次启动的 promise；模型发现要等端口确定后再查。 */
  const ready = start().catch((error) => {
    log('error', `网关启动失败：${error && error.message ? error.message : error}`);
    return null;
  });

  /**
   * 设置页「智小航」的读写都走同源路由：
   *   http://<DSH 自己的端口>/plugins/dsh-zhixiaohang-connect/api/*
   *
   * 同源意味着浏览器里没有跨端口请求、没有 CORS 预检，桌面端与网页端都一样。
   * 宿主没有 webServer 服务时（极简内核 / 测试夹具）客户端会自动退回面板端口。
   */
  if (config.panelEnabled !== false && typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (child) => {
      const server = child.webServer;
      if (!server || typeof server.register !== 'function') {
        // 宿主没有这个服务、或签名不兼容：客户端会自动退回 http://127.0.0.1:<panelPort>/。
        log('debug', '宿主 webServer 不可用，设置页改走面板端口');
        return;
      }
      child.effect(
        () => {
          try {
            return server.register({
              kind: 'prefix',
              path: PANEL_ROUTE_PREFIX,
              handler: (req, res) => {
                const panel = state.panel;
                if (!panel || typeof panel.handle !== 'function') {
                  const payload = JSON.stringify({ ok: false, error: '智小航面板还没就绪' });
                  res.writeHead(503, {
                    'content-type': 'application/json; charset=utf-8',
                    'cache-control': 'no-store',
                    'content-length': Buffer.byteLength(payload),
                  });
                  res.end(payload);
                  return;
                }
                void panel.handle(req, res, PANEL_ROUTE_PREFIX);
              },
            });
          } catch (error) {
            log('debug', `注册同源路由失败（改用面板端口）：${error && error.message ? error.message : error}`);
            return undefined;
          }
        },
        'zhixiaohang: settings route',
      );
    });
  }

  /**
   * 是否把自己作为 provider 暴露给宿主。
   *
   * `exposeProvider: false` 时只跑网关、不注册任何 provider ——
   * 适合「自己另配了 provider 条目指向本机网关」的用法，
   * 模型列表里就不会多出「智小航」这一组。
   */
  const settingsNs = ctx.fiber?.entry?.options?.id || name;
  const exposeProvider = config.exposeProvider !== false;
  if (!exposeProvider) {
    log('info', `exposeProvider=false：只跑网关、不注册 provider（网关 ${adapter.baseUrl}/v1）`);
  }

  if (exposeProvider) {
    // 1) provider 适配器
    ctx.effect(() => ctx.llm.registerAdapter([PROVIDER_ID], adapter), 'zhixiaohang: native adapter');

    // 2) 设置页的 provider 目录
    ctx.effect(
      () =>
        ctx.llm.registerConfigurableProviders([
          {
            provider: PROVIDER_ID,
            displayName: '智小航 · 南航',
            settingsNs,
            settingsPath: [],
            declared: false,
          },
        ]),
      'zhixiaohang: provider directory',
    );

    // 3) 模型发现：网关没起时不抛错，否则会连带宿主设置页报错。
    ctx.effect(
      () =>
        ctx.llm.registerModelDiscovery(settingsNs, async () => {
          // 启动最多等 10 秒：等不到就按「网关还没就绪」处理，绝不让宿主的模型列表一直转圈。
          await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 10_000))]);
          if (state.instances.length === 0) return [];
          try {
            const exposed = await adapter.listModels();
            log('info', `模型发现：向上游要了 1 次，暴露 ${exposed.length} 个模型${state.models.length > 0 ? '（受模型白名单限制）' : ''}`);
            return exposed;
          } catch (error) {
            log('info', `模型列表获取失败：${error && error.message ? error.message : error}`);
            return [];
          }
        }),
      'zhixiaohang: model discovery',
    );
  }

  // 4) 生命周期：插件卸载 / 热重载时停隧道并关网关。
  ctx.effect(() => () => {
    void stop();
  }, 'zhixiaohang: self-hosted gateway');
}
