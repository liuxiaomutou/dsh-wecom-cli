// 验证 cwd 跟随调用方 agent 的三种分支（真实 spawn wecom-cli --version）。
// 与 harness.mjs 分开跑，因为这里要给假 ctx 装一个 workingDirectory 服务。

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const stateHome = mkdtempSync(join(tmpdir(), 'wecom-cwd-home-'))
process.env.DSH_HOME = stateHome

const routes = new Map()
const tools = new Map()

const sessionToDir = new Map()

const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  effect(fn) {
    const dispose = fn()
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  },
  inject(deps, cb) {
    return cb(ctx)
  },
  connection: {
    fetch: {
      register({ path, fetch }) {
        routes.set(path, { fetch })
        return () => routes.delete(path)
      },
    },
  },
  skills: { register: () => () => {} },
  systemPrompt: { getContextOrder: () => 220, context: () => () => {} },
  tools: {
    register(def) {
      tools.set(def.name, def)
      return () => {}
    },
  },
  // 真正的 workingDirectory 契约：get(session) 返回该会话的 cwd
  workingDirectory: {
    get(session) {
      return sessionToDir.get(session)
    },
  },
  subprocess: {
    async resolveExecutable(command) {
      return command
    },
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      const done = new Promise((resolve) => {
        child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }))
      })
      spec.signal?.addEventListener('abort', () => child.kill('SIGTERM'))
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        waitForExit: () => done,
        terminate: () => child.kill('SIGTERM'),
      }
    },
  },
}

const module = await import('../lib/index.js')
module.apply(ctx)

let pass = 0
let failCount = 0
function check(label, condition, detail) {
  if (condition) {
    pass += 1
    console.log(`  ✅ ${label}`)
  } else {
    failCount += 1
    console.error(`  ❌ ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 400)}`}`)
  }
}

async function call(route, payload) {
  const entry = routes.get(`/api/wecom-cli/${route}`)
  const response = await entry.fetch(new Request(`http://localhost/api/wecom-cli/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  }))
  return { status: response.status, data: await response.json() }
}

const run = (args, exec) => tools.get('wecom_cli_run').execute(args, exec)

// ── 准备：一个机器人 + 两个真实目录 ─────────────────────────────────────────
const projectDir = join(stateHome, 'project')
mkdirSync(projectDir, { recursive: true })

const created = await call('robots/create', { name: 'cwd 测试机器人', dir: join(stateHome, 'cred') })
const robotId = created.data.robot.id
const credentialsDir = created.data.robot.dir
const workDir = created.data.robot.workDir

console.log('\n== 无 agent（定时任务/内部调用） ==')
const noAgent = await run({ argv: ['--version'] })
check('回退到 work-dir', noAgent.cwdSource === 'work-dir', noAgent)
check('cwd 是插件工作目录', noAgent.cwd === workDir, { cwd: noAgent.cwd, workDir })
check('给出回退原因', /没有关联会话/.test(noAgent.cwdFallbackReason ?? ''), noAgent.cwdFallbackReason)
check('命令仍成功', noAgent.ok === true, noAgent)

console.log('\n== 跟随调用方 cwd ==')
const session = { id: 'session-cwd-test' }
sessionToDir.set(session, projectDir)
const followed = await run({ argv: ['--version'] }, { agent: { session } })
check('cwdSource 是 caller', followed.cwdSource === 'caller', followed)
check('cwd 等于调用方目录', followed.cwd === projectDir, { cwd: followed.cwd, projectDir })
check('没有回退原因', followed.cwdFallbackReason === undefined, followed.cwdFallbackReason)
check('命令在调用方目录里成功', followed.ok === true, followed)

console.log('\n== 调用方 cwd 落在凭证目录内 → 回退 ==')
const insideSession = { id: 'session-inside' }
sessionToDir.set(insideSession, join(credentialsDir))
const inside = await run({ argv: ['--version'] }, { agent: { session: insideSession } })
check('回退到 work-dir', inside.cwdSource === 'work-dir', inside)
check('原因提到凭证目录', /凭证目录/.test(inside.cwdFallbackReason ?? ''), inside.cwdFallbackReason)

console.log('\n== 子目录也算在凭证目录内 → 回退 ==')
const nested = join(credentialsDir, 'nested')
mkdirSync(nested, { recursive: true })
const nestedSession = { id: 'session-nested' }
sessionToDir.set(nestedSession, nested)
const nestedRun = await run({ argv: ['--version'] }, { agent: { session: nestedSession } })
check('子目录同样回退', nestedRun.cwdSource === 'work-dir', nestedRun)

console.log('\n== 兄弟目录不算在内 → 跟随 ==')
const sibling = `${credentialsDir}2`
mkdirSync(sibling, { recursive: true })
const siblingSession = { id: 'session-sibling' }
sessionToDir.set(siblingSession, sibling)
const siblingRun = await run({ argv: ['--version'] }, { agent: { session: siblingSession } })
check('前缀相同的兄弟目录仍跟随', siblingRun.cwdSource === 'caller', siblingRun)

console.log('\n== 调用方 cwd 不存在 → 回退 ==')
const goneSession = { id: 'session-gone' }
sessionToDir.set(goneSession, join(stateHome, 'not-created-yet'))
const gone = await run({ argv: ['--version'] }, { agent: { session: goneSession } })
check('回退到 work-dir', gone.cwdSource === 'work-dir', gone)
check('原因提到不存在', /不存在/.test(gone.cwdFallbackReason ?? ''), gone.cwdFallbackReason)

console.log('\n== 调用方没有 cwd（undefined） → 回退 ==')
const blankSession = { id: 'session-blank' }
const blank = await run({ argv: ['--version'] }, { agent: { session: blankSession } })
check('回退到 work-dir', blank.cwdSource === 'work-dir', blank)
check('原因提到没有可用工作目录', /没有可用/.test(blank.cwdFallbackReason ?? ''), blank.cwdFallbackReason)

console.log('\n== 相对路径可直接用 ==')
const { writeFileSync } = await import('node:fs')
writeFileSync(join(projectDir, 'probe.txt'), 'x')
const relative = await run({ argv: ['--version'] }, { agent: { session } })
check('跟随状态下 cwd 稳定', relative.cwdSource === 'caller' && relative.cwd === projectDir, relative)

rmSync(stateHome, { recursive: true, force: true })

console.log(`\n结果：${pass} 通过 / ${failCount} 失败`)
process.exit(failCount === 0 ? 0 : 1)
