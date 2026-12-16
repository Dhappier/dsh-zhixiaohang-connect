#!/usr/bin/env node
/**
 * 静态闸门：不用宿主、不连网关，只拿文件本身做体检。
 *
 * 起因很具体：有一次用 PowerShell 批量改版本号，把 package.json 里的中文写成了
 * 乱码、还吃掉一个引号 —— 文件变成非法 JSON，宿主解析这个包直接失败，于是
 * 服务端插件和左侧栏那一页一起消失。这类事故不该再发生第二次，所以：
 *
 *   1. 清单必须能 JSON.parse，且 main / exports / files / dsh.patch 指向的东西都在；
 *   2. 所有文本文件不得带 BOM、不得出现 GBK 乱码特征；
 *   3. 所有 JS 用 `node --check` 过一遍语法；
 *   4. 加了 --installed 时，逐文件比对「源码 ↔ profile/安装目录」的 sha256。
 *
 * 用法：
 *   node scripts/check.mjs               # 只体检源码
 *   node scripts/check.mjs --installed   # 顺便比对安装目录（同步后才该全绿）
 *   node scripts/check.mjs --to <目录>   # 指定安装目录
 *
 * 退出码：0 = 全绿；1 = 有必须处理的问题（warning 不算）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 只看这些后缀的编码问题；其余（exe、ico）二进制文件不参与。 */
const TEXT_EXT = /\.(json|js|mjs|cjs|md|yml|yaml|ps1|txt|gitattributes|gitignore)$/i;

/**
 * GBK 乱码特征字（写成 \u 转义：把 UTF-8 中文按 GBK 解码后就会出现这些字）。
 * 正常中文技术文档不会用它们，所以命中即视为「文件被写坏」。
 * 万一某份文档确实要用到其中某个生僻字，把文件相对路径写进
 * `scripts/mojibake-allow.txt`（一行一个，允许 # 注释），即可对那个文件放行；
 * BOM 检查不豁免。
 */
const MOJIBAKE = new RegExp([
  '\u951b', '\u9225', '\u93c5', '\u9366', '\u6d93', '\u7f03', '\u9359', '\u93b4',
  '\u95ab', '\u9470', '\u9428', '\u9a9e', '\u951f', '\u9520', '\u9286', '\u5a34',
  '\u701b', '\u9422', '\u95bf', '\u93c4', '\u93c3', '\u93cc', '\u7487', '\u9473',
  '\u9352', '\u6fb6', '\u9429', '\u95c3', '\u9410', '\u941c', '\u5534',
].join('|') + '|\ufffd');

const SKIP_DIRS = new Set(['node_modules', '.git', '.github']);

/** 结果收集处：各检查往里写，导出前统一清空。 */
const report = { passes: [], warnings: [], problems: [] };

const ok = (message) => { report.passes.push(message); console.log(`  ✔ ${message}`); };
const fail = (message) => { report.problems.push(message); console.log(`  ✖ ${message}`); };
const warn = (message) => { report.warnings.push(message); console.log(`  ! ${message}`); };
const head = (message) => console.log(`\n${message}`);

const resetReport = () => { report.passes = []; report.warnings = []; report.problems = []; };
const snapshot = (quiet) => {
  if (!quiet) console.log(`  ${report.passes.length} 项通过，${report.warnings.length} 条提醒，${report.problems.length} 个必须修的问题`);
  return { passes: report.passes.slice(), warnings: report.warnings.slice(), problems: report.problems.slice() };
};

/* ------------------------------------------------------------------ 工具 */

export function readManifest(root = ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(path.join(dir, entry.name), out);
    } else {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/** 清单 `files` 里写的是「发布内容」：目录要展开成具体文件，顺序稳定便于比对。 */
export function listShippedFiles(root = ROOT, manifest = readManifest(root)) {
  const names = new Set(['package.json']);
  for (const entry of manifest.files || []) {
    const clean = String(entry).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!clean) continue;
    const abs = path.join(root, clean);
    if (!fs.existsSync(abs)) { names.add(clean); continue; }
    if (fs.statSync(abs).isDirectory()) {
      for (const file of walkFiles(abs)) names.add(path.relative(root, file).split(path.sep).join('/'));
    } else {
      names.add(clean);
    }
  }
  return [...names].sort();
}

export function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 安装目录：优先 --to，其次 DSH_PROFILE_DIR，最后 DSH_HOME/profiles/<profile>。 */
export function resolveInstallDir(env = process.env, name = 'dsh-zhixiaohang-connect') {
  const toIndex = process.argv.indexOf('--to');
  if (toIndex >= 0 && process.argv[toIndex + 1]) return path.resolve(process.argv[toIndex + 1]);
  const profileDir = env.DSH_PROFILE_DIR
    || (env.DSH_HOME ? path.join(env.DSH_HOME, 'profiles', env.DSH_PROFILE || 'desktop') : '');
  if (!profileDir) return null;
  return path.join(profileDir, 'node_modules', name);
}

/* ------------------------------------------------------------------ 体检 */

/** 清单与文件系统的一致性。 */
function checkManifest(root) {
  const json = readManifest(root);
  for (const key of ['name', 'version', 'main', 'exports', 'files']) {
    if (json[key] === undefined) fail(`package.json 缺少字段 ${key}`);
  }
  if (typeof json.version !== 'string' || !/^\d+\.\d+\.\d+/.test(json.version)) {
    fail(`package.json 的 version 不是 x.y.z：${JSON.stringify(json.version)}`);
  } else {
    ok(`package.json 可解析，version=${json.version}`);
  }
  if (!json.dsh || !json.dsh.bundle || typeof json.dsh.bundle.patch !== 'string') {
    fail('package.json 缺少 dsh.bundle.patch（宿主靠它装载插件）');
  }
  if (!json.dsh || !json.dsh.client || !json.dsh.client.platform) {
    fail('package.json 缺少 dsh.client.platform（左侧栏那一页靠它加载）');
  }

  const targets = [];
  if (typeof json.main === 'string') targets.push(['main', json.main]);
  for (const [key, value] of Object.entries(json.exports || {})) {
    if (typeof value === 'string') targets.push([`exports["${key}"]`, value]);
  }
  if (json.dsh && json.dsh.bundle && typeof json.dsh.bundle.patch === 'string') {
    targets.push(['dsh.bundle.patch', json.dsh.bundle.patch]);
  }
  const missingTargets = [];
  for (const [label, target] of targets) {
    const abs = path.join(root, target.replace(/^\.\//, ''));
    if (!fs.existsSync(abs)) { missingTargets.push(label); fail(`${label} 指向的文件不存在：${target}`); }
  }
  if (targets.length > 0 && missingTargets.length === 0) {
    ok(`${targets.length} 个入口（main / exports / patch）都指向真实文件`);
  }
  for (const entry of json.files || []) {
    const abs = path.join(root, String(entry).replace(/^\.\//, ''));
    if (!fs.existsSync(abs)) fail(`files 里的 ${entry} 不存在`);
  }
}

/**
 * 放行清单：`scripts/mojibake-allow.txt` 里列出的文件不做乱码特征检查。
 * 这只是给「正当使用生僻字」留的后门，BOM 与 JSON 合法性照样查。
 */
function mojibakeAllowList(root) {
  const file = path.join(root, 'scripts', 'mojibake-allow.txt');
  if (!fs.existsSync(file)) return new Set();
  return new Set(
    fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => line.replace(/^\.\//, '').split(/[\\/]/).join('/')),
  );
}

/** 编码体检：BOM + GBK 乱码特征。 */
function checkEncoding(root, files) {
  const allowed = mojibakeAllowList(root);
  let checked = 0;
  let exempt = 0;
  for (const rel of files) {
    if (!TEXT_EXT.test(rel)) continue;
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    checked += 1;
    const buffer = fs.readFileSync(abs);
    if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
      fail(`${rel} 带 UTF-8 BOM（宿主与 git 都按无 BOM 处理，请去掉）`);
    }
    if (allowed.has(rel)) { exempt += 1; continue; }
    buffer.toString('utf8').split(/\r?\n/).forEach((line, index) => {
      if (MOJIBAKE.test(line)) {
        fail(`${rel}:${index + 1} 出现 GBK 乱码特征：${line.trim().slice(0, 60)}`);
      }
    });
  }
  ok(`${checked} 个文本文件：无 BOM${exempt > 0 ? `，其中 ${exempt} 个按放行清单跳过乱码检查` : ''}、乱码特征检查通过`);
}

/** 语法体检：spawn 一个 node 过一遍 --check（托管沙箱里跑不动就降级成 warning）。 */
function checkSyntax(root, files) {
  const scripts = files.filter((rel) => /\.(js|mjs|cjs)$/.test(rel) && fs.existsSync(path.join(root, rel)));
  let checked = 0;
  let skipped = 0;
  for (const rel of scripts) {
    const result = spawnSync(process.execPath, ['--check', path.join(root, rel)], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    if (result.error || result.status === null) { skipped += 1; continue; }
    if (result.status !== 0) {
      fail(`${rel} 语法不通过：${(result.stderr || '').split('\n').slice(0, 2).join(' ').trim()}`);
    } else {
      checked += 1;
    }
  }
  if (checked > 0) ok(`${checked} 个 JS 语法检查通过`);
  if (skipped > 0) warn(`${skipped} 个 JS 没能跑 --check（当前环境起不了子进程？）`);
}

/** 几个「宿主会真的去读」的文件，单独再确认一次内容。 */
function checkData(root) {
  const configPath = path.join(root, 'config.example.json');
  if (fs.existsSync(configPath)) {
    try {
      JSON.parse(fs.readFileSync(configPath, 'utf8'));
      ok('config.example.json 是合法 JSON');
    } catch (error) {
      fail(`config.example.json 不是合法 JSON：${error.message}`);
    }
  }
  const patch = path.join(root, 'cordis.patch.yml');
  if (fs.existsSync(patch)) {
    if (!/id:\s*dsh-zhixiaohang-connect/.test(fs.readFileSync(patch, 'utf8'))) {
      fail('cordis.patch.yml 里没有本插件的条目 id');
    } else {
      ok('cordis.patch.yml 里有本插件条目');
    }
  }
  const readme = path.join(root, 'README.md');
  const version = (() => { try { return readManifest(root).version; } catch { return null; } })();
  if (fs.existsSync(readme) && typeof version === 'string') {
    if (!fs.readFileSync(readme, 'utf8').includes(version)) {
      warn(`README.md 里没提到当前版本号 ${version}（文档可能忘了更新）`);
    } else {
      ok(`README.md 提到了当前版本号 ${version}`);
    }
  }
}

/** 源码 ↔ 安装目录逐文件比对。 */
function checkInstalled(root, files, dir) {
  if (!dir) { warn('没找到安装目录（设 DSH_PROFILE_DIR 或用 --to 指定），跳过比对'); return; }
  if (!fs.existsSync(dir)) { fail(`安装目录不存在：${dir}`); return; }
  const missing = [];
  const differs = [];
  for (const rel of files) {
    const src = path.join(root, rel);
    const dst = path.join(dir, rel);
    if (!fs.existsSync(dst)) { missing.push(rel); continue; }
    if (sha256(src) !== sha256(dst)) differs.push(rel);
  }
  if (missing.length > 0) fail(`安装目录缺少 ${missing.length} 个文件：${missing.slice(0, 6).join(', ')}`);
  if (differs.length > 0) fail(`安装目录里 ${differs.length} 个文件与源码不一致：${differs.slice(0, 6).join(', ')}`);
  if (missing.length === 0 && differs.length === 0) {
    ok(`${files.length} 个文件与安装目录逐字节一致（${dir}）`);
  }
  // 宿主会解析安装目录里的这份清单，所以它自己必须也是合法 JSON。
  try {
    JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    ok('安装目录的 package.json 是合法 JSON');
  } catch (error) {
    fail(`安装目录的 package.json 坏了：${error.message}`);
  }
  const extras = walkFiles(dir)
    .map((file) => path.relative(dir, file).split(path.sep).join('/'))
    .filter((rel) => /\.(js|mjs|cjs|json)$/.test(rel) && !files.includes(rel));
  if (extras.length > 0) {
    warn(`安装目录里有 ${extras.length} 个不属于本包的文件（旧版本残留？）：${extras.slice(0, 6).join(', ')}`);
  }
}

/** 供 sync.mjs 复用：只算问题，不打印。 */
export function staticChecks(root = ROOT) {
  const saved = { passes: report.passes, warnings: report.warnings, problems: report.problems };
  resetReport();
  try {
    const files = listShippedFiles(root);
    checkManifest(root);
    checkEncoding(root, files);
    checkSyntax(root, files);
    checkData(root);
    return snapshot(true);
  } finally {
    report.passes = saved.passes;
    report.warnings = saved.warnings;
    report.problems = saved.problems;
  }
}

/* ------------------------------------------------------------------ 入口 */

export function runChecks({ root = ROOT, installed = false, dir = null, quiet = false } = {}) {
  resetReport();
  if (quiet) {
    const files = listShippedFiles(root);
    checkManifest(root);
    checkEncoding(root, files);
    checkSyntax(root, files);
    checkData(root);
    return snapshot(true);
  }
  const files = listShippedFiles(root);
  head(`检查目录：${root}`);
  head('① 清单与入口');
  checkManifest(root);
  head('② 编码（BOM / 乱码）');
  checkEncoding(root, files);
  head('③ 语法');
  checkSyntax(root, files);
  head('④ 宿主会读的数据文件');
  checkData(root);
  if (installed) {
    head('⑤ 与安装目录比对');
    checkInstalled(root, files, dir || resolveInstallDir());
  }
  head('结果');
  return snapshot(false);
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  const installed = process.argv.includes('--installed') || process.argv.includes('--to');
  const result = runChecks({ installed });
  for (const message of result.warnings) console.log(`提醒：${message}`);
  if (result.problems.length > 0) {
    console.log('\n有必须修的问题，先别同步/别发版。');
    process.exit(1);
  }
  console.log('\n全绿。');
}
