// 严格模式回归：用「与真实 Host 语义一致」的 systemPrompt 桩驱动 apply()。
//
// 为什么需要它：test/harness.mjs 里 systemPrompt.getContextOrder 被写成 `() => 220`，
// 对任何名字都返回数字，于是把真实宿主的行为掩盖掉了。真实 Host
// （@deepseek-ai/dsh-system-prompt）的 CONTEXT_ORDERS 只登记了
// WORKING_DIRECTORY / SANDBOX_POLICY / APPROVAL_POLICY / SUBAGENT_DELEGATION /
// HARNESS_SOURCE / WEB_SURFACE 六个名字，getContextOrder(未知名) 返回 undefined，
// 而 context() 对 undefined order 直接抛 TypeError。历史上正是这一处让整个 apply()
// 回滚、三个 wecom_cli_* 工具全部消失。
//
// 运行：node test/strict-harness.mjs
// 退出码 0 = apply() 正常完成；1 = 仍然抛错（回归）。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'wecom-strict-'))
process.env.DSH_HOME = join(root, 'dsh-home')

// 与 @deepseek-ai/dsh-system-prompt 的 CONTEXT_ORDERS 逐字对齐。
const CONTEXT_ORDERS = {
  WORKING_DIRECTORY: 100,
  SANDBOX_POLICY: 110,
  APPROVAL_POLICY: 115,
  SUBAGENT_DELEGATION: 120,
  HARNESS_SOURCE: 200,
  WEB_SURFACE: 210,
}

const mod = await import('../lib/index.js')

const tools = new Map()
const contexts = []
const routes = new Map()
const skills = []
const effects = []
const warnings = []

const ctx = {
  logger: {
    info: () => {},
    warn: (...a) => { warnings.push(a.join(' ')); console.log('[warn]', ...a) },
    error: (...a) => console.log('[error]', ...a),
  },
  effect(fn) {
    const dispose = fn()
    effects.push(dispose)
    return () => { if (typeof dispose === 'function') dispose() }
  },
  inject(_deps, cb) { return cb(ctx) },
  connection: {
    fetch: {
      register({ path }) { routes.set(path, true); return () => routes.delete(path) },
    },
  },
  subprocess: { async spawn() { throw new Error('strict-harness 不执行真实 CLI') } },
  skills: { register(skill) { skills.push(skill); return () => {} } },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: {
    getContextOrder(name) { return CONTEXT_ORDERS[name] },
    context(entry) {
      if (!Number.isFinite(entry.order)) {
        throw new TypeError(`prompt context "${entry.name}" order must be a finite number`)
      }
      contexts.push(entry)
      return () => {}
    },
  },
}

let failed = false
try {
  await mod.apply(ctx)
} catch (error) {
  failed = true
  console.log('\n❌ apply() 抛错：', error.constructor.name, '|', error.message)
  console.log('   → 真实 Host 里这个抛错会让整个 fiber 回滚，已注册的工具与路由一并卸载。')
}

const expectTools = ['wecom_cli_list', 'wecom_cli_run', 'wecom_cli_status']
const missing = expectTools.filter((name) => !tools.has(name))
if (missing.length > 0) {
  failed = true
  console.log('❌ 缺少工具：', missing.join(', '))
}

if (contexts.length !== 1) {
  failed = true
  console.log(`❌ 期望注册 1 条 prompt context，实际 ${contexts.length}`)
} else {
  const entry = contexts[0]
  console.log(`✅ prompt context "${entry.name}" order=${entry.order}（有限数字）`)
}

if (skills.length === 0) {
  failed = true
  console.log('❌ 没有注册任何技能')
}

console.log(`✅ 工具 ${tools.size} 个：${[...tools.keys()].join(', ')}`)
console.log(`✅ 路由 ${routes.size} 条`)
console.log(`✅ 技能 ${skills.length} 个`)
if (warnings.length > 0) console.log(`⚠️  警告 ${warnings.length} 条（见上）`)

try { rmSync(root, { recursive: true, force: true }) } catch { /* 忽略 */ }

console.log(failed ? '\n=== FAIL ===' : '\n=== PASS ===')
process.exitCode = failed ? 1 : 0
