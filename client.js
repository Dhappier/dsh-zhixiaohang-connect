/**
 * 智小航 Connect —— 客户端半：设置左边栏的「智小航」一页。
 *
 * 位置与豆包 / WorkBuddy 一致（`settings.section` + `settings.section.icon`），
 * 不再挤在「内置插件」的标签里。
 *
 * 数据来源两条路，自动择优：
 *   1) DSH 自己的同源路由 /plugins/dsh-zhixiaohang-connect/api/*（推荐，无 CORS）
 *   2) 插件自带回环面板 http://127.0.0.1:41939/api/*（同源路由不可用时兜底）
 *
 * 这一页既读也写：账号增删、改昵称、换 Key、改端口、启停、选模型，
 * 点「保存」才会下发（POST /api/config），宿主收到后落盘并就地重启对应网关。
 * API Key 只以掩码显示；输入框留空 = 沿用原来的 Key。
 */

window.__ModuleLoader__.load({
  id: 'dsh-zhixiaohang-connect',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    /** 同源路由前缀（宿主用 ctx.webServer 挂的）。 */
    const PLUGIN_ROUTE = '/plugins/dsh-zhixiaohang-connect';
    /** 面板端口候选：宿主侧冲突时会顺延，这里逐个试。 */
    const PANEL_PORTS = [41939, 41940, 41941, 41942, 41943, 41944];
    const REFRESH_MS = 10000;

    let lastBase = PLUGIN_ROUTE;
    let resolvedBase = null;

    function baseCandidates() {
      const list = [lastBase];
      for (const base of [PLUGIN_ROUTE, ...PANEL_PORTS.map((port) => `http://127.0.0.1:${port}`)]) {
        if (!list.includes(base)) list.push(base);
      }
      return list;
    }

    /**
     * 统一请求：先试上次成功的地址，再按顺序兜底。
     * 4xx/5xx 一律当成「就是这条路给的答案」，不再换地址重试 —— 否则同一次保存会被执行两遍。
     */
    async function api(path, options = {}) {
      const method = options.method || 'GET';
      let lastError = null;
      for (const base of baseCandidates()) {
        let response;
        try {
          response = await fetch(base + path, {
            cache: 'no-store',
            method,
            headers:
              options.body === undefined
                ? { accept: 'application/json' }
                : { accept: 'application/json', 'content-type': 'application/json' },
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
          });
        } catch (error) {
          lastError = error;
          continue;
        }
        if (response.status === 404 || response.status === 405) {
          // 这条路没有这个接口（同源路由没挂上 / 面板没起）：换下一条。
          lastError = new Error(`${base} 上没有这个接口（HTTP ${response.status}）`);
          continue;
        }
        const text = await response.text();
        let payload = null;
        try {
          payload = text ? JSON.parse(text) : null;
        } catch {
          payload = null;
        }
        if (!response.ok) {
          const detail = (payload && payload.error) || text.slice(0, 200) || `HTTP ${response.status}`;
          throw new Error(detail);
        }
        lastBase = base;
        resolvedBase = base;
        return payload;
      }
      throw lastError || new Error('找不到智小航面板服务（插件可能没启用，或面板端口不是 41939 起）');
    }

    /** 金额：保留两位，够大就缩成 k。 */
    function money(value) {
      if (value === null || value === undefined || Number.isNaN(value)) return '—';
      const abs = Math.abs(value);
      if (abs >= 1000) return `${(value / 1000).toFixed(1)}k`;
      return String(Math.round(value * 100) / 100);
    }

    function resetText(iso) {
      if (!iso) return '—';
      // 上游给的是 "2026-12-13 15:59:29.593+00"：空格换 T、"+00" 补成 "+00:00"，
      // 否则 Chromium 的 Date.parse 直接 NaN。
      const at = Date.parse(String(iso).replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
      if (!Number.isFinite(at)) return String(iso);
      const left = at - Date.now();
      if (left <= 0) return '即将重置';
      const hours = Math.floor(left / 3600000);
      const minutes = Math.floor((left % 3600000) / 60000);
      const when = new Date(at).toLocaleString('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      });
      return `${when}（${hours > 0 ? `${hours} 小时 ` : ''}${minutes} 分后）`;
    }

    const CSS = `
.zxh-root {
  display: flex; flex-direction: column; gap: 18px; width: 100%; box-sizing: border-box;
  color: var(--dsw-alias-label-primary, light-dark(#111215, #e6e6e6));
  font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
}
.zxh-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 14px; }
.zxh-title { font-size: 15px; font-weight: 600; margin: 0; color: inherit; }
.zxh-meta { font-size: 12px; color: var(--dsw-alias-label-tertiary, light-dark(#858a93, #999)); }
.zxh-spacer { flex: 1; }
.zxh-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.zxh-btn {
  background: light-dark(rgba(0, 0, 0, .04), rgba(255, 255, 255, .06));
  color: var(--dsw-alias-label-primary, light-dark(#111215, #e6e6e6));
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#dedfe3, #36373b));
  border-radius: 7px; padding: 4px 11px; font-size: 12px; cursor: pointer; line-height: 1.5;
}
.zxh-btn:hover { background: light-dark(rgba(0, 0, 0, .07), rgba(255, 255, 255, .11)); }
.zxh-btn:disabled { opacity: .45; cursor: default; }
.zxh-btn.primary {
  background: var(--dsw-alias-brand-primary, #5686fe);
  border-color: var(--dsw-alias-brand-primary, #5686fe);
  color: #fff;
}
.zxh-btn.primary:hover { filter: brightness(1.07); }
.zxh-btn.danger {
  color: var(--dsw-alias-state-error-primary, light-dark(#dc4545, #f07272));
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc4545) 40%, transparent);
  background: transparent;
}
.zxh-btn.danger:hover { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc4545) 10%, transparent); }
.zxh-btn.ghost { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary, light-dark(#646971, #b6b8be)); }
.zxh-btn.ghost:hover { background: light-dark(rgba(0, 0, 0, .05), rgba(255, 255, 255, .08)); color: inherit; }
.zxh-grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); }
.zxh-card {
  background: var(--dsw-alias-bg-layer-1, light-dark(#f6f7f8, #202126));
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#dedfe3, #36373b));
  border-radius: 12px; padding: 13px 14px 14px; display: flex; flex-direction: column; gap: 2px;
}
.zxh-card.off { opacity: .62; }
.zxh-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.zxh-dot {
  width: 7px; height: 7px; border-radius: 50%; display: inline-block; flex: none;
  background: var(--dsw-alias-state-error-primary, light-dark(#dc4545, #f07272));
}
.zxh-dot.on {
  background: var(--dsw-alias-state-success-primary, light-dark(#24a950, #3fb950));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary, #24a950) 22%, transparent);
}
.zxh-name {
  font-size: 14px; font-weight: 600; color: inherit; background: transparent;
  border: 1px solid transparent; border-radius: 6px; padding: 1px 4px; min-width: 60px; width: 8.5em;
}
.zxh-name:hover { border-color: var(--dsw-alias-border-l2, light-dark(#dedfe3, #36373b)); }
.zxh-name:focus {
  outline: none; border-color: var(--dsw-alias-brand-primary, #5686fe);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #5686fe) 8%, transparent);
}
.zxh-chip {
  font-size: 11px; color: var(--dsw-alias-label-tertiary, light-dark(#858a93, #999));
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#dedfe3, #36373b));
  border-radius: 999px; padding: 1px 8px; white-space: nowrap;
}
.zxh-port {
  width: 4.6em; font-size: 11.5px; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, light-dark(#646971, #b6b8be));
  background: transparent; border: 1px solid transparent; border-radius: 6px; padding: 1px 4px; text-align: center;
}
.zxh-port:hover { border-color: var(--dsw-alias-border-l2, light-dark(#dedfe3, #36373b)); }
.zxh-port:focus { outline: none; border-color: var(--dsw-alias-brand-primary, #5686fe); }
.zxh-status { margin-left: auto; font-size: 11.5px; color: var(--dsw-alias-label-tertiary, light-dark(#858a93, #999)); }
.zxh-label {
  font-size: 11.5px; letter-spacing: .3px; margin: 12px 0 4px;
  color: var(--dsw-alias-label-secondary, light-dark(#646971, #b6b8be));
}
.zxh-big { font-size: 20px; font-weight: 650; font-variant-numeric: tabular-nums; color: inherit; }
.zxh-big small {
  font-size: 12px; font-weight: 400; margin-left: 6px;
  color: var(--dsw-alias-label-tertiary, light-dark(#858a93, #999));
}
.zxh-bar {
  height: 6px; border-radius: 999px; overflow: hidden; margin-top: 6px;
  background: var(--dsw-alias-border-l1, light-dark(#ededf0, #2c2d31));
}
.zxh-bar > i { display: block; height: 100%; border-radius: 999px; }
.zxh-kv { display: grid; grid-template-columns: auto 1fr; gap: 3px 12px; font-size: 12.5px; margin: 9px 0 0; }
.zxh-kv dt { color: var(--dsw-alias-label-tertiary, light-dark(#858a93, #999)); }
.zxh-kv dd { margin: 0; font-variant-numeric: tabular-nums; color: inherit; }
.zxh-key { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.zxh-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, light-dark(#646971, #b6b8be));
}
.zxh-input {
  flex: 1; min-width: 140px; font-size: 12px; color: inherit;
  background: light-dark(rgba(0, 0, 0, .04), rgba(255, 255, 255, .06));
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#dedfe3, #36373b));
  border-radius: 7px; padding: 4px 8px;
}
.zxh-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary, #5686fe); }
.zxh-switch {
  display: inline-flex; align-items: center; gap: 5px; font-size: 12px; cursor: pointer;
  color: var(--dsw-alias-label-secondary, light-dark(#646971, #b6b8be));
}
.zxh-err {
  margin-top: 9px; font-size: 12px; border-radius: 8px; padding: 6px 9px; word-break: break-all;
  color: var(--dsw-alias-state-error-primary, light-dark(#dc4545, #f07272));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc4545) 9%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc4545) 30%, transparent);
}
.zxh-note {
  font-size: 11.5px; margin: 0; line-height: 1.65;
  color: var(--dsw-alias-label-tertiary, light-dark(#858a93, #999));
}
.zxh-note code { font-size: 11px; color: var(--dsw-alias-label-secondary, light-dark(#646971, #b6b8be)); }
.zxh-models { display: flex; flex-wrap: wrap; gap: 6px; }
.zxh-tag {
  font-size: 11.5px; border-radius: 999px; padding: 2px 9px; cursor: pointer;
  display: inline-flex; gap: 5px; align-items: center; background: transparent; color: inherit;
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#dedfe3, #36373b));
}
.zxh-tag:hover { border-color: var(--dsw-alias-label-tertiary, light-dark(#858a93, #999)); }
.zxh-tag.on {
  border-color: var(--dsw-alias-brand-primary, #5686fe);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #5686fe) 13%, transparent);
  color: light-dark(#2b5fd9, #86b4ff);
}
.zxh-toast {
  font-size: 12px; border-radius: 8px; padding: 6px 10px;
  color: var(--dsw-alias-state-success-primary, light-dark(#1d8f45, #3fb950));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #24a950) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #24a950) 28%, transparent);
}
.zxh-split { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }

/* 对话框下沿的额度条：只占一行，克制一点，别抢输入框的戏。 */
.zxh-dock {
  display: flex; align-items: center; gap: 9px; width: 100%; box-sizing: border-box;
  padding: 5px 10px 5px 9px; border-radius: 9px; font-size: 11.5px; line-height: 1.5;
  color: var(--dsw-alias-label-secondary, light-dark(#646971, #b6b8be));
  background: var(--dsw-alias-bg-layer-1, light-dark(#f6f7f8, #202126));
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#dedfe3, #36373b));
  font-variant-numeric: tabular-nums;
}
.zxh-dock-dot {
  width: 6px; height: 6px; border-radius: 50%; flex: none;
  background: var(--dsw-alias-state-error-primary, light-dark(#dc4545, #f07272));
}
.zxh-dock-dot.on { background: var(--dsw-alias-state-success-primary, light-dark(#24a950, #3fb950)); }
.zxh-dock-name {
  font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 160px;
  color: var(--dsw-alias-label-primary, light-dark(#111215, #e6e6e6));
}
.zxh-dock-track {
  position: relative; flex: 1 1 60px; min-width: 48px; height: 5px; border-radius: 999px; overflow: hidden;
  background: var(--dsw-alias-border-l1, light-dark(#ededf0, #2c2d31));
}
.zxh-dock-fill { display: block; height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary, #5686fe); }
.zxh-dock-fill.warn { background: var(--dsw-alias-state-warning-primary, light-dark(#d68a18, #e0a63a)); }
.zxh-dock-fill.full { background: var(--dsw-alias-state-error-primary, light-dark(#dc4545, #f07272)); }
.zxh-dock-num { white-space: nowrap; }
.zxh-dock-dim { color: var(--dsw-alias-label-tertiary, light-dark(#858a93, #999)); }
`;

    /* ------------------------------------------------------------ 小部件 */

    function Bar(ratio) {
      const clamped = Math.max(0, Math.min(1, ratio));
      const background =
        clamped >= 1
          ? 'linear-gradient(90deg, #f16a6a, #e05656)'
          : clamped >= 0.8
            ? 'linear-gradient(90deg, #f2b34b, #f1904f)'
            : 'linear-gradient(90deg, #4c9aff, #6ad0ff)';
      return h('div', { className: 'zxh-bar' }, h('i', { style: { width: `${clamped * 100}%`, background } }));
    }

    function kvRow(rows) {
      return h('dl', { className: 'zxh-kv' },
        rows.flatMap(([term, value]) => [
          h('dt', { key: `${term}-t` }, term),
          h('dd', { key: `${term}-d` }, value),
        ]));
    }

    function quotaBlock(status) {
      const quota = status && status.quota;
      if (!quota) {
        return [
          h('div', { key: 'l', className: 'zxh-label' }, '今日周期额度'),
          h('div', { key: 'v', className: 'zxh-big' }, '—'),
          status && (status.quotaError || status.healthError)
            ? h('div', { key: 'e', className: 'zxh-err' }, String(status.quotaError || status.healthError))
            : null,
        ];
      }
      const ratio = quota.budgetMax ? (quota.budgetSpent || 0) / quota.budgetMax : 0;
      return [
        h('div', { key: 'l', className: 'zxh-label' }, '今日周期额度'),
        h('div', { key: 'v', className: 'zxh-big' },
          money(quota.budgetSpent),
          h('small', null, `/ ${money(quota.budgetMax)} 已用`)),
        h('div', { key: 'b' }, Bar(ratio)),
        kvRow([
          ['周期剩余', `${money(quota.budgetRemaining)} ${quota.currency || ''}`.trim()],
          ['下次重置', resetText(quota.resetAt)],
          ['永久额度余额', `${money(quota.walletBalance)} / 赠 ${money(quota.walletGranted)}`],
          ['可用合计', `${money(quota.totalRemaining)} ${quota.currency || ''}`.trim()],
        ]),
      ];
    }

    function limitBlock(status) {
      const rpm = (status && status.rpm) || {};
      const limit = rpm.limit || 28;
      const admitted = rpm.admitted === null || rpm.admitted === undefined ? 0 : rpm.admitted;
      return [
        h('div', { key: 'l', className: 'zxh-label' }, '限速窗口'),
        h('div', { key: 'v', className: 'zxh-big' }, String(admitted), h('small', null, `/ ${limit} RPM`)),
        kvRow([
          ['排队中', rpm.waiting === null || rpm.waiting === undefined ? '—' : String(rpm.waiting)],
          ['累计请求', status && status.requests !== null && status.requests !== undefined ? String(status.requests) : '—'],
          ['429 重试', status && status.retries429 !== null && status.retries429 !== undefined ? String(status.retries429) : '—'],
        ]),
      ];
    }

    /* -------------------------------------------------------------- 主页面 */

    function toDraft(config) {
      return {
        accounts: (config.accounts || []).map((account) => ({
          id: account.id,
          name: account.name,
          gatewayPort: account.gatewayPort,
          providerId: account.providerId || '',
          // 只是「按端口自动认出来的」，不落盘：端口改了它自己会跟着变。
          detectedProviderId: account.detectedProviderId || '',
          savedProviderId: account.savedProviderId || '',
          enabled: account.enabled,
          keyMasked: account.keyMasked,
          keyPresent: account.keyPresent,
          running: account.running,
          port: account.port,
          keyInput: '',
          editingKey: false,
          isNew: false,
        })),
        models: (config.models || []).slice(),
        availableModels: (config.availableModels || []).slice(),
        availableError: config.availableError || null,
        providers: Array.isArray(config.providers) ? config.providers.slice() : [],
        basePort: Number.isFinite(config.basePort) ? config.basePort : 41930,
        modelInput: '',
        showAllModels: (config.availableModels || []).length <= 12,
      };
    }

    function SettingsPage() {
      const [status, setStatus] = useState(null);
      const [draft, setDraft] = useState(null);
      const [error, setError] = useState(null);
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(false);
      const [dirty, setDirty] = useState(false);
      const [loading, setLoading] = useState(true);
      const dirtyRef = useRef(false);
      const aliveRef = useRef(true);

      const loadStatus = useCallback(async () => {
        try {
          const data = await api('/api/status');
          if (!aliveRef.current) return;
          setStatus(data);
          setError(null);
        } catch (problem) {
          if (!aliveRef.current) return;
          setError(String((problem && problem.message) || problem));
        }
      }, []);

      const loadConfig = useCallback(async () => {
        try {
          const data = await api('/api/config');
          if (!aliveRef.current) return null;
          setDraft(toDraft(data));
          setDirty(false);
          dirtyRef.current = false;
          setError(data.ok === false ? data.error || '面板是只读的' : null);
          return data;
        } catch (problem) {
          if (!aliveRef.current) return null;
          setError(String((problem && problem.message) || problem));
          return null;
        } finally {
          if (aliveRef.current) setLoading(false);
        }
      }, []);

      useEffect(() => {
        aliveRef.current = true;
        void loadConfig();
        void loadStatus();
        const timer = setInterval(() => {
          if (aliveRef.current) void loadStatus();
        }, REFRESH_MS);
        return () => {
          aliveRef.current = false;
          clearInterval(timer);
        };
      }, [loadConfig, loadStatus]);

      const mutate = useCallback((updater) => {
        setDraft((previous) => (previous ? updater(previous) : previous));
        setDirty(true);
        dirtyRef.current = true;
        setNotice(null);
      }, []);

      const patchAccount = useCallback((index, patch) => {
        mutate((previous) => {
          const accounts = previous.accounts.slice();
          accounts[index] = { ...accounts[index], ...patch };
          return { ...previous, accounts };
        });
      }, [mutate]);

      const addAccount = useCallback(() => {
        mutate((previous) => {
          const used = new Set(previous.accounts.map((account) => account.gatewayPort));
          let port = previous.basePort + previous.accounts.length;
          while (used.has(port)) port += 1;
          return {
            ...previous,
            accounts: [
              ...previous.accounts,
              {
                id: '',
                name: `账号 ${previous.accounts.length + 1}`,
                gatewayPort: port,
                providerId: '',
                enabled: true,
                keyMasked: '',
                keyPresent: false,
                running: false,
                port: null,
                keyInput: '',
                editingKey: true,
                isNew: true,
              },
            ],
          };
        });
      }, [mutate]);

      const removeAccount = useCallback((index) => {
        setDraft((previous) => {
          if (!previous || previous.accounts.length <= 1) return previous;
          const account = previous.accounts[index];
          const label = account.name || `账号 ${index + 1}`;
          if (typeof window !== 'undefined' && typeof window.confirm === 'function'
            && !window.confirm(`删除「${label}」？它的 Key 与额度统计会一起消失（已保存的请求记录不受影响）。`)) {
            return previous;
          }
          setDirty(true);
          dirtyRef.current = true;
          return { ...previous, accounts: previous.accounts.filter((_, i) => i !== index) };
        });
      }, []);

      const save = useCallback(async () => {
        if (!draft) return;
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
          const payload = {
            accounts: draft.accounts.map((account) => ({
              ...(account.id ? { id: account.id } : {}),
              name: account.name,
              gatewayPort: Number(account.gatewayPort) || undefined,
              // 只保存用户手写的 providerId：自动识别出来的值不落盘，端口变了它自己会跟着变。
              providerId: account.providerId && account.providerId !== account.detectedProviderId
                ? account.providerId
                : (account.savedProviderId || (account.detectedProviderId ? '' : account.providerId) || ''),
              enabled: Boolean(account.enabled),
              apiKey: account.keyInput ? account.keyInput.trim() : '',
            })),
            models: draft.models,
          };
          const result = await api('/api/config', { method: 'POST', body: payload });
          await loadConfig();
          await loadStatus();
          const summary = (result && result.result && result.result.summary) || {};
          setNotice(
            `已保存并生效：${summary.accounts || '账号已更新'}${summary.models ? ` · ${summary.models}` : ''}` +
              '（对应网关切已按新配置重启；模型列表若没变，重开一次模型选择器即可）',
          );
        } catch (problem) {
          setError(String((problem && problem.message) || problem));
        } finally {
          setBusy(false);
        }
      }, [draft, loadConfig, loadStatus]);

      const resetAccounts = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
          await api('/api/config', { method: 'POST', body: { reset: 'accounts' } });
          await loadConfig();
          await loadStatus();
          setNotice('已恢复成插件设置页里配置的账号');
        } catch (problem) {
          setError(String((problem && problem.message) || problem));
        } finally {
          setBusy(false);
        }
      }, [loadConfig, loadStatus]);

      const resetModels = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
          await api('/api/config', { method: 'POST', body: { reset: 'models' } });
          await loadConfig();
          setNotice('已恢复成插件设置页里配置的模型白名单');
        } catch (problem) {
          setError(String((problem && problem.message) || problem));
        } finally {
          setBusy(false);
        }
      }, [loadConfig]);

      const statusById = useMemo(() => {
        const map = new Map();
        for (const account of (status && status.accounts) || []) {
          if (account.id) map.set(account.id, account);
        }
        return map;
      }, [status]);

      const head = h('div', { className: 'zxh-head' },
        h('h3', { className: 'zxh-title' }, '智小航 · 南航'),
        h('span', { className: 'zxh-meta' },
          status && status.plugin && status.plugin.baseUrl ? `上游 ${status.plugin.baseUrl}` : ''),
        h('span', { className: 'zxh-meta' },
          status ? `隧道 ${status.tunnel || '未启用'}` : ''),
        h('span', { className: 'zxh-spacer' }),
        h('span', { className: 'zxh-meta' },
          status ? `更新于 ${new Date(status.updatedAt).toLocaleTimeString('zh-CN')}` : ''),
        h('button', {
          type: 'button',
          className: 'zxh-btn',
          onClick: () => { void loadStatus(); void loadConfig(); },
        }, '刷新'));

      if (loading) {
        return h('div', { className: 'zxh-root' }, head, h('p', { className: 'zxh-note' }, '正在读取账号与额度…'));
      }

      if (!draft) {
        return h('div', { className: 'zxh-root' }, head,
          h('div', { className: 'zxh-err' }, `读不到配置：${error || '智小航面板没有响应'}`),
          h('p', { className: 'zxh-note' },
            '确认「智小航 Connect」已启用且已重启；面板默认监听 http://127.0.0.1:41939/ ，' +
            'DSH 的同源路由是 ',
            h('code', null, `${PLUGIN_ROUTE}/api/config`),
            '。'));
      }

      const cards = draft.accounts.map((account, index) => {
        const live = statusById.get(account.id) || null;
        const online = live ? Boolean(live.online) : false;
        return h('section', {
          key: account.id || `new-${index}`,
          className: `zxh-card${account.enabled ? '' : ' off'}`,
        },
          h('div', { className: 'zxh-row' },
            h('span', { className: `zxh-dot${online ? ' on' : ''}` }),
            h('input', {
              className: 'zxh-name',
              value: account.name,
              title: '点一下改昵称',
              onChange: (event) => patchAccount(index, { name: event.target.value }),
              maxLength: 40,
            }),
            h('input', {
              className: 'zxh-port',
              value: String(account.gatewayPort),
              title: '本地网关端口（1024–65535，冲突时自动顺延）',
              onChange: (event) => patchAccount(index, { gatewayPort: event.target.value.replace(/[^\d]/g, '') }),
            }),
            h('span', { className: 'zxh-chip' }, live && live.port ? `运行中 :${live.port}` : account.running ? '启动中' : '未运行'),
            h('span', { className: 'zxh-status' }, account.enabled ? (online ? '网关在线' : '网关离线') : '已停用')),

          h('div', { className: 'zxh-row', style: { marginTop: 8 } },
            h('span', { className: 'zxh-label', style: { margin: 0, flex: 'none' } }, '提供商 id'),
            h('input', {
              className: 'zxh-input zxh-provider',
              value: account.providerId || '',
              // 端口能认出来就不用填：认不出来才需要手写。
              title: account.detectedProviderId
                ? `「设置 → 模型」里指向 127.0.0.1:${account.gatewayPort} 的那条提供商，已自动认成 ${account.detectedProviderId}（留空即可）`
                : '「设置 → 模型」里这个号对应的提供商 id（如 zxh / cxy-zxh）。填对了才会在对话框上方显示它的额度。',
              placeholder: account.detectedProviderId || '如 zxh',
              list: 'zxh-providers',
              onChange: (event) => patchAccount(index, {
                providerId: event.target.value.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 40),
              }),
              style: { maxWidth: 200 },
            }),
            h('span', { className: 'zxh-meta' },
              account.providerId && account.providerId !== account.detectedProviderId
                ? '对话里用这个提供商时，额度条显示这个号'
                : account.detectedProviderId
                  ? `自动识别：${account.detectedProviderId}`
                  : '留空 = 对话里不显示额度条')),

          h('div', { className: 'zxh-label' }, 'API Key'),
          account.editingKey || !account.keyPresent
            ? h('div', { className: 'zxh-key' },
                h('input', {
                  className: 'zxh-input',
                  type: 'password',
                  autoComplete: 'off',
                  placeholder: account.keyPresent ? `留空沿用 ${account.keyMasked}` : '粘贴这个号的 API Key',
                  value: account.keyInput,
                  onChange: (event) => patchAccount(index, { keyInput: event.target.value }),
                }),
                account.keyPresent
                  ? h('button', {
                      type: 'button',
                      className: 'zxh-btn ghost',
                      onClick: () => patchAccount(index, { editingKey: false, keyInput: '' }),
                    }, '取消')
                  : null)
            : h('div', { className: 'zxh-key' },
                h('span', { className: 'zxh-mono' }, account.keyMasked || '（未设置）'),
                h('button', {
                  type: 'button',
                  className: 'zxh-btn',
                  onClick: () => patchAccount(index, { editingKey: true }),
                }, '更换')),

          h('div', { className: 'zxh-row', style: { marginTop: 10 } },
            h('label', { className: 'zxh-switch' },
              h('input', {
                type: 'checkbox',
                checked: Boolean(account.enabled),
                onChange: (event) => patchAccount(index, { enabled: event.target.checked }),
              }),
              '启用'),
            h('span', { className: 'zxh-spacer' }),
            h('button', {
              type: 'button',
              className: 'zxh-btn danger',
              disabled: draft.accounts.length <= 1,
              title: draft.accounts.length <= 1 ? '至少保留一个账号' : '删除这个账号',
              onClick: () => removeAccount(index),
            }, '删除')),

          quotaBlock(live),
          limitBlock(live),

          live && live.lastError ? h('div', { className: 'zxh-err' }, String(live.lastError)) : null);
      });

      const available = draft.availableModels.slice();
      const known = new Set(draft.models);
      const modelTags = h('div', { className: 'zxh-models' },
        available.length === 0
          ? h('span', { className: 'zxh-note' },
              draft.availableError ? `拿不到上游模型列表：${draft.availableError}` : '正在读取上游模型列表…')
          : available.map((id) => h('button', {
              key: id,
              type: 'button',
              className: `zxh-tag${known.has(id) ? ' on' : ''}`,
              onClick: () => mutate((previous) => ({
                ...previous,
                models: known.has(id)
                  ? previous.models.filter((value) => value !== id)
                  : [...previous.models, id],
              })),
            }, id)),
        draft.models.filter((id) => !available.includes(id)).map((id) => h('button', {
          key: `custom-${id}`,
          type: 'button',
          className: 'zxh-tag on',
          title: '这个 id 不在上游列表里（手填的）',
          onClick: () => mutate((previous) => ({ ...previous, models: previous.models.filter((value) => value !== id) })),
        }, id)));

      const modelEditor = h('div', { className: 'zxh-card' },
        h('div', { className: 'zxh-split' },
          h('div', null,
            h('div', { className: 'zxh-label', style: { margin: '0 0 4px' } }, '模型白名单'),
            h('div', { className: 'zxh-note' },
              draft.models.length === 0
                ? '没选任何模型 = 上游报什么就显示什么（当前全部透出）。'
                : `只暴露这 ${draft.models.length} 个模型，顺序即显示顺序。`)),
          h('div', { className: 'zxh-row' },
            h('button', { type: 'button', className: 'zxh-btn', onClick: () => { void resetModels(); }, disabled: busy },
              '恢复设置页配置'))),
        h('div', { style: { marginTop: 10 } }, modelTags),
        h('div', { className: 'zxh-row', style: { marginTop: 10 } },
          h('input', {
            className: 'zxh-input',
            placeholder: '手填模型 id（如 deepseek-flash），回车加入',
            value: draft.modelInput,
            onChange: (event) => mutate((previous) => ({ ...previous, modelInput: event.target.value })),
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              const id = draft.modelInput.trim();
              if (!id) return;
              mutate((previous) => ({
                ...previous,
                models: previous.models.includes(id) ? previous.models : [...previous.models, id],
                availableModels: previous.availableModels.includes(id)
                  ? previous.availableModels
                  : [...previous.availableModels, id],
                modelInput: '',
              }));
            },
          }),
          h('button', {
            type: 'button',
            className: 'zxh-btn',
            disabled: draft.availableModels.length > 0 && !draft.showAllModels,
            onClick: () => mutate((previous) => ({ ...previous, showAllModels: true })),
          }, draft.models.length > 0 ? `已选 ${draft.models.length}` : '未限制')),
        draft.models.length > 0
          ? h('div', { className: 'zxh-row', style: { marginTop: 10 } },
              h('button', {
                type: 'button',
                className: 'zxh-btn ghost',
                onClick: () => mutate((previous) => ({ ...previous, models: [] })),
              }, '清空（透出上游全部）'))
          : null);

      return h('div', { className: 'zxh-root' },
        head,
        h('div', { className: 'zxh-toolbar' },
          h('button', {
            type: 'button',
            className: 'zxh-btn primary',
            disabled: busy || !dirty,
            onClick: () => { void save(); },
          }, busy ? '保存中…' : dirty ? '保存改动' : '已保存'),
          h('button', { type: 'button', className: 'zxh-btn', onClick: addAccount, disabled: busy }, '+ 添加账号'),
          h('button', { type: 'button', className: 'zxh-btn', onClick: () => { void resetAccounts(); }, disabled: busy },
            '恢复设置页账号'),
          h('span', { className: 'zxh-spacer' }),
          dirty ? h('span', { className: 'zxh-meta' }, '有未保存的改动') : null),
        error ? h('div', { className: 'zxh-err' }, error) : null,
        notice ? h('div', { className: 'zxh-toast' }, notice) : null,
        h('datalist', { id: 'zxh-providers' },
          (draft.providers || []).map((provider) => h('option', {
            key: provider.id,
            value: provider.id,
            label: provider.port ? `:${provider.port}${provider.displayName && provider.displayName !== provider.id ? ` · ${provider.displayName}` : ''}` : '',
          }))),
        h('div', { className: 'zxh-grid' }, cards),
        modelEditor,
        h('p', { className: 'zxh-note' },
          '多账号原理：每个号一个独立的本地网关（各自一个 28 RPM 排队窗口 + 一把 Key），' +
          '请求在网关里排队，不会因为超速被上游 429。' +
          '「限速窗口」显示的是本分钟内已放行的请求数 / 上限，排队中多于 0 说明正在等窗口。'));
    }

    /* ------------------------------------------- 对话框下沿的额度条（composer dock） */

    /**
     * 「宿主没给 modelDirectories」这件事只提醒一次。
     *
     * 单个会话取不到是正常的（子 agent 没有模型选择器），但**整个宿主都没有这个服务**
     * 意味着宿主换了内部接口 —— 那时额度条会一直隐藏，必须留下一条可查的痕迹，
     * 否则又变成「为什么额度条没了」的无头案。
     */
    let warnedAboutModelDirectories = false;

    /**
     * 当前会话选中的是哪个 provider。
     *
     * 走宿主的 `ctx.modelDirectories.directoryFor(sessionId)`：它就是这个下拉框背后的
     * 状态源；目录本身是个 store（`directory.store`），`subscribe` 之后用户一换模型
     * 立刻回调。拿不到这个服务（子 agents 那种没有模型选择器的会话）就返回 null。
     */
    function selectionStoreOf(ctx, sessionId) {
      if (!ctx || !sessionId) return null;
      let service = null;
      try {
        service = typeof ctx.get === 'function' ? ctx.get('modelDirectories') : null;
      } catch {
        service = null;
      }
      if (!service && ctx.modelDirectories) service = ctx.modelDirectories;
      if (!service || typeof service.directoryFor !== 'function') {
        if (!warnedAboutModelDirectories) {
          warnedAboutModelDirectories = true;
          try {
            console.warn('[智小航] 宿主没有 modelDirectories 服务：额度条无法判断当前 provider，先隐藏（可能是 DSH 内部接口变了）');
          } catch {
            /* 控制台不可用就算了 */
          }
        }
        return null;
      }
      let directory = null;
      try {
        directory = service.directoryFor(sessionId);
      } catch {
        return null; // 子 agent 会话没有模型选择器：正常情况，不显示额度条。
      }
      const store = directory && (directory.store || directory);
      if (!store || typeof store.getSnapshot !== 'function' || typeof store.subscribe !== 'function') return null;
      // 目录是懒加载的：先踢一脚，否则用户没打开过模型下拉时 current 还是 null。
      if (directory && typeof directory.load === 'function') {
        Promise.resolve().then(() => directory.load()).catch(() => {});
      }
      return store;
    }

    function useSelectionProvider(ctx, sessionId) {
      const [selection, setSelection] = useState(null);
      useEffect(() => {
        const store = selectionStoreOf(ctx, sessionId);
        if (!store) {
          setSelection(null);
          return undefined;
        }
        const read = () => {
          try {
            setSelection(store.getSnapshot() || null);
          } catch {
            setSelection(null);
          }
        };
        read();
        let dispose = null;
        try {
          dispose = store.subscribe(read);
        } catch {
          dispose = null;
        }
        return () => {
          try {
            if (typeof dispose === 'function') dispose();
          } catch {
            /* 订阅器已经没了 */
          }
        };
      }, [ctx, sessionId]);
      return selection;
    }

    /**
     * 按 provider id 找账号。
     *
     * 两条路，先精确后兜底：
     *   1. 账号上写了 providerId（手填的）且大小写一致 → 用它；
     *   2. 没写就看「设置 → 模型」里这条 provider 的 baseURL 端口（`providers[id].port`），
     *      哪个账号的 gatewayPort 等于它，就是哪个号 —— 这样两个号各占 41930 / 41931 时，
     *      不用手填也能对上；直连上游的第三方 provider 不是回环端口，这里一个都匹配不到。
     */
    function pickAccountForProvider(list, provider, providers) {
      const wanted = String(provider || '').trim().toLowerCase();
      if (!wanted) return null;
      const items = Array.isArray(list) ? list : [];
      for (const item of items) {
        const owner = String((item && item.providerId) || '').trim().toLowerCase();
        if (owner && owner === wanted) return item;
      }
      const route = providers && typeof providers === 'object' ? providers[wanted] : null;
      const port = route && Number.isFinite(Number(route.port)) ? Number(route.port) : null;
      if (!port) return null;
      for (const item of items) {
        if (Number(item && item.gatewayPort) === port) return item;
      }
      return null;
    }

    /** 按 provider id 找账号；端口变了、号换成室友的号，这里都会跟着变。 */
    function useAccountForProvider(provider) {
      const [state, setState] = useState({ account: null, loaded: false, error: null });
      useEffect(() => {
        if (!provider) {
          setState({ account: null, loaded: false, error: null });
          return undefined;
        }
        let alive = true;
        const tick = async () => {
          try {
            const data = await api('/api/status');
            if (!alive) return;
            const account = pickAccountForProvider(data && data.accounts, provider, data && data.providers);
            setState({ account, loaded: true, error: null });
          } catch (problem) {
            if (!alive) return;
            setState({ account: null, loaded: true, error: String((problem && problem.message) || problem) });
          }
        };
        void tick();
        const timer = setInterval(() => {
          if (alive) void tick();
        }, REFRESH_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [provider]);
      return state;
    }

    /** 重置时刻 → 「23:59」这种时分；跨天的补上「明天」。 */
    function resetLabel(value) {
      if (!value) return null;
      const at = new Date(value);
      if (Number.isNaN(at.getTime())) return null;
      const time = at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      const today = new Date();
      const sameDay = at.getFullYear() === today.getFullYear()
        && at.getMonth() === today.getMonth()
        && at.getDate() === today.getDate();
      return sameDay ? time : `明天 ${time}`;
    }

    /**
     * 额度条本体。
     *
     * 只在「当前模型的 provider == 某个账号的 providerId」时渲染；其余模型一律返回 null，
     * 这样接第三方模型 / Codex / 豆包的时候绝不会串成南航的额度。
     */
    function makeQuotaDock(ctx) {
      return function QuotaDock(props) {
        const sessionId = (props && (props.sessionId || (props.session && props.session.id))) || null;
        const selection = useSelectionProvider(ctx, sessionId);
        const provider = selection && selection.current ? selection.current.provider : null;
        const model = selection && selection.current ? selection.current.model : null;
        const { account, loaded, error } = useAccountForProvider(provider);

        if (!provider || (!loaded && !error)) return null;
        if (!account) {
          // provider 没绑定任何账号：不是南航的模型，什么都不显示。
          return null;
        }

        const quota = account.quota || null;
        const max = quota && Number.isFinite(quota.budgetMax) ? quota.budgetMax : null;
        const spent = quota && Number.isFinite(quota.budgetSpent) ? quota.budgetSpent : null;
        const remaining = quota && Number.isFinite(quota.totalRemaining) ? quota.totalRemaining : null;
        const ratio = max && max > 0 && spent !== null ? Math.min(1, Math.max(0, spent / max)) : null;
        const tone = ratio === null ? '' : ratio >= 1 ? ' full' : ratio >= 0.8 ? ' warn' : '';
        const rpm = account.rpm || null;
        const reset = quota ? resetLabel(quota.resetAt) : null;

        const details = [
          `账号：${account.name}${account.id ? `（#${account.id}）` : ''}`,
          `提供商：${provider}`,
          model ? `当前模型：${model}` : null,
          max !== null && spent !== null ? `周期额度：${money(spent)} / ${money(max)} ${quota.currency || 'CNY'}` : null,
          quota && Number.isFinite(quota.walletBalance) ? `永久额度余额：${money(quota.walletBalance)}` : null,
          remaining !== null ? `可用合计：${money(remaining)}` : null,
          rpm && rpm.limit ? `限速窗口：${rpm.admitted ?? '—'} / ${rpm.limit} RPM${rpm.waiting ? `，排队 ${rpm.waiting}` : ''}` : null,
          reset ? `下次重置：${reset}` : null,
          account.quotaError ? `额度查询失败：${account.quotaError}` : null,
        ].filter(Boolean).join('\n');

        return h('div', {
          className: 'zxh-dock',
          title: details,
          role: 'status',
          'aria-label': `智小航额度：${account.name}`,
        },
          h('span', { className: 'zxh-dock-dot' + (account.online ? ' on' : '') }),
          h('span', { className: 'zxh-dock-name' }, account.name || '智小航'),
          h('span', { className: 'zxh-dock-track' },
            h('i', { className: `zxh-dock-fill${tone}`, style: { width: `${ratio === null ? 0 : Math.round(ratio * 100)}%` } })),
          h('span', { className: 'zxh-dock-num' },
            quota && spent !== null && max !== null
              ? `${money(spent)} / ${money(max)}`
              : account.quotaError
                ? '额度读取失败'
                : '额度 —'),
          remaining !== null ? h('span', { className: 'zxh-dock-num zxh-dock-dim' }, `剩 ${money(remaining)}`) : null,
          rpm && rpm.limit
            ? h('span', { className: 'zxh-dock-num zxh-dock-dim' }, `${rpm.admitted ?? '—'}/${rpm.limit} RPM`)
            : null,
          reset ? h('span', { className: 'zxh-dock-num zxh-dock-dim' }, `${reset} 重置`) : null);
      };
    }

    function SettingsIcon(props) {
      const size = (props && props.size) || 18;
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M21.5 12.2 3.4 19.5a.4.4 0 0 1-.5-.5l3.2-6.8L21.5 12.2Z' }),
        h('path', { d: 'm6.1 12.2-3.2-6.8a.4.4 0 0 1 .5-.5l18.1 7.3' }),
        h('path', { d: 'M6.1 12.2 9 18.4' }));
    }

    return {
      inject: ['slots'],
      // 测试缝：面板逻辑要在没有 React 的环境里验证，只给 test/ 用，别处别依赖。
      __test: { pickAccountForProvider, resetLabel, money, selectionStoreOf },
      apply(ctx) {
        // 样式只注入一次；插件卸载时随之移除，不会在设置页留下孤儿样式。
        ctx.effect(() => {
          const id = 'dsh-zhixiaohang-styles';
          let tag = document.getElementById(id);
          const created = !tag;
          if (!tag) {
            tag = document.createElement('style');
            tag.id = id;
            document.head.appendChild(tag);
          }
          tag.textContent = CSS;
          return () => {
            if (created) tag.remove();
          };
        }, 'zhixiaohang: settings stylesheet');

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'zhixiaohang',
          order: 38,
          label: () => '智小航',
        }, SettingsPage));

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'zhixiaohang',
        }, SettingsIcon));

        // 对话框下沿：只有当前模型落在某个南航账号上的时候才出现（其余模型 return null）。
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'zhixiaohang-quota',
          order: 120,
          // 显式声明要 sessionId：额度条靠它找当前会话选中的模型（props 里本来也会给，写清楚更稳）。
          // 拿不到 sessionId 时返回空对象，绝不覆盖宿主给的 standardProps。
          inject: (sessionId) => (typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
        }, makeQuotaDock(ctx)));
      },
    };
  },
});
