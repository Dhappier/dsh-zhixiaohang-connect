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

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 包根目录：dist/ 的上一层。隧道引擎与迁移用配置都按它解析。 */
export const PACKAGE_ROOT = path.resolve(HERE, '..');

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
      },
    ];
  }
  return usable.map((entry, index) => ({
    id: `account_${index + 1}`,
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `账号 ${index + 1}`,
    apiKey: entry.apiKey.trim(),
    gatewayPort: Number.isFinite(entry.gatewayPort) ? Math.round(entry.gatewayPort) : basePort + index,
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

  const state = { config: null, tunnel: null, port: null, instances: [] };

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
     * 每个账号一个独立网关：各自一把 Key、各自一个 28 RPM 排队窗口。
     *
     * 这一点不能省。上游按 Key 计限速，而请求头里的 Key 不被网关采信
     * （网关一律用自己配置里的那把），所以「多个 provider 指向同一个网关」
     * 实际在烧同一把 Key 的额度，别的号等于没被用上。
     */
    const specs = resolveAccountSpecs(config, configuredPort);
    for (const spec of specs) {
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
      state.instances.push({ name: spec.name, id: spec.id, port, gateway });
      log(
        'info',
        `账号「${spec.name}」就绪 → http://127.0.0.1:${port}/v1 ｜ 独立限速 ${accountConfig.rateLimit.rpm} RPM`,
      );
    }

    state.port = state.instances[0] ? state.instances[0].port : configuredPort;
    adapter.baseUrl = `http://127.0.0.1:${state.port}`;

    log(
      'info',
      `网关全部就绪：${state.instances.length} 个账号 ｜ 上游 ${state.config.baseUrl} ｜ ` +
        `限速 ${state.config.rateLimit.rpm} RPM/账号 ｜ 隧道 ${state.config.tunnel.enabled ? '开' : '关'} ｜ ` +
        `学号 ${state.config.studentId ? '已配置' : '缺失'} ｜ ` +
        `模型白名单 ${Array.isArray(config.models) && config.models.length > 0 ? `${config.models.length} 项` : '未设置（透出上游全部）'}`,
    );
    return state.port;
  };

  const stop = async () => {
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
            log('info', `模型发现：向上游要了 1 次，暴露 ${exposed.length} 个模型${Array.isArray(config.models) && config.models.length > 0 ? '（受 models 白名单限制）' : ''}`);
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
