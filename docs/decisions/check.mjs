#!/usr/bin/env node
// 决策记录校验：node docs/decisions/check.mjs
// 校验文件名、头部前四行、Status 唯一性与目录一致、首节 ## Problem、骨架段落、反规划残留、活跃相对链接死链、归档元数据。
// 自动忽略代码块围栏内容；archived/ 永久冻结，仅验文件名与归档元数据，不验历史正文与出站链接。零依赖。
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const root = dirname(fileURLToPath(import.meta.url));
const errors = [];

const SLUG_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md$/;
const STATUS_RE = {
  proposed: /^Status: proposed$/,
  implemented: /^Status: implemented$/,
  rejected: /^Status: rejected — \S/,
  archived: /^Status: implemented$/,
};

const REQUIRED_SECTIONS = {
  implemented: ['## Problem', '## Decision', '## Alternatives considered', '## Consequences'],
  proposed: ['## Problem', '## Proposal', '## Alternatives considered', '## Acceptance criteria', '## Risks'],
  rejected: ['## Problem', '## Proposal', '## Alternatives considered'],
};

const BANNED_IMPLEMENTED_H2 = /^## (?:Proposal\b|Plan\b|Migration plan\b|Acceptance criteria\b|Risks\b)/i;

function listMd(dir) {
  const p = join(root, dir);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f.endsWith('.md') && !f.startsWith('_template') && f !== '.gitkeep.md')
    .map((f) => join(p, f));
}

function stripCodeFences(lines) {
  let inFence = false;
  const prose = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) prose.push(line);
  }
  return prose;
}

function check(file, lifecycle, text) {
  const short = file.slice(root.length + 1);
  const base = basename(file);
  const lines = text.split(/\r?\n/);

  // 1. 文件名格式校验
  if (!SLUG_RE.test(base)) {
    errors.push(short + ': 文件名必须符合 "yyyy-mm-dd-slug.md" 格式: ' + base);
  }

  // 2. archived 永久冻结：仅校验头部元数据（允许历史标题/正文与出站链接保持封存原貌）
  if (lifecycle === 'archived') {
    const statusLine = (lines[2] ?? '').trim();
    const archivedLine = (lines[3] ?? '').trim();
    if (!STATUS_RE.archived.test(statusLine)) {
      errors.push(short + ': archived 记录第 3 行必须仍为 "Status: implemented": ' + statusLine);
    }
    if (!/^Archived:\s*\d{4}-\d{2}-\d{2}$/.test(archivedLine)) {
      errors.push(short + ': archived 记录第 4 行必须为 "Archived: yyyy-mm-dd": ' + archivedLine);
    }
    return;
  }

  // 3. 活跃记录头部严格校验（第 1~4 行）
  if (!/^# DR: \S/.test(lines[0] ?? '')) {
    errors.push(short + ': 第 1 行必须为 "# DR: <标题>"');
  }
  if ((lines[1] ?? '') !== '') {
    errors.push(short + ': 第 2 行必须为空行');
  }
  const statusLine = (lines[2] ?? '').trimEnd();
  if (!STATUS_RE[lifecycle].test(statusLine)) {
    errors.push(short + ': 第 3 行 Status 与目录 ' + lifecycle + '/ 不匹配: ' + statusLine);
  }
  if ((lines[3] ?? '') !== '') {
    errors.push(short + ': 第 4 行必须为空行');
  }

  const prose = stripCodeFences(lines);

  // 4. Status 行唯一性校验
  const extraStatus = prose.slice(3).filter((l) => /^Status:\s*/.test(l));
  if (extraStatus.length > 0) {
    errors.push(short + ': Status 行只能出现在第 3 行，禁止重复出现');
  }

  // 5. 二级标题骨架校验（首节必须为 ## Problem + 必填段落 + 反规划残留）
  const h2s = prose.filter((l) => l.startsWith('## ')).map((l) => l.trimEnd());
  if (h2s[0] !== '## Problem') {
    errors.push(short + ': 第一个二级标题必须为 "## Problem"（当前为 ' + (h2s[0] ?? '<无>') + '）');
  }
  for (const req of REQUIRED_SECTIONS[lifecycle] ?? []) {
    if (!h2s.includes(req)) {
      errors.push(short + ': 缺少必需段落 ' + req);
    }
  }
  if (lifecycle === 'implemented') {
    for (const h2 of h2s) {
      if (BANNED_IMPLEMENTED_H2.test(h2)) {
        errors.push(short + ': implemented 记录禁止包含规划性段落 ' + h2);
      }
    }
  }

  // 6. Markdown 相对链接死链校验（仅在正文非代码块区域执行，清洗 title 与 hash）
  const proseText = prose.join('\n');
  const re = /\]\(([^)]+)\)/g;
  let lm;
  while ((lm = re.exec(proseText))) {
    const raw = lm[1].trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
    const target = raw.split(/\s+/)[0].split('#')[0];
    if (!target) continue;
    if (!existsSync(resolve(dirname(file), target))) {
      errors.push(short + ': 死链 ' + target);
    }
  }
}

let count = 0;
for (const lifecycle of ['proposed', 'implemented', 'rejected', 'archived']) {
  for (const file of listMd(lifecycle)) {
    count++;
    check(file, lifecycle, readFileSync(file, 'utf8'));
  }
}
if (errors.length) {
  console.error('决策记录校验失败:\n' + errors.join('\n'));
  process.exit(1);
}
console.log('决策记录校验通过: ' + count + ' 条记录');
