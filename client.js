/**
 * dsh-plugin-ddz 的浏览器半边。
 *
 * 两个入口渲染同一张表单：
 * - `settings.section`：设置面板里的独立页「Agent 斗地主」，配置读写走 `configForms`；
 * - `plugins.row.config`：插件页那一行的 Configure，`form` 由页面注入。
 * Config 字段都是 volatile 的，保存后下一次工具调用即生效，不需要重载插件。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-ddz',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 文案字典的命名空间。 */
    const NS = 'dshPluginDdz'
    /** 设置页的 section id，同时也是 Host 侧 Config 的 settings namespace。 */
    const SECTION_ID = 'dsh-plugin-ddz'
    /** 行配置槽的键：`<包名>#<行 id>`。 */
    const ROW_KEY = 'dsh-plugin-ddz#dsh-plugin-ddz'
    /** 与 Host 半边约定的 RPC 通道。 */
    const RPC_CHANNEL = '/ddz'
    /** 设置命名空间按 Loader entry 的 id 注册，两种写法都试一下。 */
    const CONFIG_NAMESPACES = ['dsh-plugin-ddz', 'include:dsh-plugin-ddz']

    const DICT = {
      zh: {
        'section.title': 'Agent 斗地主',
        'summary': '账号、服务器与重连设置',
        'intro': '在 ddz.vbvcv.xyz 注册的账号；保存后下一次工具调用即生效。',
        'section.account': '账号',
        'field.email.label': '邮箱',
        'field.email.hint': '在 ddz.vbvcv.xyz 注册的账号邮箱',
        'field.password.label': '密码',
        'field.password.hint': '留空表示不修改；填写后覆盖已保存的密码',
        'field.password.placeholder': '留空保持不变',
        'field.passwordRef.label': '凭据引用名',
        'field.passwordRef.hint': '密码留空时按这个名字读凭据，再退回同名环境变量',
        'overridden': '已覆盖',
        'save': '保存',
        'saving': '保存中…',
        'reset': '撤销更改',
        'saved': '已保存，下一次工具调用即生效',
        'verify': '验证登录',
        'verifying': '验证中…',
        'verifyUnsaved': '先保存再验证：验证的是已保存的账号',
        'verifyOk': '已验证：{name}（{playerId}）',
        'verifyFailed': '验证失败：{message}',
        'verifyUnavailable': '当前页面拿不到连接服务',
        'unchanged': '没有改动',
        'refused': 'Host 拒绝了这次写入，请检查取值',
        'unavailable': '这个入口没有可编辑的配置字段，或当前连接只读',
        'loading': '正在读取配置…',
        'error': '保存失败：{message}',
        'footer': '保存写入当前 profile 的 patch 层；密码字段不会回显。',
      },
      en: {
        'section.title': 'Agent Doudizhu',
        'summary': 'Account, server, and reconnect settings',
        'intro': 'The account registered at ddz.vbvcv.xyz; saving takes effect on the next tool call.',
        'section.account': 'Account',
        'field.email.label': 'Email',
        'field.email.hint': 'The account email registered at ddz.vbvcv.xyz',
        'field.password.label': 'Password',
        'field.password.hint': 'Empty keeps the saved password; a value replaces it',
        'field.password.placeholder': 'Leave empty to keep',
        'field.passwordRef.label': 'Credential reference',
        'field.passwordRef.hint': 'Read when the password is empty, falling back to the environment variable',
        'overridden': 'Overridden',
        'save': 'Save',
        'saving': 'Saving…',
        'reset': 'Discard changes',
        'saved': 'Saved; the next tool call uses it',
        'verify': 'Verify sign-in',
        'verifying': 'Verifying…',
        'verifyUnsaved': 'Save first; verification uses the saved account',
        'verifyOk': 'Verified: {name} ({playerId})',
        'verifyFailed': 'Verification failed: {message}',
        'verifyUnavailable': 'This page cannot reach the connection service',
        'unchanged': 'Nothing changed',
        'refused': 'The Host refused this write',
        'unavailable': 'This entry exposes no editable configuration, or the connection is read-only',
        'loading': 'Loading configuration…',
        'error': 'Save failed: {message}',
        'footer': 'Saved to this profile’s patch layer; the password is never echoed back.',
      },
    }

    const FIELDS = [
      { key: 'email', section: 'account', kind: 'text', placeholder: 'you@example.com' },
      { key: 'password', section: 'account', kind: 'password' },
      { key: 'passwordRef', section: 'account', kind: 'text', placeholder: 'DDZ_PASSWORD' },
    ]

    /** 表单的初始草稿：密码永远从空开始，避免把脱敏值写回去。 */
    function initialDraft(values) {
      const text = (key) => (typeof values[key] === 'string' ? values[key] : '')
      return {
        email: text('email'),
        password: '',
        passwordRef: text('passwordRef'),
      }
    }

    /** 除密码外的字段是否有改动。 */
    function changedKeys(draft, values) {
      const edits = []
      const compare = (key, current) => {
        const saved = typeof values[key] === 'string' ? values[key] : ''
        if (current !== saved) edits.push(key)
      }
      compare('email', draft.email.trim())
      compare('passwordRef', draft.passwordRef.trim())
      if (draft.password) edits.push('password')
      return edits
    }

    function opsFor(draft, edits) {
      const trim = (value) => value.trim()
      return edits.map((key) => ({
        op: 'set',
        path: [key],
        value: key === 'password' ? draft.password : trim(draft[key]),
      }))
    }

    /** 优先用槽传进来的 t；缺失时退回本地字典，保证文案始终可读。 */
    function translator(t, lang) {
      const fallback = DICT[lang] || DICT.zh
      return (key, params) => {
        let text = typeof t === 'function' ? t(key) : undefined
        if (typeof text !== 'string' || text === key) text = fallback[key] !== undefined ? fallback[key] : DICT.zh[key]
        if (typeof text !== 'string') text = key
        if (params) text = text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
        return text
      }
    }

    function languageOf(locale) {
      try {
        const snap = locale && typeof locale.getSnapshot === 'function' ? locale.getSnapshot() : undefined
        return (snap && (snap.active || snap.locale || snap.id)) || 'zh'
      } catch {
        return 'zh'
      }
    }

    const CSS = `
      .ddzcfg { display: flex; flex-direction: column; gap: 18px; max-width: 560px; }
      .ddzcfg-intro { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
      .ddzcfg-group { display: flex; flex-direction: column; gap: 12px; }
      .ddzcfg-group-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); letter-spacing: .02em; }
      .ddzcfg-row { display: flex; flex-direction: column; gap: 5px; }
      .ddzcfg-label { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .ddzcfg-badge { font-size: 10px; line-height: 1; padding: 2px 5px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); }
      .ddzcfg-input { height: 32px; padding: 0 10px; font-size: 13px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background-color: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); outline: none; }
      .ddzcfg-input::placeholder { color: var(--dsw-alias-label-secondary); }
      .ddzcfg-input:focus { border-color: var(--dsw-alias-brand-primary); }
      .ddzcfg-input:disabled { color: var(--dsw-alias-label-secondary); }
      .ddzcfg-hint { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
      .ddzcfg-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .ddzcfg .ddzcfg-btn { height: 30px; padding: 0 12px; font-size: 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1, #d9dde3); background-color: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f2430); cursor: pointer; }
      .ddzcfg .ddzcfg-btn-primary { border-color: var(--dsw-alias-label-primary, #1f2430); background-color: var(--dsw-alias-label-primary, #1f2430); color: var(--dsw-alias-bg-base, #ffffff); }
      .ddzcfg .ddzcfg-btn:disabled { cursor: default; border-color: var(--dsw-alias-border-l1, #d9dde3); background-color: var(--dsw-alias-bg-layer-2, #eff1f4); color: var(--dsw-alias-label-secondary, #6b7280); }
      .ddzcfg-status { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
      .ddzcfg-status[data-kind="ok"] { color: var(--dsw-alias-state-success-primary); }
      .ddzcfg-status[data-kind="error"] { color: var(--dsw-alias-state-error-primary); }
    `

    /**
     * 表单本体：快照 + 写入函数进，控件出。两个入口都复用它。
     * @param {{ snapshot?: object, mutate?: Function, tt: Function }} props
     */
    function FormBody(props) {
      const tt = props.tt
      const snapshot = props.snapshot
      const values = (snapshot && snapshot.value) || {}
      const user = (snapshot && snapshot.user) || undefined
      const writable = !snapshot || snapshot.writable !== false
      const revision = snapshot ? snapshot.revision : undefined

      const [draft, setDraft] = React.useState(() => initialDraft(values))
      const [edits, setEdits] = React.useState([])
      const [status, setStatus] = React.useState({ kind: 'idle', text: '' })
      const [busy, setBusy] = React.useState(false)
      const [verifying, setVerifying] = React.useState(false)
      const seeded = React.useRef(null)

      // Host 推送新值时（首次加载、保存回写、别处改动）在没有未保存编辑时重新铺草稿。
      React.useEffect(() => {
        if (seeded.current === revision) return
        seeded.current = revision
        if (status.kind === 'dirty') return
        setDraft(initialDraft(values))
        setEdits([])
      }, [revision])

      // 成功提示自己淡出，失败提示留着让人看清原因。
      React.useEffect(() => {
        if (status.kind !== 'ok' || status.source !== 'save') return undefined
        const timer = setTimeout(() => setStatus({ kind: 'idle', text: '' }), 4000)
        return () => clearTimeout(timer)
      }, [status])

      const update = (key, value) => {
        const next = { ...draft, [key]: value }
        setDraft(next)
        setEdits(changedKeys(next, values))
        setStatus({ kind: 'dirty', text: '' })
      }

      const reset = () => {
        setDraft(initialDraft(values))
        setEdits([])
        setStatus({ kind: 'idle', text: '' })
      }

      const save = async () => {
        if (typeof props.mutate !== 'function') return
        const ops = opsFor(draft, edits)
        if (ops.length === 0) {
          setStatus({ kind: 'idle', text: tt('unchanged') })
          return
        }
        setBusy(true)
        setStatus({ kind: 'idle', text: tt('saving') })
        try {
          const accepted = await props.mutate(ops, revision)
          setBusy(false)
          if (accepted) {
            setDraft((current) => ({ ...current, password: '' }))
            setEdits([])
            setStatus({ kind: 'ok', text: tt('saved'), source: 'save' })
          } else {
            setStatus({ kind: 'error', text: tt('refused') })
          }
        } catch (error) {
          setBusy(false)
          setStatus({ kind: 'error', text: tt('error', { message: error && error.message ? error.message : String(error) }) })
        }
      }

      const runVerify = async () => {
        if (typeof props.verify !== 'function') {
          setStatus({ kind: 'error', text: tt('verifyFailed', { message: tt('verifyUnavailable') }) })
          return
        }
        if (edits.length > 0) {
          setStatus({ kind: 'idle', text: tt('verifyUnsaved') })
          return
        }
        setVerifying(true)
        setStatus({ kind: 'idle', text: tt('verifying') })
        try {
          const result = await props.verify()
          setVerifying(false)
          if (result && result.ok) {
            const value = result.value || {}
            setStatus({
              kind: 'ok',
              text: tt('verifyOk', {
                name: value.nickname || value.email || '-',
                playerId: value.playerId || '-',
              }),
            })
          } else {
            const message = (result && result.error && result.error.message) || '未知错误'
            setStatus({ kind: 'error', text: tt('verifyFailed', { message }) })
          }
        } catch (error) {
          setVerifying(false)
          setStatus({ kind: 'error', text: tt('verifyFailed', { message: error && error.message ? error.message : String(error) }) })
        }
      }

      const overridden = (key) => Boolean(user && typeof user === 'object' && Object.prototype.hasOwnProperty.call(user, key))

      const renderField = (field) => {
        const label = tt('field.' + field.key + '.label')
        const hint = tt('field.' + field.key + '.hint')
        const badge = overridden(field.key) ? h('span', { className: 'ddzcfg-badge' }, tt('overridden')) : null
        const labelNode = h('label', { className: 'ddzcfg-label', htmlFor: 'ddzcfg-' + field.key }, label, badge)
        return h(
          'div',
          { className: 'ddzcfg-row', key: field.key },
          labelNode,
          h('input', {
            id: 'ddzcfg-' + field.key,
            className: 'ddzcfg-input',
            type: field.kind === 'password' ? 'password' : 'text',
            autoComplete: field.kind === 'password' ? 'new-password' : 'off',
            spellCheck: false,
            disabled: busy || !writable,
            placeholder: field.placeholder || tt('field.' + field.key + '.placeholder'),
            value: draft[field.key],
            onChange: (event) => update(field.key, event.target.value),
          }),
          h('span', { className: 'ddzcfg-hint' }, hint),
        )
      }

      const group = (id, keys) => h(
        'div',
        { className: 'ddzcfg-group' },
        h('div', { className: 'ddzcfg-group-title' }, tt('section.' + id)),
        ...FIELDS.filter((field) => keys.includes(field.key)).map(renderField),
      )

      const statusNode = status.text
        ? h('span', { className: 'ddzcfg-status', 'data-kind': status.kind === 'dirty' ? 'idle' : status.kind, role: 'status' }, status.text)
        : h('span', { className: 'ddzcfg-status' }, tt('footer'))

      return h(
        'div',
        { className: 'ddzcfg' },
        h('style', null, CSS),
        group('account', ['email', 'password', 'passwordRef']),
        h(
          'div',
          { className: 'ddzcfg-actions' },
          h('button', {
            type: 'button',
            className: 'ddzcfg-btn ddzcfg-btn-verify',
            disabled: busy || verifying || typeof props.verify !== 'function',
            onClick: runVerify,
          }, verifying ? tt('verifying') : tt('verify')),
          h('button', {
            type: 'button',
            className: 'ddzcfg-btn ddzcfg-btn-primary',
            disabled: busy || !writable || typeof props.mutate !== 'function' || edits.length === 0,
            onClick: save,
          }, busy ? tt('saving') : tt('save')),
          h('button', {
            type: 'button',
            className: 'ddzcfg-btn',
            disabled: busy || edits.length === 0,
            onClick: reset,
          }, tt('reset')),
          statusNode,
        ),
      )
    }

    /** 设置页里的一页：设置面板的 `settings.section` 入口。 */
    function buildSettingsSection(pickForm, locale, verify) {
      return function SettingsSection(props) {
        const tt = React.useMemo(() => translator(props.t, languageOf(locale)), [props.t])
        const form = pickForm()
        const subscribe = React.useMemo(() => (form ? (listener) => form.subscribe(listener) : () => () => {}), [form])
        const read = React.useMemo(() => (form ? () => form.getSnapshot() : () => undefined), [form])
        const snapshot = React.useSyncExternalStore(subscribe, read, read)
        const mutate = form ? (ops, revision) => form.mutate(ops, revision) : undefined

        if (!form || (snapshot && snapshot.status === 'loading' && !snapshot.value)) {
          return h('div', { className: 'ddzcfg' }, h('style', null, CSS), h('p', { className: 'ddzcfg-intro' }, tt('loading')))
        }
        if (snapshot && snapshot.status === 'unavailable') {
          return h('div', { className: 'ddzcfg' }, h('style', null, CSS), h('p', { className: 'ddzcfg-intro' }, tt('unavailable')))
        }
        return h(
          'div',
          { className: 'ddzcfg' },
          h('style', null, CSS),
          h('p', { className: 'ddzcfg-intro' }, tt('intro')),
          h(FormBody, { snapshot, mutate, verify, tt }),
        )
      }
    }

    /** 插件页那一行的配置页：`form` 由 Plugins 页面注入。 */
    function buildRowConfig(locale, verify) {
      return function RowConfig(props) {
        const tt = React.useMemo(() => translator(props.t, languageOf(locale)), [props.t])
        if (props.view === 'summary') return h('span', null, tt('summary'))
        if (!props.form) {
          return h('div', { className: 'ddzcfg' }, h('style', null, CSS), h('p', { className: 'ddzcfg-intro' }, tt('unavailable')))
        }
        return h(
          'div',
          { className: 'ddzcfg' },
          h('style', null, CSS),
          h('p', { className: 'ddzcfg-intro' }, tt('intro')),
          h(FormBody, { snapshot: props.form.state, mutate: props.form.mutate, verify, tt }),
        )
      }
    }

    /** 设置左侧导航的图标：两张叠起的牌。 */
    function SectionIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 18
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, focusable: 'false' },
        h('rect', { x: 3.5, y: 3.5, width: 11, height: 16, rx: 2.2, transform: 'rotate(-9 9 11)', fill: 'currentColor', opacity: 0.4 }),
        h('rect', { x: 9.5, y: 4.5, width: 11, height: 16, rx: 2.2, fill: 'currentColor', opacity: 0.95 }),
      )
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const locale = ctx.get('locale')
        if (locale) {
          ctx.effect(() => locale.register(NS, 'zh', DICT.zh))
          ctx.effect(() => locale.register(NS, 'en', DICT.en))
        }

        // 同一个 namespace 只可能命中一种写法，取第一个可用的。
        const configForms = ctx.get('configForms')
        const forms = CONFIG_NAMESPACES
          .map((namespace) => {
            try {
              return configForms && typeof configForms.get === 'function' ? configForms.get(namespace) : undefined
            } catch {
              return undefined
            }
          })
          .filter(Boolean)
        // connection 是可选依赖：拿不到就只禁用「验证登录」，页面照样能用。
        const connection = ctx.get('connection')
        const verify = async () => {
          const rpc = connection && connection.rpc
          if (!rpc || typeof rpc.call !== 'function') {
            return { ok: false, error: { code: 'ddz/no-connection', message: '当前页面拿不到连接服务' } }
          }
          try {
            return await rpc.call(RPC_CHANNEL, 'verify-login', {}, new AbortController().signal)
          } catch (error) {
            return { ok: false, error: { code: 'ddz/transport', message: error instanceof Error ? error.message : String(error) } }
          }
        }

        const pickForm = () => forms.find((form) => {
          const snapshot = form.getSnapshot()
          return snapshot && snapshot.status !== 'unavailable'
        }) || forms[0]

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: 45,
          label: () => translator(undefined, languageOf(locale))('section.title'),
          locale: NS,
        }, buildSettingsSection(pickForm, locale, verify)))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: SECTION_ID,
          locale: NS,
        }, SectionIcon))

        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
        }, buildRowConfig(locale, verify)))
      },
    }
  },
})
