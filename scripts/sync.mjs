#!/usr/bin/env node
/**
 * 一键同步：源码 → DSH profile 的 node_modules。
 *
 * 运行中的宿主只认安装目录里那份副本，所以「改完源码」和「宿主真跑起来」之间
 * 隔着这一步；以前这一步是我手敲 robocopy，容易漏文件、也容易把坏文件复制过去。
 * 现在它先跑静态闸门（`scripts/check.mjs` 的同一套判据），全绿才动手，复制完再
 * 逐文件 sha256 复核，并确认落地的 package.json 仍是合法 JSON。
 *
 * 用法：
 *   node scripts/sync.mjs                       # 同步到 DSH_PROFILE_DIR（或 DSH_HOME/profiles/<profile>）
 *   node scripts/sync.mjs --to <目录>           # 同步到指定目录（调试/发版用）
 *   node scripts/sync.mjs --dry-run             # 只说要改哪些文件，不落盘
 *   node scripts/sync.mjs --force               # 静态闸门有问题也照抄（不推荐）
 *
 * 同步完记得让 DSH 重新加载插件（重启应用最稳），然后：
 *   node scripts/check.mjs --installed
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks, listShippedFiles, sha256, resolveInstallDir } from './check.mjs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(HERE, '..');

const dir = resolveInstallDir();
if (!dir) {
  console.error('找不到安装目录：请设置 DSH_PROFILE_DIR（或用 --to <目录> 指定）。');
  process.exit(1);
}

console.log(`源码：${root}`);
console.log(`安装：${dir}${dryRun ? '（dry-run，不落盘）' : ''}`);

/* ---------------------------------------------------------------- 闸门 */

const gate = runChecks({ root, installed: false, quiet: true });
for (const message of gate.warnings) console.log(`提醒：${message}`);
if (gate.problems.length > 0) {
  for (const message of gate.problems) console.error(`问题：${message}`);
  if (!force) {
    console.error(`\n静态闸门有 ${gate.problems.length} 个问题，拒绝同步（确定要抄就用 --force）。`);
    process.exit(1);
  }
  console.error('\n--force：带着上述问题继续抄。');
} else {
  console.log(`静态闸门全绿（${gate.passes.length} 项）。`);
}

/* ---------------------------------------------------------------- 同步 */

const files = listShippedFiles(root);
const actions = [];
for (const rel of files) {
  const src = path.join(root, rel);
  if (!fs.existsSync(src)) { actions.push(['missing', rel]); continue; }
  const dst = path.join(dir, rel);
  if (!fs.existsSync(dst)) { actions.push(['new', rel]); continue; }
  actions.push([sha256(src) === sha256(dst) ? 'same' : 'update', rel]);
}

const changed = actions.filter(([kind]) => kind !== 'same');
const missing = actions.filter(([kind]) => kind === 'missing');
for (const [kind, rel] of changed.slice(0, 40)) console.log(`  ${kind === 'new' ? '+' : '~'} ${rel}`);
if (changed.length > 40) console.log(`  … 其余 ${changed.length - 40} 个`);
console.log(`共 ${files.length} 个文件：新增 ${actions.filter(([k]) => k === 'new').length}、` +
  `更新 ${actions.filter(([k]) => k === 'update').length}、未变 ${actions.filter(([k]) => k === 'same').length}`);
if (missing.length > 0) {
  console.error(`源码里缺 ${missing.length} 个清单文件：${missing.map(([, rel]) => rel).join(', ')}`);
  process.exit(1);
}

if (!dryRun) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [, rel] of actions) {
    const src = path.join(root, rel);
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  // 复核：落盘的每个文件必须与源码逐字节相同，package.json 必须还能解析。
  let verified = 0;
  const mismatched = [];
  const unparsable = [];
  for (const [, rel] of actions) {
    if (sha256(path.join(root, rel)) !== sha256(path.join(dir, rel))) mismatched.push(rel);
    else verified += 1;
    if (rel.endsWith('.json')) {
      try { JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8')); }
      catch (error) { unparsable.push(`${rel}: ${error.message}`); }
    }
  }
  if (mismatched.length > 0) {
    console.error(`落盘后 ${mismatched.length} 个文件与源码不一致：${mismatched.join(', ')}`);
    process.exit(1);
  }
  if (unparsable.length > 0) {
    console.error(`落盘的 JSON 解析失败：${unparsable.join('; ')}`);
    process.exit(1);
  }
  console.log(`\n已同步：${verified} 个文件 sha256 复核一致，JSON 全部可解析。`);
  console.log(`安装目录：${dir}`);
  console.log('下一步：让 DSH 重新加载插件（重启应用最保险），然后 node scripts/check.mjs --installed');
}
