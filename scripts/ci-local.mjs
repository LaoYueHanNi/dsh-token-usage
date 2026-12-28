#!/usr/bin/env node
/**
 * 本地持久化 CI 校验脚本：
 * - 以 `.github/workflows/ci.yml` 的 `host-compat.strategy.matrix.include` 为唯一真相源；
 * - 基线 leg（`frozen: true`）直接在当前工作区执行 `pnpm run typecheck && pnpm test`；
 * - 兼容 leg（`frozen: false`，如 `0.3.0-rc.4`）持久化在 `~/.cache/dsh-token-usage/ci-compat/<version>`，
 *   仅在缓存缺失或依赖指纹变化时重装 `node_modules`，日常只增量同步源码并直接跑检查；
 * - 每次运行自动清理不在当前 `ci.yml` 矩阵中的旧版本缓存目录。
 *
 * 用法：
 *   node scripts/ci-local.mjs            # 基线 + 全部兼容矩阵（自动清理过期缓存）
 *   node scripts/ci-local.mjs --base     # 仅跑当前工作区基线
 *   node scripts/ci-local.mjs --compat   # 仅跑兼容矩阵
 *   node scripts/ci-local.mjs --status   # 查看矩阵与本地缓存状态
 *   node scripts/ci-local.mjs --clean    # 清理全部本地兼容缓存
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CI_WORKFLOW_PATH = join(REPO_ROOT, '.github/workflows/ci.yml')
const DEFAULT_CACHE_ROOT = join(homedir(), '.cache', 'dsh-token-usage', 'ci-compat')
const CACHE_ROOT = process.env.DSH_CI_CACHE_DIR
  ? resolve(process.env.DSH_CI_CACHE_DIR)
  : DEFAULT_CACHE_ROOT
const META_FILE = '.ci-meta.json'

/** 需要同步到兼容缓存目录的源码与配置文件（不包含 node_modules / lib / .git）。 */
const SYNC_ENTRIES = [
  'src',
  'tests',
  'locale',
  'assets',
  'scripts',
  'docs',
  'tsconfig.json',
  'tsdown.config.ts',
  'vitest.config.ts',
  'pnpm-workspace.yaml',
  '.npmrc',
  'icon.svg',
  'cordis.patch.yml',
  'cordis.example.yml',
  'screenshots.json',
  'CHANGELOG.md',
  'README.md',
  'README.zh.md',
  'LICENSE',
]

function parseArgs(argv) {
  const flags = new Set(argv)
  return {
    baseOnly: flags.has('--base'),
    compatOnly: flags.has('--compat'),
    status: flags.has('--status'),
    clean: flags.has('--clean'),
    help: flags.has('--help') || flags.has('-h'),
  }
}

/**
 * 解析 `.github/workflows/ci.yml` 中的 `matrix.include` 列表。
 * 保持零依赖，只提取 `dsh` 与 `frozen` 字段。
 */
function readMatrixFromWorkflow() {
  const raw = readFileSync(CI_WORKFLOW_PATH, 'utf8')
  const lines = raw.split(/\r?\n/)
  const entries = []
  let inInclude = false
  let includeIndent = -1
  let current = null

  const flush = () => {
    if (current && current.dsh) {
      entries.push({
        dsh: current.dsh,
        frozen: current.frozen !== false,
      })
    }
    current = null
  }

  for (const line of lines) {
    const trimmed = line.replace(/#.*$/, '').trimEnd()
    if (!trimmed.trim()) continue
    const indent = line.search(/\S/)

    if (!inInclude) {
      if (/^\s*include:\s*$/.test(trimmed)) {
        inInclude = true
        includeIndent = indent
      }
      continue
    }

    if (indent <= includeIndent && !/^\s*-/.test(trimmed)) {
      flush()
      break
    }

    const dshMatch = trimmed.match(/^\s*(?:-\s*)?dsh:\s*["']?([^"'\s]+)["']?\s*$/)
    if (dshMatch) {
      if (/^\s*-/.test(trimmed)) flush()
      current = current ?? {}
      current.dsh = dshMatch[1]
      continue
    }

    const frozenMatch = trimmed.match(/^\s*(?:-\s*)?frozen:\s*(true|false)\s*$/)
    if (frozenMatch) {
      if (/^\s*-/.test(trimmed)) flush()
      current = current ?? {}
      current.frozen = frozenMatch[1] === 'true'
      continue
    }

    if (/^\s*-\s*$/.test(trimmed)) {
      flush()
      current = {}
    }
  }
  flush()

  if (entries.length === 0) {
    throw new Error(`未能从 ${CI_WORKFLOW_PATH} 解析出 host-compat matrix.include`)
  }
  return entries
}

function readMeta(dir) {
  const metaPath = join(dir, META_FILE)
  if (!existsSync(metaPath)) return null
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8'))
  } catch {
    return null
  }
}

function writeMeta(dir, meta) {
  writeFileSync(join(dir, META_FILE), JSON.stringify(meta, null, 2) + '\n')
}

function computeDependencyFingerprint(targetVersion) {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const hash = createHash('sha256')
  hash.update(JSON.stringify({
    targetVersion,
    packageManager: pkg.packageManager ?? '',
    dependencies: pkg.dependencies ?? {},
    devDependencies: pkg.devDependencies ?? {},
    peerDependencies: pkg.peerDependencies ?? {},
  }))
  for (const extra of ['pnpm-workspace.yaml', '.npmrc']) {
    const p = join(REPO_ROOT, extra)
    if (existsSync(p)) {
      hash.update(`\n--${extra}--\n`)
      hash.update(readFileSync(p))
    }
  }
  return hash.digest('hex').slice(0, 16)
}

function rewritePackageJsonForVersion(targetVersion, destDir) {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  for (const name of Object.keys(pkg.devDependencies ?? {})) {
    if (/^@deepseek-ai\/dsh-/.test(name) && /^\d/.test(pkg.devDependencies[name])) {
      pkg.devDependencies[name] = targetVersion
    }
  }
  writeFileSync(join(destDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
}

function syncWorkspaceSources(destDir) {
  for (const entry of SYNC_ENTRIES) {
    const srcPath = join(REPO_ROOT, entry)
    const dstPath = join(destDir, entry)
    if (!existsSync(srcPath)) {
      rmSync(dstPath, { recursive: true, force: true })
      continue
    }
    const isDir = statSync(srcPath).isDirectory()
    if (isDir) {
      rmSync(dstPath, { recursive: true, force: true })
      cpSync(srcPath, dstPath, { recursive: true })
    } else {
      mkdirSync(dirname(dstPath), { recursive: true })
      cpSync(srcPath, dstPath)
    }
  }
}

function runCmd(command, args, cwd, label, extraEnv) {
  console.log(`\n[ci:local] ${label}: ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  })
  if (result.status !== 0) {
    throw new Error(`${label} 失败（退出码 ${result.status ?? 'unknown'}）`)
  }
}

function pruneStaleCaches(activeCompatVersions) {
  if (!existsSync(CACHE_ROOT)) return []
  const keep = new Set(activeCompatVersions)
  const removed = []
  for (const name of readdirSync(CACHE_ROOT)) {
    const full = join(CACHE_ROOT, name)
    if (!statSync(full).isDirectory()) continue
    if (!keep.has(name)) {
      rmSync(full, { recursive: true, force: true })
      removed.push(name)
    }
  }
  if (removed.length > 0) {
    console.log(`[ci:local] 已自动清理过期缓存版本: ${removed.join(', ')}`)
  }
  return removed
}

function cleanAllCaches() {
  if (!existsSync(CACHE_ROOT)) {
    console.log(`[ci:local] 缓存目录不存在，无需清理: ${CACHE_ROOT}`)
    return
  }
  rmSync(CACHE_ROOT, { recursive: true, force: true })
  console.log(`[ci:local] 已清空全部兼容缓存: ${CACHE_ROOT}`)
}

function printStatus(matrix) {
  const compatVersions = matrix.filter((m) => !m.frozen).map((m) => m.dsh)
  console.log(`[ci:local] CI 真相源: ${CI_WORKFLOW_PATH}`)
  console.log(`[ci:local] 缓存根目录: ${CACHE_ROOT}`)
  console.log(`[ci:local] 当前矩阵:`)
  for (const m of matrix) {
    if (m.frozen) {
      console.log(`  - dsh ${m.dsh} (基线, 使用当前工作区)`)
      continue
    }
    const dir = join(CACHE_ROOT, m.dsh)
    const meta = readMeta(dir)
    const expectedFp = computeDependencyFingerprint(m.dsh)
    const hasModules = existsSync(join(dir, 'node_modules'))
    const state = !existsSync(dir)
      ? '未构建'
      : !hasModules
        ? '缺少 node_modules（下次需重装）'
        : meta?.fingerprint === expectedFp
          ? `就绪（指纹 ${expectedFp}，上次使用 ${meta.lastUsedAt ?? '未知'}）`
          : `依赖已变更（缓存 ${meta?.fingerprint ?? '无'} → 当前 ${expectedFp}，下次自动重装）`
    console.log(`  - dsh ${m.dsh} (持久化缓存): ${state}`)
  }

  if (existsSync(CACHE_ROOT)) {
    const stale = readdirSync(CACHE_ROOT).filter((name) => {
      const full = join(CACHE_ROOT, name)
      return statSync(full).isDirectory() && !compatVersions.includes(name)
    })
    if (stale.length > 0) {
      console.log(`[ci:local] 发现过期缓存目录（下次运行自动清理）: ${stale.join(', ')}`)
    }
  }
}

function runCompatLeg(targetVersion) {
  const dir = join(CACHE_ROOT, targetVersion)
  const expectedFp = computeDependencyFingerprint(targetVersion)
  const meta = readMeta(dir)
  const hasModules = existsSync(join(dir, 'node_modules'))
  const needsInstall = !hasModules || meta?.fingerprint !== expectedFp

  mkdirSync(dir, { recursive: true })
  console.log(`\n[ci:local] === 兼容矩阵: dsh ${targetVersion} ===`)
  console.log(`[ci:local] 缓存目录: ${dir}`)

  syncWorkspaceSources(dir)
  rewritePackageJsonForVersion(targetVersion, dir)

  if (needsInstall) {
    console.log(
      `[ci:local] ${hasModules ? '检测到依赖指纹变化' : '首次构建缓存'}（目标指纹 ${expectedFp}），正在安装 dsh ${targetVersion} 依赖...`,
    )
    rmSync(join(dir, 'pnpm-lock.yaml'), { force: true })
    runCmd('pnpm', ['install', '--no-frozen-lockfile'], dir, `dsh ${targetVersion} 安装依赖`)
  } else {
    console.log(`[ci:local] 复用持久化依赖缓存（指纹 ${expectedFp}），跳过安装。`)
  }

  const now = new Date().toISOString()
  writeMeta(dir, {
    version: targetVersion,
    fingerprint: expectedFp,
    installedAt: needsInstall ? now : (meta?.installedAt ?? now),
    lastUsedAt: now,
  })

  runCmd('pnpm', ['run', 'typecheck'], dir, `dsh ${targetVersion} typecheck`, { CI: 'true' })
  runCmd('pnpm', ['test'], dir, `dsh ${targetVersion} test`, { CI: 'true' })
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('用法: pnpm run ci:local [-- --base | --compat | --status | --clean]')
    return
  }
  if (args.clean) {
    cleanAllCaches()
    return
  }

  const matrix = readMatrixFromWorkflow()
  const compatLegs = matrix.filter((m) => !m.frozen)
  const compatVersions = compatLegs.map((m) => m.dsh)

  if (args.status) {
    printStatus(matrix)
    return
  }

  pruneStaleCaches(compatVersions)

  const runBase = !args.compatOnly
  const runCompat = !args.baseOnly

  if (runBase) {
    console.log('\n[ci:local] === 基线矩阵: 当前工作区 ===')
    runCmd('pnpm', ['run', 'typecheck'], REPO_ROOT, '基线 typecheck')
    runCmd('pnpm', ['test'], REPO_ROOT, '基线 test')
  }

  if (runCompat) {
    for (const leg of compatLegs) {
      runCompatLeg(leg.dsh)
    }
  }

  console.log('\n[ci:local] 全部检查通过 ✓')
}

try {
  main()
} catch (err) {
  console.error(`\n[ci:local] 错误: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
