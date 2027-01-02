/**
 * client.js 的宿主契约测试。
 *
 * 没有真浏览器,所以这里**照宿主契约造一个最小运行时**:
 * fake window.__ModuleLoader__、fake document、fake React、fake ctx,
 * 然后把 bundle 真跑一遍,检查:
 *   - load({id, factory}) 的 id 和包名一致
 *   - factory 返回的注册表有 inject / apply
 *   - apply 确实往两个插槽注册了东西,且参数合法
 *   - 渲染「记住」按钮时点下去会真发 POST /remember
 *   - 设置页能拉到列表并渲染出条目
 *   - 样式只注入一次
 *
 * 跑法:`node --test test/client.test.mjs`
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(here, '..', 'client.js'), 'utf8')

/**
 * 造一个假 React,只实现本插件用到的那几个钩子。
 *
 * 关键:state 必须**跨渲染保留**(真实 React 就是这样),否则第二次渲染会
 * 回到初始值,「点完变已记住」这类断言永远测不出来。这里用一个持久的
 * hook 槽数组模拟单个组件实例。
 */
function makeReact(log) {
  // 每个组件**实例**一份槽位:vnode 的 type + 兄弟序号当 key。
  // 一整棵树共用一个数组是不行的 —— 父组件和子组件的 cursor 会互相踩,
  // 表现就是「父组件的 useState 读到了子组件的值」。
  const instances = new Map()      // key -> { slots, cursor }
  let stack = []                    // 当前渲染路径,用来算实例 key
  let pendingEffects = []

  const asArray = (deps) => (Array.isArray(deps) ? deps : undefined)
  const sameDeps = (a, b) =>
    a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

  /** 当前实例的 hook 槽数组。 */
  const box = () => {
    const key = stack.join('/')
    if (!instances.has(key)) instances.set(key, { slots: [], cursor: 0 })
    return instances.get(key)
  }

  const React = {
    createElement(type, props, ...children) {
      const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
      return { type, props: props || {}, children: kids }
    },
    Fragment: Symbol.for('react.fragment'),

    useState(initial) {
      const inst = box()
      const i = inst.cursor++
      if (!(i in inst.slots) || inst.slots[i].kind !== 'state') {
        inst.slots[i] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      }
      const set = (next) => {
        const cell = inst.slots[i]
        cell.value = typeof next === 'function' ? next(cell.value) : next
        log.sets.push(cell.value)
      }
      return [inst.slots[i].value, set]
    },

    useRef(initial) {
      const inst = box()
      const i = inst.cursor++
      if (!(i in inst.slots) || inst.slots[i].kind !== 'ref') {
        inst.slots[i] = { kind: 'ref', value: { current: initial } }
      }
      return inst.slots[i].value
    },

    useCallback(fn, deps) {
      const inst = box()
      const i = inst.cursor++
      const key = asArray(deps)
      const prev = inst.slots[i]
      if (prev !== undefined && prev.kind === 'callback' && sameDeps(prev.deps, key)) return prev.fn
      inst.slots[i] = { kind: 'callback', fn, deps: key }
      return fn
    },

    useMemo(fn, deps) {
      const inst = box()
      const i = inst.cursor++
      const key = asArray(deps)
      const prev = inst.slots[i]
      if (prev !== undefined && prev.kind === 'memo' && sameDeps(prev.deps, key)) return prev.value
      const value = fn()
      inst.slots[i] = { kind: 'memo', value, deps: key }
      return value
    },

    useEffect(fn, deps) {
      const inst = box()
      const i = inst.cursor++
      const key = asArray(deps)
      const prev = inst.slots[i]
      const changed = prev === undefined || prev.kind !== 'effect' || !sameDeps(prev.deps, key)
      if (changed) {
        inst.slots[i] = { kind: 'effect', deps: key }
        pendingEffects.push(fn)
      }
    },
  }

  /** 真跑一遍组件树里的函数组件。 */
  React.render = (vnode) => {
    stack = []
    pendingEffects = []
    return expand(vnode, 'root')
  }
  React.flushEffects = () => {
    const fns = pendingEffects
    pendingEffects = []
    for (const fn of fns) {
      const cleanup = fn()
      if (typeof cleanup === 'function') { /* 测试里不管卸载 */ }
    }
  }
  /** 换一个组件实例(重置全部 hook 槽)。 */
  React.resetHooks = () => {
    instances.clear()
    stack = []
    pendingEffects = []
  }

  function expand(node, path) {
    if (node === null || node === undefined || node === false) return null
    if (Array.isArray(node)) return node.map((n, i) => expand(n, `${path}.${i}`))
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const Comp = node.type
      const props = { ...node.props }
      if (node.children.length) {
        props.children = node.children.length === 1 ? node.children[0] : node.children
      }
      // 进入组件:把实例 key 压栈,组件内的 hook 都记在这个实例上
      const name = Comp.name || 'anon'
      stack.push(`${path}:${name}`)
      const inst = box()
      inst.cursor = 0
      let out
      try {
        out = Comp(props)
      } finally {
        stack.pop()
      }
      return expand(out, `${path}:${name}`)
    }
    return { ...node, children: node.children.map((c, i) => expand(c, `${path}.${i}`)).filter(Boolean) }
  }

  return React
}

/**
 * `/settings/read` 的标准应答。
 *
 * 设置页一打开就会拉一次选项,所以每个渲染设置页的测试都会遇到这个请求。
 * 统一给一份形状正确的应答,免得测试桩返回空对象让界面渲染成半截。
 * @param {object} [overrides] 覆盖 editable 里的字段
 */
function settingsReadResponse(overrides = {}) {
  return jsonResponse(200, {
    ok: true,
    ns: 'global-memory',
    revision: 0,
    editable: {
      autoMemory: false,
      hintEnabled: false,
      completePromptInject: true,
      injectBudgetChars: 4000,
      maxWritesPerTurn: 3,
      organizedRawDisposition: 'archive',
      organizeBatchRawScope: 'selected',
      organizeModel: '',
      organizeProvider: '',
      organizeBudgetChars: 12000,
      // 自动召回相关。默认值要和宿主 Config 保持一致,否则界面测出来的
      // 开关状态跟真实运行对不上。
      autoRecall: false,
      recallMaxResults: 3,
      recallMinScore: 0.25,
      recallMinPromptChars: 4,
      recallIgnoredEntries: true,
      noInjectCategories: [],
      // Embedding 语义检索。默认关着,和宿主 Config 一致。
      embeddingEnabled: false,
      embeddingBaseUrl: '',
      embeddingModel: '',
      embeddingMinScore: 0.45,
      embeddingDedupeMinScore: 0.92,
      ...overrides,
    },
    embeddingKey: { configured: false, source: '', envVar: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY' },
    embeddingReady: false,
    embeddingReason: 'embedding 语义检索未开启',
    locked: { allowLanAccess: false, configFile: 'cordis.patch.yml', configKey: 'allowLanAccess' },
    nextSessionOnly: ['injectBudgetChars'],
  })
}

/**
 * `/settings/models` 的标准应答(模型目录)。
 *
 * 选项界面打开时会拉一次模型目录给「整理用哪个模型」做下拉。
 * 给一份有内容的目录,顺带覆盖选择器那条路。
 * @param {object} [opts] 覆盖项
 */
function settingsModelsResponse(opts = {}) {
  return jsonResponse(200, {
    ok: true,
    providers: [
      { id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }] },
      { id: 'p2', name: 'P2', models: [{ id: 'm3', name: 'M3' }] },
    ],
    defaultSelection: { provider: 'p1', model: 'm1' },
    ...opts,
  })
}

/** 从渲染树里按条件找节点。 */
function find(node, pred, acc = []) {  if (!node) return acc
  if (Array.isArray(node)) {
    for (const n of node) find(n, pred, acc)
    return acc
  }
  if (typeof node !== 'object') return acc
  if (pred(node)) acc.push(node)
  for (const c of node.children || []) find(c, pred, acc)
  return acc
}

/** 把树里所有字符串收集起来,用于断言文案。 */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children || []).map(textOf).join('')
}

/** 造一个假 document。 */
function makeDocument(log) {
  const styles = []
  return {
    currentScript: { src: 'http://127.0.0.1:8080/plugins/@xeraph627/dsh-global-memory/client.js?rev=abc' },
    baseURI: 'http://127.0.0.1:8080/',
    head: {
      appendChild(el) {
        styles.push(el)
        log.styles.push(el)
      },
    },
    createElement(tag) {
      return {
        tag,
        attributes: {},
        textContent: '',
        setAttribute(k, v) { this.attributes[k] = v },
        // 导出功能靠 a.click() 触发下载。不补这个方法会在沙箱里抛
        // TypeError,被 catch 吃掉,表现成「导出没反应」。
        click() {
          log.clicks.push({ tag, href: this.href, download: this.download })
        },
      }
    },
    querySelectorAll() {
      return []
    },
    querySelector(sel) {
      // 只认样式表去重那一条
      if (String(sel).includes('data-plugin-css')) {
        return styles.find((s) => s.attributes['data-plugin-css'] === 'dsh-global-memory') || null
      }
      return null
    },
    body: {
      appendChild() {},
      removeChild() {},
    },
  }
}

/**
 * 在沙箱里跑 client.js,返回它交出的模块定义。
 * `fetchImpl` 用来注入假响应。
 */
function loadBundle({ fetchImpl, confirmImpl, handleModelsItself = false } = {}) {
  const log = { styles: [], sets: [], fetches: [], registered: [], blobs: [], createdUrls: [], clicks: [] }
  const doc = makeDocument(log)
  const React = makeReact(log)

  let loaded = null
  const sandbox = {
    console,
    URL,
    Symbol,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    Error,
    Promise,
    Math,
    Date,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      log.fetches.push({ url, init })
      // 模型目录是选项界面的附带请求,绝大多数用例不关心它,统一兜一份。
      // 想测降级路径的用例在 fetchImpl 里显式处理 /settings/models,
      // 由下面这个判断放行 —— 否则它们永远走不到自己的分支。
      if (String(url).includes('/settings/models') && !handleModelsItself) {
        return settingsModelsResponse()
      }
      return fetchImpl(url, init)
    },
    location: { href: 'http://127.0.0.1:8080/' },
    document: doc,
    // 导出功能要用 Blob + createObjectURL 触发下载。vm 沙箱里没有,给个
    // 最小实现:把内容记进 log.downloads,测试就能断言导出了什么。
    Blob: class Blob {
      constructor(parts, opts) {
        this.parts = parts
        this.type = opts && opts.type
        log.blobs.push(this)
      }
    },
  }
  // URL 本体是 Node 的,只补上浏览器那两个静态方法
  sandbox.URL = Object.create(URL)
  sandbox.URL.createObjectURL = (blob) => {
    log.createdUrls.push(blob)
    return 'blob:fake/' + log.createdUrls.length
  }
  sandbox.URL.revokeObjectURL = () => {}
  // 浏览器里一定有 confirm,vm 沙箱里没有 —— 想测二次确认就得显式注入
  if (typeof confirmImpl === 'function') sandbox.confirm = confirmImpl
  sandbox.window = sandbox
  sandbox.window.__ModuleLoader__ = {
    load(def) {
      loaded = def
    },
  }
  sandbox.globalThis = sandbox

  const context = vm.createContext(sandbox)
  new vm.Script(SOURCE, { filename: 'client.js' }).runInContext(context)
  assert.ok(loaded, 'bundle 必须调用 window.__ModuleLoader__.load')
  assert.equal(loaded.id, '@xeraph627/dsh-global-memory', 'load 的 id 必须等于包名(含 scope)')

  const mod = loaded.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })

  return { mod, log, React, document: doc }
}

/** 造一个假客户端 ctx,记录插槽注册。 */
function makeCtx(log) {
  const slots = new Map()
  const dicts = []
  const ctx = {
    effect(fn, label) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: {
      register(ns, dictsArg) {
        dicts.push({ ns, dicts: dictsArg })
        return () => {}
      },
      bind() {
        return (key, vars) => {
          const d = dicts[0]?.dicts
          let out = (d?.zh && d.zh[key]) || key
          if (vars) for (const k of Object.keys(vars)) out = out.replace('{' + k + '}', String(vars[k]))
          return out
        }
      },
      subscribe: () => () => {},
    },
    slots: {
      inject(key, cb) {
        cb()
      },
      register(opts, Component) {
        log.registered.push({ opts, Component })
        slots.set(opts.id, { opts, Component })
        return () => slots.delete(opts.id)
      },
    },
  }
  return { ctx, slots, dicts }
}

/** 造一个 JSON 响应。 */
const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})

// ---------- 测试 ----------

test('bundle 结构:load 的 id 与包名一致,且交出 inject/apply', () => {
  const { mod } = loadBundle({ fetchImpl: async () => jsonResponse(200, {}) })
  assert.equal(mod.inject.includes('slots'), true)
  assert.equal(mod.inject.includes('locale'), true)
  assert.equal(typeof mod.apply, 'function')
})

test('apply 往 assistant-actions、settings.section、sidebar.panellist、main、plugins.bundle.config 各注册一次', () => {
  const { mod, log, React } = loadBundle({ fetchImpl: async () => jsonResponse(200, {}) })
  const { ctx, dicts } = makeCtx(log)
  mod.apply(ctx)

  const keys = log.registered.map((r) => r.opts.name)
  assert.deepEqual(keys.sort(), [
    'conversation.chat.assistant-actions',
    'main',
    'plugins.bundle.config',
    'settings.section',
    'sidebar.panellist',
  ])

  const action = log.registered.find((r) => r.opts.name === 'conversation.chat.assistant-actions')
  assert.equal(action.opts.id, 'global-memory')
  assert.equal(action.opts.order, 20)

  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  assert.equal(section.opts.id, 'agent-memory')
  assert.equal(section.opts.order, 24)
  // label 必须是 thunk:宿主每次投影都重读,切语言才能自动跟随
  assert.equal(typeof section.opts.label, 'function')
  assert.equal(section.opts.label(), '全局记忆')

  // 侧边栏入口:图标走 sidebar.panellist,主面板按同一个 id 作 main 的 key
  const icon = log.registered.find((r) => r.opts.name === 'sidebar.panellist')
  assert.equal(icon.opts.id, 'global-memory')
  assert.equal(typeof icon.opts.label, 'function')
  assert.equal(icon.opts.label(), '全局记忆')

  const page = log.registered.find((r) => r.opts.name === 'main')
  assert.equal(page.opts.key, 'global-memory', 'main 的 key 必须和侧边栏 id 一致,否则点不进去')

  // 中英双语基线一次注册
  assert.equal(dicts.length, 1)
  assert.equal(dicts[0].ns, 'global-memory')
  assert.ok(dicts[0].dicts.zh && dicts[0].dicts.en, '必须同时提供 zh 和 en')
  assert.equal(dicts[0].dicts.zh['panel.title'], '全局记忆')
  assert.equal(dicts[0].dicts.en['panel.title'], 'Global Memory')
})

test('样式只注入一次', () => {
  const { mod, log } = loadBundle({ fetchImpl: async () => jsonResponse(200, {}) })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  mod.apply(ctx)
  const styled = log.styles.filter((s) => s.attributes['data-plugin-css'] === 'dsh-global-memory')
  assert.equal(styled.length, 1)
})

test('样式热重载:已有样式表内容旧了会就地更新,不再重复插一张', () => {
  const { mod, log, document } = loadBundle({ fetchImpl: async () => jsonResponse(200, {}) })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const first = log.styles[0]
  assert.ok(first.textContent.includes('.gm-optgroup'), '要带上插件页配置卡片的样式')
  // 模拟热重载:DOM 里留着上一版的旧 <style>,内容缺了新规则
  const stale = { ...first, textContent: '.gm-panel{display:flex}' }
  const original = document.querySelector
  document.querySelector = (sel) => (String(sel).includes('data-plugin-css') ? stale : original(sel))
  mod.apply(ctx)
  assert.equal(log.styles.length, 1, '不要重复插第二张样式表')
  assert.ok(stale.textContent.includes('.gm-optgroup'), '旧样式表要就地补上新规则')
  assert.ok(stale.textContent.includes('.gm-opt'), '旧规则也要还在')
})

test('记住按钮:点一下真发 POST /remember,成功后禁用并显示已记住', async () => {
  const seen = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      return jsonResponse(200, { ok: true, id: 'm1', entry: { id: 'm1' } })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)

  const action = log.registered.find((r) => r.opts.name === 'conversation.chat.assistant-actions')
  const vnode = action.Component({ messageId: 'msg-1', sessionId: 'sess-1' })
  const tree = React.render(vnode)

  const buttons = find(tree, (n) => n.type === 'button')
  assert.equal(buttons.length, 1)
  assert.equal(textOf(buttons[0]), '记住')
  assert.equal(buttons[0].props.disabled, false)

  await buttons[0].props.onClick()
  assert.equal(seen.length, 1)
  assert.ok(seen[0].url.endsWith('/dsh-global-memory-api/remember'))
  assert.equal(seen[0].init.method, 'POST')
  const body = JSON.parse(seen[0].init.body)
  assert.equal(body.messageId, 'msg-1')
  assert.equal(body.sessionId, 'sess-1')
  // 正文由宿主按 id 取,客户端不上送正文
  assert.equal(body.text, undefined)

  // 同一个组件实例再渲染一次:state 要保留(setState 已经把 done 写进槽位)
  const after = find(React.render(action.Component({ messageId: 'msg-1', sessionId: 'sess-1' })), (n) => n.type === 'button')
  assert.equal(textOf(after[0]), '已记住')
  assert.equal(after[0].props.disabled, true)
})

test('记住按钮:duplicate 不算错,显示已记过', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async () => jsonResponse(409, { ok: false, reason: 'duplicate', message: '这条已经记过了' }),
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const action = log.registered.find((r) => r.opts.name === 'conversation.chat.assistant-actions')
  const tree = React.render(action.Component({ messageId: 'msg-2', sessionId: 'sess-1' }))
  const btn = find(tree, (n) => n.type === 'button')[0]
  await btn.props.onClick()
  // 同一个实例:state 保留
  const after = find(React.render(action.Component({ messageId: 'msg-2', sessionId: 'sess-1' })), (n) => n.type === 'button')[0]
  assert.equal(textOf(after), '已记过')
  assert.equal(after.props['data-state'], 'exists')
})

test('设置页:拉到列表并渲染条目,分类用中文标签', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async () =>
      jsonResponse(200, {
        ok: true,
        scope: 'organized',
        rows: [
          { id: 'm1', text: '主人爱吃大白饭', category: 'user', origin: 'user', createdAt: 1700000000000, locked: true },
        ],
        stats: { organized: 1, raw: 0, archive: 0 },
      }),
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  const tree = React.render(section.Component({ close() {} }))
  React.flushEffects()
  // 等列表请求落地
  await new Promise((r) => setTimeout(r, 10))
  const rerendered = React.render(section.Component({ close() {} }))

  // 默认紧凑视图,分类是收起的 —— 先展开「关于用户」那一组
  const head = find(rerendered, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  assert.ok(head !== undefined, '紧凑视图要有可点的分类头')
  head.props.onClick()
  const opened = React.render(section.Component({ close() {} }))

  const allText = textOf(opened)
  assert.ok(allText.includes('主人爱吃大白饭'), '展开分类后要能看到条目正文')
  assert.ok(allText.includes('关于用户'), '分类要显示中文标签')
  assert.ok(allText.includes('正式条目'))
})

test('设置页:读失败给出可读错误,不白屏', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async () => jsonResponse(500, { ok: false, error: '磁盘满了' }),
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('读取失败'), '要有可读错误')
})

test('搜索:按正文子串过滤,空格分词全命中,清空后回到全量', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async () =>
      jsonResponse(200, {
        ok: true,
        scope: 'organized',
        rows: [
          { id: 'm1', text: '主人爱吃大白饭', category: 'user', origin: 'user', createdAt: 1, locked: true },
          { id: 'm2', text: '项目路径在 D 盘', category: 'project', origin: 'agent', createdAt: 2, locked: false },
          { id: 'm3', text: '主人讨厌香菜', category: 'user', origin: 'user', createdAt: 3, locked: true },
        ],
        stats: { organized: 3, raw: 0, archive: 0 },
      }),
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  /** 找搜索框。 */
  const searchBox = () =>
    find(React.render(section.Component({ close() {} })), (n) => n.type === 'input' && n.props.type === 'search')[0]

  // 搜索时一律平铺(不套折叠),所以命中项直接可见
  searchBox().props.onChange({ target: { value: '香菜' } })
  let text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('主人讨厌香菜'), '要能搜到命中项')
  assert.ok(!text.includes('主人爱吃大白饭'), '不匹配的条目要被滤掉')
  assert.ok(text.includes('命中 1 条'), '要报命中数')

  // 空格分词:两个词都得在正文里
  searchBox().props.onChange({ target: { value: '主人 大白饭' } })
  text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('主人爱吃大白饭'), '分词全命中才留下')
  assert.ok(!text.includes('主人讨厌香菜'), '缺一个词的不能留下')

  // 搜不到时说一句,不是白屏
  searchBox().props.onChange({ target: { value: 'zzz不存在zzz' } })
  text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('没有匹配的记忆'), '搜不到要给人话')

  // 清空回到全量
  searchBox().props.onChange({ target: { value: '' } })
  text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('主人爱吃大白饭') || text.includes('关于用户'), '清空后要回到全量(紧凑视图只显示分类头)')
})

test('紧凑视图:同分类折叠成一组,点开才出条目;展开视图全部平铺', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async () =>
      jsonResponse(200, {
        ok: true,
        scope: 'organized',
        rows: [
          { id: 'm1', text: '主人爱吃大白饭', category: 'user', origin: 'user', createdAt: 1, locked: true },
          { id: 'm2', text: '主人讨厌香菜', category: 'user', origin: 'user', createdAt: 2, locked: true },
          { id: 'm3', text: '项目路径在 D 盘', category: 'project', origin: 'agent', createdAt: 3, locked: false },
        ],
        stats: { organized: 3, raw: 0, archive: 0 },
      }),
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  /** 取当前树的分类头。 */
  const heads = () =>
    find(
      React.render(section.Component({ close() {} })),
      (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'),
    )

  // 默认紧凑:两个分类各一个头,条目本身收着
  let current = heads()
  assert.equal(current.length, 2, '两个分类要各成一组')
  let text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(!text.includes('主人爱吃大白饭'), '默认收起时不该看到条目正文')
  assert.ok(text.includes('关于用户'), '但分类名要露出来')
  assert.ok(text.includes('项目与环境'), '第二个分类也要露出来')

  // 展开「关于用户」:组内 2 条出来,另一组仍收着
  heads()[0].props.onClick()
  text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('主人爱吃大白饭'), '展开后要看到这一组的条目')
  assert.ok(text.includes('主人讨厌香菜'))
  assert.ok(!text.includes('项目路径在 D 盘'), '别把另一组也一起展开了')

  // 切到展开视图:全部平铺,没有分类头
  const fullBtn = find(
    React.render(section.Component({ close() {} })),
    (n) => n.type === 'button' && textOf(n) === '展开',
  )[0]
  fullBtn.props.onClick()
  const fullTree = React.render(section.Component({ close() {} }))
  assert.equal(heads().length, 0, '展开视图不该有分类头')
  text = textOf(fullTree)
  assert.ok(text.includes('主人爱吃大白饭') && text.includes('项目路径在 D 盘'), '展开视图要平铺所有条目')
})

test('侧边栏主面板:同一个面板挂到 main 槽,单层自己滚动', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async () =>
      jsonResponse(200, {
        ok: true,
        scope: 'organized',
        rows: [{ id: 'm1', text: '主人爱吃大白饭', category: 'user', origin: 'user', createdAt: 1, locked: true }],
        stats: { organized: 1, raw: 0, archive: 0 },
      }),
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)

  const page = log.registered.find((r) => r.opts.name === 'main')
  const tree = React.render(page.Component({}))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const rerendered = React.render(page.Component({}))

  // 外层是面板页容器,不是设置页那种悬浮小卡
  assert.equal(rerendered.props.className.includes('gm-page'), true, '要挂面板页容器')
  assert.equal(rerendered.props['data-dsh-global-memory-view'], '', '要带语义锚点给皮肤用')

  // 滚动必须挂在这个外层自己身上。曾经写成「外层 height:100% + 内层
  // flex:1 滚动区」,而主面板父容器是 flex:1;min-height:0 的 flex 盒,
  // 百分比高度算不出确定值,内层塌成 0 高 —— 整页既滚不动又显示不全。
  const kids = find(rerendered, (n) => n.props && typeof n.props.className === 'string')
  assert.equal(
    kids.some((n) => n.props.className.includes('gm-pagescroll')),
    false,
    '不要再套一层内层滚动区',
  )

  // 标题只出现一次:面板页头 + MemoryPanel 自己的说明行,不能重复标题
  const text = textOf(rerendered)
  const titleHits = text.split('全局记忆').length - 1
  assert.equal(titleHits, 1, '标题只该出现一次,别在页面头里重复')

  // 侧边栏图标只画 glyph,不抢按钮和标签的活
  const icon = log.registered.find((r) => r.opts.name === 'sidebar.panellist')
  const glyph = React.render(icon.Component({ size: 16, active: true }))
  assert.equal(glyph.type, 'svg', '图标组件要交出 svg')
  assert.equal(glyph.props['data-dsh-panel-entry'], 'global-memory', '要带皮肤认领用的标记')
  assert.equal(glyph.props.width, 16, '尺寸要跟外壳给的一致')
  assert.equal(glyph.props['aria-hidden'], 'true', '图标是装饰,不该被读屏念')
})

test('选项:读出配置并渲染开关,安全项只显示不给改', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse({ autoMemory: true })
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const tree = React.render(section.Component({ close() {} }))

  const text = textOf(tree)
  assert.ok(text.includes('选项'), '要有选项区标题')
  assert.ok(text.includes('让模型自己判断该记什么'), '要有自动记忆开关')

  // 自动记忆读出来是 true,开关该是打开状态
  // 开关是 span[role=switch],不是原生 checkbox —— 原生那个小方框在这个
  // 宽度里太弱,和本体设置页也不统一。
  const auto = find(tree, (n) => n.props && n.props.role === 'switch')[0]
  assert.ok(auto, '要有开关控件')
  assert.equal(auto.props['aria-checked'], 'true', '要反映当前配置')

  // 安全项:露名字和文件路径,但**没有**对应的可改控件
  assert.ok(text.includes('只能在配置文件里改'), '要有只读区标题')
  assert.ok(text.includes('cordis.patch.yml'), '要给出文件路径')
  assert.ok(text.includes('allowLanAccess'), '要给出配置项名称')
  const lanToggles = find(
    tree,
    (n) => n.type === 'input' && String(n.props.checked) !== 'undefined' && n.props['data-key'] === 'allowLanAccess',
  )
  assert.equal(lanToggles.length, 0, '安全项不该有可改控件')

  // 注入预算标注「下个会话生效」
  assert.ok(text.includes('下个会话生效'), '注入类选项要标注生效时机')
})

test('选项:改开关立刻提交,只发白名单字段', async () => {
  const seen = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/settings/write')) {
        return jsonResponse(200, {
          ok: true,
          refreshed: true,
          revision: 1,
          editable: {
            autoMemory: true,
            hintEnabled: false,
            injectBudgetChars: 4000,
            maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive',
            organizeModel: '',
            organizeProvider: '',
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  const tree = React.render(section.Component({ close() {} }))
  const auto = find(tree, (n) => n.props && n.props.role === 'switch')[0]
  await auto.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  const write = seen.find((s) => s.url.includes('/settings/write'))
  assert.ok(write, '要发出写请求')
  const payload = JSON.parse(write.init.body)
  assert.deepEqual(Object.keys(payload.patch), ['autoMemory'], '只发改动的那个字段')
  assert.equal(payload.patch.autoMemory, true)

  // 保存成功要给反馈
  const after = textOf(React.render(section.Component({ close() {} })))
  assert.ok(after.includes('已保存'), '要告诉用户存好了')
})

test('选项:连续保存两次不会撞乐观锁', async () => {
  // 回归用例。宿主的 mutate 带 expectedRevision 就是乐观锁:每次写入都
  // 会把 revision 加一,前端如果一直用打开页面时那个旧值,第二次保存必报
  // `changed since it was read`。所以写成功后必须把新 revision 存回去。
  const writes = []
  let revision = 1
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) {
        return jsonResponse(200, {
          ok: true,
          ns: 'global-memory',
          revision,
          editable: {
            autoMemory: false,
            hintEnabled: false,
            injectBudgetChars: 4000,
            maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive',
            organizeModel: '',
            organizeProvider: '',
          },
          locked: { allowLanAccess: false, configFile: 'cordis.patch.yml', configKey: 'allowLanAccess' },
          nextSessionOnly: ['injectBudgetChars'],
        })
      }
      if (url.includes('/settings/write')) {
        const body = JSON.parse(init.body)
        writes.push(body)
        // 模拟宿主的乐观锁:revision 对不上就报冲突
        if (typeof body.revision === 'number' && body.revision !== revision) {
          return jsonResponse(409, {
            ok: false,
            error: 'write-failed',
            message: `settings namespace "global-memory" changed since it was read (expected revision ${body.revision}, now ${revision})`,
            revision,
          })
        }
        revision += 1
        return jsonResponse(200, {
          ok: true,
          refreshed: true,
          revision,
          editable: {
            autoMemory: true,
            hintEnabled: true,
            injectBudgetChars: 4000,
            maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive',
            organizeModel: '',
            organizeProvider: '',
          },
        })
      }
      if (url.includes('/settings/models')) {
        return jsonResponse(200, { ok: true, providers: [], defaultSelection: null })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  // 第一次:打开自动记忆
  let tree = React.render(section.Component({ close() {} }))
  const first = find(tree, (n) => n.props && n.props.role === 'switch')[0]
  await first.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  // 第二次:打开中途提醒 —— 这一步以前必报 revision 冲突
  tree = React.render(section.Component({ close() {} }))
  const second = find(tree, (n) => n.props && n.props.role === 'switch')[1]
  await second.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(writes.length, 2, '两次都该发出写请求')
  assert.equal(writes[1].revision, 2, '第二次要用第一次写回的新 revision')

  const after = textOf(React.render(section.Component({ close() {} })))
  assert.ok(!after.includes('changed since it was read'), '不该再出现版本冲突')
  assert.ok(after.includes('已保存'), '第二次也要保存成功')
})

test('选项:模型从下拉里挑,选进选出都行', async () => {
  const writes = []
  let editable = { organizeProvider: 'p1', organizeModel: 'm1' }
  const { mod, log, React } = loadBundle({
    handleModelsItself: true,
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) {
        return settingsReadResponse({ organizeProvider: editable.organizeProvider, organizeModel: editable.organizeModel })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      if (url.includes('/settings/write')) {
        const body = JSON.parse(init.body)
        writes.push(body)
        editable = { ...editable, ...body.patch }
        return jsonResponse(200, {
          ok: true,
          revision: 5 + writes.length,
          editable: {
            autoMemory: false,
            hintEnabled: false,
            injectBudgetChars: 4000,
            maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive',
            organizeModel: editable.organizeModel,
            organizeProvider: editable.organizeProvider,
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const tree = React.render(section.Component({ close() {} }))

  // 只有一个下拉:多选一的下拉不会出现「选进去就出不来」的死角
  const selects = find(tree, (n) => n.type === 'select' && n.props['data-key'] === 'organizeModel')
  assert.equal(selects.length, 1, '模型选择该是一个下拉')
  const select = selects[0]

  // 第一项是「跟随默认」,后面按 provider 分组
  const first = select.children[0]
  assert.equal(first.props.value, '', '第一项是跟随默认(空值)')
  const groups = select.children.slice(1)
  assert.ok(groups.length >= 2, '按 provider 分组')
  assert.equal(groups[0].type, 'optgroup')

  // 当前配置 p1/m1 应该落在某个具体选项上,而不是「跟随默认」
  assert.notEqual(select.props.value, '', '已有具体模型时不该显示成跟随默认')

  // 挑 p2 下的 m3
  const p2Group = groups.find((g) => g.props.label === 'P2')
  assert.ok(p2Group, '要有 P2 这一组')
  const m3 = p2Group.children[0]
  await select.props.onChange({ target: { value: m3.props.value } })
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(writes[0].patch.organizeProvider, 'p2')
  assert.equal(writes[0].patch.organizeModel, 'm3')
  assert.equal(writes.length, 1, 'provider 和 model 要一次写完,否则撞 revision')

  // 再选回「跟随默认」—— 这一步以前是走不回去的
  const tree2 = React.render(section.Component({ close() {} }))
  const select2 = find(tree2, (n) => n.type === 'select' && n.props['data-key'] === 'organizeModel')[0]
  await select2.props.onChange({ target: { value: '' } })
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(writes[1].patch.organizeProvider, '', '要能选回跟随默认')
  assert.equal(writes[1].patch.organizeModel, '')
})

test('选项:选过具体模型后还能选回跟随默认', async () => {
  // 回归用例。曾经把「跟随默认」做成单独的单选按钮:单选选上不能取消,
  // 而后面的下拉又只在「不跟随」时才渲染 —— 一旦点了跟随默认,模型选择
  // 就彻底锁死,再也选不回具体模型。改成单下拉后不存在这个死角。
  const writes = []
  let editable = { organizeProvider: '', organizeModel: '' } // 当前是跟随默认
  const { mod, log, React } = loadBundle({
    handleModelsItself: true,
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) {
        return settingsReadResponse({ organizeProvider: editable.organizeProvider, organizeModel: editable.organizeModel })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      if (url.includes('/settings/write')) {
        const body = JSON.parse(init.body)
        writes.push(body)
        editable = { ...editable, ...body.patch }
        return jsonResponse(200, {
          ok: true,
          revision: 9,
          editable: {
            autoMemory: false,
            hintEnabled: false,
            injectBudgetChars: 4000,
            maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive',
            organizeModel: editable.organizeModel,
            organizeProvider: editable.organizeProvider,
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  // 从「跟随默认」状态出发,先挑一个具体模型
  let tree = React.render(section.Component({ close() {} }))
  let select = find(tree, (n) => n.type === 'select' && n.props['data-key'] === 'organizeModel')[0]
  assert.equal(select.props.value, '', '初始是跟随默认')
  const p1Group = select.children.slice(1).find((g) => g.props.label === 'P1')
  await select.props.onChange({ target: { value: p1Group.children[0].props.value } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(writes[0].patch.organizeModel, 'm1')

  // 下拉仍然在(不是被隐藏掉),所以还能再选回去
  tree = React.render(section.Component({ close() {} }))
  select = find(tree, (n) => n.type === 'select' && n.props['data-key'] === 'organizeModel')[0]
  assert.ok(select, '选了具体模型之后下拉必须还在')
  await select.props.onChange({ target: { value: '' } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(writes[1].patch.organizeProvider, '')
  assert.equal(writes[1].patch.organizeModel, '')
})

test('选项:模型目录不可用时退回手动输入,功能不消失', async () => {
  const { mod, log, React } = loadBundle({
    handleModelsItself: true,
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/settings/models')) {
        // 宿主没有 llm 服务时的应答形状
        return jsonResponse(200, { ok: true, providers: [], defaultSelection: null, unavailable: 'no-llm' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const tree = React.render(section.Component({ close() {} }))

  // 没有下拉,但要能手动填 —— 不能因为拉不到目录就把这项功能拿掉
  // 只数带 data-key 的下拉:页面上还有别的 select(比如导出范围),
  // 一刀切数所有 select 会把无关的也算进来。
  assert.equal(find(tree, (n) => n.type === 'select' && n.props['data-key'] !== undefined).length, 0, '目录不可用时不画模型下拉')
  const textInputs = find(tree, (n) => n.type === 'input' && n.props.type === 'text')
  assert.ok(textInputs.length >= 2, '要退回两个手动输入框')
  const text = textOf(tree)
  assert.ok(text.includes('只能手动填写'), '要说明为什么是手填')
})

test('选项:整理后 raw 去向是三选一单选,默认归档,选删除会警告', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const tree = React.render(section.Component({ close() {} }))

  // 按 name 认出「流水去向」那一组 —— 模型选择器里也有一个 radio
  const radios = find(
    tree,
    (n) => n.type === 'input' && n.props.type === 'radio' && n.props.name === 'gm-raw-disposition',
  )
  assert.equal(radios.length, 3, '三个去向各一个单选')
  // 默认归档
  assert.equal(radios[0].props.checked, true, '默认该是归档')

  const text = textOf(tree)
  assert.ok(text.includes('收进归档'), '要有归档选项')
  assert.ok(text.includes('原样保留'), '要有保留选项')
  assert.ok(text.includes('直接删除'), '要有删除选项')
  // 默认不是 delete,所以不该有警告
  assert.ok(!text.includes('删除不可恢复'), '没选删除时不该吓人')
})

test('选项:选中删除时给出不可恢复的警告', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse({ organizedRawDisposition: 'delete' })
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('删除不可恢复'), '选删除要明确警告')
})

test('选项:读失败给可读错误,不白屏', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return jsonResponse(500, { ok: false, error: '磁盘满了' })
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('读取选项失败'), '选项读失败也要说人话')
  // 页面其余部分照常渲染,不能因为选项挂了就白屏
  assert.ok(text.includes('AI 整理'), '其他块要继续渲染')
})

test('接口返回非 JSON 时给出能定位的错,而不是 undefined', async () => {  const { mod, log, React } = loadBundle({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token <')
      },
    }),
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('非 JSON'), '要把「拿回的不是 JSON」说出来')
})

// ---------- AI 整理界面 ----------

/** 找到「AI 整理」区块里的按钮,按文案筛。 */
const buttonByText = (tree, label) => find(tree, (n) => n.type === 'button' && textOf(n) === label)[0]

test('AI 整理:生成草稿只调 draft 接口,绝不自己调 apply', async () => {
  const seen = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      seen.push(url)
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '主人喜欢大白饭', category: 'user' }],
          meta: { diff: { added: 1, removed: 0, kept: 0 }, restoredLocked: 0, droppedRaw: 0 },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {} })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  let tree = React.render(section.Component({ close() {} }))
  const gen = buttonByText(tree, '生成整理草稿')
  assert.ok(gen, '要有生成按钮')
  await gen.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  // 关键:只打了 draft,没有自动打 apply
  assert.ok(seen.some((u) => u.includes('/organize/draft')), '要调 draft')
  assert.ok(!seen.some((u) => u.includes('/organize/apply')), '生成草稿时绝不能自动保存')

  // 草稿进入待确认状态,正文可编辑
  tree = React.render(section.Component({ close() {} }))
  const area = find(tree, (n) => n.type === 'textarea' && n.props.value === '主人喜欢大白饭')[0]
  assert.ok(area, '草稿正文要出现在可编辑的 textarea 里')
  assert.ok(buttonByText(tree, '确认并保存'), '要有确认按钮')
})

test('AI 整理:用户改过的正文按改后的提交', async () => {
  const posts = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '模型原话', category: 'fact' }],
          meta: { diff: { added: 1, removed: 0, kept: 0 }, restoredLocked: 0, droppedRaw: 0 },
        })
      }
      if (url.includes('/organize/apply')) {
        posts.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, written: 1, generationId: 'gen-1' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {} })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  await buttonByText(React.render(section.Component({ close() {} })), '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  // 在 textarea 里改字
  let tree = React.render(section.Component({ close() {} }))
  const area = find(tree, (n) => n.type === 'textarea' && n.props.value === '模型原话')[0]
  area.props.onChange({ target: { value: '用户改过的说法' } })
  await new Promise((r) => setTimeout(r, 0))

  // 改完之后确认保存
  tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '确认并保存').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].entries, [{ text: '用户改过的说法', category: 'fact' }])
})

test('AI 整理:没有流水时给一句提示而不是报错', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, { ok: false, error: 'nothing-to-organize', message: '没有待整理' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {} })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  await buttonByText(React.render(section.Component({ close() {} })), '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('没有待整理的流水条目'), '要说人话:' + text)
  assert.ok(!text.includes('失败'), '这不是错误')
})

test('AI 整理:超预算时界面明示漏了多少条,保存时把送达 key 带回 apply', async () => {
  const posts = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '模型看得到的条目', category: 'fact' }],
          meta: {
            diff: { added: 0, removed: 0, kept: 1 },
            restoredLocked: 0,
            restoredUnseen: 22,
            droppedOrganized: 22,
            droppedRaw: 3,
            budgetChars: 12000,
            includedOrganizedKeys: ['id:o1', 'id:o2'],
            includedRawKeys: ['id:r1'],
          },
        })
      }
      if (url.includes('/organize/apply')) {
        posts.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, written: 1, generationId: 'gen-1', restoredUnseen: 22 })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {} })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  await buttonByText(React.render(section.Component({ close() {} })), '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  const tree = React.render(section.Component({ close() {} }))
  const text = textOf(tree)
  assert.ok(text.includes('超出输入预算'), '截断要在界面上明示:' + text)
  assert.ok(text.includes('22 条正式条目'), '要报出漏掉了多少正式条目')
  assert.ok(text.includes('3 条流水'), '也要报出漏掉的流水')
  assert.ok(text.includes('原样保留'), '要说清没送进的不会被删')
  assert.ok(text.includes('调大整理输入预算'), '要告诉用户去哪解决')

  await buttonByText(tree, '确认并保存').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].includedOrganizedKeys, ['id:o1', 'id:o2'], '要把已送达的正式条目 key 带回保存接口')
  assert.deepEqual(posts[0].includedRawKeys, ['id:r1'], '流水同样')
})

test('选项:AI 整理输入预算可编辑,失焦提交', async () => {
  const writes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/settings/write')) {
        const body = JSON.parse(init.body)
        writes.push(body)
        return jsonResponse(200, {
          ok: true,
          refreshed: true,
          revision: 1,
          editable: { organizeBudgetChars: body.patch.organizeBudgetChars },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  let tree = React.render(section.Component({ close() {} }))
  const input = find(
    tree,
    (n) => n.type === 'input' && n.props.type === 'number' && String(n.props.value) === '12000',
  )[0]
  assert.ok(input, '选项里要有整理输入预算的数字框')
  input.props.onChange({ target: { value: '30000' } })
  await new Promise((r) => setTimeout(r, 0))

  tree = React.render(section.Component({ close() {} }))
  const input2 = find(
    tree,
    (n) => n.type === 'input' && n.props.type === 'number' && String(n.props.value) === '30000',
  )[0]
  assert.ok(input2, '输入后值要反映到框里')
  input2.props.onBlur({ target: { value: '30000' } })
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(writes.length, 1, '失焦要提交一次')
  assert.equal(writes[0].patch.organizeBudgetChars, 30000)
})

test('AI 整理:勾选分类后请求带 scopeCategories,不勾则整库', async () => {
  const posts = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/organize/draft')) {
        posts.push(JSON.parse(init.body || '{}'))
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '一条', category: 'fact' }],
          meta: { diff: { added: 1, removed: 0, kept: 0 }, restoredLocked: 0, restoredUnseen: 0, scopeCategories: ['fact'], outOfScope: 2 },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  // 先不勾,点生成 → 请求里不该有 scopeCategories(整库)
  await buttonByText(React.render(section.Component({ close() {} })), '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(posts.length, 1)
  assert.equal(posts[0].scopeCategories, undefined, '没勾分类就是整库整理')

  // 放弃草稿回到 idle,勾上「事实」再生成
  let tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '放弃草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  // 只认分批那一组复选框(选项块里另有一组「整类不注入」的)
  const boxes = find(tree, (n) => n.type === 'input' && n.props.type === 'checkbox' && n.props['data-batch'])
  assert.ok(boxes.length > 0, '分批选择器要有分类复选框')
  boxes[0].props.onChange({ target: { checked: true } })
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(posts.length, 2)
  assert.ok(Array.isArray(posts[1].scopeCategories), '勾了分类就要带 scopeCategories')
  assert.equal(posts[1].scopeCategories.length, 1)
  assert.equal(posts[1].scopeCategories[0], boxes[0].props['data-batch'], '带的要正是勾的那个分类')
})

test('AI 整理:分批草稿显示「这批只整理哪些分类」', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '一条', category: 'fact' }],
          meta: {
            diff: { added: 1, removed: 0, kept: 0 },
            restoredLocked: 0,
            restoredUnseen: 2,
            scopeCategories: ['fact'],
            outOfScope: 2,
            rawOutOfScope: 3,
            batchRawScope: 'selected',
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  await buttonByText(React.render(section.Component({ close() {} })), '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('这批只整理'), '要说明这批的范围:' + text)
  assert.ok(text.includes('其余 2 条原样没动'), '要说清批外没被碰')
  assert.ok(text.includes('另有 3 条不属于这些分类的流水也原样没动'), '批外流水也要说清没被碰:' + text)
})

test('AI 整理:分批草稿保存时把 scopeCategories 带回 apply', async () => {
  const posts = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '一条', category: 'fact' }],
          meta: {
            diff: { added: 1, removed: 0, kept: 0 },
            restoredLocked: 0,
            restoredUnseen: 0,
            scopeCategories: ['fact', 'rule'],
            includedOrganizedKeys: ['id:a'],
            includedRawKeys: [],
          },
        })
      }
      if (url.includes('/organize/apply')) {
        posts.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, written: 1, generationId: 'gen-1' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  await buttonByText(React.render(section.Component({ close() {} })), '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  await buttonByText(React.render(section.Component({ close() {} })), '确认并保存').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].scopeCategories, ['fact', 'rule'], '分批范围要带回保存接口当兜底')
})

test('选项:分批时流水范围默认按勾选分类,切到全部流水会写配置', async () => {
  const writes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/settings/write')) {
        writes.push(JSON.parse(init.body))
        return settingsReadResponse({ organizeBatchRawScope: 'all' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  const radios = find(
    tree,
    (n) => n.type === 'input' && n.props.type === 'radio' && n.props.name === 'gm-batch-raw-scope',
  )
  assert.equal(radios.length, 2, '两个范围各一个单选')
  assert.equal(radios[0].props.checked, true, '默认只整理勾选分类的流水')
  assert.equal(radios[1].props.checked, false)
  const text = textOf(tree)
  assert.ok(text.includes('分批整理时流水怎么算'), '要有这个选项')
  assert.ok(text.includes('只整理勾选分类的流水'), '要写清默认范围')
  assert.ok(text.includes('全部流水都参与每一批'), '要给出回退到旧行为的选项')

  await radios[1].props.onChange({ target: { checked: true } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(writes.length, 1)
  assert.equal(writes[0].patch.organizeBatchRawScope, 'all', '选旧行为要把 all 写进配置')

  tree = React.render(section.Component({ close() {} }))
  const after = find(
    tree,
    (n) => n.type === 'input' && n.props.type === 'radio' && n.props.name === 'gm-batch-raw-scope',
  )
  assert.equal(after[1].props.checked, true, '保存后回填成选中的旧行为')
})

test('AI 整理:选项切到全部流水后,分批提示和草稿说明都如实改口', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse({ organizeBatchRawScope: 'all' })
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '一条', category: 'fact' }],
          meta: {
            diff: { added: 1, removed: 0, kept: 0 },
            restoredLocked: 0,
            restoredUnseen: 0,
            scopeCategories: ['fact'],
            outOfScope: 2,
            rawOutOfScope: 0,
            batchRawScope: 'all',
            batchRaw: true,
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  const boxes = find(tree, (n) => n.type === 'input' && n.props.type === 'checkbox' && n.props['data-batch'])
  boxes[0].props.onChange({ target: { checked: true } })
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  let text = textOf(tree)
  assert.ok(text.includes('当前选项让全部流水都参与每一批'), '旧行为下分批提示不能再说没勾的流水也原样保留:' + text)

  await buttonByText(tree, '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('当前选项：全部流水都参与每一批'), '草稿顶部要说明这次流水没按分类筛:' + text)
})

// ---------- 回退界面 ----------

test('回退:列出快照,点回退会二次确认后调 rollback', async () => {
  /** 装一套环境,confirm 的返回由参数决定。 */
  const boot = async (answer) => {
    const seen = []
    const confirms = []
    const { mod, log, React } = loadBundle({
      confirmImpl: (msg) => {
        confirms.push(msg)
        return answer
      },
      fetchImpl: async (url, init) => {
        seen.push({ url, init })
        if (url.includes('/organize/rollback')) {
          return jsonResponse(200, { ok: true, restored: 2, stats: { organizedCount: 2 } })
        }
        return jsonResponse(200, {
          ok: true,
          rows: [],
          stats: {},
          generations: [{ id: 'gen-a', createdAt: 1_700_000_000_000, count: 2, by: 'user' }],
        })
      },
    })
    const { ctx } = makeCtx(log)
    mod.apply(ctx)
    const section = log.registered.find((r) => r.opts.name === 'settings.section')
    React.render(section.Component({ close() {} }))
    React.flushEffects()
    await new Promise((r) => setTimeout(r, 10))
    return { seen, confirms, React, section }
  }

  // 1) 用户点「取消」→ 不发请求
  const denied = await boot(false)
  const deniedBtn = buttonByText(denied.React.render(denied.section.Component({ close() {} })), '回退到这一代')
  assert.ok(deniedBtn, '要有回退按钮')
  await deniedBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(denied.confirms.length, 1, '必须问一次')
  assert.equal(
    denied.seen.filter((s) => s.url.includes('/organize/rollback')).length,
    0,
    '取消确认就不该回退',
  )

  // 2) 用户确认 → 发请求,并给出完成提示
  const agreed = await boot(true)
  await buttonByText(agreed.React.render(agreed.section.Component({ close() {} })), '回退到这一代').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  const rolls = agreed.seen.filter((s) => s.url.includes('/organize/rollback'))
  assert.equal(rolls.length, 1)
  assert.equal(JSON.parse(rolls[0].init.body).generationId, 'gen-a')

  const text = textOf(agreed.React.render(agreed.section.Component({ close() {} })))
  assert.ok(text.includes('已回退'), '要告诉用户回退完成了:' + text)
})

test('回退:没有快照时说一句而不是空白', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async () => jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] }),
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('还没有可回退的快照'), text)
})

// ---------- 旧记忆导入界面 ----------

test('导入:粘贴文本 → 预览 → 确认才落盘,默认进 raw', async () => {
  const seen = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      if (url.includes('/import/preview')) {
        return jsonResponse(200, {
          ok: true,
          format: 'text',
          dropped: 0,
          entries: [{ text: '旧记忆一', category: 'other' }, { text: '旧记忆二', category: 'other' }],
        })
      }
      if (url.includes('/import/apply')) {
        return jsonResponse(200, { ok: true, written: 2, rejected: 0, stats: {} })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  // 填文本
  let tree = React.render(section.Component({ close() {} }))
  const area = find(tree, (n) => n.type === 'textarea' && n.props.placeholder === '一行一条,或空行分段,或者粘一整个 JSON')[0]
  assert.ok(area, '要有粘贴框')
  area.props.onChange({ target: { value: '旧记忆一\n\n旧记忆二' } })
  await new Promise((r) => setTimeout(r, 0))

  // 预览
  tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '读一下看看').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  // 关键:预览阶段没有任何 apply 请求
  assert.equal(seen.filter((s) => s.url.includes('/import/apply')).length, 0, '预览时绝不能落盘')

  tree = React.render(section.Component({ close() {} }))
  const previews = seen.filter((s) => s.url.includes('/import/preview'))
  assert.equal(previews.length, 1)
  assert.equal(JSON.parse(previews[0].init.body).text, '旧记忆一\n\n旧记忆二')

  // 预览出的条目可编辑
  assert.ok(
    find(tree, (n) => n.type === 'textarea' && n.props.value === '旧记忆一')[0],
    '预览的条目要能改',
  )

  // 确认导入
  await buttonByText(tree, '导入这 2 条').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  const applies = seen.filter((s) => s.url.includes('/import/apply'))
  assert.equal(applies.length, 1)
  assert.deepEqual(JSON.parse(applies[0].init.body).entries, [
    { text: '旧记忆一', category: 'other' },
    { text: '旧记忆二', category: 'other' },
  ])
})

test('导入:给定的文件路径会原样上送', async () => {
  const seen = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      if (url.includes('/import/preview')) {
        return jsonResponse(200, { ok: true, format: 'json', dropped: 0, entries: [{ text: 'A', category: 'other' }] })
      }
      if (url.includes('/settings/read')) return settingsReadResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  let tree = React.render(section.Component({ close() {} }))
  // 选项界面里也有 text 输入框,所以按 placeholder 认路径框,别按顺序取
  const input = find(tree, (n) => n.type === 'input' && n.props.name === 'gm-import-path')[0]
  assert.ok(input, '要有文件路径输入框')
  input.props.onChange({ target: { value: 'C:\\backup\\old.json' } })
  await new Promise((r) => setTimeout(r, 0))

  tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '读一下看看').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  const preview = seen.find((s) => s.url.includes('/import/preview'))
  assert.equal(JSON.parse(preview.init.body).path, 'C:\\backup\\old.json')
  assert.equal(JSON.parse(preview.init.body).text, '')
})

test('导入:文件找不到了要说人话', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/import/preview')) {
        return jsonResponse(400, { ok: false, error: 'file-not-found' })
      }
      if (url.includes('/settings/read')) return settingsReadResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  let tree = React.render(section.Component({ close() {} }))
  const input = find(tree, (n) => n.type === 'input' && n.props.name === 'gm-import-path')[0]
  input.props.onChange({ target: { value: 'C:\\nope.json' } })
  await new Promise((r) => setTimeout(r, 0))

  tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '读一下看看').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('找不到这个文件'), text)
})

test('导入:什么都没填时先拦下来,不发请求', async () => {
  const seen = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      seen.push(url)
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  await buttonByText(React.render(section.Component({ close() {} })), '读一下看看').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(seen.filter((u) => u.includes('/import/preview')).length, 0)
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('先给个文件路径'), text)
})

test('导入:解不出条目时说人话而不是报错', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/import/preview')) {
        return jsonResponse(200, { ok: false, error: 'nothing-parsed', format: 'text' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  let tree = React.render(section.Component({ close() {} }))
  const area = find(tree, (n) => n.type === 'textarea' && n.props.placeholder === '一行一条,或空行分段,或者粘一整个 JSON')[0]
  area.props.onChange({ target: { value: '- \n- ' } })
  await new Promise((r) => setTimeout(r, 0))

  tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '读一下看看').props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('没能从里面认出记忆条目'), text)
})

// ---------- 可配置分类 ----------

test('选项:分类表能编辑,保存时按数组提交', async () => {
  const writes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) {
        return jsonResponse(200, {
          ok: true,
          ns: 'global-memory',
          revision: 0,
          editable: {
            autoMemory: false, hintEnabled: false, allowNewCategories: false,
            injectBudgetChars: 4000, maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive', organizeModel: '', organizeProvider: '',
          },
          categories: [{ name: 'persona', label: '人设' }, { name: 'other', label: '其它' }],
          locked: { allowLanAccess: false, configFile: 'cordis.patch.yml', configKey: 'allowLanAccess' },
          nextSessionOnly: ['injectBudgetChars'],
        })
      }
      if (url.includes('/settings/write')) {
        writes.push(JSON.parse(init.body))
        return jsonResponse(200, {
          ok: true, revision: 1,
          editable: {
            autoMemory: false, hintEnabled: false, allowNewCategories: false,
            injectBudgetChars: 4000, maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive', organizeModel: '', organizeProvider: '',
          },
          categories: [{ name: 'persona', label: '人设' }, { name: 'mood', label: '心情' }, { name: 'other', label: '其它' }],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const tree = React.render(section.Component({ close() {} }))

  const text = textOf(tree)
  assert.ok(text.includes('记忆分类'), '要有分类表区块')
  assert.ok(text.includes('允许 AI 新添分类名'), '要有 allowNewCategories 开关')

  // 分类名输入框里应该有宿主给的分类
  const nameInputs = find(tree, (n) => n.type === 'input' && n.props.className && n.props.className.includes('gm-catname'))
  assert.equal(nameInputs.length, 2, '两条分类各一个名字框')
  assert.equal(nameInputs[0].props.value, 'persona')

  // 加一个分类再保存
  const addBtn = find(tree, (n) => n.type === 'button' && textOf(n).includes('加一个分类'))[0]
  assert.ok(addBtn, '要有加分类按钮')
  await addBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  let tree2 = React.render(section.Component({ close() {} }))
  const names2 = find(tree2, (n) => n.type === 'input' && n.props.className && n.props.className.includes('gm-catname'))
  assert.equal(names2.length, 3, '加完之后三行')

  // 填名字
  await names2[2].props.onChange({ target: { value: 'mood' } })
  await new Promise((r) => setTimeout(r, 10))
  tree2 = React.render(section.Component({ close() {} }))
  const labels2 = find(tree2, (n) => n.type === 'input' && n.props.className && n.props.className.includes('gm-catlabel'))
  await labels2[2].props.onChange({ target: { value: '心情' } })
  await new Promise((r) => setTimeout(r, 10))

  // 保存
  tree2 = React.render(section.Component({ close() {} }))
  const saveBtn = find(tree2, (n) => n.type === 'button' && textOf(n).includes('保存'))[0]
  await saveBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.ok(writes.length >= 1, '要发出写请求')
  const sent = writes[writes.length - 1].patch.categories
  assert.ok(Array.isArray(sent), '分类表要以数组提交')
  assert.ok(sent.some((c) => c.name === 'mood'), '新加的分类要发上去')
})

test('选项:分类名不合法时当场拦下,不发请求', async () => {
  const writes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) {
        return jsonResponse(200, {
          ok: true, ns: 'global-memory', revision: 0,
          editable: {
            autoMemory: false, hintEnabled: false, allowNewCategories: false,
            injectBudgetChars: 4000, maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive', organizeModel: '', organizeProvider: '',
          },
          categories: [{ name: 'ok', label: 'OK' }, { name: 'other', label: '其它' }],
          locked: { allowLanAccess: false, configFile: 'cordis.patch.yml', configKey: 'allowLanAccess' },
          nextSessionOnly: [],
        })
      }
      if (url.includes('/settings/write')) {
        writes.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, revision: 1 })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  // 把第一行的名字改成非法值
  let tree = React.render(section.Component({ close() {} }))
  const names = find(tree, (n) => n.type === 'input' && n.props.className && n.props.className.includes('gm-catname'))
  await names[0].props.onChange({ target: { value: '中文' } })
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  const saveBtn = find(tree, (n) => n.type === 'button' && textOf(n).includes('保存'))[0]
  await saveBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(writes.length, 0, '非法名字不该发请求')
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('只能用小写字母开头'), '要提示哪里不对')
})

test('主面板按宿主给的分类表分组', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) {
        return jsonResponse(200, {
          ok: true, ns: 'global-memory', revision: 0,
          editable: {
            autoMemory: false, hintEnabled: false, allowNewCategories: false,
            injectBudgetChars: 4000, maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive', organizeModel: '', organizeProvider: '',
          },
          categories: [{ name: 'persona', label: '人设' }, { name: 'other', label: '其它' }],
          locked: { allowLanAccess: false, configFile: 'cordis.patch.yml', configKey: 'allowLanAccess' },
          nextSessionOnly: [],
        })
      }
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [
            { id: '1', text: '一条人设', category: 'persona', createdAt: 1 },
            { id: '2', text: '一条旧分类的', category: 'project', createdAt: 2 },
          ],
          stats: {}, generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))
  const text = textOf(React.render(section.Component({ close() {} })))

  assert.ok(text.includes('人设'), '自定义分类的展示名要出现')
  // 表外分类(project)不能凭空消失,要并到兜底组
  assert.ok(text.includes('其它'), '表外分类要并到兜底组,不能丢')
})
test('卡片上的分类标签用展示名,不显示原始 key', async () => {
  // 这是实际踩到的 bug:自定义分类在卡片上显示成 cat.person。
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) {
        return jsonResponse(200, {
          ok: true, ns: 'global-memory', revision: 0,
          editable: {
            autoMemory: false, hintEnabled: false, allowNewCategories: false,
            injectBudgetChars: 4000, maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive', organizeModel: '', organizeProvider: '',
          },
          categories: [{ name: 'person', label: 'AI 的拟人形象' }, { name: 'other', label: '其它' }],
          locked: { allowLanAccess: false, configFile: 'cordis.patch.yml', configKey: 'allowLanAccess' },
          nextSessionOnly: [],
        })
      }
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: '1', text: '一条人设', category: 'person', createdAt: 1, origin: 'agent' }],
          stats: {}, generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))
  const tree = React.render(section.Component({ close() {} }))

  // 展开分类组,让卡片露出来
  const head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head) {
    await head.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
  }
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(!text.includes('cat.person'), '不该把原始 key 显示出来')
  assert.ok(text.includes('AI 的拟人形象'), '要显示分类表里的展示名')
})

test('卡片上的分类在分类表加载后跟着修正', async () => {
  // 分类表是异步来的。先渲染、后拿到表,卡片不能一直显示旧的兜底分类。
  let releaseSettings
  const settingsGate = new Promise((resolve) => { releaseSettings = resolve })
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) {
        await settingsGate
        return jsonResponse(200, {
          ok: true, ns: 'global-memory', revision: 0,
          editable: {
            autoMemory: false, hintEnabled: false, allowNewCategories: false,
            injectBudgetChars: 4000, maxWritesPerTurn: 3,
            organizedRawDisposition: 'archive', organizeModel: '', organizeProvider: '',
          },
          categories: [{ name: 'person', label: 'AI 的拟人形象' }, { name: 'other', label: '其它' }],
          locked: { allowLanAccess: false, configFile: 'cordis.patch.yml', configKey: 'allowLanAccess' },
          nextSessionOnly: [],
        })
      }
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: '1', text: '一条人设', category: 'person', createdAt: 1 }],
          stats: {}, generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  // 还没拿到分类表:此时 person 只能归到兜底
  let tree = React.render(section.Component({ close() {} }))
  let head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head) {
    await head.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(textOf(React.render(section.Component({ close() {} }))).includes('其它'), '表还没到,先归兜底')

  // 放行分类表
  releaseSettings()
  await new Promise((r) => setTimeout(r, 30))

  tree = React.render(section.Component({ close() {} }))
  head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head && !textOf(tree).includes('一条人设')) {
    await head.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
  }
  const after = textOf(React.render(section.Component({ close() {} })))
  assert.ok(after.includes('AI 的拟人形象'), '表到了之后要显示正确的分类')
  assert.ok(!after.includes('cat.person'), '任何时候都不该露出原始 key')
})
// ---------- 锁定 / 解锁 / 删除 ----------

test('卡片:能锁定和解锁,解锁传的是 false', async () => {
  const updates = []
  let locked = false
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/update')) {
        const body = JSON.parse(init.body)
        updates.push(body)
        locked = body.locked
        return jsonResponse(200, { ok: true, entry: { id: '1', text: '一条记忆', category: 'user', locked } })
      }
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: '1', text: '一条记忆', category: 'user', createdAt: 1, locked }],
          stats: {}, generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  // 展开分类组
  const head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head) { await head.props.onClick(); await new Promise((r) => setTimeout(r, 10)) }

  tree = React.render(section.Component({ close() {} }))
  const lockBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '锁定')[0]
  assert.ok(lockBtn, '要有锁定按钮')
  await lockBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(updates.length, 1)
  assert.equal(updates[0].locked, true, '锁定时传 true')
  assert.equal(updates[0].id, '1')

  // 解锁
  tree = React.render(section.Component({ close() {} }))
  const unlockBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '解锁')[0]
  assert.ok(unlockBtn, '锁住之后按钮要变成「解锁」')
  await unlockBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(updates.length, 2)
  assert.equal(updates[1].locked, false, '解锁必须显式传 false')
})

test('归档页:删除要二次确认,确认框里带正文摘要', async () => {
  const deletes = []
  let confirmText = ''
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/delete')) {
        deletes.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, from: 'archive' })
      }
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: 'a1', text: '这是一条要删掉的归档记忆', category: 'user', createdAt: 1 }],
          stats: {}, generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
    confirmImpl: (msg) => { confirmText = msg; return true },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  // 切到归档页
  let tree = React.render(section.Component({ close() {} }))
  const archiveTab = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-tab') && textOf(n).trim() === '归档')[0]
  assert.ok(archiveTab, '要有归档页签')
  await archiveTab.props.onClick()
  // 假 React 的 setState 不自动重渲染,也不自动跑 effect:
  // 先 render 一次把新 effect 排进队列,再 flush 让它执行。
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 60))

  tree = React.render(section.Component({ close() {} }))
  const head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head) { await head.props.onClick(); await new Promise((r) => setTimeout(r, 10)) }

  tree = React.render(section.Component({ close() {} }))
  const delBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '删除')[0]
  assert.ok(delBtn, '归档页要有删除按钮')
  await delBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.ok(confirmText.includes('不可恢复'), '确认框要说明不可恢复')
  assert.ok(confirmText.includes('要删掉的归档记忆'), '确认框要带正文摘要')
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0].confirm, true, '要带 confirm 标记')
})

test('归档页:确认框点取消就不发删除请求', async () => {
  const deletes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/delete')) { deletes.push(JSON.parse(init.body)); return jsonResponse(200, { ok: true }) }
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: 'a1', text: '别删我', category: 'user', createdAt: 1 }],
          stats: {}, generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
    confirmImpl: () => false,
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  const archiveTab = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-tab') && textOf(n).trim() === '归档')[0]
  await archiveTab.props.onClick()
  // 假 React 的 setState 不自动重渲染,也不自动跑 effect:
  // 先 render 一次把新 effect 排进队列,再 flush 让它执行。
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 60))

  tree = React.render(section.Component({ close() {} }))
  const head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head) { await head.props.onClick(); await new Promise((r) => setTimeout(r, 10)) }

  tree = React.render(section.Component({ close() {} }))
  const delBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '删除')[0]
  await delBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(deletes.length, 0, '取消之后不该发请求')
})

test('删除按钮只在归档页出现,正常条目页没有', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: '1', text: '正常条目', category: 'user', createdAt: 1 }],
          stats: {}, generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  const head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head) { await head.props.onClick(); await new Promise((r) => setTimeout(r, 10)) }

  tree = React.render(section.Component({ close() {} }))
  const delBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '删除')
  assert.equal(delBtn.length, 0, '正常条目页不该有删除按钮,该走归档')
})
// ---------- 导出 ----------

test('导出:点按钮会请求 /export 并触发下载', async () => {
  let exportBody = null
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/export')) {
        exportBody = JSON.parse(init.body)
        return jsonResponse(200, {
          ok: true,
          count: 2,
          scope: 'organized',
          includeArchive: false,
          text: JSON.stringify({ entries: [{ text: 'a', category: 'user' }] }),
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  assert.ok(textOf(tree).includes('导出记忆'), '要有导出区块')

  const btn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '导出')[0]
  assert.ok(btn, '要有导出按钮')
  await btn.props.onClick()
  await new Promise((r) => setTimeout(r, 20))

  assert.deepEqual(exportBody, { scope: 'organized', includeArchive: false }, '默认只导正式条目')
  assert.equal(log.blobs.length, 1, '要生成一个 Blob')
  assert.ok(log.blobs[0].parts[0].includes('entries'), 'Blob 里是导出内容')
  assert.equal(log.createdUrls.length, 1, '要建下载链接')

  tree = React.render(section.Component({ close() {} }))
  assert.ok(textOf(tree).includes('已导出 2 条'), '要告诉用户导出了几条')
})

test('导出:选全部范围并带上归档时,请求参数跟着变', async () => {
  let exportBody = null
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/export')) {
        exportBody = JSON.parse(init.body)
        return jsonResponse(200, { ok: true, count: 1, text: '{"entries":[]}' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  const sel = find(tree, (n) => n.type === 'select' && n.props.value === 'organized' && !n.props['data-key'])[0]
  assert.ok(sel, '要有范围选择')
  await sel.props.onChange({ target: { value: 'all' } })
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  // 按标签文本定位,不要按「第一个 checkbox」找 —— 设置页上还有别的复选框
  // (比如「整类不首轮注入」的分类勾选),按位置取会拿错。
  const archiveLabel = find(tree, (n) => n.type === 'label' && textOf(n).includes('连归档一起'))[0]
  assert.ok(archiveLabel, '要有「连归档一起」勾选框')
  const cb = find([archiveLabel], (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.ok(cb, '那个 label 里要有一个 checkbox')
  await cb.props.onChange({ target: { checked: true } })
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  const btn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '导出')[0]
  await btn.props.onClick()
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(exportBody.scope, 'all')
  assert.equal(exportBody.includeArchive, true)
})

test('导出:空库时提示没东西可导,不生成文件', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/export')) {
        return jsonResponse(200, { ok: true, count: 0, text: '{"entries":[]}' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  const btn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '导出')[0]
  await btn.props.onClick()
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(log.blobs.length, 0, '没东西就不该生成空文件')
  tree = React.render(section.Component({ close() {} }))
  assert.ok(textOf(tree).includes('没有条目'), '要说清楚为什么没导')
})
// ---------- 手动晋升按钮 ----------

test('待整理页的卡片有「移入正式条目」,正式条目页没有', async () => {
  const promotes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/promote')) {
        promotes.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, entry: { id: 'r1', locked: true } })
      }
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: 'r1', text: '一条待整理的', category: 'fact', createdAt: 1 }],
          stats: {}, generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  // 正式条目页:没有这个按钮
  let tree = React.render(section.Component({ close() {} }))
  let head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head) { await head.props.onClick(); await new Promise((r) => setTimeout(r, 10)) }
  tree = React.render(section.Component({ close() {} }))
  assert.equal(find(tree, (n) => n.type === 'button' && textOf(n).trim() === '移入正式条目').length, 0, '正式条目页不该有')

  // 切到待整理页。
  // 假 React 每次 render 都会重跑 effect(依赖 t 是每次新对象),所以
  // 切页之后可能又触发一次 organized 的 load 把它覆盖掉。多点一次页签
  // 并让它跑完,是测试环境的绕法,不是产品行为。
  for (let attempt = 0; attempt < 3; attempt++) {
    tree = React.render(section.Component({ close() {} }))
    const rawTab = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-tab') && textOf(n).trim() === '待整理')[0]
    await rawTab.props.onClick()
    // 切成「展开」视图:紧凑视图下卡片藏在折叠组里,展开视图直接平铺,
    // 省掉点开分类组这一步(那一步在假 React 里容易被重渲染吃掉)。
    const fullBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '展开')[0]
    if (fullBtn) await fullBtn.props.onClick()
    React.render(section.Component({ close() {} }))
    React.flushEffects()
    await new Promise((r) => setTimeout(r, 40))
    tree = React.render(section.Component({ close() {} }))
    if (find(tree, (n) => n.type === 'button' && textOf(n).trim() === '移入正式条目').length > 0) break
  }

  tree = React.render(section.Component({ close() {} }))
  head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  if (head) { await head.props.onClick(); await new Promise((r) => setTimeout(r, 10)) }

  tree = React.render(section.Component({ close() {} }))
  const btn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '移入正式条目')[0]
  assert.ok(btn, '待整理页要有这个按钮')
  await btn.props.onClick()
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(promotes.length, 1)
  assert.equal(promotes[0].id, 'r1')
})

// ---------- 整理结果的变化标注 ----------

test('整理草稿逐条标出变化,被删的条目单独列出来', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [
            { text: '不变的一条', category: 'user' },
            { text: '改写后的一条', category: 'fact' },
            { text: '新加的一条', category: 'fact' },
          ],
          meta: {
            diff: {
              added: 1, kept: 1, rewritten: 1, removed: 1, lockedKept: 0,
              byCategory: {},
              entries: [
                { text: '不变的一条', category: 'user', change: 'kept' },
                { text: '改写后的一条', category: 'fact', change: 'rewritten', matchedText: '改写前的一条', score: 0.8 },
                { text: '新加的一条', category: 'fact', change: 'added' },
              ],
              removedEntries: [{ text: '被模型删掉的一条', category: 'project', locked: false }],
            },
            restoredLocked: 0, droppedRaw: 0, includedRaw: 3,
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  const genBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '生成整理草稿')[0]
  await genBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 30))

  tree = React.render(section.Component({ close() {} }))
  const text = textOf(tree)

  // 摘要里要能看出「改写」这一类
  assert.ok(text.includes('改写 1'), '摘要要报改写数')
  // 每条都要有变化标签
  const tags = find(tree, (n) => n.props.className && String(n.props.className).startsWith('gm-tag '))
  const tagTexts = tags.map((n) => textOf(n))
  assert.ok(tagTexts.includes('不变'), '不变的要标出来')
  assert.ok(tagTexts.includes('改写'), '改写的要标出来')
  assert.ok(tagTexts.includes('新增'), '新增的要标出来')
  assert.ok(tagTexts.includes('将被删除'), '被删的要标出来')

  // 改写那条要给出原文
  assert.ok(text.includes('原来是:改写前的一条'), '改写要显示原文,不然没法核对')

  // 被删条目单独成段
  assert.ok(text.includes('模型删掉了 1 条'), '要单独列出被删的条目')
  assert.ok(text.includes('被模型删掉的一条'), '被删条目正文要显示')
  const keepBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '保留')[0]
  assert.ok(keepBtn, '被删条目要有「保留」按钮')
})

test('点「保留」把被删条目加回草稿', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '留下的一条', category: 'user' }],
          meta: {
            diff: {
              added: 0, kept: 1, rewritten: 0, removed: 1, lockedKept: 0, byCategory: {},
              entries: [{ text: '留下的一条', category: 'user', change: 'kept' }],
              removedEntries: [{ text: '差点被删的一条', category: 'fact', locked: false }],
            },
            restoredLocked: 0, droppedRaw: 0, includedRaw: 2,
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  await find(tree, (n) => n.type === 'button' && textOf(n).trim() === '生成整理草稿')[0].props.onClick()
  await new Promise((r) => setTimeout(r, 30))

  tree = React.render(section.Component({ close() {} }))
  const keepBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '保留')[0]
  await keepBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  const textareas = find(tree, (n) => n.type === 'textarea')
  const values = textareas.map((t) => t.props.value)
  assert.ok(values.includes('差点被删的一条'), '被保留下来的条目要回到草稿里')
  const text = textOf(tree)
  assert.ok(!text.includes('模型删掉了 1 条'), '保留之后那段要消失')
})

// ---------- 文案完整性 ----------

test('中英两套文案的 key 一一对应', async () => {
  // 少一个 key 的后果不是留白,是界面上直接显示 `opt.categories` 这种原文
  // —— t() 找不到就返回 key 本身。所以这条必须锁住。
  const fs = await import('node:fs/promises')
  const src = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')
  const zhStart = src.indexOf('      zh: {')
  const enStart = src.indexOf('      en: {')
  assert.ok(zhStart > 0 && enStart > zhStart, '找不到 DICT 的两套文案')
  const zhBlock = src.slice(zhStart, enStart)
  const enEnd = src.indexOf('\n      },\n    }', enStart)
  const enBlock = src.slice(enStart, enEnd > 0 ? enEnd : src.length)

  const keys = (block) => [...block.matchAll(/^\s*'([a-zA-Z][\w.]*)':/gm)].map((m) => m[1])
  const zh = keys(zhBlock)
  const en = keys(enBlock)

  const missingInEn = zh.filter((k) => !en.includes(k))
  const missingInZh = en.filter((k) => !zh.includes(k))
  assert.deepEqual(missingInEn, [], '英文缺的 key:' + missingInEn.join(', '))
  assert.deepEqual(missingInZh, [], '中文缺的 key:' + missingInZh.join(', '))
  assert.equal(zh.length, en.length, '两边 key 数要一致')
})

// ---------- 首轮注入的选择性 ----------

test('选项:分类不注入的勾选块默认全不勾', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const tree = React.render(section.Component({ close() {} }))

  const text = textOf(tree)
  assert.ok(text.includes('整类不首轮注入'), '要有分类排除的设置项')
  const boxes = find(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.ok(boxes.length >= 6, `内置六个分类都要有勾选框,实际 ${boxes.length}`)
  assert.ok(
    boxes.every((b) => b.props.checked === false),
    '默认全不勾 —— 存的是例外而不是白名单',
  )
})

test('选项:勾上分类会提交到 noInjectCategories', async () => {
  const bodies = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/settings/write')) {
        bodies.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, editable: {}, revision: 1 })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  let tree = React.render(section.Component({ close() {} }))

  const boxes = find(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')
  await boxes[0].props.onChange({ target: { checked: true } })
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(bodies.length, 1, '点一下就该提交')
  assert.ok(Array.isArray(bodies[0].patch.noInjectCategories), '要按数组存')
  assert.equal(bodies[0].patch.noInjectCategories.length, 1)
})

test('选项:已排除的分类读出来是勾上的', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse({ noInjectCategories: ['meme'] })
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))
  const tree = React.render(section.Component({ close() {} }))

  const boxes = find(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')
  const checked = boxes.filter((b) => b.props.checked === true)
  assert.equal(checked.length, 1, '只有配置里那一个该是勾上的')
})

test('条目卡:「不首轮注入」按钮能切换,并带上正确参数', async () => {
  const bodies = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: 'm1', text: '一条记忆', category: 'user', origin: 'user', createdAt: 1 }],
          stats: {},
          generations: [],
        })
      }
      if (url.includes('/update')) {
        bodies.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true })
      }
      return settingsReadResponse()
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 30))
  // 默认是紧凑视图,分类收起 —— 先展开才看得到条目卡
  let tree = React.render(section.Component({ close() {} }))
  const head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  assert.ok(head, '紧凑视图要有可点的分类头')
  head.props.onClick()
  tree = React.render(section.Component({ close() {} }))

  const btn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '不首轮注入')[0]
  assert.ok(btn, '条目卡上要有这个按钮')
  await btn.props.onClick()
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].noInject, true, '没标记时点一下是标上')
})

test('条目卡:已标记的条目显示徽标和「恢复注入」', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: 'm1', text: '一条记忆', category: 'user', origin: 'user', createdAt: 1, noInject: true }],
          stats: {},
          generations: [],
        })
      }
      return settingsReadResponse()
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 30))
  let tree = React.render(section.Component({ close() {} }))
  const head = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-grouphead'))[0]
  assert.ok(head, '紧凑视图要有可点的分类头')
  head.props.onClick()
  tree = React.render(section.Component({ close() {} }))

  const text = textOf(tree)
  assert.ok(text.includes('不注入'), '要有可见徽标,不然列表里看不出哪些没进系统提示')
  assert.ok(
    find(tree, (n) => n.type === 'button' && textOf(n).trim() === '恢复注入').length > 0,
    '已标记的按钮文案要变成恢复',
  )
})

test('待整理页的卡片没有「锁定」和「不首轮注入」', async () => {
  // 这两个开关在待整理区都没有语义:整理只读 raw 不改写它(锁不住什么),
  // raw 也永远不注入(「不首轮注入」是恒真的废话)。摆出来只会误导。
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: 'r1', text: '一条待整理的', category: 'fact', origin: 'agent', createdAt: 1 }],
          stats: {},
          generations: [],
        })
      }
      return settingsReadResponse()
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 30))

  // 切到待整理页并展开,让卡片真正渲染出来
  for (let attempt = 0; attempt < 3; attempt++) {
    let tree = React.render(section.Component({ close() {} }))
    const rawTab = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-tab') && textOf(n).trim() === '待整理')[0]
    await rawTab.props.onClick()
    const fullBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '展开')[0]
    if (fullBtn) await fullBtn.props.onClick()
    React.render(section.Component({ close() {} }))
    React.flushEffects()
    await new Promise((r) => setTimeout(r, 40))
    tree = React.render(section.Component({ close() {} }))
    if (find(tree, (n) => n.type === 'button' && textOf(n).trim() === '编辑').length > 0) break
  }

  const tree = React.render(section.Component({ close() {} }))
  assert.ok(
    find(tree, (n) => n.type === 'button' && textOf(n).trim() === '编辑').length > 0,
    '待整理页的卡片要有「编辑」——它才是那个真该留下的动作',
  )
  assert.equal(
    find(tree, (n) => n.type === 'button' && textOf(n).trim() === '锁定').length,
    0,
    '待整理区不该有锁定按钮',
  )
  assert.equal(
    find(tree, (n) => n.type === 'button' && textOf(n).trim() === '不首轮注入').length,
    0,
    '待整理区不该有「不首轮注入」——raw 本来就不注入',
  )
})

test('待整理页:编辑并保存会真发 /update', async () => {
  // 回归用例。以前后端只认 organized,保存时 404,界面上写「保存失败: HTTP 404」。
  const updates = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/update')) {
        updates.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, layer: 'raw', entry: { id: 'r1', text: '改过的流水' } })
      }
      if (url.includes('/list')) {
        return jsonResponse(200, {
          ok: true,
          rows: [{ id: 'r1', text: '一条待整理的', category: 'fact', origin: 'agent', createdAt: 1 }],
          stats: {},
          generations: [],
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 30))

  for (let attempt = 0; attempt < 3; attempt++) {
    let tree = React.render(section.Component({ close() {} }))
    const rawTab = find(tree, (n) => n.type === 'button' && n.props.className && n.props.className.includes('gm-tab') && textOf(n).trim() === '待整理')[0]
    await rawTab.props.onClick()
    const fullBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '展开')[0]
    if (fullBtn) await fullBtn.props.onClick()
    React.render(section.Component({ close() {} }))
    React.flushEffects()
    await new Promise((r) => setTimeout(r, 40))
    tree = React.render(section.Component({ close() {} }))
    if (find(tree, (n) => n.type === 'button' && textOf(n).trim() === '编辑').length > 0) break
  }

  let tree = React.render(section.Component({ close() {} }))
  const editBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '编辑')[0]
  assert.ok(editBtn, '要有编辑按钮')
  await editBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  const area = find(tree, (n) => n.type === 'textarea')[0]
  assert.ok(area, '进入编辑态要有输入框')
  area.props.onChange({ target: { value: '改过的流水' } })
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  const saveBtn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '保存')[0]
  assert.ok(saveBtn, '要有保存按钮')
  await saveBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(updates.length, 1, '点保存要真发一次 /update')
  assert.equal(updates[0].id, 'r1')
  assert.equal(updates[0].text, '改过的流水')
})

// ---------- 导入:条目标记的展示 ----------

/**
 * 打开设置页 → 在导入框粘一份备份 → 点「读一下看看」进入预览。
 * 返回请求记录和重新渲染函数,由用例继续断言徽章、点确认导入。
 */
async function startImport({ preview, apply, text: pasted = '{"entries":[]}' }) {
  const seen = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) {
        const base = await settingsReadResponse().json()
        base.categories = [{ name: 'drink', label: '喝的' }, { name: 'other', label: '其它' }]
        return jsonResponse(200, base)
      }
      if (url.includes('/import/preview')) {
        seen.push({ url, body: JSON.parse(init.body) })
        return jsonResponse(200, preview)
      }
      if (url.includes('/import/apply')) {
        seen.push({ url, body: JSON.parse(init.body) })
        return jsonResponse(200, apply)
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  const area = find(tree, (n) => n.type === 'textarea' && n.props.placeholder === '一行一条,或空行分段,或者粘一整个 JSON')[0]
  assert.ok(area, '要有粘贴框')
  area.props.onChange({ target: { value: pasted } })
  await new Promise((r) => setTimeout(r, 0))
  tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '读一下看看').props.onClick()
  await new Promise((r) => setTimeout(r, 20))

  const render = () => React.render(section.Component({ close() {} }))
  return { seen, render }
}

/** 预览里每条带正文框的卡片(排除最上面那个粘粘贴框的输入卡)。 */
function reviewCards(tree) {
  return find(
    tree,
    (n) =>
      n.type === 'div' &&
      n.props.className === 'gm-card' &&
      find(n, (c) => c.type === 'textarea' && c.props.placeholder === undefined).length > 0,
  )
}

test('导入预览:locked/noInject 条目各显示自己的徽章,无标记的旧条目不多徽章', async () => {
  const preview = {
    ok: true,
    format: 'json',
    dropped: 0,
    entries: [
      { text: '既锁又不注入的一条', category: 'drink', locked: true, noInject: true },
      { text: '只锁的一条', category: 'drink', locked: true },
      { text: '只不注入的一条', category: 'other', noInject: true },
      { text: '旧格式没标记的一条', category: 'other' },
    ],
  }
  const { seen, render } = await startImport({
    preview,
    apply: { ok: true, written: 2, rejected: 2, restored: 2, pending: 0, reasons: { duplicate: 1, 'too-long': 1 } },
  })

  const tree = render()
  const cards = reviewCards(tree)
  assert.equal(cards.length, 4, '预览四条各一张卡片')
  const badgesOf = (card) => find(card, (n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('gm-badge')).map((n) => textOf(n))
  assert.equal(find(cards[0], (c) => c.type === 'textarea')[0].props.value, '既锁又不注入的一条')
  assert.deepEqual(badgesOf(cards[0]), ['已锁定', '不注入'], '两个标记都有的两个徽章都要在')
  assert.deepEqual(badgesOf(cards[1]), ['已锁定'])
  assert.deepEqual(badgesOf(cards[2]), ['不注入'])
  assert.deepEqual(badgesOf(cards[3]), [], '旧格式不带标记,不该凭空多出徽章')
  // 徽章就是那两处可见文案,不是把整张卡都染成徽章
  assert.equal(textOf(find(cards[0], (n) => n.props.className === 'gm-badge locked')[0]), '已锁定')
  // 「已锁定」徽章沿用锁定样式类,和条目卡一致
  assert.equal(find(cards[1], (n) => n.props.className === 'gm-badge locked').length, 1)
  assert.equal(find(cards[1], (n) => n.props.className === 'gm-badge').length, 0, '只锁不注入的不能多一个不注入徽章')
  // 分类下拉里用当前配置的展示名
  const options = find(cards[0], (n) => n.type === 'option').map((n) => textOf(n))
  assert.ok(options.includes('喝的'), '预览的分类选项要显示配置里的展示名')
  assert.equal(find(cards[0], (n) => n.type === 'select')[0].props.value, 'drink', '自定义分类原样选中')

  // 确认导入:四个标记都原样发给后端,一个不丢
  await buttonByText(tree, '导入这 4 条').props.onClick()
  await new Promise((r) => setTimeout(r, 20))
  const applies = seen.filter((s) => s.url.includes('/import/apply'))
  assert.equal(applies.length, 1)
  assert.deepEqual(applies[0].body.entries, preview.entries, 'apply 请求体里的标记必须和预览一模一样')

  const done = textOf(render())
  assert.ok(
    done.includes('已导入 2 条(其中 2 条回到正式区),2 条被跳过(重复或过长)。'),
    `要用回正式区的说法并报出跳过数:${done}`,
  )
})

test('导入完成提示:全回正式区 / 回正式区+待整理 / 全进待整理 各有说法', async () => {
  const cases = [
    {
      apply: { ok: true, written: 2, rejected: 0, restored: 2, pending: 0 },
      note: '已导入 2 条,其中 2 条带着原来的标记回到正式区。',
    },
    {
      apply: { ok: true, written: 3, rejected: 0, restored: 1, pending: 2 },
      note: '已导入 3 条:1 条回到正式区,2 条进待整理区。',
    },
    {
      apply: { ok: true, written: 4, rejected: 1, restored: 1, pending: 2 },
      note: '已导入 4 条(1 条回到正式区,2 条进待整理区),1 条被跳过(重复或过长)。',
    },
    {
      apply: { ok: true, written: 2, rejected: 0, restored: 0, pending: 2 },
      note: '已导入 2 条到待整理区。',
    },
    {
      apply: { ok: true, written: 2, rejected: 1, restored: 0, pending: 2 },
      note: '已导入 2 条,1 条被跳过(重复或过长)。',
    },
  ]
  for (const { apply, note } of cases) {
    const { seen, render } = await startImport({
      preview: { ok: true, format: 'json', dropped: 0, entries: [{ text: '一条备份', category: 'other', locked: true }] },
      apply,
    })
    let tree = render()
    await buttonByText(tree, '导入这 1 条').props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(seen.filter((s) => s.url.includes('/import/apply')).length, 1)
    const done = textOf(render())
    assert.ok(done.includes(note), `期望提示「${note}」,实际:${done}`)
    assert.ok(!done.includes('导入失败'), '成功导入不该显示失败')
  }
})

test('导入完成提示:旧服务端不回 restored/pending 时仍用原来的说法', async () => {
  for (const { apply, note } of [
    { apply: { ok: true, written: 2, rejected: 0 }, note: '已导入 2 条到待整理区。' },
    { apply: { ok: true, written: 1, rejected: 2 }, note: '已导入 1 条,2 条被跳过(重复或过长)。' },
  ]) {
    const { render } = await startImport({
      preview: { ok: true, format: 'text', dropped: 0, entries: [{ text: '旧记忆一', category: 'other' }] },
      apply,
    })
    const tree = render()
    await buttonByText(tree, '导入这 1 条').props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    const done = textOf(render())
    assert.ok(done.includes(note), `期望旧文案「${note}」,实际:${done}`)
  }
})

test('导入:后端回 ok:false 时不显示导入成功,预览条目留着可以重试', async () => {
  const { seen, render } = await startImport({
    preview: { ok: true, format: 'json', dropped: 0, entries: [{ text: '带密钥的', category: 'other', locked: true }] },
    apply: { ok: false, written: 0, rejected: 1, restored: 0, pending: 0, error: 'all-rejected', message: '这批一条都没写进去' },
  })
  let tree = render()
  await buttonByText(tree, '导入这 1 条').props.onClick()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(seen.filter((s) => s.url.includes('/import/apply')).length, 1)
  tree = render()
  const shown = textOf(tree)
  assert.ok(shown.includes('导入失败:这批一条都没写进去'), `失败要说原因:${shown}`)
  assert.ok(!shown.includes('已导入'), '失败不能显示成导入成功')
  assert.equal(find(tree, (n) => n.type === 'textarea' && n.props.value === '带密钥的').length, 1, '条目还在,可以删掉重试')
  assert.equal(buttonByText(tree, '导入这 1 条') !== undefined, true, '还能再点一次')
})

// ---------- 插件页「设置」标签页(plugins.bundle.config) ----------

test('插件页配置:注册在 plugins.bundle.config,key 是包名,不抢其他入口', () => {
  const { mod, log } = loadBundle({ fetchImpl: async () => jsonResponse(200, {}) })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)

  const cfg = log.registered.find((r) => r.opts.name === 'plugins.bundle.config')
  assert.ok(cfg, '要往插件页配置槽注册')
  assert.equal(cfg.opts.key, '@xeraph627/dsh-global-memory', 'key 必须是包名,宿主才认得是哪张卡片')
  assert.equal(cfg.opts.order, undefined, 'keyed 槽按 key 认领,不需要 order')

  // 旧入口一个都不能少:设置页、侧边栏、主面板、记住按钮
  const names = log.registered.map((r) => r.opts.name).sort()
  assert.deepEqual(names, [
    'conversation.chat.assistant-actions',
    'main',
    'plugins.bundle.config',
    'settings.section',
    'sidebar.panellist',
  ])
})

test('插件页配置:设置标签页里出现配置分组和导入导出,不重复整页的管理区块', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const cfg = log.registered.find((r) => r.opts.name === 'plugins.bundle.config')
  React.render(cfg.Component({ view: 'page' }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))
  const tree = React.render(cfg.Component({ view: 'page' }))

  const text = textOf(tree)
  // 配置分组齐全,并且都有开关/输入
  for (const title of ['记录', '首轮注入', '自动召回', '整理与分类']) {
    assert.ok(text.includes(title), `插件页配置要有「${title}」分组`)
  }
  assert.ok(text.includes('让模型自己判断该记什么'), '要能改自动记忆')
  assert.ok(text.includes('记忆分类'), '要有分类表编辑器')
  assert.ok(text.includes('只能在配置文件里改'), '只读的安全项也要显示')

  // 导入导出在插件页也有
  assert.ok(text.includes('导入与导出'), '要有导入导出分组')
  assert.ok(text.includes('导入旧记忆'), '要有导入区块')
  assert.ok(text.includes('导出记忆'), '要有导出区块')

  // 真正的管理动作仍然只在整页里,插件页不重复堆一遍
  assert.ok(!text.includes('生成整理草稿'), '插件页不放 AI 整理')
  assert.ok(!text.includes('回退到这一代'), '插件页不放回退')
  assert.equal(find(tree, (n) => n.type === 'button' && n.props.className && String(n.props.className).includes('gm-tab')).length, 0, '插件页不放条目列表 tab')
  assert.equal(find(tree, (n) => n.type === 'button' && textOf(n).trim() === '刷新').length, 0, '插件页不放记忆列表的刷新按钮')
  assert.equal(find(tree, (n) => n.props && n.props['data-dsh-global-memory-view'] !== undefined).length, 0, '不是整页版本')

  // 分组标题只出现一次,没叠上旧的「选项」标题
  assert.equal(text.split('记录').length - 1 >= 1, true)
  assert.ok(!text.includes('这些开关只影响本插件的行为'), 'showHeading=false 时不该再画一遍选项标题')
})

test('插件页配置:和整页共用同一套接口,开关即时保存', async () => {
  const writes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/settings/write')) {
        writes.push(JSON.parse(init.body))
        const patch = JSON.parse(init.body).patch
        const editable = (await settingsReadResponse({ autoMemory: patch.autoMemory === true }).json()).editable
        return jsonResponse(200, { ok: true, revision: 1, editable })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const cfg = log.registered.find((r) => r.opts.name === 'plugins.bundle.config')
  React.render(cfg.Component({ view: 'page' }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  let tree = React.render(cfg.Component({ view: 'page' }))
  const auto = find(tree, (n) => n.props && n.props.role === 'switch')[0]
  assert.ok(auto, '插件页配置里要有开关')
  await auto.props.onClick()
  await new Promise((r) => setTimeout(r, 15))

  assert.equal(writes.length, 1, '点开关要立刻发写请求')
  assert.deepEqual(Object.keys(writes[0].patch), ['autoMemory'], '只发改动的那个字段')
  tree = React.render(cfg.Component({ view: 'page' }))
  assert.ok(textOf(tree).includes('已保存'), '保存成功要给反馈')
})

test('插件页配置:导出按钮在插件页也能用', async () => {
  const bodies = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/export')) {
        bodies.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, count: 1, text: '{"entries":[{"text":"a","category":"user"}]}' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const cfg = log.registered.find((r) => r.opts.name === 'plugins.bundle.config')
  React.render(cfg.Component({ view: 'page' }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  const tree = React.render(cfg.Component({ view: 'page' }))
  const btn = find(tree, (n) => n.type === 'button' && textOf(n).trim() === '导出')[0]
  assert.ok(btn, '插件页要有导出按钮')
  await btn.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  assert.deepEqual(bodies[0], { scope: 'organized', includeArchive: false })
  assert.equal(log.blobs.length, 1, '要生成导出文件')
})

test('插件页配置:概述文档和简介写的是新入口,不残留旧名字', () => {
  const root = join(here, '..')
  const zh = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'))
  assert.equal(zh.meta.title, '全局记忆')
  assert.equal(en.meta.title, 'Global Memory')
  assert.ok(zh.meta.description.length <= 220, `中文简介要短,别写成流水账(${zh.meta.description.length} 字)`)
  assert.ok(en.meta.description.length <= 420, `英文简介要短(${en.meta.description.length} 字)`)
  assert.ok(zh.meta.description.includes('全局记忆'), '中文简介要提到插件名')
  assert.ok(en.meta.description.includes('Global Memory'), '英文简介要提到插件名')
  assert.ok(zh.meta.description.includes('插件页「设置」'), '中文简介要说清选项在哪')
  assert.ok(en.meta.description.includes("plugin's Settings tab"), '英文简介要说清选项在哪')
  assert.ok(zh.meta.description.includes('记住'), '中文简介要说清记住按钮')
  assert.ok(en.meta.description.includes('Remember'), '英文简介要说清 Remember 按钮')
  assert.ok(zh.meta.description.includes('默认关'), '中文简介要说明哪些默认关着')
  assert.ok(en.meta.description.includes('off by default'), '英文简介要说明哪些默认关着')

  // 概述文档:保留预览图,并补几段短说明
  for (const file of ['docs/DETAIL.zh.md', 'docs/DETAIL.md']) {
    const md = readFileSync(join(root, file), 'utf8')
    assert.ok(md.includes('![', '要保留预览图'))
    assert.ok(md.trim().split('\n').filter((l) => l.trim() !== '').length >= 4, `${file} 不能只有一张图`)
  }
  // 预览图 16:9,纯路径,不带脚本
  for (const file of ['docs/preview.zh.svg', 'docs/preview.svg']) {
    const svg = readFileSync(join(root, file), 'utf8')
    assert.ok(svg.includes('width="640"') && svg.includes('height="360"'), `${file} 要是 640×360`)
    assert.ok(svg.includes('viewBox="0 0 640 360"'), `${file} viewBox 要同步`)
    assert.ok(!/<text|<script|<animate|<foreignObject/.test(svg), `${file} 要纯路径,不带文字和脚本`)
  }
})


test('选项:完整提示词预设的兜底开关默认开,点击写配置', async () => {
  const writes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/settings/write')) {
        const patch = JSON.parse(init.body).patch
        writes.push(patch)
        const editable = await settingsReadResponse({ completePromptInject: patch.completePromptInject === true }).json()
        return jsonResponse(200, { ok: true, revision: 1, editable: editable.editable })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  let tree = React.render(section.Component({ close() {} }))
  const sw = find(tree, (n) => n.props && n.props['data-key'] === 'completePromptInject')[0]
  assert.ok(sw, '选项里要有「完整提示词预设里也注入记忆」开关')
  assert.equal(sw.props['aria-checked'], 'true', '默认开着')
  assert.ok(textOf(tree).includes('聊天模式'), '提示文案要提到聊天模式')

  await sw.props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0], { completePromptInject: false }, '点一下把开关写成 false')

  tree = React.render(section.Component({ close() {} }))
  const after = find(tree, (n) => n.props && n.props['data-key'] === 'completePromptInject')[0]
  assert.equal(after.props['aria-checked'], 'false', '保存后回填成关闭')
})

// ---------- AI 整理:自定义整理要求 + 隐藏未改动(0.4.1) ----------

test('AI 整理:整理要求输入框随草稿请求一起发给模型', async () => {
  const posts = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/organize/draft')) {
        posts.push(JSON.parse(init.body))
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '合并后的一条', category: 'user' }],
          meta: { diff: { added: 1, removed: 0, kept: 0, entries: [{ text: '合并后的一条', category: 'user', change: 'added' }] }, instruction: '精简记忆' },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  let tree = React.render(section.Component({ close() {} }))
  const box = find(tree, (n) => n.type === 'textarea' && n.props.name === 'gm-org-instruction')[0]
  assert.ok(box, '整理前要有「整理要求」输入框')
  assert.ok(textOf(tree).includes('整理要求'), '要有标签')

  // 没填时不带 instruction 字段
  await buttonByText(tree, '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(posts.length, 1)
  assert.equal('instruction' in posts[0], false, '空要求不该发给服务端')

  // 回到 idle 再填要求生成一次
  await buttonByText(React.render(section.Component({ close() {} })), '放弃草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  tree = React.render(section.Component({ close() {} }))
  const box2 = find(tree, (n) => n.type === 'textarea' && n.props.name === 'gm-org-instruction')[0]
  box2.props.onChange({ target: { value: '精简记忆，合并相关度高的条目' } })
  await new Promise((r) => setTimeout(r, 10))

  tree = React.render(section.Component({ close() {} }))
  await buttonByText(tree, '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(posts.length, 2)
  assert.equal(posts[1].instruction, '精简记忆，合并相关度高的条目', '填写的要求要随请求发出')

  // 草稿里回显这次用的要求
  tree = React.render(section.Component({ close() {} }))
  assert.ok(textOf(tree).includes('本次整理要求'), '草稿里要回显这次用的要求')
})

test('AI 整理:草稿默认隐藏未改动条目,可切换显示', async () => {
  const posts = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/organize/apply')) {
        posts.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, written: 3, generationId: 'gen-1' })
      }
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [
            { text: '不变的一条', category: 'user' },
            { text: '改写后的一条', category: 'fact' },
            { text: '新加的一条', category: 'fact' },
          ],
          meta: {
            diff: {
              added: 1, kept: 1, rewritten: 1, removed: 0, lockedKept: 0, byCategory: {},
              entries: [
                { text: '不变的一条', category: 'user', change: 'kept' },
                { text: '改写后的一条', category: 'fact', change: 'rewritten', matchedText: '改写前的一条', score: 0.8 },
                { text: '新加的一条', category: 'fact', change: 'added' },
              ],
              removedEntries: [],
            },
            restoredLocked: 0, droppedRaw: 0, includedRaw: 3,
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  await buttonByText(React.render(section.Component({ close() {} })), '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 20))

  let tree = React.render(section.Component({ close() {} }))
  let values = find(tree, (n) => n.type === 'textarea').map((t) => t.props.value)
  assert.ok(values.includes('改写后的一条'), '改写的那条要显示')
  assert.ok(values.includes('新加的一条'), '新增的那条要显示')
  assert.ok(!values.includes('不变的一条'), '未改动的条目默认隐藏')
  let text = textOf(tree)
  assert.ok(text.includes('已隐藏 1 条未改动'), '要告诉用户隐藏了几条')
  const toggle = find(tree, (n) => n.type === 'button' && n.props['data-toggle-unchanged'] !== undefined)[0]
  assert.ok(toggle, '要有显示/隐藏未改动的切换按钮')
  assert.ok(textOf(toggle).includes('显示未改动（1）'), '按钮上带条数')

  // 点一下切换成显示
  await toggle.props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  tree = React.render(section.Component({ close() {} }))
  values = find(tree, (n) => n.type === 'textarea').map((t) => t.props.value)
  assert.ok(values.includes('不变的一条'), '切换后未改动的要显示出来')
  const toggle2 = find(tree, (n) => n.type === 'button' && n.props['data-toggle-unchanged'] !== undefined)[0]
  assert.ok(textOf(toggle2).includes('隐藏未改动（1）'), '按钮变成隐藏')

  // 保存时仍然提交全部条目(包括被隐藏的),不能悄悄丢掉
  await buttonByText(tree, '确认并保存').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(posts.length, 1)
  assert.equal(posts[0].entries.length, 3, '隐藏只是显示层的事,保存要提交全部 3 条')
  assert.ok(posts[0].entries.some((e) => e.text === '不变的一条'), '被隐藏的未改动条目也要提交')
  assert.ok(!textOf(React.render(section.Component({ close() {} }))).includes('生成整理草稿'), '保存后进入 done 状态')
})

test('AI 整理:全部未改动时隐藏后给一句话,不是空白', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return settingsReadResponse()
      if (url.includes('/organize/draft')) {
        return jsonResponse(200, {
          ok: true,
          draft: [{ text: '不变的一条', category: 'user' }],
          meta: {
            diff: { added: 0, kept: 1, rewritten: 0, removed: 0, lockedKept: 0, byCategory: {}, entries: [{ text: '不变的一条', category: 'user', change: 'kept' }], removedEntries: [] },
            restoredLocked: 0, droppedRaw: 0, includedRaw: 1,
          },
        })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 20))

  await buttonByText(React.render(section.Component({ close() {} })), '生成整理草稿').props.onClick()
  await new Promise((r) => setTimeout(r, 20))
  const tree = React.render(section.Component({ close() {} }))
  const values = find(tree, (n) => n.type === 'textarea').map((t) => t.props.value)
  assert.ok(!values.includes('不变的一条'), '未改动的隐藏')
  const text = textOf(tree)
  assert.ok(text.includes('没有改动任何条目'), '要说明这次没改动,而不是让人以为草稿空了')
  assert.ok(text.includes('显示未改动（1）'), '还能切回显示')
})

// ---------- Embedding 语义检索选项(0.4.2) ----------

/** 构造带 embedding 状态的 settings/read 应答(可覆盖顶层字段) */
function embeddingReadResponse({ editable = {}, top = {} } = {}) {
  const base = {
    ok: true,
    ns: 'global-memory',
    revision: 0,
    editable: {
      autoMemory: false,
      injectBudgetChars: 4000,
      maxWritesPerTurn: 3,
      hintEnabled: false,
      autoRecall: false,
      recallMaxResults: 3,
      recallMinScore: 0.25,
      recallMinPromptChars: 4,
      recallIgnoredEntries: true,
      noInjectCategories: [],
      embeddingEnabled: true,
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
      embeddingMinScore: 0.45,
      embeddingDedupeMinScore: 0.92,
      embeddingTimeoutMs: 10000,
      embeddingBatchSize: 16,
      embeddingApiKeyRef: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY',
      ...editable,
    },
    embeddingKey: {
      configured: true,
      source: 'file',
      envVar: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY',
      ref: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY',
    },
    embeddingReady: true,
    embeddingReason: '',
    embeddingLastError: null,
    embeddingCoolingDown: false,
    locked: { allowLanAccess: false, configFile: 'cordis.patch.yml', configKey: 'allowLanAccess' },
    nextSessionOnly: ['injectBudgetChars'],
    ...top,
  }
  return jsonResponse(200, base)
}

test('选项:embedding 开关关闭时不显示详细配置,打开才展开', async () => {
  const writes = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return embeddingReadResponse({ editable: { embeddingEnabled: false }, top: { embeddingReady: false } })
      if (url.includes('/settings/write')) {
        const patch = JSON.parse(init.body).patch
        writes.push(patch)
        return embeddingReadResponse({ editable: { embeddingEnabled: patch.embeddingEnabled === true } })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  let tree = React.render(section.Component({ close() {} }))
  const text = textOf(tree)
  assert.ok(text.includes('语义检索（Embedding）'), '要有语义检索分组')
  assert.ok(text.includes('启用 Embedding 语义检索'), '要有开关')
  assert.ok(!text.includes('服务地址（OpenAI 兼容）'), '关闭时不展开地址输入')
  assert.equal(find(tree, (n) => n.props && n.props['data-key'] === 'embeddingBaseUrl').length, 0)

  const toggle = find(tree, (n) => n.props && n.props['data-key'] === 'embeddingEnabled')[0]
  assert.ok(toggle, '要有 embeddingEnabled 开关')
  await toggle.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  tree = React.render(section.Component({ close() {} }))
  assert.equal(
    find(tree, (n) => n.props && n.props['data-key'] === 'embeddingBaseUrl').length,
    1,
    '状态更新后要展开, writes=' + JSON.stringify(writes),
  )
})

test('选项:embedding 展开后显示字段,Key 输入框是密码框且不回显旧值', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) return embeddingReadResponse()
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  const tree = React.render(section.Component({ close() {} }))
  const text = textOf(tree)
  assert.ok(text.includes('服务地址（OpenAI 兼容）'))
  assert.ok(text.includes('Embedding 模型'))
  assert.ok(text.includes('语义召回的相似度阈值'))
  assert.ok(text.includes('语义去重阈值'))
  assert.ok(text.includes('单次请求超时（毫秒）'))
  assert.ok(text.includes('每批条数'))
  assert.equal(find(tree, (n) => n.props && n.props['data-key'] === 'embeddingTimeoutMs').length, 1)
  assert.equal(find(tree, (n) => n.props && n.props['data-key'] === 'embeddingBatchSize').length, 1)
  assert.ok(text.includes('已配置（保存在 DSH 凭据库）'), '状态要显示 key 已配置但绝不显示值')

  const keyInput = find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingApiKey')[0]
  assert.ok(keyInput, '要有 API Key 输入框')
  assert.equal(keyInput.props.type, 'password')
  assert.equal(keyInput.props.value, '', '旧 key 不能回显到输入框')
  assert.equal(find(tree, (n) => n.props['data-action'] === 'embedding-key-clear').length, 1, '来自配置文件的 key 可清除')
})

test('选项:填写 API Key 点保存只调 /embedding/key,不写配置也不显示明文', async () => {
  const writes = []
  const keyCalls = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return embeddingReadResponse()
      if (url.includes('/embedding/key')) {
        const body = JSON.parse(init.body)
        keyCalls.push(body)
        return jsonResponse(200, {
          ok: true,
          embeddingKey: {
            configured: body.action === 'set',
            source: body.action === 'set' ? 'file' : '',
            envVar: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY',
            ref: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY',
          },
          embeddingReady: true,
          embeddingReason: '',
        })
      }
      if (url.includes('/settings/write')) {
        writes.push(JSON.parse(init.body))
        return embeddingReadResponse()
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  let tree = React.render(section.Component({ close() {} }))
  const input = find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingApiKey')[0]
  input.props.onChange({ target: { value: 'sk-fresh-key' } })
  await new Promise((r) => setTimeout(r, 5))

  tree = React.render(section.Component({ close() {} }))
  const saveBtn = find(tree, (n) => n.props['data-action'] === 'embedding-key-save')[0]
  assert.ok(saveBtn)
  await saveBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 15))

  assert.equal(writes.length, 0, '保存 Key 不能走 settings/write(会把明文写进 cordis.patch.yml)')
  assert.deepEqual(keyCalls, [{ action: 'set', value: 'sk-fresh-key' }])
  tree = React.render(section.Component({ close() {} }))
  const after = find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingApiKey')[0]
  assert.equal(after.props.value, '', '保存成功后清空密码框草稿')
  assert.ok(!textOf(tree).includes('sk-fresh-key'), '界面不显示明文')
})

test('选项:清除 Key 调 /embedding/key 的 clear,并更新状态', async () => {
  const keyCalls = []
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return embeddingReadResponse()
      if (url.includes('/embedding/key')) {
        keyCalls.push(JSON.parse(init.body))
        return jsonResponse(200, {
          ok: true,
          embeddingKey: { configured: false, source: '', envVar: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY', ref: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY' },
          embeddingReady: true,
          embeddingReason: '',
        })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  let tree = React.render(section.Component({ close() {} }))
  const clearBtn = find(tree, (n) => n.props['data-action'] === 'embedding-key-clear')[0]
  assert.ok(clearBtn)
  await clearBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  assert.deepEqual(keyCalls, [{ action: 'clear' }])
  tree = React.render(section.Component({ close() {} }))
  assert.ok(textOf(tree).includes('当前状态:未配置'), '清除后状态要更新')
})

test('选项:点测试连接调用 /embedding/test 并显示维度延迟或失败原因', async () => {
  let mode = 'ok'
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return embeddingReadResponse()
      if (url.includes('/settings/models')) return settingsModelsResponse()
      if (url.includes('/embedding/test')) {
        if (mode === 'ok') {
          return jsonResponse(200, { ok: true, model: 'embed-v1', dim: 1536, latencyMs: 123, apiKeySource: 'config' })
        }
        return jsonResponse(200, { ok: false, error: 'request-failed', message: 'boom' })
      }
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  let tree = React.render(section.Component({ close() {} }))
  const btn = find(tree, (n) => n.props['data-action'] === 'embedding-test')[0]
  assert.ok(btn, '要有测试连接按钮')
  await btn.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  tree = React.render(section.Component({ close() {} }))
  let text = textOf(tree)
  assert.ok(text.includes('连接成功:embed-v1 · 1536 维 · 123ms'), `要显示测试结果: ${text}`)
  assert.ok(!text.includes('连接失败'), '成功时不该显示失败')

  mode = 'fail'
  const btn2 = find(tree, (n) => n.props['data-action'] === 'embedding-test')[0]
  await btn2.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  tree = React.render(section.Component({ close() {} }))
  text = textOf(tree)
  assert.ok(text.includes('连接失败:boom'), `失败要显示原因: ${text}`)
})

test('选项:embedding 开启但配置不全时显示未就绪提示', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) {
        return embeddingReadResponse({
          editable: { embeddingBaseUrl: '' },
          top: { embeddingReady: false, embeddingReason: '缺少服务地址(baseUrl)' },
        })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))
  const tree = React.render(section.Component({ close() {} }))
  const text = textOf(tree)
  assert.ok(text.includes('已开启但还没配好'), text)
  assert.ok(text.includes('缺少服务地址'), '要带上具体缺什么')
})

test('选项:相邻输入框快速失焦时两次保存都发出,第二次带上第一次的新 revision', async () => {
  const writes = []
  let releaseFirst
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve
  })
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return embeddingReadResponse({ top: { revision: 7 } })
      if (url.includes('/settings/write')) {
        const body = JSON.parse(init.body)
        writes.push(body)
        if (writes.length === 1) await firstGate
        return embeddingReadResponse({
          editable: { ...body.patch },
          top: { revision: (writes.length === 1 ? 8 : 9) },
        })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  let tree = React.render(section.Component({ close() {} }))
  const baseInput = find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingBaseUrl')[0]
  baseInput.props.onChange({ target: { value: 'https://new.example.com/v1' } })
  await new Promise((r) => setTimeout(r, 5))
  tree = React.render(section.Component({ close() {} }))
  find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingBaseUrl')[0].props.onBlur({
    target: { value: 'https://new.example.com/v1' },
  })
  await new Promise((r) => setTimeout(r, 5))

  // 第一个保存还在飞时,输入另一个字段并失焦
  tree = React.render(section.Component({ close() {} }))
  const modelInput = find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingModel')[0]
  modelInput.props.onChange({ target: { value: 'embed-v2' } })
  await new Promise((r) => setTimeout(r, 5))
  tree = React.render(section.Component({ close() {} }))
  find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingModel')[0].props.onBlur({
    target: { value: 'embed-v2' },
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(writes.length, 1, '第一次保存没回来前,第二次应该排队而不是被丢掉或并发')

  releaseFirst()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(writes.length, 2, '排队的第二次保存要接着发出')
  assert.deepEqual(writes[0].patch, { embeddingBaseUrl: 'https://new.example.com/v1' })
  assert.deepEqual(writes[1].patch, { embeddingModel: 'embed-v2' })
  assert.equal(writes[0].revision, 7)
  assert.equal(writes[1].revision, 8, '第二次保存要用第一次响应带回的新 revision')
})

test('选项:保存未落完时连点测试连接会等保存完成,且只发起一次测试请求', async () => {
  const events = []
  let testCalls = 0
  let releaseWrite
  const writeGate = new Promise((resolve) => {
    releaseWrite = resolve
  })
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) return embeddingReadResponse({ top: { revision: 1 } })
      if (url.includes('/settings/write')) {
        const body = JSON.parse(init.body)
        events.push('write')
        await writeGate
        return embeddingReadResponse({ editable: { ...body.patch }, top: { revision: 2 } })
      }
      if (url.includes('/embedding/test')) {
        testCalls += 1
        events.push('test')
        return jsonResponse(200, { ok: true, model: 'embed-v1', dim: 1536, latencyMs: 50, apiKeySource: 'config' })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))

  let tree = React.render(section.Component({ close() {} }))
  const baseInput = find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingBaseUrl')[0]
  baseInput.props.onChange({ target: { value: 'https://slow.example.com/v1' } })
  await new Promise((r) => setTimeout(r, 5))
  tree = React.render(section.Component({ close() {} }))
  find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingBaseUrl')[0].props.onBlur({
    target: { value: 'https://slow.example.com/v1' },
  })

  const btn = find(tree, (n) => n.props && n.props['data-action'] === 'embedding-test')[0]
  const p1 = btn.props.onClick()
  const p2 = btn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(testCalls, 0, '保存还没落完时不该先测量')

  releaseWrite()
  await Promise.all([p1, p2])
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(testCalls, 1, '连点也只发起一次测试')
  assert.deepEqual(events, ['write', 'test'], '先保存完再测试')
})

test('选项:显示最近一次请求错误与冷却提示', async () => {
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url) => {
      if (url.includes('/settings/read')) {
        return embeddingReadResponse({
          top: {
            embeddingLastError: { message: 'HTTP 401: invalid api key', at: 1_700_000_000_000 },
            embeddingCoolingDown: true,
          },
        })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))
  const text = textOf(React.render(section.Component({ close() {} })))
  assert.ok(text.includes('最近一次请求出错'), text)
  assert.ok(text.includes('HTTP 401: invalid api key'), '要带上具体错误原因')
  assert.ok(text.includes('当前处于失败冷却期'), '冷却期要有单独提示')
})

test('选项:数字输入框清空后失焦不会把阈值存成 0,而是回读', async () => {
  const writes = []
  let reads = 0
  const { mod, log, React } = loadBundle({
    fetchImpl: async (url, init) => {
      if (url.includes('/settings/read')) {
        reads += 1
        return embeddingReadResponse()
      }
      if (url.includes('/settings/write')) {
        const body = JSON.parse(init.body)
        writes.push(body)
        return embeddingReadResponse({ editable: { ...body.patch }, top: { revision: 1 } })
      }
      if (url.includes('/settings/models')) return settingsModelsResponse()
      return jsonResponse(200, { ok: true, rows: [], stats: {}, generations: [] })
    },
  })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  React.render(section.Component({ close() {} }))
  React.flushEffects()
  await new Promise((r) => setTimeout(r, 15))
  const readsBefore = reads

  const tree = React.render(section.Component({ close() {} }))
  const input = find(tree, (n) => n.type === 'input' && n.props['data-key'] === 'embeddingMinScore')[0]
  input.props.onBlur({ target: { value: '' } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(writes.length, 0, '空值不能当成 0 存进去')
  assert.ok(reads > readsBefore, '清空后要回读服务端值')
})
