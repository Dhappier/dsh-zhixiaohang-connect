/**
 * 控制面测试：store 落盘、面板 GET/POST、client.js 注册形状。
 *
 * 跑法：node --test test/
 * 不需要 DSH 宿主：面板就用一个真 http server + 一个假上游。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const load = (relative) => import(pathToFileURL(path.join(HERE, '..', relative)).href);

const store = await load('dist/store.js');
const { createAccountsPanel, maskKey, resetPanelCaches } = await load('dist/panel.js');

/**
 * 测试进程继承的 DSH_* 环境变量会让 patch 文件兜底去读本机真实 profile，
 * 断言就不稳定了 —— 统一先摘掉，需要时再在用例里显式造一个临时 profile。
 */
for (const key of ['DSH_PROFILE_DIR', 'DSH_HOME', 'DSH_PROFILE']) delete process.env[key];

/* ------------------------------------------------------------------ 夹具 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zxh-test-'));

/** 假上游网关：/health、/v1/me、/v1/models 各回一份够用的数据。 */
async function startUpstream() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/health') {
      res.end(JSON.stringify({
        listening: true,
        apiKeyPresent: true,
        rateLimit: { rpm: 28, windowMs: 60_000, admitted: 3, waiting: 1 },
        counters: { requests: 7, retries429: 0 },
      }));
      return;
    }
    if (url.pathname === '/v1/me') {
      res.end(JSON.stringify({
        budget_max: 20,
        budget_spent: 12.5,
        budget_reset_at: '2026-12-13 15:59:29.593+00',
        wallet_granted: 50,
        wallet_balance: 3,
        total_remaining: 10.5,
        billing_currency: 'CNY',
      }));
      return;
    }
    if (url.pathname === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-pro' }] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

async function startPanel(control, upstreamPort, instances, providerRoutes) {
  const list = instances || [{ id: 'account_1', name: '我自己', port: upstreamPort }];
  const panel = createAccountsPanel({
    basePort: 41930,
    log: () => {},
    listAccounts: () => list,
    providerRoutes: providerRoutes || (() => ({})),
    describe: () => ({ baseUrl: 'http://127.0.0.1:41930', rpm: 28, version: '0.8.0' }),
    control,
  });
  const server = http.createServer((req, res) => {
    void panel.handle(req, res, '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

function fakeControl(calls) {
  const state = {
    accounts: [
      { id: 'account_1', name: '我自己', gatewayPort: 41930, providerId: 'zxh', enabled: true, apiKey: 'sk-abcdefghijklmnop', running: true, port: 41930 },
      { id: 'account_2', name: '室友', gatewayPort: 41931, providerId: '', enabled: true, apiKey: '', running: false, port: null },
    ],
    models: ['deepseek-flash'],
  };
  return {
    state,
    async snapshot() {
      return { ...state, modelsExplicit: true, basePort: 41930, rpm: 28, configSource: 'store', storeFile: 'x.json' };
    },
    async save(input) {
      calls.push(input);
      return { ok: true, summary: { accounts: '2 个账号已就绪', models: '1 个模型' } };
    },
  };
}

/* ------------------------------------------------------------------ 用例 */

test('store：账号归一化与模型清理', () => {
  const account = store.normalizeAccount(
    { id: 'account_2', name: '  室友  ', apiKey: '  sk-xyz  ', gatewayPort: '41999', enabled: false },
    1,
    41930,
  );
  assert.equal(account.id, 'account_2');
  assert.equal(account.name, '室友');
  assert.equal(account.apiKey, 'sk-xyz');
  assert.equal(account.gatewayPort, 41999);
  assert.equal(account.enabled, false);

  const fallback = store.normalizeAccount({ name: 'x'.repeat(80) }, 0, 41930);
  assert.equal(fallback.name.length, store.MAX_NAME_LENGTH);
  assert.equal(fallback.gatewayPort, 41930);

  assert.deepEqual(store.sanitizeModels(['a', ' a ', '', 'b', 42]), ['a', 'b']);
  assert.deepEqual(store.sanitizeModels(null), []);
});

test('store：写读往返，坏文件回退 null', () => {
  resetPanelCaches();
  const file = path.join(tmpDir, 'accounts.json');
  const written = store.writePanelState(file, {
    accounts: [{ id: 'account_1', name: '我自己', apiKey: 'sk-abcdefghijklmnop', gatewayPort: 41930 }],
    models: ['deepseek-flash'],
  });
  assert.equal(written.version, store.STORE_VERSION);

  const read = store.readPanelState(file);
  assert.equal(read.accounts.length, 1);
  assert.equal(read.accounts[0].apiKey, 'sk-abcdefghijklmnop');
  assert.deepEqual(read.models, ['deepseek-flash']);

  fs.writeFileSync(file, '{ not json', 'utf8');
  assert.equal(store.readPanelState(file), null);
});

test('maskKey：长 Key 露头尾，短 Key 只露两点', () => {
  assert.equal(maskKey('sk-abcdefghijklmnop'), 'sk-abc…mnop');
  assert.equal(maskKey('short'), 'sh…rt');
  assert.equal(maskKey(''), '');
});

test('面板：GET /api/config 只出掩码，不泄 Key', async () => {
  const upstream = await startUpstream();
  const control = fakeControl([]);
  const panel = await startPanel(control, upstream.port);
  try {
    const response = await fetch(`http://127.0.0.1:${panel.port}/api/config`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.accounts.length, 2);
    assert.equal(body.accounts[0].keyMasked, 'sk-abc…mnop');
    assert.equal(body.accounts[1].keyPresent, false);
    assert.deepEqual(body.models, ['deepseek-flash']);
    assert.deepEqual(body.availableModels, ['deepseek-flash', 'deepseek-pro']);
    assert.equal(body.configSource, 'store');
    assert.ok(!JSON.stringify(body).includes('sk-abcdefghijklmnop'));
  } finally {
    panel.server.close();
    upstream.server.close();
  }
});

test('面板：POST 保存转发给 control，外站 Origin 被拒', async () => {
  const upstream = await startUpstream();
  const calls = [];
  const control = fakeControl(calls);
  const panel = await startPanel(control, upstream.port);
  const base = `http://127.0.0.1:${panel.port}`;
  try {
    const okResponse = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ accounts: [{ id: 'account_1', name: '新名字', apiKey: '', enabled: true, gatewayPort: 41930 }] }),
    });
    assert.equal(okResponse.status, 200);
    const okBody = await okResponse.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.result.summary.accounts, '2 个账号已就绪');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].accounts[0].name, '新名字');

    const evil = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ models: [] }),
    });
    assert.equal(evil.status, 403);
    assert.equal(calls.length, 1);

    const bad = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    assert.equal(bad.status, 400);
  } finally {
    panel.server.close();
    upstream.server.close();
  }
});

test('面板：没有 control 时 GET 只读、POST 503', async () => {
  const upstream = await startUpstream();
  const panel = await startPanel(null, upstream.port);
  const base = `http://127.0.0.1:${panel.port}`;
  try {
    const view = await (await fetch(`${base}/api/config`)).json();
    assert.equal(view.ok, false);
    assert.equal(view.readOnly, true);
    const write = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(write.status, 503);
  } finally {
    panel.server.close();
    upstream.server.close();
  }
});

test('面板：providerId 跟账号一起进出，用于对话框额度条归属', async () => {
  const upstream = await startUpstream();
  const calls = [];
  const control = fakeControl(calls);
  const panel = await startPanel(control, upstream.port, [
    { id: 'account_1', name: '我自己', port: upstream.port, gatewayPort: 41930, providerId: 'zxh' },
  ]);
  const base = `http://127.0.0.1:${panel.port}`;
  try {
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.accounts[0].providerId, 'zxh');
    assert.equal(status.accounts[0].gatewayPort, 41930);

    const view = await (await fetch(`${base}/api/config`)).json();
    assert.equal(view.accounts[0].providerId, 'zxh');

    const saved = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({
        accounts: [{ id: 'account_1', name: '室友', providerId: 'cxy-zxh', enabled: true, gatewayPort: 41931 }],
        models: [],
      }),
    });
    assert.equal(saved.status, 200);
    assert.equal(calls[0].accounts[0].providerId, 'cxy-zxh');
  } finally {
    panel.server.close();
    upstream.server.close();
  }
});

test('面板：/api/status 带上「设置 → 模型」里指向本机网关的提供商', async () => {
  const upstream = await startUpstream();
  const routes = {
    zxh: { port: 41930, baseURL: 'http://127.0.0.1:41930/v1', displayName: '阿乐智小航' },
  };
  const panel = await startPanel(fakeControl([]), upstream.port, [
    { id: 'account_1', name: '我自己', port: upstream.port, gatewayPort: 41930, providerId: 'zxh' },
  ], () => routes);
  try {
    const body = await (await fetch(`http://127.0.0.1:${panel.port}/api/status`)).json();
    assert.deepEqual(body.providers, routes);
    // 客户端拿 providers[provider].port 去对账号的 gatewayPort。
    assert.equal(body.accounts[0].gatewayPort, body.providers.zxh.port);

    const view = await (await fetch(`http://127.0.0.1:${panel.port}/api/config`)).json();
    assert.deepEqual(view.providers.map((provider) => provider.id), ['zxh']);
    assert.equal(view.providers[0].port, 41930);
  } finally {
    panel.server.close();
    upstream.server.close();
  }
});

test('面板：没手填 providerId 时按端口给出 detectedProviderId', async () => {
  const upstream = await startUpstream();
  const routes = {
    zxh: { port: 41930, baseURL: 'http://127.0.0.1:41930/v1', displayName: '阿乐智小航' },
    'cxy-zxh': { port: 41931, baseURL: 'http://127.0.0.1:41931/v1', displayName: '阿乐智小航' },
  };
  const control = fakeControl([]);
  // 两个号都没填 providerId（用户真实状态）：靠 gatewayPort 自动对上。
  control.state.accounts = [
    { id: 'account_1', name: '我自己', gatewayPort: 41930, providerId: '', enabled: true, apiKey: '', running: true, port: 41930 },
    { id: 'account_2', name: '室友', gatewayPort: 41931, providerId: '', enabled: true, apiKey: '', running: false, port: null },
  ];
  const panel = await startPanel(control, upstream.port, undefined, () => routes);
  try {
    const view = await (await fetch(`http://127.0.0.1:${panel.port}/api/config`)).json();
    assert.equal(view.accounts[0].detectedProviderId, 'zxh');
    assert.equal(view.accounts[0].providerId, 'zxh', '自动识别的结果要能直接给额度条用');
    assert.equal(view.accounts[0].savedProviderId, '', '但没保存过就是没保存过，别伪造');
    assert.equal(view.accounts[1].detectedProviderId, 'cxy-zxh');
  } finally {
    panel.server.close();
    upstream.server.close();
  }
});

test('面板：/api/status 沿用老形状', async () => {
  const upstream = await startUpstream();
  const panel = await startPanel(fakeControl([]), upstream.port);
  try {
    const body = await (await fetch(`http://127.0.0.1:${panel.port}/api/status`)).json();
    assert.equal(body.ok, true);
    assert.equal(body.plugin.rpm, 28);
    assert.equal(body.accounts.length, 1);
    assert.equal(body.accounts[0].online, true);
    assert.equal(body.accounts[0].rpm.admitted, 3);
    assert.equal(body.accounts[0].quota.walletGranted, 50);
  } finally {
    panel.server.close();
    upstream.server.close();
  }
});

/* -------------------------------------------------------- client.js 冒烟 */

function loadClient() {
  const registered = [];
  const styles = [];
  let moduleFactory = null;

  const document = {
    head: { appendChild: (tag) => styles.push(tag) },
    getElementById: () => styles[0] || null,
    createElement: () => ({ id: '', textContent: '', remove() {} }),
  };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ id, factory }) {
          registered.push(id);
          moduleFactory = factory;
        },
      },
      confirm: () => true,
    },
    document,
    console,
    setInterval: () => 0,
    clearInterval: () => {},
  };
  vm.createContext(sandbox);

  const source = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8');
  vm.runInContext(source, sandbox);

  const hooks = () => {};
  const reactFake = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => [value, hooks],
    useEffect: hooks,
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
  };

  const plugin = moduleFactory((id) => {
    if (id === 'react') return reactFake;
    throw new Error(`unexpected require(${id})`);
  });

  const slots = [];
  const ctx = {
    effect: (fn) => fn(),
    slots: {
      inject(name, register) {
        const result = register();
        slots.push({ name, result });
      },
      register(spec, Component) {
        return { ...spec, Component };
      },
    },
  };
  plugin.apply(ctx);
  return { plugin, slots, styles, registered };
}

test('client.js：注册设置左栏一页 + 图标', () => {
  const { slots, registered } = loadClient();
  assert.ok(slots.length >= 2);
  const section = slots.find((slot) => slot.name === 'settings.section');
  assert.ok(section, '应注册 settings.section');
  assert.equal(section.result.id, 'zhixiaohang');
  assert.equal(section.result.order, 38);
  assert.equal(section.result.label(), '智小航');
  assert.equal(typeof section.result.Component, 'function');

  const icon = slots.find((slot) => slot.name === 'settings.section.icon');
  assert.ok(icon, '应注册 settings.section.icon');
  assert.equal(icon.result.id, 'zhixiaohang');

  // 不再往「内置插件」标签页里塞重复页面。
  assert.equal(slots.some((slot) => slot.name === 'settings.plugins.tab'), false);
  assert.deepEqual(registered, ['dsh-zhixiaohang-connect']);
});

test('client.js：样式走 DSH 设计令牌，浅色主题不能白字白底', () => {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  // 曾经用 var(--vscode-foreground, #e7e9ee)：宿主不认这个变量，回退成近白色，
  // 于是浅色主题下整页字看不见。必须用 DSH 自己的 --dsw-alias-* 令牌。
  assert.equal(source.includes('--vscode-'), false, '不要再用 VS Code 的 CSS 变量');
  assert.ok(source.includes('var(--dsw-alias-label-primary'), '正文颜色应走 label-primary 令牌');
  assert.ok(source.includes('var(--dsw-alias-border-l2'), '边框应走 border-l2 令牌');
  assert.ok(source.includes('var(--dsw-alias-bg-layer-1'), '卡片底色应走 bg-layer-1 令牌');
  // 文字块一律用主题令牌，不再用 opacity 糊字（深浅主题下对比度不可控）。
  assert.equal(/\.zxh-kv dt \{[^}]*opacity/.test(source), false, 'dt 不要用 opacity 压字');
  assert.equal(/\.zxh-label \{[^}]*opacity/.test(source), false, 'label 不要用 opacity 压字');
});


test('client.js：额度条挂在对话框下沿（composer dock）', () => {
  const { slots } = loadClient();
  const dock = slots.find((slot) => slot.name === 'conversation.composer.dock');
  assert.ok(dock, '应注册 conversation.composer.dock');
  assert.equal(dock.result.id, 'zhixiaohang-quota');
  assert.equal(dock.result.order, 120);
  assert.equal(typeof dock.result.Component, 'function');
  // 拿不到模型目录服务（第三方模型、子 agent 会话）时，一个字节都不渲染。
  assert.equal(dock.result.Component({ sessionId: 'session_1' }), null);
});

test('client.js：额度条只认绑定过的 provider，别的模型不串额度', () => {
  const { plugin } = loadClient();
  const pick = plugin.__test.pickAccountForProvider;
  const accounts = [
    { id: 'account_1', name: '我自己', providerId: 'zxh' },
    { id: 'account_2', name: '没绑定', providerId: '' },
  ];
  assert.equal(pick(accounts, 'zxh').id, 'account_1');
  assert.equal(pick(accounts, 'ZXH').id, 'account_1');
  assert.equal(pick(accounts, 'cxy-zxh'), null, '别的 provider 不能串到南航的额度');
  assert.equal(pick(accounts, 'deepseek-official'), null);
  assert.equal(pick(accounts, ''), null);
  assert.equal(pick(null, 'zxh'), null);
  assert.equal(pick([{ id: 'account_2', providerId: '' }], 'zxh'), null);
});

test('client.js：没手填 providerId 时按网关端口认号，直连上游的不认', () => {
  const { plugin } = loadClient();
  const pick = plugin.__test.pickAccountForProvider;
  // 真实形状：两个号各占一个本地网关，provider 就指着这两个端口（用户从没填过 providerId）。
  const accounts = [
    { id: 'account_1', name: '我自己', providerId: '', gatewayPort: 41930 },
    { id: 'account_2', name: '室友', providerId: '', gatewayPort: 41931 },
  ];
  const providers = {
    zxh: { port: 41930, baseURL: 'http://127.0.0.1:41930/v1', displayName: '阿乐智小航' },
    'cxy-zxh': { port: 41931, baseURL: 'http://127.0.0.1:41931/v1', displayName: '阿乐智小航' },
    'deepseek-official': { port: null, baseURL: 'https://api.deepseek.com' },
  };
  assert.equal(pick(accounts, 'zxh', providers).id, 'account_1');
  assert.equal(pick(accounts, 'cxy-zxh', providers).id, 'account_2');
  assert.equal(pick(accounts, 'deepseek-official', providers), null, '直连上游的 provider 没有端口，不能串额度');
  assert.equal(pick(accounts, 'codex', providers), null, '没登记的 provider 一律不显示');
  // 手填优先：写错了也按手填的来（用户显式指定，比端口更可信）。
  const explicit = [{ id: 'account_1', providerId: 'cxy-zxh', gatewayPort: 41930 }];
  assert.equal(pick(explicit, 'cxy-zxh', providers).id, 'account_1');
});

test('client.js：dock 注册声明了 sessionId 注入', () => {
  const { slots } = loadClient();
  const dock = slots.find((slot) => slot.name === 'conversation.composer.dock');
  assert.equal(typeof dock.result.inject, 'function', 'dock 应当声明 inject 拿 sessionId');
  const injected = dock.result.inject('session_1');
  assert.equal(injected.sessionId, 'session_1');
  // vm 里造出来的对象跨 realm，原型不同，比较字段而不是整对象。
  assert.deepEqual(Object.keys(dock.result.inject(undefined)), [], '拿不到 sessionId 时不能覆盖宿主给的 props');
  assert.deepEqual(Object.keys(dock.result.inject('')), []);
});

test('client.js：账号卡片会把 providerId 一起保存', () => {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(source.includes("savedProviderId: account.savedProviderId || ''"), '要把「手填的」和「自动识别的」分开记');
  assert.ok(source.includes("placeholder: account.detectedProviderId || '如 zxh'"), '卡片上要能填 provider id，认出来就直接显示');
  // 自动识别出来的值不写死进 accounts.json：端口改了它自己会跟着变。
  assert.ok(source.includes('account.providerId !== account.detectedProviderId'), '保存时要跳过自动识别的值');
});

test('client.js：额度条从 modelDirectories 的 store 读当前 provider', () => {
  const { plugin } = loadClient();
  const resolve = plugin.__test.selectionStoreOf;
  const snapshot = { current: { provider: 'zxh', model: 'gpt-4o-mini' } };
  const store = { getSnapshot: () => snapshot, subscribe: () => () => {} };
  const withDirectory = {
    get: (name) => (name === 'modelDirectories'
      ? { directoryFor: () => ({ store, load: async () => snapshot }) }
      : null),
  };
  assert.equal(resolve(withDirectory, 'session_1'), store, '应当返回 directory.store 这个 store');
  assert.equal(resolve({ get: () => null }, 'session_1'), null, '没有模型目录服务时返回 null');
  const throwing = { get: () => ({ directoryFor: () => { throw new Error('resolved no scope'); } }) };
  assert.equal(resolve(throwing, 'session_2'), null, '子 agent 会话抛错时静默返回 null');
  assert.equal(resolve(withDirectory, undefined), null, '没有 sessionId 时不读');
});


test('index.js：从 loader 条目认出「哪个 provider 指向哪个号的网关」', async () => {
  const mod = await load('dist/index.js');
  const entries = [
    {
      options: {
        id: 'llm-pi-ai',
        name: '@deepseek-ai/dsh-llm-pi-ai',
        config: { providers: { zxh: { baseURL: 'http://127.0.0.1:41930/v1' } } },
      },
      // effectiveConfig 才是真正生效的配置（用户改了 baseURL 之后 options.config 可能还是旧值）。
      fiber: {
        effectiveConfig: {
          providers: {
            zxh: { baseURL: 'http://127.0.0.1:41930/v1', displayName: '阿乐智小航' },
            'cxy-zxh': { baseURL: 'http://localhost:41931/v1' },
            official: { baseURL: 'https://api.deepseek.com' },
          },
        },
      },
    },
    { options: { name: '@deepseek-ai/dsh-llm-deepseek', config: { providers: { x: { baseURL: 'http://127.0.0.1:5000/v1' } } } } },
  ];
  const ctx = { get: (key) => (key === 'loader' ? { entries: () => entries } : undefined) };
  const routes = mod.detectProviderRoutes(ctx);
  assert.deepEqual(Object.keys(routes).sort(), ['cxy-zxh', 'zxh'], '只收指向本机回环端口的 provider');
  assert.equal(routes.zxh.port, 41930);
  assert.equal(routes['cxy-zxh'].port, 41931, 'localhost 也算回环');
  assert.equal(routes.zxh.displayName, '阿乐智小航');
  assert.equal(routes['cxy-zxh'].displayName, 'cxy-zxh', '没有 displayName 时退回 id');
  assert.deepEqual(mod.detectProviderRoutes(undefined), {}, '没有 loader 时返回空表');
  assert.deepEqual(mod.detectProviderRoutes({ get: () => ({}) }), {}, 'loader 没有 entries() 时返回空表');
  assert.deepEqual(mod.detectProviderRoutes({ get: () => ({ entries: () => { throw new Error('boom'); } }) }), {});
  // fiber 还没挂上（或 effectiveConfig 不含 providers）时退回 options.config。
  const fallback = { get: () => ({ entries: () => [{
    options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { zxh: { baseURL: 'http://127.0.0.1:41930/v1' } } } },
    fiber: { effectiveConfig: {} },
  }] }) };
  assert.deepEqual(Object.keys(mod.detectProviderRoutes(fallback)), ['zxh']);
});

test('index.js：宿主条目读不动时只跳过它，不拖垮整张认号表', async () => {
  const mod = await load('dist/index.js');
  // 宿主的条目是活对象：隔离代理、getter 抛错都可能发生。
  const hostile = {
    get options() { throw new Error('options getter exploded'); },
  };
  const throwingFiber = {
    options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' },
    get fiber() { return { get effectiveConfig() { throw new Error('effectiveConfig getter exploded'); } }; },
  };
  const good = {
    options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' },
    fiber: { effectiveConfig: { providers: { zxh: { baseURL: 'http://127.0.0.1:41930/v1' } } } },
  };
  const ctx = { get: (key) => (key === 'loader' ? { entries: () => [hostile, throwingFiber, good] } : undefined) };
  const scanned = mod.findProviderRoutes(ctx, {});
  assert.deepEqual(Object.keys(scanned.routes), ['zxh'], '坏条目被跳过，好条目照样认出来');
  assert.equal(scanned.routes.zxh.port, 41930);
  assert.ok(scanned.scan.rowErrors.length >= 1, '跳过的条目要留痕，便于排障');
  // 退化全树扫描那条路也不该被坏条目打断。
  const allTree = { get: () => ({ entries: () => [
    hostile,
    { options: { name: 'some-other-llm' }, fiber: { effectiveConfig: { providers: { other: { baseURL: 'http://127.0.0.1:41932/v1' } } } } },
  ] }) };
  const scannedAll = mod.findProviderRoutes(allTree, {});
  assert.equal(scannedAll.routes.other.port, 41932);
  assert.equal(scannedAll.scan.mode, 'scan-all');
});

test('index.js：profile 配置读不了/不成形也只当「没有兜底数据」', async () => {
  const mod = await load('dist/index.js');
  const dir = fs.mkdtempSync(path.join(tmpDir, 'patch-broken-'));
  const file = path.join(dir, 'cordis.patch.yml');
  // 不成形的片段（少了条目列表的 `- id:`）：解析要当没看见，而不是抛错。
  fs.writeFileSync(file, 'llm-pi-ai:\n  providers: [\n', 'utf8');
  const fallback = mod.scanPatchFileProviders({ DSH_PROFILE_DIR: dir });
  assert.deepEqual(fallback.routes, {}, '不成形的配置不产出认号表');
  assert.ok(fallback.notes.length >= 1, '要说清为什么没认出来');
  const scanned = mod.findProviderRoutes({ get: () => ({ entries: () => [] }) }, { DSH_PROFILE_DIR: dir });
  assert.deepEqual(scanned.routes, {});
  assert.equal(scanned.scan.patchFile, file, '但要说清读了哪个文件');
  // 有 llm-pi-ai 条目却没有 providers: 表 —— 同样只是「没有数据」。
  fs.writeFileSync(file, '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n', 'utf8');
  assert.deepEqual(mod.scanPatchFileProviders({ DSH_PROFILE_DIR: dir }).routes, {});
  // 目录根本不存在时同样不抛错。
  const nowhere = mod.scanPatchFileProviders({ DSH_PROFILE_DIR: path.join(dir, 'nope') });
  assert.deepEqual(nowhere.routes, {});
  assert.ok(nowhere.notes.length >= 1);
  // 没设 DSH_PROFILE_DIR 时也是「没有数据」，不是异常。
  const unset = mod.scanPatchFileProviders({});
  assert.deepEqual(unset.routes, {});
  assert.equal(unset.file, null);
});

test('index.js：loader 取不到时的兜底与诊断（id 前缀、宽松反射、全树扫描）', async () => {
  const mod = await load('dist/index.js');
  // 真实运行时条目的 id 会被 include 前缀化（plugin_manager 里就是 include:llm-pi-ai），
  // 包名写法也可能不同 —— 靠 id 里那段 llm-pi-ai 也要能认出来。
  const prefixed = {
    options: {
      id: 'include:llm-pi-ai',
      name: 'include:llm-pi-ai',
      config: { providers: { zxh: { baseURL: 'http://127.0.0.1:41930/v1' } } },
    },
    fiber: { effectiveConfig: { providers: { 'cxy-zxh': { baseURL: 'http://127.0.0.1:41931/v1' } } } },
  };
  // cordis 隔离作用域里严格取法会抛「without inject」，要能退到 reflect.get(name, false)。
  const strictThrows = {
    get: () => { throw new Error('cannot get property "loader" without inject'); },
    reflect: { get: (key, loose) => (loose === false ? { entries: () => [prefixed] } : undefined) },
  };
  const scanned = mod.scanProviderRoutes(strictThrows);
  assert.deepEqual(Object.keys(scanned.routes).sort(), ['cxy-zxh', 'zxh'], 'id 带前缀也能认出来');
  assert.equal(scanned.scan.loaderAccess, 'ok');
  assert.equal(scanned.scan.mode, 'pi-ai');
  assert.equal(scanned.scan.entries, 1);
  assert.ok(scanned.scan.loaderNotes.some((note) => note.includes('without inject')), '记下严格取法失败的原因');
  assert.deepEqual(scanned.scan.matched, [{ id: 'include:llm-pi-ai', name: 'include:llm-pi-ai', source: 'fiber.effectiveConfig' }]);

  // pi-ai 一个都筛不到时退回全树扫描：判据只剩回环 baseURL，公网上游照样排除。
  const alien = {
    options: { id: 'weird', name: 'weird-adapter' },
    fiber: { effectiveConfig: { providers: {
      zxh: { baseURL: 'http://127.0.0.1:41930/v1' },
      official: { baseURL: 'https://api.deepseek.com' },
    } } },
  };
  const scannedAlien = mod.scanProviderRoutes({ get: () => ({ entries: () => [alien] }) });
  assert.deepEqual(Object.keys(scannedAlien.routes), ['zxh'], '认不出 pi-ai 也要兜住本机网关');
  assert.equal(scannedAlien.scan.mode, 'scan-all');
  assert.equal(scannedAlien.scan.providersSeen.length, 1, '诊断里列出扫到的 providers 表');
  assert.deepEqual(scannedAlien.scan.providersSeen[0].baseURLs, ['http://127.0.0.1:41930/v1', 'https://api.deepseek.com']);
  assert.deepEqual(mod.scanProviderRoutes(undefined).routes, {}, '没有 ctx 时返回空表');
  assert.equal(mod.scanProviderRoutes(undefined).scan.loaderAccess, 'failed');
  const entriesThrow = { get: () => ({ entries: () => { throw new Error('boom'); } }) };
  const scannedThrow = mod.scanProviderRoutes(entriesThrow);
  assert.equal(scannedThrow.scan.loaderAccess, 'entries-failed');
  assert.deepEqual(scannedThrow.routes, {});
});

test('index.js：loader 空表时退到 profile 的 cordis.patch.yml（真实文件形状）', async () => {
  const mod = await load('dist/index.js');
  const profile = path.join(tmpDir, 'profile-patch');
  fs.mkdirSync(profile, { recursive: true });
  const patchFile = path.join(profile, 'cordis.patch.yml');
  fs.writeFileSync(patchFile, [
    'entries:',
    '  - id: llm-pi-ai',
    '    name: "@deepseek-ai/dsh-llm-pi-ai"',
    '    config:',
    '      providers:',
    '        zxh:',
    '          api: openai-completions',
    '          baseURL: http://127.0.0.1:41930/v1',
    '          models:',
    '            - id: deepseek-flash',
    '              name: deepseek-flash',
    '            - id: minimax-m4',
    '              name: minimax-m4',
    '          displayName: 阿乐智小航',
    '        cxy-zxh: { api: openai-completions, baseURL: "http://127.0.0.1:41931/v1" }',
    '        official:',
    '          baseURL: https://api.deepseek.com',
    '  - id: agent-default-model',
    '    name: "@deepseek-ai/dsh-agent-default-model"',
  ].join('\n'), 'utf8');

  const parsed = mod.parsePiAiProvidersYaml(fs.readFileSync(patchFile, 'utf8'));
  assert.deepEqual(Object.keys(parsed.routes).sort(), ['cxy-zxh', 'zxh'], '块式、流式都认，公网 baseURL 排除');
  assert.equal(parsed.routes.zxh.port, 41930);
  assert.equal(parsed.routes.zxh.displayName, '阿乐智小航');
  assert.equal(parsed.routes['cxy-zxh'].port, 41931);

  const scanned = mod.findProviderRoutes(undefined, { DSH_PROFILE_DIR: profile });
  assert.equal(scanned.scan.mode, 'patch-file', 'loader 空表时标记成 patch-file 兜底');
  assert.deepEqual(Object.keys(scanned.routes).sort(), ['cxy-zxh', 'zxh']);
  assert.equal(scanned.scan.patchFile, patchFile);
  assert.deepEqual(scanned.scan.routes, ['zxh -> 127.0.0.1:41930', 'cxy-zxh -> 127.0.0.1:41931']);
  assert.equal(mod.providerIdForAccount({ providerId: '', gatewayPort: 41931 }, scanned.routes), 'cxy-zxh', '兜底出来的表同样能认号');

  const empty = mod.findProviderRoutes(undefined, {});
  assert.deepEqual(empty.routes, {});
  assert.deepEqual(empty.scan.patchNotes, ['DSH_PROFILE_DIR 未设置']);
});

test('index.js：账号 → providerId 的判定（手填优先、端口兜底）', async () => {
  const mod = await load('dist/index.js');
  const routes = { zxh: { port: 41930 }, 'cxy-zxh': { port: 41931 } };
  assert.equal(mod.providerIdForAccount({ providerId: '', gatewayPort: 41931 }, routes), 'cxy-zxh');
  assert.equal(mod.providerIdForAccount({ providerId: ' zxh ', gatewayPort: 41931 }, routes), 'zxh', '手填优先于端口');
  assert.equal(mod.providerIdForAccount({ providerId: '', gatewayPort: 59999 }, routes), '', '对不上就是没绑定');
  assert.equal(mod.providerIdForAccount({ providerId: '', gatewayPort: null }, routes), '');
  assert.equal(mod.providerIdForAccount(null, routes), '');
});

test('store：providerId 能跟着账号落盘再读回来', () => {
  const file = path.join(tmpDir, 'accounts-provider.json');
  store.writePanelState(file, {
    accounts: [{ id: 'account_1', name: '我自己', apiKey: 'sk-abc12345', gatewayPort: 41930, providerId: ' zxh ', enabled: true }],
    models: [],
  });
  const back = store.readPanelState(file);
  assert.equal(back.accounts[0].providerId, 'zxh', '重启后手填的归属不能丢');
  // 脏数据也不炸：不是字符串就当没填。
  const dirty = path.join(tmpDir, 'accounts-provider-dirty.json');
  fs.writeFileSync(dirty, JSON.stringify({ accounts: [{ id: 'account_1', name: 'x', apiKey: 'k', providerId: 42 }] }));
  assert.equal(store.readPanelState(dirty).accounts[0].providerId, '');
});

test('index.js：quota 设置叠到网关配置上（上游网关 v1.9.2）', async () => {
  const mod = await load('dist/index.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zxh-quota-'));
  const dataDir = path.join(root, 'data');
  const effectiveDir = path.join(root, 'effective');
  fs.mkdirSync(dataDir, { recursive: true });
  // 先放一份「旧策略」的 config.json：设置页里显式填过的项必须压过它。
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    apiKey: 'sk-test-key',
    quota: { strategy: 'priority', autoPriorityByReset: false, overflowOnRpm: false, cacheMs: 30000, autoRefresh: false },
  }), 'utf8');

  const settings = {
    quotaEnabled: true,
    quotaStrategy: 'daily_first',
    quotaAutoPriorityByReset: true,
    quotaOverflowOnRpm: true,
    quotaCacheMs: 90000,
    quotaAutoRefresh: true,
  };
  const cfg = mod.buildEffectiveConfig(settings, dataDir, effectiveDir, () => {});
  assert.equal(cfg.quota.enabled, true);
  assert.equal(cfg.quota.strategy, 'daily_first', '设置页的 daily_first 应当覆盖 config.json 的 priority');
  assert.equal(cfg.quota.autoPriorityByReset, true);
  assert.equal(cfg.quota.overflowOnRpm, true);
  assert.equal(cfg.quota.cacheMs, 90000);
  assert.equal(cfg.quota.autoRefresh, true);

  // 落盘的 effective config 也带着 quota，排障时能直接对着文件看。
  const written = JSON.parse(fs.readFileSync(path.join(effectiveDir, 'config.json'), 'utf8'));
  assert.equal(written.quota.strategy, 'daily_first');
  assert.equal(written.quota.cacheMs, 90000);

  // 写错词不生效：不是 priority 一律回落 daily_first（与上游 normalize 一致）。
  const typo = mod.buildEffectiveConfig({ apiKey: 'sk-test-key', quotaStrategy: 'round_robin' }, dataDir, path.join(root, 'effective2'), () => {});
  assert.equal(typo.quota.strategy, 'daily_first');

  // 没填的字段不写进 overlay：config.json 里的值保持原样。
  const untouched = mod.buildEffectiveConfig({ apiKey: 'sk-test-key' }, dataDir, path.join(root, 'effective3'), () => {});
  assert.equal(untouched.quota.strategy, 'priority', '设置页留空时不覆盖 config.json');
  assert.equal(untouched.quota.cacheMs, 30000);
});
