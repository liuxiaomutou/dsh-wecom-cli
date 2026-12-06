// dsh-wecom-cli — Host face
//
// 把官方 wecom-cli 封装成 DSH 插件：
//   1) 设置界面里可以添加 / 编辑 / 删除多个企业微信机器人；
//   2) 每个机器人只有一个「凭证保存目录」，默认 $DSH_HOME/wecom-cli/robots/<id>/，
//      凭证就放在该目录根下（credentials.enc + .encryption_key），
//      复制这个目录 = 连同凭证一起备份/迁移；
//   3) 15 个官方技能随插件包分发；CLI 由 pnpm 在安装插件时按 dependencies 从 npm 下载。
//
// 关键实现约束（都是实测出来的，改动前请先读）：
//   · wecom-cli 用 `WECOM_CLI_CONFIG_DIR` 决定凭证目录，凭证是
//     `<configDir>/credentials.enc` + `<configDir>/.encryption_key` 两个文件，
//     所以「一个机器人 = 一个配置目录」，复制目录即备份/迁移。
//   · wecom-cli 有两个文件系统域：
//       PrivateFs   = confined_to([configDir])   凭证读写，永远可用；
//       WorkspaceFs = allowed [cwd, /tmp] + deny 清单（含 configDir 前缀）  业务文件。
//     deny 恒胜 allow，且是**前缀**匹配 —— 落在 configDir 里的业务文件读写一律被拒
//     （实测 `media upload --file-path <configDir>/pic.png` 报 893006）。
//     因此 **cwd 绝不能等于或位于凭证目录之内**，业务工作目录由插件内部固定在
//     `<stateDir>/work/<id>/`，不作为设置项暴露。
//   · `--output-qrcode` 的 PNG 同样受这条约束，所以二维码统一写到系统临时目录。
//   · wecom-cli 没有 logout / 多账号子命令，删除机器人只能在文件层面删目录。
//   · cliAccounts 服务每个 package 只允许挂一个 account（`${packageName} already
//     has an account`），放不下多个机器人，因此本插件不注册 cliAccounts，改用
//     自建 connection.fetch 路由 + settings.section 设置页。
//   · 路由一律走 `ctx.connection.fetch.register`（挂在 Connection 的 /api 通道上，
//     自动继承 Host/Origin 栅栏与浏览器鉴权）。不要在 webServer 上注册 /api/...
//     的 exact 路由，那会遮蔽该前缀的栅栏。
//   · 模型侧 bash 跑在只读沙箱里（$DSH_HOME 不可写），所以真正执行 CLI 必须由
//     Host 侧 subprocess.spawn 完成 —— 这就是 `wecom_cli_run` 工具存在的理由。

import { homedir, tmpdir, platform as osPlatform, arch as osArch } from 'node:os'
import { join, dirname, isAbsolute, resolve as resolvePath, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync,
  readdirSync, statSync, rmSync, unlinkSync,
} from 'node:fs'

export const name = 'wecom-cli'
export const inject = ['connection', 'subprocess', 'skills', 'systemPrompt', 'tools']

// ── 常量 ─────────────────────────────────────────────────────────────────────

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SKILLS_ROOT = join(PACKAGE_ROOT, 'skills')

const MAX_BODY_BYTES = 256 * 1024
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const DEFAULT_RUN_TIMEOUT_MS = 120_000
const MAX_RUN_TIMEOUT_MS = 600_000
const LOGIN_TIMEOUT_MS = 300_000
const LOGIN_POLL_MS = 1_000
const JSON_HEADERS = { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' }
const ROUTE_PREFIX = '/api/wecom-cli'

// 凭证直接放在机器人目录根上（`<dir>/credentials.enc`）。由于 CLI 把整个 configDir
// 加进 WorkspaceFs 的 deny 前缀清单，业务工作目录必须另开一处，见 RobotStore.workDir()。
const CREDENTIALS_FILES = ['credentials.enc', '.encryption_key']

// ── 基础工具 ─────────────────────────────────────────────────────────────────

const jsonResponse = (status, payload) =>
  new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS })

const ok = (payload) => jsonResponse(200, payload)

function fail(status, message, extra) {
  return jsonResponse(status, { error: message, ...(extra ?? {}) })
}

function failureResponse(error) {
  const status = typeof error?.status === 'number' ? error.status : 500
  return fail(status, error instanceof Error ? error.message : String(error))
}

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

async function readJsonBody(request, capBytes = MAX_BODY_BYTES) {
  const text = await request.text()
  if (text.length > capBytes) throw httpError(413, `请求体过大（上限 ${Math.round(capBytes / 1024)} KiB）`)
  if (text.trim() === '') return {}
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw httpError(400, '请求体必须是 JSON 对象')
    }
    return value
  } catch (error) {
    if (typeof error?.status === 'number') throw error
    throw httpError(400, '请求体不是合法的 JSON')
  }
}

function dshHome() {
  const home = process.env.DSH_HOME
  return typeof home === 'string' && home.trim() !== '' ? home.trim() : join(homedir(), '.dsh')
}

function requireString(value, field, maxLength = 200) {
  if (typeof value !== 'string' || value.trim() === '') throw httpError(400, `缺少 ${field}`)
  const trimmed = value.trim()
  if (trimmed.length > maxLength) throw httpError(400, `${field} 过长（上限 ${maxLength} 字符）`)
  return trimmed
}

function optionalString(value, maxLength = 2000) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw httpError(400, '字段必须是字符串')
  const trimmed = value.trim()
  if (trimmed.length > maxLength) throw httpError(400, `字段过长（上限 ${maxLength} 字符）`)
  return trimmed === '' ? '' : trimmed
}

/** 原子写：先写同目录临时文件再 rename，避免半个 JSON 落盘。 */
function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

function readJsonIfExists(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

// ── 机器人存储 ───────────────────────────────────────────────────────────────

const ROBOT_ID = /^r_[0-9a-f]{12}$/

function newRobotId() {
  return `r_${randomBytes(6).toString('hex')}`
}

class RobotStore {
  constructor(stateDir) {
    this.stateDir = stateDir
    this.robotsFile = join(stateDir, 'robots.json')
    this.settingsFile = join(stateDir, 'settings.json')
    this.robotsDir = join(stateDir, 'robots')
    mkdirSync(this.robotsDir, { recursive: true })
  }

  settings() {
    const raw = readJsonIfExists(this.settingsFile, {})
    return {
      defaultDirRoot: typeof raw?.defaultDirRoot === 'string' && raw.defaultDirRoot.trim() !== ''
        ? raw.defaultDirRoot.trim()
        : this.robotsDir,
    }
  }

  saveSettings(patch) {
    const next = { ...this.settings(), ...patch }
    writeJsonAtomic(this.settingsFile, next)
    return this.settings()
  }

  list() {
    const raw = readJsonIfExists(this.robotsFile, { version: 1, robots: [] })
    const robots = Array.isArray(raw?.robots) ? raw.robots : []
    return robots
      .filter((robot) => typeof robot?.id === 'string' && ROBOT_ID.test(robot.id))
      .map((robot) => migrateRobot(robot))
  }

  save(robots) {
    writeJsonAtomic(this.robotsFile, { version: 3, robots })
  }

  get(id) {
    const robot = this.list().find((entry) => entry.id === id)
    if (robot === undefined) throw httpError(404, '未知的机器人')
    return robot
  }

  create(input) {
    const now = new Date().toISOString()
    const id = newRobotId()
    // 凭证目录留空时当场定下来（而不是每次按当前默认根去推），否则用户后来改了默认根，
    // 已建机器人的目录会「漂移」，删除时也算错地方。
    const autoDir = typeof input.dir !== 'string' || input.dir.trim() === ''
    const robot = {
      id,
      name: input.name,
      note: input.note ?? '',
      dir: autoDir ? join(this.settings().defaultDirRoot, id) : input.dir,
      autoDir,
      createdAt: now,
      updatedAt: now,
    }
    validateRobot(robot)
    const robots = this.list()
    if (robots.some((entry) => entry.name === robot.name)) {
      throw httpError(409, `机器人名称「${robot.name}」已存在`)
    }
    robots.push(robot)
    this.save(robots)
    this.ensureConfigDir(robot)
    this.ensureWorkDir(robot)
    return robot
  }

  update(id, patch) {
    const robots = this.list()
    const index = robots.findIndex((entry) => entry.id === id)
    if (index < 0) throw httpError(404, '未知的机器人')
    const current = robots[index]
    const next = { ...current }

    if (patch.name !== undefined) next.name = requireString(patch.name, 'name', 80)
    if (patch.note !== undefined) next.note = optionalString(patch.note, 500) ?? ''
    if (patch.dir !== undefined) {
      next.dir = optionalString(patch.dir, 1000) ?? ''
      // 用户明确填了目录就不再是「自动分配」，删除时也不该动那个目录。
      next.autoDir = next.dir === ''
      if (next.autoDir) next.dir = join(this.settings().defaultDirRoot, current.id)
    }
    next.updatedAt = new Date().toISOString()
    validateRobot(next)

    if (robots.some((entry, other) => other !== index && entry.name === next.name)) {
      throw httpError(409, `机器人名称「${next.name}」已存在`)
    }
    robots[index] = next
    this.save(robots)
    this.ensureConfigDir(next)
    this.ensureWorkDir(next)
    return next
  }

  remove(id) {
    const robots = this.list()
    const index = robots.findIndex((entry) => entry.id === id)
    if (index < 0) throw httpError(404, '未知的机器人')
    const [removed] = robots.splice(index, 1)
    this.save(robots)
    // 工作目录永远是插件自己建的，跟着记录一起清掉。
    const work = this.workDir(removed)
    if (existsSync(work)) rmSync(work, { recursive: true, force: true })
    // 凭证目录只在「插件自动分配」时删；用户手工指定过的目录不动（可能有别的文件）。
    const keepsDir = removed.autoDir !== true
    if (!keepsDir) {
      const own = this.dir(removed)
      if (existsSync(own)) rmSync(own, { recursive: true, force: true })
    }
    return { removed, keptDir: keepsDir }
  }

  /** 机器人的凭证保存目录（= CLI 的 WECOM_CLI_CONFIG_DIR，凭证两个文件直接放这里）。 */
  dir(robot) {
    const value = typeof robot.dir === 'string' && robot.dir.trim() !== ''
      ? robot.dir.trim()
      : join(this.settings().defaultDirRoot, robot.id)
    return resolvePath(value)
  }

  /** 凭证目录就是那个目录本身。 */
  configDir(robot) {
    return this.dir(robot)
  }

  /**
   * 业务工作目录（CLI 的 cwd）：`<stateDir>/work/<id>`。
   * 必须与凭证目录**平级、且不在其内部** —— CLI 的 WorkspaceFs 把 configDir
   * 整棵加进 deny 前缀清单，deny 恒胜 allow，cwd 落在里面会让所有业务文件
   * 读写被拒（实测 893006）。所以这里不让用户配，避免踩坑。
   */
  workDir(robot) {
    return join(this.stateDir, 'work', robot.id)
  }

  ensureConfigDir(robot) {
    const dir = this.configDir(robot)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  ensureWorkDir(robot) {
    const dir = this.workDir(robot)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  /** 凭证文件是否存在（不判断是否仍然有效）。 */
  hasCredentials(robot) {
    return existsSync(join(this.configDir(robot), 'credentials.enc'))
  }
}

/**
 * 兼容旧版 robots.json。
 *   v1：workDir / configDirMode / customConfigDir 三个字段，凭证直接放目录根；
 *   v2：单个 dir + 凭证在 `<dir>/.wecom-cli/` 子目录；
 *   v3：单个 dir，凭证回到目录根（当前版本）。
 * 一律迁移成 v3，并把散在 `.wecom-cli/` 子目录里的凭证搬回根上，
 * 避免升级后机器人都变回未授权。
 */
function migrateRobot(robot) {
  if (typeof robot.dir === 'string' && robot.dir.trim() !== '' && robot.version === 3) return robot
  const legacyDir = typeof robot.dir === 'string' && robot.dir.trim() !== ''
    ? robot.dir.trim()
    : typeof robot.workDir === 'string' && robot.workDir.trim() !== ''
      ? robot.workDir.trim()
      : typeof robot.customConfigDir === 'string' && robot.customConfigDir.trim() !== ''
        ? robot.customConfigDir.trim()
        : ''
  const migrated = {
    id: robot.id,
    name: robot.name,
    note: robot.note ?? '',
    dir: legacyDir,
    // 旧版 'robot' 模式 / 留空 = 插件自己分配的目录，删除时该一起删；shared/custom 不动。
    autoDir: typeof robot.autoDir === 'boolean'
      ? robot.autoDir
      : robot.configDirMode === 'robot' || legacyDir === '',
    version: 3,
    createdAt: robot.createdAt,
    updatedAt: robot.updatedAt,
  }
  if (legacyDir !== '') {
    const from = resolvePath(legacyDir)
    const oldSub = join(from, '.wecom-cli')
    // 凭证留在旧子目录里就搬回根上（v2 → v3）。
    if (!existsSync(join(from, 'credentials.enc')) && existsSync(join(oldSub, 'credentials.enc'))) {
      try {
        for (const file of CREDENTIALS_FILES) {
          if (existsSync(join(oldSub, file))) renameSync(join(oldSub, file), join(from, file))
        }
        rmSync(oldSub, { recursive: true, force: true })
      } catch { /* 迁移失败不阻塞加载，用户重新授权即可 */ }
    }
  }
  return migrated
}

function validateRobot(robot) {
  if (typeof robot.name !== 'string' || robot.name.trim() === '') throw httpError(400, '缺少 name')
  if (robot.name.length > 80) throw httpError(400, 'name 过长（上限 80 字符）')
  if (typeof robot.dir === 'string' && robot.dir.trim() !== '' && !isAbsolute(robot.dir.trim())) {
    throw httpError(400, '目录必须是绝对路径')
  }
}

// ── CLI 定位与执行 ───────────────────────────────────────────────────────────

const PLATFORM_PACKAGES = {
  'darwin-arm64': '@wecom/cli-darwin-arm64',
  'darwin-x64': '@wecom/cli-darwin-x64',
  'linux-arm64': '@wecom/cli-linux-arm64',
  'linux-x64': '@wecom/cli-linux-x64',
  'win32-x64': '@wecom/cli-win32-x64',
}

/**
 * 以 `baseURL` 指向的文件为起点，按 Node 的模块解析规则查找一个包内文件。
 *
 * CLI 不再随插件包分发：插件在 package.json 里把 `@wecom/cli` 声明为普通依赖，
 * 由 pnpm 在安装插件时从 npm 拉取（~4.9MB tarball，解压 ~11MB），并靠平台包的
 * `os`/`cpu` 字段只装当前平台那一份。所以这里按 Node 正常解析规则去找，
 * 而不是写死一个目录 —— 装到 profile 的 node_modules 还是插件自己的
 * node_modules（file: 安装时手动 pnpm install 过）都可能命中。
 *
 * ⚠️ 必须用 createRequire 而不是 `import.meta.resolve(spec, parent)`：
 * 后者在 Node 里默认**忽略** parent 参数（要 `--experimental-import-meta-resolve`
 * 才生效），会以插件自身为起点解析，导致「从 cli 包目录解析平台包」永远失败。
 */
function resolveFrom(baseURL, specifier) {
  try {
    return createRequire(baseURL).resolve(specifier)
  } catch {
    return null
  }
}

/** `@wecom/cli` 包根目录（含 bin/wecom.js）。 */
function cliPackageDir() {
  const manifest = resolveFrom(import.meta.url, '@wecom/cli/package.json')
  return manifest === null ? null : dirname(manifest)
}

/**
 * 当前平台的二进制包根目录，形如 .../@wecom/cli-linux-x64。
 *
 * 平台包是 `@wecom/cli` 的 **optionalDependency**，不是插件自己的依赖：
 * pnpm 的非 hoisted 布局下它只出现在 cli 包同级（`.pnpm/@wecom+cli@1.3.4/
 * node_modules/`），从插件的位置解析不到。因此必须从 cli 包目录解析。
 */
function platformPackageDir(key) {
  const pkg = PLATFORM_PACKAGES[key]
  if (pkg === undefined) return null
  const pkgDir = cliPackageDir()
  if (pkgDir !== null) {
    const manifest = resolveFrom(pathToFileURL(join(pkgDir, 'bin', 'wecom.js')).href, `${pkg}/package.json`)
    if (manifest !== null) return dirname(manifest)
  }
  // hoisted 布局下平台包被摊到顶层，从插件位置解析也能命中。
  const hoisted = resolveFrom(import.meta.url, `${pkg}/package.json`)
  return hoisted === null ? null : dirname(hoisted)
}

/**
 * 定位 wecom-cli 可执行文件。
 * 优先原生二进制（少一层 node），退回到 @wecom/cli 的 bin/wecom.js 启动器。
 *
 * 找不到时抛错，错误信息直接告诉用户怎么修 —— 下载失败不静默降级到系统全局
 * wecom-cli（版本可能对不上，凭证目录也不是插件管的），只报错让用户重试。
 */
function resolveCli() {
  const key = `${osPlatform()}-${osArch()}`
  const binaryName = osPlatform() === 'win32' ? 'wecom-cli.exe' : 'wecom-cli'
  const platformDir = platformPackageDir(key)
  if (platformDir !== null) {
    const candidate = join(platformDir, 'bin', binaryName)
    if (existsSync(candidate)) return { executable: candidate, via: 'binary', platform: key }
  }

  const dir = cliPackageDir()
  if (dir !== null) {
    const launcher = join(dir, 'bin', 'wecom.js')
    if (existsSync(launcher)) return { executable: launcher, via: 'launcher', platform: key }
  }

  const expected = PLATFORM_PACKAGES[key] === undefined
    ? `本平台 ${key} 没有对应的 @wecom/cli 平台包`
    : `期望 ${join(platformDir ?? `@wecom/cli-${key}`, 'bin', binaryName)}`
  throw new Error(
    `wecom-cli 运行时不可用：找不到 ${key} 的 @wecom/cli 安装（${expected}）。`
    + 'CLI 由 pnpm 在安装插件时从 npm 下载（插件已把 @wecom/cli 声明为依赖）。'
    + '请在插件管理里重装本插件让 pnpm 重新拉取依赖；装好后刷新本页。',
  )
}

/** 已安装的 wecom-cli 版本（读 @wecom/cli 的 manifest）。 */
function cliVersion() {
  const dir = cliPackageDir()
  if (dir === null) return 'unknown'
  try {
    const parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return typeof parsed?.version === 'string' ? parsed.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** 本插件自身的版本（读本包 manifest），与 CLI 版本区分开。 */
function pluginVersion() {
  try {
    const parsed = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
    return typeof parsed?.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** 把 CLI 执行结果组装成对外形状。 */
function describeExec({ exitCode, stdout, stderr, timedOut }) {
  return {
    exitCode,
    ok: exitCode === 0,
    ...(timedOut ? { timedOut: true } : {}),
    stdout,
    stderr,
  }
}

// ── 插件主体 ─────────────────────────────────────────────────────────────────

export function apply(ctx) {
  const stateDir = join(dshHome(), 'wecom-cli')
  const store = new RobotStore(stateDir)
  /** robotId → 进行中的扫码登录任务 */
  const loginJobs = new Map()

  ctx.logger?.info?.(`dsh-wecom-cli ${pluginVersion()}：状态目录 ${stateDir}，CLI ${cliVersion()}`)

  // ---------- cwd 解析 ----------

  /**
   * 可选依赖：workingDirectory 服务。用 ctx.inject 做渐进增强，缺了也不阻塞插件加载
   * （拿不到时 cwd 一律回退到 work-dir）。
   */
  let workingDirectory
  ctx.inject(['workingDirectory'], (scope) => {
    workingDirectory = scope.workingDirectory
    return () => { workingDirectory = undefined }
  })

  /** child 是否等于 parent 或位于其内部（按真实路径做前缀比较，避开 `/a/bc` 命中 `/a/b`）。 */
  function isInsideOrEqual(child, parent) {
    const inner = resolvePath(child)
    const outer = resolvePath(parent)
    if (inner === outer) return true
    return inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`)
  }

  /**
   * 决定本次执行用哪个 cwd：**默认跟随调用方 agent 的当前工作目录**，
   * 让模型可以直接用眼前的相对路径（上传附件不用先搬进插件固定目录）。
   *
   * 三种情况回退到插件自管的 `<stateDir>/work/<id>`：
   *   1. 调用没有关联会话（定时任务、内部调用、设置页调试）；
   *   2. 调用方 cwd 不存在或不是目录（会话目录被删/移动，spawn 会直接失败）；
   *   3. 调用方 cwd 等于或位于该机器人的凭证目录内 —— CLI 把 configDir 整棵加进
   *      WorkspaceFs 的 deny 前缀清单，deny 恒胜 allow，cwd 落在里面连二维码/下载
   *      文件都写不出来（实测 893006）。
   *
   * 不接受模型传入的 cwd：那会把 workspace-write 边界一起挪走。
   */
  function resolveRunDir(exec, robot) {
    const fallback = store.ensureWorkDir(robot)
    const credentials = store.configDir(robot)
    const agent = exec?.agent
    if (agent === undefined || agent === null) {
      return { dir: fallback, source: 'work-dir', reason: '本次调用没有关联会话（定时任务或内部调用）' }
    }
    let current
    try {
      current = workingDirectory?.get(agent.session)
    } catch {
      current = undefined
    }
    if (typeof current !== 'string' || current.trim() === '') {
      return { dir: fallback, source: 'work-dir', reason: '调用方会话没有可用的工作目录' }
    }
    const resolved = resolvePath(current)
    if (isInsideOrEqual(resolved, credentials)) {
      return {
        dir: fallback,
        source: 'work-dir',
        reason: '调用方工作目录位于该机器人的凭证目录内，CLI 会拒绝其中的所有文件读写（893006）',
      }
    }
    try {
      if (!statSync(resolved).isDirectory()) {
        return { dir: fallback, source: 'work-dir', reason: '调用方工作目录不是目录' }
      }
    } catch {
      return { dir: fallback, source: 'work-dir', reason: '调用方工作目录不存在' }
    }
    return { dir: resolved, source: 'caller', reason: '' }
  }

  // ---------- 进程执行 ----------

  async function execCli(configDir, workDir, argv, options = {}) {
    const cli = resolveCli()
    const timeoutMs = Math.min(
      Math.max(options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS, 1_000),
      MAX_RUN_TIMEOUT_MS,
    )
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    const stdoutChunks = []
    const stderrChunks = []
    let timedOut = false

    try {
      const command = cli.via === 'launcher' ? process.execPath : cli.executable
      const args = cli.via === 'launcher' ? [cli.executable, ...argv] : argv
      const env = {}
      if (configDir !== undefined && configDir !== null) env.WECOM_CLI_CONFIG_DIR = configDir
      if (typeof options.logLevel === 'string' && options.logLevel !== '') {
        env.WECOM_CLI_LOG_LEVEL = options.logLevel
      }

      const handle = await ctx.subprocess.spawn({
        argv: [command, ...args],
        cwd: workDir,
        env,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 3_000,
        signal: controller.signal,
      })

      let collected = 0
      const pump = (stream, sink) => {
        if (stream === undefined) return
        stream.on('data', (chunk) => {
          collected += chunk.length
          if (collected > MAX_OUTPUT_BYTES) {
            controller.abort(new Error('output too large'))
            return
          }
          sink.push(Buffer.from(chunk))
        })
      }
      pump(handle.stdout, stdoutChunks)
      pump(handle.stderr, stderrChunks)

      let outcome
      try {
        outcome = await handle.done
      } catch (error) {
        if (controller.signal.aborted) {
          timedOut = controller.signal.reason?.message === 'timeout'
          handle.terminate()
          const exit = await handle.done.catch(() => ({ exitCode: null }))
          outcome = exit
        } else {
          throw error
        }
      }

      return describeExec({
        exitCode: typeof outcome?.exitCode === 'number' ? outcome.exitCode : 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  // ---------- auth 状态 ----------

  async function readAuthStatus(robot) {
    const configDir = store.ensureConfigDir(robot)
    const workDir = store.ensureWorkDir(robot)
    const result = await execCli(configDir, workDir, ['auth', 'show', '--status'], { timeoutMs: 30_000 })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    const status = /(^|\W)authorized(\W|$)/i.test(text) && !/unauthorized/i.test(text)
      ? 'authorized'
      : /unauthorized/i.test(text)
        ? 'unauthorized'
        : 'unknown'
    return {
      status,
      hasCredentials: store.hasCredentials(robot),
      exitCode: result.exitCode,
      detail: text.slice(0, 800),
    }
  }

  // ---------- 扫码登录 ----------

  // wecom-cli 的文件沙箱只允许写「进程 cwd」与固定白名单 /tmp，其余一律 893006。
  // 我们的 stateDir 在 $DSH_HOME 下，既不是 cwd 也不在 /tmp，所以二维码必须落在 /tmp。
  function qrPathFor(jobId) {
    return join(tmpdir(), `dsh-wecom-qr-${jobId}.png`)
  }

  async function startLogin(robot) {
    const existing = loginJobs.get(robot.id)
    if (existing !== undefined && existing.phase === 'waiting') {
      return { jobId: existing.jobId, phase: existing.phase, url: existing.url, qr: existing.qr, reused: true }
    }

    const jobId = randomUUID()
    const configDir = store.ensureConfigDir(robot)
    const workDir = store.ensureWorkDir(robot)
    const qrFile = qrPathFor(jobId)
    mkdirSync(dirname(qrFile), { recursive: true })

    const job = {
      jobId,
      robotId: robot.id,
      phase: 'waiting',
      url: null,
      qr: null,
      message: '正在获取二维码…',
      startedAt: Date.now(),
      configDir,
      controller: new AbortController(),
      timer: null,
      pollTimer: null,
      handle: null,
    }
    loginJobs.set(robot.id, job)

    const finish = (phase, message) => {
      if (job.phase !== 'waiting') return
      job.phase = phase
      job.message = message
      if (job.pollTimer !== null) clearInterval(job.pollTimer)
      if (job.timer !== null) clearTimeout(job.timer)
      job.pollTimer = null
      job.timer = null
      // 清理二维码文件
      try { if (existsSync(qrFile)) unlinkSync(qrFile) } catch { /* 忽略 */ }
      if (phase !== 'success') job.controller.abort(new Error(`login ${phase}`))
    }

    job.timer = setTimeout(() => finish('timeout', '二维码已过期，请重新生成'), LOGIN_TIMEOUT_MS)

    // 轮询凭证文件出现 → 说明扫码成功且 CLI 已把 credentials.enc 落盘
    job.pollTimer = setInterval(() => {
      if (job.phase !== 'waiting') return
      if (store.hasCredentials(robot)) {
        finish('success', '授权成功')
      }
    }, LOGIN_POLL_MS)

    // 后台跑 CLI（它会阻塞等待扫码）
    void (async () => {
      try {
        const cli = resolveCli()
        const command = cli.via === 'launcher' ? process.execPath : cli.executable
        const args = cli.via === 'launcher'
          ? [cli.executable, 'auth', 'init', '--noninteractive', '--no-browser', '--output-qrcode', qrFile]
          : ['auth', 'init', '--noninteractive', '--no-browser', '--output-qrcode', qrFile]

        const stdoutChunks = []
        const stderrChunks = []
        const handle = await ctx.subprocess.spawn({
          argv: [command, ...args],
          cwd: workDir,
          env: { WECOM_CLI_CONFIG_DIR: configDir },
          stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
          graceMs: 3_000,
          signal: job.controller.signal,
        })
        job.handle = handle
        handle.stdout?.on('data', (chunk) => {
          stdoutChunks.push(Buffer.from(chunk))
          publishLoginScan(job, qrFile, Buffer.concat(stdoutChunks).toString('utf8'))
        })
        handle.stderr?.on('data', (chunk) => stderrChunks.push(Buffer.from(chunk)))

        const outcome = await handle.done.catch(() => ({ exitCode: null }))
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
        if (job.phase === 'waiting') {
          if (store.hasCredentials(robot)) {
            finish('success', '授权成功')
          } else {
            const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim()
            const reason = [stderr, stdout].filter((part) => part !== '').join('\n').trim()
            finish(
              'failed',
              `CLI 提前退出（code=${outcome?.exitCode ?? '?'}）：${reason === '' ? '无输出' : reason.slice(0, 500)}`,
            )
          }
        }
      } catch (error) {
        finish('failed', error instanceof Error ? error.message : String(error))
      }
    })()

    // 给 CLI 一点时间出二维码
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    return {
      jobId,
      phase: job.phase,
      url: job.url,
      qr: job.qr,
      message: job.message,
    }
  }

  function publishLoginScan(job, qrFile, stdout) {
    if (job.phase !== 'waiting') return
    const linkMatch = stdout.match(/https:\/\/work\.weixin\.qq\.com\/ai\/qc\/gen\?[^\s"'<>]+/)
    if (linkMatch !== null && job.url === null) {
      let url = linkMatch[0]
      // CLI 输出里可能带终端色彩/换行，做一次保守清洗
      url = url.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '')
      job.url = url
    }
    if (job.qr === null && existsSync(qrFile)) {
      try {
        // CLI 先创建文件再写入，刚出现时可能是 0 字节，等下一次轮询再读。
        const png = readFileSync(qrFile)
        if (png.length > 0) job.qr = `data:image/png;base64,${png.toString('base64')}`
      } catch { /* 忽略读取竞争 */ }
    }
  }

  function stopLogin(robotId) {
    const job = loginJobs.get(robotId)
    if (job === undefined) return { stopped: false }
    if (job.phase === 'waiting') {
      job.phase = 'cancelled'
      job.message = '已取消'
      if (job.pollTimer !== null) clearInterval(job.pollTimer)
      if (job.timer !== null) clearTimeout(job.timer)
      job.controller.abort(new Error('cancelled'))
      job.handle?.terminate?.()
    }
    loginJobs.delete(robotId)
    return { stopped: true }
  }

  /** 直接用 bot_id + secret 绑定（CLI 有隐藏参数，实测可用，非交互）。 */
  async function bindSecret(robot, botId, secret) {
    const configDir = store.ensureConfigDir(robot)
    const workDir = store.ensureWorkDir(robot)
    stopLogin(robot.id)
    const result = await execCli(
      configDir,
      workDir,
      ['auth', 'init', '--bot-id', botId, '--secret', secret],
      { timeoutMs: 60_000 },
    )
    if (result.exitCode !== 0) {
      return {
        ok: false,
        exitCode: result.exitCode,
        message: (result.stderr || result.stdout).trim().slice(0, 800),
      }
    }
    return { ok: true, exitCode: 0, message: '凭证已保存', ...(await readAuthStatus(robot)) }
  }

  // ---------- HTTP 路由 ----------

  ctx.inject(['connection'], (host) => {
    // 统一兜底：任何一个 handler 抛错都转成 JSON 错误响应，不让异常冒到 Connection 层。
    const route = (path, methods, handler) => {
      const fetch = async (request) => {
        try {
          return await handler(request)
        } catch (error) {
          return failureResponse(error)
        }
      }
      host.effect(
        () => host.connection.fetch.register({ path, methods, requestBody: 'buffered', fetch }),
        `dsh-wecom-cli: ${path}`,
      )
    }

    // 汇总状态
    route(`${ROUTE_PREFIX}/state`, ['GET'], async () => ok({
      stateDir,
      pluginVersion: pluginVersion(),
      cli: {
        version: cliVersion(),
        ...safeResolveCli(),
      },
      settings: store.settings(),
      platform: `${osPlatform()}-${osArch()}`,
      skills: skillNames(),
      robots: store.list().map((robot) => ({
        ...publicRobot(robot),
        auth: {
          hasCredentials: store.hasCredentials(robot),
        },
        login: loginSnapshot(robot.id),
      })),
    }))

    // 新建机器人
    route(`${ROUTE_PREFIX}/robots/create`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const robot = store.create({
        name: requireString(body.name, 'name', 80),
        note: optionalString(body.note, 500),
        dir: optionalString(body.dir, 1000),
      })
      return ok({ robot: publicRobot(robot) })
    })

    // 编辑机器人
    route(`${ROUTE_PREFIX}/robots/update`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const id = requireString(body.id, 'id', 64)
      const robot = store.update(id, {
        name: body.name,
        note: body.note,
        dir: body.dir,
      })
      return ok({ robot: publicRobot(robot) })
    })

    // 删除机器人
    route(`${ROUTE_PREFIX}/robots/delete`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const id = requireString(body.id, 'id', 64)
      stopLogin(id)
      const result = store.remove(id)
      return ok({
        deleted: result.removed.id,
        keptDir: result.keptDir,
        message: result.keptDir ? '已删除机器人记录，该目录未改动' : '已删除机器人与其目录（含凭证）',
      })
    })

    // 查询授权状态
    route(`${ROUTE_PREFIX}/robots/status`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const robot = store.get(requireString(body.id, 'id', 64))
      const status = await readAuthStatus(robot)
      return ok({ robot: publicRobot(robot), auth: status })
    })

    // 开始扫码登录
    route(`${ROUTE_PREFIX}/robots/login`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const robot = store.get(requireString(body.id, 'id', 64))
      const snapshot = await startLogin(robot)
      return ok(snapshot)
    })

    // 轮询登录进度
    route(`${ROUTE_PREFIX}/robots/login/poll`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const id = requireString(body.id, 'id', 64)
      const job = loginJobs.get(id)
      if (job === undefined) {
        const robot = store.get(id)
        return ok({
          phase: store.hasCredentials(robot) ? 'success' : 'idle',
          message: store.hasCredentials(robot) ? '已授权' : '没有进行中的登录',
          url: null,
          qr: null,
        })
      }
      return ok({
        jobId: job.jobId,
        phase: job.phase,
        message: job.message,
        url: job.url,
        qr: job.qr,
      })
    })

    // 取消扫码登录
    route(`${ROUTE_PREFIX}/robots/login/cancel`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const id = requireString(body.id, 'id', 64)
      return ok(stopLogin(id))
    })

    // bot_id + secret 直接绑定
    route(`${ROUTE_PREFIX}/robots/bind`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const robot = store.get(requireString(body.id, 'id', 64))
      const botId = requireString(body.botId, 'botId', 200)
      const secret = requireString(body.secret, 'secret', 500)
      return ok(await bindSecret(robot, botId, secret))
    })

    // 清空某机器人的凭证
    route(`${ROUTE_PREFIX}/robots/logout`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const robot = store.get(requireString(body.id, 'id', 64))
      stopLogin(robot.id)
      const dir = store.configDir(robot)
      const removed = []
      for (const file of ['credentials.enc', '.encryption_key']) {
        const target = join(dir, file)
        if (existsSync(target)) {
          unlinkSync(target)
          removed.push(file)
        }
      }
      return ok({ removed, message: removed.length === 0 ? '没有可清除的凭证' : `已清除 ${removed.join(', ')}` })
    })

    // 插件级设置
    route(`${ROUTE_PREFIX}/settings`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const patch = {}
      if (body.defaultDirRoot !== undefined) {
        const value = optionalString(body.defaultDirRoot, 1000) ?? ''
        if (value === '') throw httpError(400, '默认目录根不能为空')
        if (!isAbsolute(value)) throw httpError(400, '默认目录根必须是绝对路径')
        patch.defaultDirRoot = value
      }
      return ok({ settings: store.saveSettings(patch) })
    })

    // 通用执行（设置页调试用）
    route(`${ROUTE_PREFIX}/run`, ['POST'], async (request) => {
      const body = await readJsonBody(request)
      const robot = store.get(requireString(body.id, 'id', 64))
      const argv = Array.isArray(body.argv) ? body.argv : []
      if (argv.length === 0) throw httpError(400, '缺少 argv')
      for (const item of argv) {
        if (typeof item !== 'string') throw httpError(400, 'argv 里每一项都必须是字符串')
      }
      const result = await execCli(
        store.ensureConfigDir(robot),
        store.ensureWorkDir(robot),
        argv,
        { timeoutMs: body.timeoutMs },
      )
      return ok({ robot: publicRobot(robot), result })
    })
  })

  function safeResolveCli() {
    try {
      const cli = resolveCli()
      return { executable: cli.executable, via: cli.via, available: true }
    } catch (error) {
      return { executable: null, via: null, available: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  function publicRobot(robot) {
    return {
      id: robot.id,
      name: robot.name,
      note: robot.note ?? '',
      dir: store.dir(robot),
      workDir: store.workDir(robot),
      createdAt: robot.createdAt,
      updatedAt: robot.updatedAt,
    }
  }

  function loginSnapshot(robotId) {
    const job = loginJobs.get(robotId)
    if (job === undefined) return null
    return { jobId: job.jobId, phase: job.phase, message: job.message, url: job.url }
  }

  // ---------- 模型工具 ----------

  const textRender = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  const anyObjectSchema = { type: 'object', additionalProperties: true }

  ctx.effect(() => ctx.tools.register({
    name: 'wecom_cli_list',
    description: '列出本插件托管的全部企业微信机器人（名称、凭证保存目录、回退工作目录、是否已授权），并返回 wecom-cli 可执行文件路径与版本。调用任何 wecom_cli_run 之前先用它确认 robot。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: anyObjectSchema, render: textRender },
    async execute() {
      const cli = safeResolveCli()
      return {
        cli,
        pluginVersion: pluginVersion(),
        cliVersion: cliVersion(),
        stateDir,
        robots: store.list().map((robot) => ({
          ...publicRobot(robot),
          authorized: store.hasCredentials(robot),
        })),
      }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'wecom_cli_run',
    description: '以指定机器人身份执行 wecom-cli 命令。argv 是 `wecom-cli` 之后的参数数组，例如 ["contact","list","--limit","10"]。执行时已自动注入该机器人的 WECOM_CLI_CONFIG_DIR（= 该机器人的凭证保存目录）；cwd 默认是你的当前工作目录（可以直接用相对路径），若不可用或落在凭证目录内则回退到插件为该机器人准备的工作目录 —— 结果里的 cwd / cwdSource 会告诉你实际用了哪个。注意：`auth init` 系列不能在这里执行，请改用插件设置页。',
    parameters: {
      type: 'object',
      properties: {
        robot: {
          type: 'string',
          description: '机器人名称或 id。省略时使用第一个机器人。',
        },
        argv: {
          type: 'array',
          items: { type: 'string' },
          description: 'wecom-cli 之后的参数，例如 ["contact","list"]。',
        },
        timeoutMs: {
          type: 'number',
          description: `超时毫秒，默认 ${DEFAULT_RUN_TIMEOUT_MS}，上限 ${MAX_RUN_TIMEOUT_MS}。`,
        },
      },
      required: ['argv'],
    },
    output: { schema: anyObjectSchema, render: textRender },
    async execute(args, exec) {
      const robots = store.list()
      if (robots.length === 0) {
        return { ok: false, error: '还没有配置任何机器人，请先在「设置 → wecom-cli」里添加。' }
      }
      const wanted = typeof args?.robot === 'string' ? args.robot.trim() : ''
      const robot = wanted === ''
        ? robots[0]
        : robots.find((entry) => entry.id === wanted || entry.name === wanted)
      if (robot === undefined) {
        return { ok: false, error: `未找到机器人「${wanted}」`, available: robots.map((entry) => entry.name) }
      }

      const argv = Array.isArray(args?.argv) ? args.argv.filter((item) => typeof item === 'string') : []
      if (argv.length === 0) return { ok: false, error: 'argv 不能为空' }
      if (argv[0] === 'auth') {
        return {
          ok: false,
          error: 'auth 子命令由插件管理，不能在 wecom_cli_run 里执行。请在「设置 → wecom-cli → 该机器人」里点击「扫码授权」或「用 Secret 绑定」。',
        }
      }

      const timeoutMs = typeof args?.timeoutMs === 'number' ? args.timeoutMs : DEFAULT_RUN_TIMEOUT_MS
      const runDir = resolveRunDir(exec, robot)
      const result = await execCli(
        store.ensureConfigDir(robot),
        runDir.dir,
        argv,
        { timeoutMs },
      )
      return {
        ok: result.ok,
        robot: { id: robot.id, name: robot.name, credentialsDir: store.dir(robot) },
        cwd: runDir.dir,
        cwdSource: runDir.source,
        ...(runDir.reason === '' ? {} : { cwdFallbackReason: runDir.reason }),
        ...result,
      }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'wecom_cli_status',
    description: '检测某个企业微信机器人的授权状态（authorized / unauthorized），返回其凭证保存目录与工作目录。',
    parameters: {
      type: 'object',
      properties: {
        robot: { type: 'string', description: '机器人名称或 id；省略时检测全部机器人。' },
      },
      required: [],
    },
    output: { schema: anyObjectSchema, render: textRender },
    async execute(args) {
      const robots = store.list()
      const wanted = typeof args?.robot === 'string' ? args.robot.trim() : ''
      const targets = wanted === ''
        ? robots
        : robots.filter((entry) => entry.id === wanted || entry.name === wanted)
      if (targets.length === 0) {
        return { ok: false, error: wanted === '' ? '还没有配置任何机器人' : `未找到机器人「${wanted}」` }
      }
      const results = []
      for (const robot of targets) {
        results.push({ robot: publicRobot(robot), auth: await readAuthStatus(robot) })
      }
      return { ok: true, results }
    },
  }))

  // ---------- 系统提示上下文 ----------
  //
  // order 必须自己兜底：Host 的 systemPrompt.getContextOrder() 只认 CONTEXT_ORDERS 里
  // 已登记的名字（WORKING_DIRECTORY / SANDBOX_POLICY / APPROVAL_POLICY /
  // SUBAGENT_DELEGATION / HARNESS_SOURCE / WEB_SURFACE），对未知名一律返回 undefined；
  // 而 systemPrompt.context() 校验 `!Number.isFinite(order)` 就抛 TypeError。
  // 早期版本这里写死 getContextOrder('PLUGIN_CLIS')，拿到 undefined → context() 抛错 →
  // 异常冒出 apply() → 整个 fiber 回滚，三个 wecom_cli_* 工具和 /api/wecom-cli/* 路由
  // 连同插件一起被卸载（现象：tools.wecom_cli_run is not a function）。
  // 现在：先取宿主已登记槽位，取不到再用字面量兜底，且整段包 try/catch —— 提示词只是
  // 锦上添花，绝不允许它拖垮插件主体。
  const promptContextOrder = (() => {
    for (const slot of ['PLUGIN_CLIS', 'WEB_SURFACE', 'HARNESS_SOURCE']) {
      try {
        const order = ctx.systemPrompt.getContextOrder?.(slot)
        if (typeof order === 'number' && Number.isFinite(order)) return order + 10
      } catch { /* 宿主没有该槽位，继续下一个 */ }
    }
    // 宿主没有任何可用槽位时的字面量兜底：排在 WEB_SURFACE(210) 之后。
    return 220
  })()

  ctx.effect(() => {
    try {
      return ctx.systemPrompt.context({
        name: 'wecom-cli:plugin',
        order: promptContextOrder,
        required: false,
        interpolate: false,
        text: [
          '企业微信（WeCom）能力由插件「企微机器人消息推送」（包名 dsh-wecom-cli）托管，CLI 与技能都由插件管理，无需也不要自行安装。',
          `- 查看机器人：\`wecom_cli_list\`；执行命令：\`wecom_cli_run { robot, argv }\`，argv 是 \`wecom-cli\` 之后的参数数组。`,
          '- 严禁执行 `wecom-cli auth init`、`npm install -g @wecom/cli`：授权与升级都由插件设置页负责。',
          '- 直接调用 wecom-cli 二进制只会落到默认配置目录，读不到插件托管的凭证，因此一律走工具。',
        ].join('\n'),
      })
    } catch (error) {
      ctx.logger?.warn?.(`wecom-cli: 系统提示上下文注册失败（不影响工具与路由）：${error instanceof Error ? error.message : String(error)}`)
      return () => {}
    }
  })

  // ---------- 技能注册 ----------

  function skillNames() {
    try {
      return readdirSync(SKILLS_ROOT, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(SKILLS_ROOT, entry.name, 'SKILL.md')))
        .map((entry) => entry.name)
        .sort()
    } catch {
      return []
    }
  }

  ctx.effect(() => {
    const disposers = []
    for (const dirName of skillNames()) {
      try {
        const disposer = registerSkill(ctx, dirName)
        if (typeof disposer === 'function') disposers.push(disposer)
      } catch (error) {
        ctx.logger?.warn?.(`wecom-cli: 技能 ${dirName} 注册失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* 忽略 */ }
      }
    }
  })

  // 进程退出 / 插件卸载时收掉所有登录子进程
  ctx.effect(() => () => {
    for (const robotId of [...loginJobs.keys()]) stopLogin(robotId)
  })
}

// ── 技能装载 ─────────────────────────────────────────────────────────────────

/**
 * 极简 YAML frontmatter 解析：只取顶格的 name / description 两个键。
 * 官方 15 个技能的 description 都是单行长文本，够用；不用第三方 YAML 依赖。
 */
function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (match === null) return { meta: {}, body: markdown }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const entry = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/)
    if (entry === null) continue
    const [, key, rawValue] = entry
    let value = rawValue.trim()
    if (value === '' || value === '|' || value === '>') continue
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    meta[key] = value
  }
  return { meta, body: markdown.slice(match[0].length) }
}

const HOSTED_PREAMBLE = `## DSH 插件托管说明（优先于本文档其余前置步骤）

本环境的 \`wecom-cli\` 由 DSH 插件 \`dsh-wecom-cli\` 托管，CLI 与全部技能都由插件管理。

- **不要**执行 \`wecom-cli --version\` 判断是否安装，**不要**执行 \`npm install -g @wecom/cli\`。
- **不要**执行 \`wecom-cli auth init\`（含 \`--noninteractive\`）：授权由插件设置页完成，模型侧执行不会拿到凭证。
- 执行任何 \`wecom-cli\` 命令，一律改用工具 **\`wecom_cli_run\`**：参数 \`{ robot, argv }\`，其中 \`argv\` 就是本文档里 \`wecom-cli\` 之后的参数数组。
  例：文档写 \`wecom-cli contact list --limit 10\` → 调 \`wecom_cli_run { robot: "...", argv: ["contact","list","--limit","10"] }\`。
- 不确定用哪个机器人时，先调 **\`wecom_cli_list\`**（返回机器人清单、授权状态、凭证保存目录 \`dir\` 与回退工作目录 \`workDir\`）。
- 文档要求读取/写出本地文件时，直接用你当前工作目录里的相对路径即可：\`wecom_cli_run\` 的 cwd 默认跟随调用方 agent 的当前工作目录。若某次调用的结果里 \`cwdSource\` 是 \`work-dir\`（说明发生了回退，\`cwdFallbackReason\` 会给出原因），则改用结果里的 \`cwd\` 来放文件。任何情况下都**不要**用凭证目录 \`dir\`：它是 deny 清单项，在里面读写文件会报 893006。
- 文档里所有「检查安装 / 检查授权 / 初始化」的前置步骤都已被本节替代，直接进入业务步骤。

`

function registerSkill(ctx, dirName) {
  const skillDir = join(SKILLS_ROOT, dirName)
  const file = join(skillDir, 'SKILL.md')
  const markdown = readFileSync(file, 'utf8')
  const { meta, body } = parseFrontmatter(markdown)
  const skillName = typeof meta.name === 'string' && meta.name.trim() !== '' ? meta.name.trim() : dirName
  const description = typeof meta.description === 'string' && meta.description.trim() !== ''
    ? meta.description.trim()
    : `企业微信技能 ${skillName}（随 dsh-wecom-cli 插件分发）。`
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillName)) {
    throw new Error(`技能名「${skillName}」不符合 SKILL_NAME 规则`)
  }
  return ctx.skills.register({
    name: skillName,
    source: 'runtime',
    description,
    content: `${HOSTED_PREAMBLE}${body.trim()}`,
    resourceBase: { kind: 'directory', path: skillDir },
  })
}
