/**
 * 智小航 Connect —— 面板可编辑状态的持久化（accounts.json）。
 *
 * 为什么要有这一层：设置页的插件 config 是「宿主管的」（写在 cordis.patch.yml，
 * 改它要走宿主的配置表单），而账号增删、改名、换 Key、选模型是高频操作，
 * 所以面板维护自己的一个小文件，插件启动时读它；没有它才回退到 config.accounts。
 *
 * 文件形状（版本化，便于以后迁移）：
 *
 *   {
 *     "version": 1,
 *     "updatedAt": "2026-12-13T10:00:00.000Z",
 *     "accounts": [{ "id", "name", "apiKey", "gatewayPort", "providerId", "enabled" }],
 *     "models": ["deepseek-flash", "..."]        // 缺省 = 未设置（透出上游全部）
 *   }
 *
 * 写入用「临时文件 + rename」：中途断电也不会留下半个 JSON 把插件卡死在启动阶段。
 * 权限收紧到 0600（文件里有 API Key）；Windows 上 chmod 基本是空操作，不阻塞。
 */

import fs from 'node:fs';
import path from 'node:path';

export const STORE_VERSION = 1;
export const STORE_FILENAME = 'accounts.json';

/** 最多几个账号：再多也只是排队等 28 RPM，没意义还费端口。 */
export const MAX_ACCOUNTS = 8;
/** 名字长度上限，纯粹防手滑粘一大段。 */
export const MAX_NAME_LENGTH = 40;
/** 模型白名单上限。 */
export const MAX_MODELS = 50;

/** 账号列表的规范形状；脏数据在这里被就地修正，不抛错。 */
export function normalizeAccount(entry, index, fallback) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const name = typeof source.name === 'string' ? source.name.trim().slice(0, MAX_NAME_LENGTH) : '';
  // 面板会把端口当字符串回传（input 的值），JSON 里也可能是 "41930"，两种都收。
  const portValue =
    typeof source.gatewayPort === 'number' ? source.gatewayPort : Number.parseInt(String(source.gatewayPort ?? ''), 10);
  return {
    id: typeof source.id === 'string' && source.id.trim() ? source.id.trim() : `account_${index + 1}`,
    name: name || `账号 ${index + 1}`,
    apiKey: typeof source.apiKey === 'string' ? source.apiKey.trim() : '',
    gatewayPort:
      Number.isFinite(portValue) && portValue >= 1024 && portValue <= 65535 ? Math.round(portValue) : fallback,
    // providerId 只记「手填的」：它决定额度条显示哪个号的余额，丢了就会重启后消失。
    providerId: typeof source.providerId === 'string' ? source.providerId.trim().slice(0, 60) : '',
    enabled: source.enabled !== false,
  };
}

/**
 * 读状态文件。
 * @returns {{accounts: object[]|null, models: string[]|null, updatedAt: string|null}|null}
 *   `null` 表示「没有可用的存储」——调用方应回退到插件 config。
 */
export function readPanelState(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const accounts = Array.isArray(parsed.accounts)
    ? parsed.accounts.slice(0, MAX_ACCOUNTS).map((entry, index) => normalizeAccount(entry, index, 41930 + index))
    : null;
  const models = Array.isArray(parsed.models) ? sanitizeModels(parsed.models) : null;
  if (!accounts && !models) return null;
  return { accounts, models, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null };
}

/** 模型 id 清洗：去空白、去重、限长、限量，保持用户给的顺序。 */
export function sanitizeModels(list) {
  const seen = new Set();
  const out = [];
  for (const value of Array.isArray(list) ? list : []) {
    if (typeof value !== 'string') continue;
    const id = value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id.slice(0, 120));
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

/** 原子写：同目录临时文件写完再 rename。 */
export function writePanelState(file, state, log = () => {}) {
  const payload = {
    version: STORE_VERSION,
    updatedAt: new Date().toISOString(),
    accounts: state.accounts,
    ...(Array.isArray(state.models) ? { models: state.models } : {}),
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  log(`已写入 ${file}`);
  return payload;
}
