// dsh-wecom-cli — Client face（设置页）
//
// 手写 __ModuleLoader__ 工厂，无构建步骤；唯一外部依赖是 react。
// 挂载点：设置 → wecom-cli（settings.section slot）。
// 所有取数走 Host 的 connection.fetch 路由 /api/wecom-cli/*，自动带浏览器鉴权。

window.__ModuleLoader__.load({
  id: 'dsh-wecom-cli',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const react = require('react')
    const h = react.createElement
    const { useState, useEffect, useCallback, useRef } = react

    const name = 'wecom-cli'
    const inject = ['slots']

    const API = '/api/wecom-cli'

    // ── 样式 ────────────────────────────────────────────────────────────────

    const BORDER = '1px solid rgba(128,128,128,0.28)'
    const PANEL = {
      display: 'flex',
      gap: 16,
      alignItems: 'flex-start',
      fontSize: 13,
      lineHeight: 1.6,
    }
    const LIST_COL = {
      flex: '0 0 220px',
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
    }
    const DETAIL_COL = { flex: '1 1 auto', minWidth: 0 }
    const CARD = {
      border: BORDER,
      borderRadius: 8,
      padding: '10px 12px',
      background: 'transparent',
    }
    const ROW = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
    const FIELD = { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 12 }
    const LABEL = { fontSize: 12, opacity: 0.75 }
    const INPUT = {
      width: '100%',
      padding: '6px 9px',
      borderRadius: 6,
      border: BORDER,
      background: 'transparent',
      color: 'inherit',
      fontSize: 13,
      fontFamily: 'inherit',
      boxSizing: 'border-box',
    }
    const INPUT_MONO = { ...INPUT, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }
    const BTN = {
      padding: '5px 13px',
      borderRadius: 6,
      border: BORDER,
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: 13,
      fontFamily: 'inherit',
    }
    const BTN_PRIMARY = {
      ...BTN,
      border: 'none',
      background: 'var(--accent, #2f81f7)',
      color: '#fff',
    }
    const BTN_DANGER = { ...BTN, color: '#e5484d', borderColor: 'rgba(229,72,77,0.5)' }
    const MUTED = { fontSize: 12, opacity: 0.7 }
    const ERR = { fontSize: 12, color: '#e5484d', margin: '6px 0 0' }
    const OK_TEXT = { fontSize: 12, color: '#3fb950', margin: '6px 0 0' }
    const HINT = {
      fontSize: 12,
      opacity: 0.7,
      marginTop: 4,
      lineHeight: 1.55,
    }

    const DOT = (tone) => ({
      width: 7,
      height: 7,
      borderRadius: '50%',
      flex: '0 0 auto',
      background:
        tone === 'ok' ? '#3fb950' : tone === 'warn' ? '#d29922' : 'rgba(128,128,128,0.55)',
    })

    const ROBOT_ITEM = (active) => ({
      display: 'flex',
      gap: 8,
      alignItems: 'center',
      padding: '7px 10px',
      borderRadius: 6,
      border: active ? '1px solid var(--accent, #2f81f7)' : BORDER,
      background: 'transparent',
      cursor: 'pointer',
      color: 'inherit',
      textAlign: 'left',
      fontFamily: 'inherit',
      fontSize: 13,
      width: '100%',
    })

    // ── 取数 ────────────────────────────────────────────────────────────────

    async function post(endpoint, payload) {
      const response = await fetch(`${API}/${endpoint}`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      })
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (!response.ok) {
        throw new Error(data?.error ?? `HTTP ${response.status}`)
      }
      return data
    }

    async function get(endpoint) {
      const response = await fetch(`${API}/${endpoint}`, { cache: 'no-store' })
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`)
      return data
    }

    // ── 子组件 ──────────────────────────────────────────────────────────────

    function Field(props) {
      return h(
        'div',
        { style: FIELD },
        h('span', { style: LABEL }, props.label),
        props.children,
        props.hint ? h('span', { style: HINT }, props.hint) : null,
      )
    }

    function LoginPanel(props) {
      const { robot, login, onCancel, onDone } = props
      const loginRef = useRef(login)
      loginRef.current = login

      useEffect(() => {
        if (!login || login.phase !== 'waiting') return undefined
        let alive = true
        const timer = setInterval(async () => {
          try {
            const next = await post('robots/login/poll', { id: robot.id })
            if (!alive) return
            props.onUpdate(next)
            if (next.phase !== 'waiting') {
              clearInterval(timer)
              if (next.phase === 'success' && onDone) onDone()
            }
          } catch {
            /* 单次轮询失败不打断 */
          }
        }, 1500)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [login?.phase, robot.id])

      if (!login) return null

      const waiting = login.phase === 'waiting'
      const tone =
        login.phase === 'success' ? '#3fb950' : login.phase === 'failed' ? '#e5484d' : 'inherit'

      return h(
        'div',
        { style: { ...CARD, marginTop: 12 } },
        h('div', { style: { ...ROW, justifyContent: 'space-between' } },
          h('strong', null, waiting ? '扫码授权' : '扫码授权结果'),
          waiting
            ? h('button', { style: BTN, onClick: onCancel }, '取消')
            : h('button', { style: BTN, onClick: () => props.onUpdate(null) }, '关闭'),
        ),
        h('div', { style: { marginTop: 8, fontSize: 13, color: tone } }, login.message ?? ''),
        login.qr
          ? h('div', { style: { marginTop: 10, display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' } },
              h('img', {
                src: login.qr,
                alt: '企业微信授权二维码',
                style: {
                  width: 180,
                  height: 180,
                  background: '#fff',
                  padding: 6,
                  borderRadius: 8,
                  border: BORDER,
                  imageRendering: 'pixelated',
                },
              }),
              h('div', { style: { flex: '1 1 220px', minWidth: 200 } },
                h('div', { style: MUTED }, '用企业微信扫码，或在手机上打开下面的链接：'),
                login.url
                  ? h('a', {
                      href: login.url,
                      target: '_blank',
                      rel: 'noreferrer',
                      style: {
                        display: 'block',
                        marginTop: 8,
                        fontSize: 12,
                        wordBreak: 'break-all',
                        color: 'var(--accent, #2f81f7)',
                      },
                    }, login.url)
                  : null,
              ),
            )
          : waiting
            ? h('div', { style: HINT }, '正在获取二维码…')
            : null,
      )
    }

    function RobotDetail(props) {
      const { robot, busy, onSaved, onDeleted, onReload } = props
      const [draft, setDraft] = useState(null)
      const [editing, setEditing] = useState(false)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [auth, setAuth] = useState(null)
      const [login, setLogin] = useState(null)
      const [bindOpen, setBindOpen] = useState(false)
      const [botId, setBotId] = useState('')
      const [secret, setSecret] = useState('')

      useEffect(() => {
        setDraft({
          name: robot.name,
          note: robot.note ?? '',
          dir: robot.dir,
        })
        setError(null)
        setNotice(null)
        setAuth(null)
        setLogin(null)
        setBindOpen(false)
        setBotId('')
        setSecret('')
        setEditing(false)
      }, [robot.id])

      if (draft === null) return null

      const dirty =
        draft.name !== robot.name ||
        draft.note !== (robot.note ?? '') ||
        draft.dir !== robot.dir

      const set = (patch) => setDraft((prev) => ({ ...prev, ...patch }))

      const run = async (fn) => {
        setError(null)
        setNotice(null)
        try {
          await fn()
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }

      const save = () =>
        run(async () => {
          const data = await post('robots/update', { id: robot.id, ...draft })
          onSaved?.(data.robot)
          setEditing(false)
          setNotice('已保存')
        })

      const cancelEdit = () => {
        setDraft({ name: robot.name, note: robot.note ?? '', dir: robot.dir })
        setEditing(false)
        setError(null)
      }

      const check = () =>
        run(async () => {
          const data = await post('robots/status', { id: robot.id })
          setAuth(data.auth)
        })

      const startLogin = () =>
        run(async () => {
          const data = await post('robots/login', { id: robot.id })
          setLogin(data)
        })

      const cancelLogin = () =>
        run(async () => {
          await post('robots/login/cancel', { id: robot.id })
          setLogin(null)
        })

      const doBind = () =>
        run(async () => {
          const data = await post('robots/bind', { id: robot.id, botId, secret })
          if (data.ok) {
            setNotice('已用 Secret 绑定成功')
            setBindOpen(false)
            setBotId('')
            setSecret('')
            onReload?.()
          } else {
            setError(data.message ?? '绑定失败')
          }
        })

      const logout = () =>
        run(async () => {
          const data = await post('robots/logout', { id: robot.id })
          setNotice(data.message)
          setAuth(null)
          onReload?.()
        })

      const remove = () =>
        run(async () => {
          const data = await post('robots/delete', { id: robot.id })
          setNotice(data.message)
          onDeleted?.()
        })

      const authText =
        auth === null
          ? '未检测'
          : auth.status === 'authorized'
            ? '已授权'
            : auth.status === 'unauthorized'
              ? '未授权'
              : '未知'

      return h(
        'div',
        { style: DETAIL_COL },
        h('div', { style: { ...CARD } },
          h('div', { style: { ...ROW, justifyContent: 'space-between', marginBottom: 12 } },
            h('strong', { style: { fontSize: 14 } }, robot.name),
            h('span', { style: { ...ROW, gap: 6 } },
              h('span', { style: DOT(robot.auth?.hasCredentials ? 'ok' : 'idle') }),
              h('span', { style: MUTED }, robot.auth?.hasCredentials ? '有凭证' : '无凭证'),
            ),
          ),

          editing
            ? h('div', null,
                h(Field, { label: '显示名称' },
                  h('input', {
                    style: INPUT,
                    value: draft.name,
                    onChange: (e) => set({ name: e.target.value }),
                    placeholder: '例如：市场部助理',
                  }),
                ),

                h(Field, { label: '备注（可选）' },
                  h('input', {
                    style: INPUT,
                    value: draft.note,
                    onChange: (e) => set({ note: e.target.value }),
                    placeholder: '例如：只用于文档与会议',
                  }),
                ),

                h(Field, {
                  label: '凭证保存目录',
                  hint: '绝对路径。凭证（credentials.enc 与 .encryption_key）直接存在这个目录里；留空则自动使用默认根目录下的 <机器人 id>。复制整个目录即可连同凭证一起备份或迁移。',
                },
                  h('input', {
                    style: INPUT_MONO,
                    value: draft.dir,
                    onChange: (e) => set({ dir: e.target.value }),
                    placeholder: '/data/dsh/wecom-cli/robots/<机器人 id>',
                  }),
                ),

                h('div', { style: { ...ROW, marginTop: 2 } },
                  h('button', { style: BTN_PRIMARY, onClick: save, disabled: busy || !dirty }, busy ? '保存中…' : '保存'),
                  h('button', { style: BTN, onClick: cancelEdit, disabled: busy }, '取消'),
                ),
              )
            : h('div', null,
                h('div', { style: { ...FIELD, marginBottom: 8 } },
                  h('span', { style: LABEL }, '备注'),
                  h('span', null, draft.note === '' ? '—' : draft.note),
                ),
                h('div', { style: { ...FIELD, marginBottom: 8 } },
                  h('span', { style: LABEL }, '凭证保存目录'),
                  h('code', { style: { fontSize: 12, wordBreak: 'break-all' } }, robot.dir),
                ),
                h('div', { style: { ...ROW, marginTop: 2 } },
                  h('button', { style: BTN, onClick: () => setEditing(true), disabled: busy }, '修改配置'),
                ),
              ),

          h('div', { style: { ...ROW, marginTop: 14 } },
            h('button', { style: BTN, onClick: check, disabled: busy }, '检测授权'),
            h('button', { style: BTN, onClick: startLogin, disabled: busy || (login && login.phase === 'waiting') }, '扫码授权'),
            h('button', { style: BTN, onClick: () => setBindOpen((v) => !v), disabled: busy }, '用 Secret 绑定'),
            h('button', { style: BTN, onClick: logout, disabled: busy }, '清除凭证'),
            h('button', { style: BTN_DANGER, onClick: remove, disabled: busy }, '删除机器人'),
          ),

          auth !== null
            ? h('div', { style: { marginTop: 8, ...MUTED } }, `授权状态：${authText}${auth.detail ? ` · ${auth.detail.split('\n')[0]}` : ''}`)
            : null,
          error ? h('p', { style: ERR }, error) : null,
          notice ? h('p', { style: OK_TEXT }, notice) : null,
        ),

        bindOpen
          ? h('div', { style: { ...CARD, marginTop: 12 } },
              h('strong', null, '用 Bot ID + Secret 绑定'),
              h('p', { style: HINT }, '从企业微信管理后台机器人详情页取得。绑定会覆盖该凭证目录现有的授权。'),
              h(Field, { label: 'Bot ID' },
                h('input', { style: INPUT_MONO, value: botId, onChange: (e) => setBotId(e.target.value), placeholder: 'bot_id' }),
              ),
              h(Field, { label: 'Secret' },
                h('input', {
                  style: INPUT_MONO,
                  type: 'password',
                  value: secret,
                  onChange: (e) => setSecret(e.target.value),
                  placeholder: 'secret',
                }),
              ),
              h('div', { style: ROW },
                h('button', {
                  style: BTN_PRIMARY,
                  onClick: doBind,
                  disabled: busy || botId.trim() === '' || secret.trim() === '',
                }, '绑定'),
                h('button', { style: BTN, onClick: () => setBindOpen(false) }, '取消'),
              ),
            )
          : null,

        h(LoginPanel, {
          robot,
          login,
          onCancel: cancelLogin,
          onUpdate: setLogin,
          onDone: () => {
            onReload?.()
            check()
          },
        }),
      )
    }

    function CreateForm(props) {
      const { settings, onCreated, onCancel } = props
      const [name, setName] = useState('')
      const [dir, setDir] = useState('')
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)

      const submit = async () => {
        setBusy(true)
        setError(null)
        try {
          const data = await post('robots/create', { name, dir })
          onCreated?.(data.robot)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: CARD },
        h('div', { style: { ...ROW, justifyContent: 'space-between', marginBottom: 12 } },
          h('strong', { style: { fontSize: 14 } }, '添加机器人'),
          h('button', { style: BTN, onClick: onCancel }, '返回'),
        ),
        h(Field, { label: '显示名称' },
          h('input', { style: INPUT, value: name, onChange: (e) => setName(e.target.value), placeholder: '例如：市场部助理' }),
        ),
        h(Field, {
          label: '凭证保存目录',
          hint: `绝对路径。留空则自动使用 ${settings?.defaultDirRoot ?? ''}/<机器人 id>。凭证（credentials.enc 与 .encryption_key）直接存进这个目录。`,
        },
          h('input', {
            style: INPUT_MONO,
            value: dir,
            onChange: (e) => setDir(e.target.value),
            placeholder: '/data/dsh/wecom-cli/robots/<机器人 id>',
          }),
        ),
        h('div', { style: { ...ROW, marginTop: 12 } },
          h('button', { style: BTN_PRIMARY, onClick: submit, disabled: busy || name.trim() === '' }, busy ? '创建中…' : '创建'),
        ),
        error ? h('p', { style: ERR }, error) : null,
      )
    }

    function GlobalSettings(props) {
      const { settings, onSaved } = props
      const [dirRoot, setDirRoot] = useState(settings?.defaultDirRoot ?? '')
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)

      const save = async () => {
        setError(null)
        setNotice(null)
        try {
          const data = await post('settings', { defaultDirRoot: dirRoot })
          setNotice('已保存')
          onSaved?.(data.settings)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }

      return h(
        'div',
        { style: { ...CARD, marginTop: 12 } },
        h('strong', { style: { fontSize: 14 } }, '全局默认'),
        h('div', { style: { height: 10 } }),
        h(Field, { label: '未指定目录的机器人放在哪', hint: '绝对路径。新建机器人时凭证目录留空，就会在这里按机器人 id 建子目录。' },
          h('input', { style: INPUT_MONO, value: dirRoot, onChange: (e) => setDirRoot(e.target.value) }),
        ),
        h('div', { style: ROW }, h('button', { style: BTN, onClick: save }, '保存')),
        error ? h('p', { style: ERR }, error) : null,
        notice ? h('p', { style: OK_TEXT }, notice) : null,
      )
    }

    function Footer(props) {
      const { state } = props
      if (!state) return null
      const cli = state.cli ?? {}
      return h(
        'div',
        { style: { marginTop: 16, paddingTop: 12, borderTop: BORDER, ...MUTED } },
        h('div', null, `CLI：${cli.version ?? '?'}（${state.platform ?? '?'}）`),
        h('div', null, cli.available ? '可执行文件：' : '⚠️ ', h('code', { style: { fontSize: 11 } }, cli.executable ?? cli.error ?? '未找到')),
        h('div', null, `状态目录：${state.stateDir ?? '?'}`),
        h('div', null, `已装载技能：${(state.skills ?? []).length} 个`),
      )
    }

    // ── 主组件 ──────────────────────────────────────────────────────────────

    function WecomCliSection() {
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const [selectedId, setSelectedId] = useState(null)
      const [creating, setCreating] = useState(false)
      const [showGlobal, setShowGlobal] = useState(false)

      const reload = useCallback(async () => {
        try {
          const data = await get('state')
          setState(data)
          setError(null)
          setSelectedId((prev) => {
            if (prev !== null && data.robots.some((r) => r.id === prev)) return prev
            return data.robots.length > 0 ? data.robots[0].id : null
          })
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }, [])

      useEffect(() => {
        reload()
      }, [reload])

      const selected = state?.robots.find((robot) => robot.id === selectedId) ?? null

      const body =
        state === null
          ? h('div', { style: MUTED }, error ?? '加载中…')
          : h(
              'div',
              null,
              h('div', { style: PANEL },
                h('div', { style: LIST_COL },
                  h('div', { style: { ...ROW, justifyContent: 'space-between', marginBottom: 4 } },
                    h('span', { style: LABEL }, `机器人（${state.robots.length}）`),
                    h('button', {
                      style: { ...BTN, padding: '2px 9px', fontSize: 12 },
                      onClick: () => {
                        setCreating(true)
                        setSelectedId(null)
                      },
                    }, '＋'),
                  ),
                  state.robots.length === 0
                    ? h('div', { style: { ...MUTED, padding: '10px 0' } }, '还没有机器人，点右上角 ＋ 添加。')
                    : state.robots.map((robot) =>
                        h(
                          'button',
                          {
                            key: robot.id,
                            style: ROBOT_ITEM(robot.id === selectedId),
                            onClick: () => {
                              setCreating(false)
                              setSelectedId(robot.id)
                            },
                          },
                          h('span', { style: DOT(robot.auth?.hasCredentials ? 'ok' : 'idle') }),
                          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, robot.name),
                          robot.login && robot.login.phase === 'waiting'
                            ? h('span', { style: { ...DOT('warn'), marginLeft: 'auto' } })
                            : null,
                        ),
                      ),
                  h('div', { style: { ...ROW, marginTop: 8 } },
                    h('button', {
                      style: { ...BTN, fontSize: 12, padding: '3px 10px' },
                      onClick: () => setShowGlobal((v) => !v),
                    }, showGlobal ? '隐藏全局默认' : '全局默认'),
                    h('button', {
                      style: { ...BTN, fontSize: 12, padding: '3px 10px' },
                      onClick: () => { setBusy(true); reload().finally(() => setBusy(false)) },
                    }, '刷新'),
                  ),
                ),

                creating
                  ? h(CreateForm, {
                      settings: state.settings,
                      onCancel: () => setCreating(false),
                      onCreated: async (robot) => {
                        setCreating(false)
                        await reload()
                        setSelectedId(robot.id)
                      },
                    })
                  : selected !== null
                    ? h(RobotDetail, {
                        robot: selected,
                        busy,
                        onSaved: () => reload(),
                        onDeleted: async () => {
                          setSelectedId(null)
                          await reload()
                        },
                        onReload: reload,
                      })
                    : h('div', { style: { ...DETAIL_COL, ...MUTED } }, '从左侧选择一个机器人，或添加一个新的。'),
              ),
              showGlobal
                ? h(GlobalSettings, { settings: state.settings, onSaved: () => reload() })
                : null,
              h(Footer, { state }),
            )

      return h(
        'div',
        { style: { padding: '4px 2px 12px' } },
        h('div', { style: { marginBottom: 12 } },
          h('div', { style: { fontSize: 15, fontWeight: 600 } }, '企微机器人消息推送'),
          h('div', { style: HINT },
            '每个机器人一份独立凭证；CLI 与全部技能都由插件管理，升级插件即升级 CLI。',
          ),
        ),
        error !== null && state !== null ? h('p', { style: ERR }, error) : null,
        body,
      )
    }

    // ── 挂载 ────────────────────────────────────────────────────────────────

    function apply(ctx) {
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'wecom-cli',
            order: 46,
            label: () => '企微机器人消息推送',
          },
          () => h(WecomCliSection, null),
        ),
      )
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
