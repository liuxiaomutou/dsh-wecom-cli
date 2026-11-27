// 用假 ctx 驱动 apply()，端到端验证主机侧逻辑（真实 spawn wecom-cli）。
// 运行：node test/harness.mjs
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'wecom-plugin-test-'))
process.env.DSH_HOME = join(root, 'dsh-home')

const module = await import('../lib/index.js')

const routes = new Map()
const tools = new Map()
const skills = []
const contexts = []
const disposers = []

const ctx = {
  logger: {
    info: (...a) => console.log('[info]', ...a),
    warn: (...a) => console.warn('[warn]', ...a),
    error: (...a) => console.error('[error]', ...a),
  },
  effect(fn) {
    const dispose = fn()
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  },
  inject(deps, cb) {
    cb(ctx)
  },
  connection: {
    fetch: {
      register({ path, methods, fetch }) {
        routes.set(path, { methods, fetch })
        return () => routes.delete(path)
      },
    },
  },
  subprocess: (await import('node:child_process')).default === undefined ? null : realSubprocess(),
  skills: {
    register(skill) {
      skills.push(skill)
      return () => {}
    },
  },
  systemPrompt: {
    getContextOrder: () => 220,
    context(entry) {
      contexts.push(entry)
      return () => {}
    },
  },
  tools: {
    register(def) {
      if (!def.output || typeof def.output.render !== 'function') {
        throw new Error(`tool ${def.name} missing output`)
      }
      tools.set(def.name, def)
      return () => {}
    },
  },
}

function realSubprocess() {
  // 用真正的 dsh-subprocess-local 实现，保证和宿主行为一致
  return { __host: true }
}

// 直接借用宿主的 subprocess 实现太绕，这里手写一个语义等价的 spawn。
ctx.subprocess = {
  async spawn(spec) {
    const { spawn } = await import('node:child_process')
    const [program, ...args] = spec.argv
    const child = spawn(program, args, {
      cwd: spec.cwd,
      env: { ...process.env, ...(spec.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const done = new Promise((resolve) => {
      child.on('error', (error) => resolve({ exitCode: 1, signal: null, error }))
      child.on('close', (code, signal) => resolve({ exitCode: code ?? 1, signal }))
    })
    const onAbort = () => child.kill('SIGTERM')
    spec.signal?.addEventListener('abort', onAbort, { once: true })
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      done,
      waitForExit: () => done,
      terminate: () => child.kill('SIGTERM'),
    }
  },
}

module.apply(ctx)

// ── 断言工具 ───────────────────────────────────────────────────────────────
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

async function call(route, payload, method = 'POST') {
  const entry = routes.get(`/api/wecom-cli/${route}`)
  if (entry === undefined) throw new Error(`route ${route} 未注册`)
  const request = new Request(`http://localhost/api/wecom-cli/${route}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(payload ?? {}),
  })
  const response = await entry.fetch(request)
  const data = await response.json()
  return { status: response.status, data }
}

console.log('\n== 注册面 ==')
check('路由已注册', routes.size >= 10, [...routes.keys()])
check('工具已注册 3 个', tools.size === 3, [...tools.keys()])
check('技能已注册 15 个', skills.length === 15, skills.map((s) => s.name))
check('systemPrompt.context 已注册', contexts.length === 1)
check('技能名合法', skills.every((s) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s.name)))
check('技能 content 含托管说明', skills.every((s) => s.content.includes('wecom_cli_run')))
check('技能 content 不含 frontmatter', skills.every((s) => !s.content.startsWith('---')))
check('技能 resourceBase 是目录', skills.every((s) => s.resourceBase?.kind === 'directory'))

console.log('\n== state ==')
let state = await call('state', null, 'GET')
check('state 200', state.status === 200, state)
check('CLI 版本 1.3.4', state.data.cli?.version === '1.3.4', state.data.cli)
check('CLI 可用', state.data.cli?.available === true, state.data.cli)
check('无机器人', state.data.robots.length === 0)

console.log('\n== 创建机器人 ==')
const created = await call('robots/create', {
  name: '测试机器人',
  dir: join(root, 'work-a'),
})
check('创建 200', created.status === 200, created)
const robotA = created.data.robot
check('拿到 id', /^r_[0-9a-f]{12}$/.test(robotA?.id ?? ''), robotA)
check('凭证目录 = 指定的绝对路径', robotA.dir === join(root, 'work-a'), robotA.dir)
check('目录已创建', existsSync(robotA.dir))
check('凭证目录已创建', existsSync(robotA.dir))
check('工作目录 ≠ 凭证目录', robotA.workDir !== robotA.dir, robotA)
check('工作目录已创建', existsSync(robotA.workDir))
check('凭证目录不含工作目录前缀', !robotA.workDir.startsWith(robotA.dir + '/'), { dir: robotA.dir, workDir: robotA.workDir })

const dup = await call('robots/create', { name: '测试机器人' })
check('重名 409', dup.status === 409, dup)

console.log('\n== 未授权状态 ==')
const st1 = await call('robots/status', { id: robotA.id })
check('status 200', st1.status === 200, st1)
check('unauthorized', st1.data.auth?.status === 'unauthorized', st1.data.auth)
check('无凭证文件', st1.data.auth?.hasCredentials === false)
check('探测不产生文件', readdirSync(robotA.dir).length === 0, readdirSync(robotA.dir))

console.log('\n== 工具：wecom_cli_list ==')
const listResult = await tools.get('wecom_cli_list').execute({})
check('列出 1 个机器人', listResult.robots.length === 1, listResult.robots)
check('cli 路径存在', existsSync(listResult.cli.executable), listResult.cli)

console.log('\n== 工具：wecom_cli_run ==')
const helpRun = await tools.get('wecom_cli_run').execute({ argv: ['--version'] })
check('--version 成功', helpRun.ok === true, helpRun)
check('输出含 1.3.4', String(helpRun.stdout).includes('1.3.4'), helpRun.stdout)

const blocked = await tools.get('wecom_cli_run').execute({ argv: ['auth', 'init'] })
check('auth 被拦截', blocked.ok === false && /auth/.test(blocked.error ?? ''), blocked)

const noArgv = await tools.get('wecom_cli_run').execute({ argv: [] })
check('空 argv 被拒', noArgv.ok === false, noArgv)

const wrongRobot = await tools.get('wecom_cli_run').execute({ robot: '不存在', argv: ['--version'] })
check('未知机器人被拒', wrongRobot.ok === false, wrongRobot)

console.log('\n== 工具：wecom_cli_status ==')
const statusResult = await tools.get('wecom_cli_status').execute({})
check('status 工具 ok', statusResult.ok === true, statusResult)
check('检测到 unauthorized', statusResult.results[0]?.auth?.status === 'unauthorized', statusResult.results)

console.log('\n== 默认目录（不填 dir） ==')
const stateDirPath = join(process.env.DSH_HOME, 'wecom-cli')
const autoRobot = await call('robots/create', { name: '默认目录机器人' })
check('创建 200', autoRobot.status === 200, autoRobot)
const robotAuto = autoRobot.data.robot
check('目录落在 defaultDirRoot 下', robotAuto.dir === join(stateDirPath, 'robots', robotAuto.id), robotAuto.dir)
check('工作目录在 stateDir/work/<id>', robotAuto.workDir === join(stateDirPath, 'work', robotAuto.id), robotAuto.workDir)

console.log('\n== 目录校验 ==')
const badDir = await call('robots/create', { name: '坏目录', dir: 'relative/path' })
check('相对路径 400', badDir.status === 400, badDir)

console.log('\n== 编辑 ==')
const updated = await call('robots/update', { id: robotA.id, note: '改过备注', dir: join(root, 'work-b') })
check('update 200', updated.status === 200, updated)
check('备注已改', updated.data.robot.note === '改过备注', updated.data.robot)
check('新目录已创建', existsSync(join(root, 'work-b')))
check('新凭证目录已创建', existsSync(join(root, 'work-b')))

const rename = await call('robots/update', { id: robotA.id, name: '默认目录机器人' })
check('改名撞车 409', rename.status === 409, rename)

console.log('\n== state 复查 ==')
state = await call('state', null, 'GET')
check('2 个机器人（被拒的未落库）', state.data.robots.length === 2, state.data.robots.map((r) => r.name))
check('带 auth 字段', state.data.robots.every((r) => typeof r.auth?.hasCredentials === 'boolean'))

console.log('\n== 设置 ==')
const settingsRes = await call('settings', { defaultDirRoot: join(root, 'default-dir') })
check('settings 200', settingsRes.status === 200, settingsRes)
check('默认目录已更新', settingsRes.data.settings.defaultDirRoot === join(root, 'default-dir'), settingsRes.data.settings)
const badSettings = await call('settings', { defaultDirRoot: 'rel' })
check('相对路径 400', badSettings.status === 400, badSettings)

console.log('\n== 登录取消（不真扫码，验证生命周期） ==')
const loginStart = await call('robots/login', { id: robotA.id })
check('login 返回 jobId', typeof loginStart.data.jobId === 'string', loginStart.data)
check('phase 是 waiting 或 failed', ['waiting', 'failed'].includes(loginStart.data.phase), loginStart.data)
const cancelled = await call('robots/login/cancel', { id: robotA.id })
check('cancel ok', cancelled.data.stopped === true, cancelled.data)
const afterCancel = await call('robots/login/poll', { id: robotA.id })
check('cancel 后无活动 job', afterCancel.data.phase === 'idle', afterCancel.data)

console.log('\n== 删除 ==')
const del = await call('robots/delete', { id: robotA.id })
check('delete 200', del.status === 200, del)
check('用户指定的目录保留', del.data.keptDir === true, del.data)
check('目录仍在', existsSync(robotA.dir), robotA.dir)
state = await call('state', null, 'GET')
check('剩 1 个', state.data.robots.length === 1, state.data.robots.map((r) => r.name))

console.log('\n== 删除自动目录（插件自己分配的目录要一起删） ==')
const delAuto = await call('robots/delete', { id: robotAuto.id })
check('delete 200', delAuto.status === 200, delAuto)
check('自动目录未保留', delAuto.data.keptDir === false, delAuto.data)
check('自动目录已删', !existsSync(robotAuto.dir), robotAuto.dir)
state = await call('state', null, 'GET')
check('机器人清空', state.data.robots.length === 0, state.data.robots.map((r) => r.name))

console.log('\n== 错误处理 ==')
const unknown = await call('robots/status', { id: 'r_000000000000' })
check('未知机器人 404', unknown.status === 404, unknown)
const badJson = await call('robots/create', null)
check('空 body 400', badJson.status === 400, badJson)

console.log(`\n结果：${pass} 通过 / ${failCount} 失败`)
rmSync(root, { recursive: true, force: true })
process.exit(failCount === 0 ? 0 : 1)
