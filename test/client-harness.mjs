// 客户端面冒烟测试：用最小 react 桩加载 client.js，验证模块能解析、apply 能注册设置分区。
// 运行：node test/client-harness.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

let loaded = null
const loadedId = []

// 最小 react 桩：createElement 返回描述对象，hooks 用可运行的占位实现。
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (initial) => ({ current: initial }),
  Fragment: 'Fragment',
}

const windowStub = {
  __ModuleLoader__: {
    load({ id, factory }) {
      loadedId.push(id)
      const requireStub = (spec) => {
        if (spec === 'react') return reactStub
        throw new Error(`client.js 不该 require "${spec}"`)
      }
      loaded = factory(requireStub)
    },
  },
}

const sandbox = {
  window: windowStub,
  document: { baseURI: 'http://localhost/' },
  fetch: async () => ({ ok: true, json: async () => ({}) }),
  setInterval: () => 0,
  clearInterval: () => {},
  console,
}
sandbox.globalThis = sandbox

vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'client.js' })

let pass = 0
let fail = 0
const check = (label, condition, detail) => {
  if (condition) {
    pass += 1
    console.log(`  ✅ ${label}`)
  } else {
    fail += 1
    console.error(`  ❌ ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 300)}`}`)
  }
}

console.log('\n== 模块加载 ==')
check('调用了 __ModuleLoader__.load', loadedId.length === 1, loadedId)
check('模块 id 是包名 dsh-wecom-cli', loadedId[0] === 'dsh-wecom-cli', loadedId)
check('导出了对象', loaded !== null && typeof loaded === 'object')
check('name = wecom-cli', loaded?.name === 'wecom-cli', loaded?.name)
check('inject 含 slots', Array.isArray(loaded?.inject) && loaded.inject.includes('slots'), loaded?.inject)
check('apply 是函数', typeof loaded?.apply === 'function')
check('导出面不含 Config', !('Config' in (loaded ?? {})))

console.log('\n== slot 注册 ==')
const slots = []
const ctxStub = {
  slots: {
    inject(name, cb) {
      // 真实实现里 inject 会在 slot 存在时回调
      if (name === 'settings.section') cb()
      return () => {}
    },
    register(definition, component) {
      slots.push({ definition, component })
      return () => {}
    },
  },
}
loaded.apply(ctxStub)
check('注册了 1 个 slot', slots.length === 1, slots.length)
check('slot 名是 settings.section', slots[0]?.definition?.name === 'settings.section', slots[0]?.definition)
check('slot id 是 wecom-cli', slots[0]?.definition?.id === 'wecom-cli', slots[0]?.definition)
check('order 是数字', typeof slots[0]?.definition?.order === 'number', slots[0]?.definition?.order)
check('label 是函数', typeof slots[0]?.definition?.label === 'function')
check('label() 返回非空字符串', typeof slots[0]?.definition?.label() === 'string' && slots[0].definition.label().length > 0)
check('组件是函数', typeof slots[0]?.component === 'function')

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
