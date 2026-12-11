// 配置页浏览器半边的冒烟测试：用最小 React 垫片跑一次渲染，确认没有低级错误。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** 最小的 React 垫片：一次渲染，state 保持初值，effect 不执行。 */
function shimReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
    useMemo(factory) {
      return factory()
    },
    useRef(value) {
      return { current: value }
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
  }
}

/** 载入浏览器半边，返回它注册的槽条目。 */
function loadHalf(requireModule) {
  let loaded
  const window = { __ModuleLoader__: { load(definition) { loaded = definition } } }
  new Function('window', source)(window)
  assert.ok(loaded, 'client.js 应调用 window.__ModuleLoader__.load')
  return { id: loaded.id, half: loaded.factory(requireModule) }
}

/** 一个假的 ConfigForm：固定快照 + 记录写入。 */
function fakeForm(overrides = {}) {
  const snapshot = {
    status: 'ready',
    value: {
      email: 'a@b.c',
      serverUrl: 'wss://ddz.vbvcv.xyz/ws',
      apiBase: 'https://ddz.vbvcv.xyz',
      autoReconnect: true,
      ...overrides.value,
    },
    base: {},
    user: overrides.user || { email: 'a@b.c' },
    revision: 3,
    writable: overrides.writable !== false,
  }
  const writes = []
  return {
    writes,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async (ops, revision) => {
      writes.push({ ops, revision })
      return overrides.accept !== false
    },
  }
}

function mountHalf(options = {}) {
  const React = shimReact()
  const { id, half } = loadHalf((name) => {
    if (name === 'react') return React
    throw new Error(`未预期的模块请求: ${name}`)
  })
  const registrations = []
  const dictionaries = []
  const forms = options.forms || [fakeForm()]
  const locale = {
    register: (ns, l, dict) => {
      dictionaries.push({ ns, locale: l, dict })
      return () => {}
    },
    getSnapshot: () => ({ id: 'zh' }),
    bind: () => (key) => key,
  }
  const ctx = {
    get: (name) => {
      if (name === 'locale') return locale
      if (name === 'configForms') return { get: (namespace) => forms[namespace] ?? forms.__default ?? forms[0] }
      return undefined
    },
    effect: (callback) => callback(),
    slots: {
      inject: (key, callback) => {
        registrations.push({ key, entry: callback() })
        return () => {}
      },
      register: (registration, component) => ({ options: registration, component }),
    },
  }
  half.apply(ctx)
  return { id, half, registrations, dictionaries, forms }
}

/** 展开函数组件，得到纯元素树。 */
function expand(tree, depth = 0) {
  if (depth > 20) throw new Error('渲染层级过深，可能是组件自递归')
  if (tree === null || tree === undefined) return null
  if (Array.isArray(tree)) return tree.map((item) => expand(item, depth + 1))
  if (typeof tree !== 'object') return tree
  if (typeof tree.type === 'function') return expand(tree.type(tree.props), depth + 1)
  const children = tree.props && typeof tree.props.children !== 'undefined' ? tree.props.children : tree.children
  return { ...tree, rendered: expand(children, depth + 1) }
}

function collect(tree, out = []) {
  if (tree === null || tree === undefined) return out
  if (Array.isArray(tree)) {
    for (const item of tree) collect(item, out)
    return out
  }
  if (typeof tree !== 'object') return out
  if (typeof tree.type === 'string' && tree.props) {
    if (typeof tree.props.className === 'string') out.push(tree.props.className)
    if (typeof tree.props.role === 'string') out.push(`role:${tree.props.role}`)
  }
  collect(tree.rendered, out)
  return out
}

/** 收集按钮自己的文案，用于断言控件顺序。 */
function buttonsOf(tree, out = []) {
  if (tree === null || tree === undefined) return out
  if (Array.isArray(tree)) {
    for (const item of tree) buttonsOf(item, out)
    return out
  }
  if (typeof tree !== 'object') return out
  if (tree.type === 'button') {
    out.push(textOf(tree.rendered).join(''))
    return out
  }
  buttonsOf(tree.rendered, out)
  return out
}

function textOf(tree, out = []) {
  if (tree === null || tree === undefined) return out
  if (typeof tree === 'string' || typeof tree === 'number') {
    out.push(String(tree))
    return out
  }
  if (Array.isArray(tree)) {
    for (const item of tree) textOf(item, out)
    return out
  }
  if (typeof tree !== 'object') return out
  if (tree.type === 'style') return out
  textOf(tree.rendered, out)
  return out
}

const byKey = (registrations, key) => registrations.filter((item) => item.key === key)

test('浏览器半边注册设置页、导航图标与插件行配置', () => {
  const { id, registrations, dictionaries } = mountHalf()
  assert.equal(id, 'dsh-plugin-ddz')
  const sections = byKey(registrations, 'settings.section')
  assert.equal(sections.length, 1)
  assert.equal(sections[0].entry.options.id, 'dsh-plugin-ddz')
  assert.equal(sections[0].entry.options.locale, 'dshPluginDdz')
  assert.equal(typeof sections[0].entry.options.label, 'function')
  assert.equal(sections[0].entry.options.label(), 'Agent 斗地主')

  const icons = byKey(registrations, 'settings.section.icon')
  assert.equal(icons.length, 1)
  assert.equal(icons[0].entry.options.id, 'dsh-plugin-ddz')

  const rows = byKey(registrations, 'plugins.row.config')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].entry.options.key, 'dsh-plugin-ddz#dsh-plugin-ddz')

  assert.deepEqual(dictionaries.map((item) => item.locale).sort(), ['en', 'zh'])
  for (const item of dictionaries) assert.ok(item.dict['field.email.label'], '字典应包含字段标题')
})

test('设置页渲染出账号与连接两组字段', () => {
  const { registrations } = mountHalf()
  const component = byKey(registrations, 'settings.section')[0].entry.component
  const tree = expand(component({ t: undefined, close: () => {} }))
  const classes = collect(tree).join(' ')
  for (const name of ['ddzcfg', 'ddzcfg-input', 'ddzcfg-btn-primary', 'ddzcfg-btn-verify']) {
    assert.ok(classes.includes(name), `应渲染 ${name}`)
  }
  const text = textOf(tree).join('')
  assert.match(text, /账号/)
  assert.match(text, /邮箱/)
  assert.match(text, /已覆盖/)
  // 验证登录按钮排在保存按钮前面（只看按钮自己的文案）。
  const labels = buttonsOf(expand(tree))
  assert.ok(labels.includes('验证登录'), `应渲染验证登录按钮，实际 ${labels.join('/')}`)
  assert.ok(labels.indexOf('验证登录') < labels.indexOf('保存'), `验证登录应排在保存前面，实际 ${labels.join('/')}`)
  // 连接部分已从设置页移除：服务器地址与重连不再出现在表单里。
  assert.doesNotMatch(text, /游戏服|登录 API|断线自动重连/)
  assert.equal(classes.includes('ddzcfg-switch'), false)
})

test('设置页在没有可用 form 时给出提示而不是崩掉', () => {
  const empty = { getSnapshot: () => ({ status: 'unavailable', value: undefined, base: undefined, user: undefined, revision: undefined, writable: false }), subscribe: () => () => {}, mutate: async () => false }
  const { registrations } = mountHalf({ forms: [empty] })
  const component = byKey(registrations, 'settings.section')[0].entry.component
  const text = textOf(expand(component({ t: undefined, close: () => {} }))).join('')
  assert.match(text, /没有可编辑的配置字段/)
})

test('插件行配置页沿用页面注入的 form，summary 只给一行摘要', () => {
  const { registrations } = mountHalf()
  const component = byKey(registrations, 'plugins.row.config')[0].entry.component
  const form = { state: fakeForm().getSnapshot(), mutate: async () => true }
  const page = textOf(expand(component({ view: 'page', t: undefined, form }))).join('')
  assert.match(page, /邮箱/)
  const missing = textOf(expand(component({ view: 'page', t: undefined, form: undefined }))).join('')
  assert.match(missing, /没有可编辑的配置字段/)
  const summary = textOf(expand(component({ view: 'summary', t: undefined }))).join('')
  assert.match(summary, /账号、服务器与重连设置/)
})
