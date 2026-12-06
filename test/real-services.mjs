// 真实宿主服务回归：用 DSH 自己的 systemPrompt / tools / skills 服务驱动 apply()。
//
// 为什么需要它：test/harness.mjs 与 test/strict-harness.mjs 都用手写桩，
// 桩的语义一旦和宿主漂移就测不出问题（历史上 harness 把 getContextOrder
// 写成 `() => 220`，正好掩盖了 PLUGIN_CLIS 槽位不存在这个真实故障）。
// 本用例直接挂载宿主真身：
//   - @deepseek-ai/dsh-system-prompt  → 校验 order 必须是有限数字
//   - @deepseek-ai/dsh-tools           → assertSupportedJsonSchema 校验工具 schema
//   - @deepseek-ai/dsh-skill           → validateRuntimeSkill 校验技能注册
//
// 前置条件：能解析到上述三个包。通常靠插件目录里软链宿主 node_modules：
//   ln -sfn /app/node_modules /workspace/DSH/dsh-wecom-cli/node_modules
// 解析不到时本用例打印 SKIP 并以 0 退出，不阻塞 CI。
//
// 运行：node test/real-services.mjs

import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// 宿主包解析：优先用插件目录下的 node_modules（软链到宿主 checkout），
// 退而直接指向宿主 checkout 的 node_modules。都拿不到就 SKIP。
async function loadHost(name, hostRoot) {
  try {
    return await import(name)
  } catch {
    if (hostRoot === undefined) throw new Error('not found')
    const url = pathToFileURL(join(hostRoot, 'node_modules', name, 'lib', 'index.js')).href
    return await import(url)
  }
}

const hostRoot = process.env.DSH_HOST_ROOT ?? '/app'

let Context, SystemPrompt, ToolsService, SkillRegistry
try {
  ;({ Context } = await loadHost('@deepseek-ai/cordis', hostRoot))
  SystemPrompt = (await loadHost('@deepseek-ai/dsh-system-prompt', hostRoot)).default
  ;({ ToolsService } = await loadHost('@deepseek-ai/dsh-tools', hostRoot))
  ;({ SkillRegistry } = await loadHost('@deepseek-ai/dsh-skill', hostRoot))
} catch (error) {
  console.log('SKIP 解析不到 @deepseek-ai/* 宿主包，跳过真实服务回归。')
  console.log('     可设置 DSH_HOST_ROOT 指向宿主 checkout（默认 /app），或执行：')
  console.log('     ln -sfn <宿主>/node_modules/@deepseek-ai <插件目录>/node_modules/@deepseek-ai')
  console.log(`     原因：${error.message}`)
  process.exit(0)
}

const home = join(tmpdir(), `wecom-real-${process.pid}`)
mkdirSync(home, { recursive: true })
process.env.DSH_HOME = home

const mod = await import('../lib/index.js')

const ctx = new Context()
const routes = new Map()

await ctx.plugin(SystemPrompt, {})
await ctx.plugin(ToolsService, {})
await ctx.plugin(SkillRegistry, {})
await ctx.plugin({
  name: 'test-connection',
  apply(c) {
    c.provide('connection', {
      fetch: {
        register: (r) => {
          routes.set(r.path, r)
          return () => { routes.delete(r.path) }
        },
      },
    })
    c.provide('subprocess', { spawn: async () => { throw new Error('real-services 不执行真实 CLI') } })
  },
})

let failed = false
try {
  await mod.apply(ctx)
} catch (error) {
  failed = true
  console.log('❌ apply() 抛错：', error.constructor.name, '|', error.message)
  console.log('   → 真实 Host 里这会让整个 fiber 回滚，工具与路由一并卸载。')
}

if (!failed) {
  await new Promise((r) => setTimeout(r, 300))
  const names = ctx.tools.definitions().map((d) => d.name).filter((n) => n.startsWith('wecom_cli'))
  const schemas = ctx.tools.schemas()
  const skillList = await ctx.skills.list({ cwd: process.cwd() })

  console.log('✅ 真实 ToolRegistry 的 wecom 工具：', names.join(', ') || '(空)')
  console.log('✅ schemas() 投影通过，工具总数 =', schemas.length)
  console.log('✅ 真实 SkillRegistry 技能数 =', skillList.length)
  console.log('✅ 已注册路由 =', routes.size, '条')

  if (names.length !== 3) { failed = true; console.log('❌ 期望 3 个 wecom 工具') }
  if (skillList.length < 15) { failed = true; console.log('❌ 期望至少 15 个技能') }
  if (routes.size < 12) { failed = true; console.log('❌ 期望至少 12 条路由') }
}

try { rmSync(home, { recursive: true, force: true }) } catch { /* 忽略 */ }

console.log(failed ? '\n=== FAIL ===' : '\n=== PASS ===')
process.exitCode = failed ? 1 : 0
