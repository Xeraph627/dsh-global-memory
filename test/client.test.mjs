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
  let slots = []          // 持久槽位:useState 的值 / useRef 的对象
  let cursor = 0
  let pendingEffects = []

  const asArray = (deps) => (Array.isArray(deps) ? deps : undefined)
  const sameDeps = (a, b) =>
    a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

  const React = {
    createElement(type, props, ...children) {
      const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
      return { type, props: props || {}, children: kids }
    },
    Fragment: Symbol.for('react.fragment'),

    useState(initial) {
      const i = cursor++
      if (!(i in slots) || slots[i].kind !== 'state') {
        slots[i] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      }
      const set = (next) => {
        const box = slots[i]
        box.value = typeof next === 'function' ? next(box.value) : next
        log.sets.push(box.value)
      }
      return [slots[i].value, set]
    },

    useRef(initial) {
      const i = cursor++
      if (!(i in slots) || slots[i].kind !== 'ref') {
        slots[i] = { kind: 'ref', value: { current: initial } }
      }
      return slots[i].value
    },

    useCallback(fn, deps) {
      const i = cursor++
      const key = asArray(deps)
      const prev = slots[i]
      if (prev !== undefined && prev.kind === 'callback' && sameDeps(prev.deps, key)) return prev.fn
      slots[i] = { kind: 'callback', fn, deps: key }
      return fn
    },

    useMemo(fn, deps) {
      const i = cursor++
      const key = asArray(deps)
      const prev = slots[i]
      if (prev !== undefined && prev.kind === 'memo' && sameDeps(prev.deps, key)) return prev.value
      const value = fn()
      slots[i] = { kind: 'memo', value, deps: key }
      return value
    },

    useEffect(fn, deps) {
      const i = cursor++
      const key = asArray(deps)
      const prev = slots[i]
      const changed = prev === undefined || prev.kind !== 'effect' || !sameDeps(prev.deps, key)
      if (changed) {
        slots[i] = { kind: 'effect', deps: key }
        pendingEffects.push(fn)
      }
    },
  }

  /** 真跑一遍组件树里的函数组件。 */
  React.render = (vnode) => {
    cursor = 0
    pendingEffects = []
    return expand(vnode)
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
    slots = []
    cursor = 0
    pendingEffects = []
  }

  function expand(node) {
    if (node === null || node === undefined || node === false) return null
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const Comp = node.type
      const props = { ...node.props }
      if (node.children.length) {
        props.children = node.children.length === 1 ? node.children[0] : node.children
      }
      return expand(Comp(props))
    }
    return { ...node, children: node.children.map(expand).filter(Boolean) }
  }

  return React
}

/** 从渲染树里按条件找节点。 */
function find(node, pred, acc = []) {
  if (!node) return acc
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
    currentScript: { src: 'http://127.0.0.1:8080/plugins/dsh-global-memory/client.js?rev=abc' },
    baseURI: 'http://127.0.0.1:8080/',
    head: {
      appendChild(el) {
        styles.push(el)
        log.styles.push(el)
      },
    },
    createElement(tag) {
      return { tag, attributes: {}, textContent: '', setAttribute(k, v) { this.attributes[k] = v } }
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
    body: { appendChild() {} },
  }
}

/**
 * 在沙箱里跑 client.js,返回它交出的模块定义。
 * `fetchImpl` 用来注入假响应。
 */
function loadBundle({ fetchImpl } = {}) {
  const log = { styles: [], sets: [], fetches: [], registered: [] }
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
      return fetchImpl(url, init)
    },
    location: { href: 'http://127.0.0.1:8080/' },
    document: doc,
  }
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
  assert.equal(loaded.id, 'dsh-global-memory', 'load 的 id 必须是包名')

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

test('apply 往 assistant-actions 和 settings.section 各注册一次', () => {
  const { mod, log, React } = loadBundle({ fetchImpl: async () => jsonResponse(200, {}) })
  const { ctx, dicts } = makeCtx(log)
  mod.apply(ctx)

  const keys = log.registered.map((r) => r.opts.name)
  assert.deepEqual(keys.sort(), ['conversation.chat.assistant-actions', 'settings.section'])

  const action = log.registered.find((r) => r.opts.name === 'conversation.chat.assistant-actions')
  assert.equal(action.opts.id, 'global-memory')
  assert.equal(action.opts.order, 20)

  const section = log.registered.find((r) => r.opts.name === 'settings.section')
  assert.equal(section.opts.id, 'agent-memory')
  assert.equal(section.opts.order, 24)
  // label 必须是 thunk:宿主每次投影都重读,切语言才能自动跟随
  assert.equal(typeof section.opts.label, 'function')
  assert.equal(section.opts.label(), 'Agent 记忆')

  // 中英双语基线一次注册
  assert.equal(dicts.length, 1)
  assert.equal(dicts[0].ns, 'global-memory')
  assert.ok(dicts[0].dicts.zh && dicts[0].dicts.en, '必须同时提供 zh 和 en')
  assert.equal(dicts[0].dicts.zh['panel.title'], 'Agent 记忆')
  assert.equal(dicts[0].dicts.en['panel.title'], 'Agent memory')
})

test('样式只注入一次', () => {
  const { mod, log } = loadBundle({ fetchImpl: async () => jsonResponse(200, {}) })
  const { ctx } = makeCtx(log)
  mod.apply(ctx)
  mod.apply(ctx)
  const styled = log.styles.filter((s) => s.attributes['data-plugin-css'] === 'dsh-global-memory')
  assert.equal(styled.length, 1)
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

  const allText = textOf(rerendered)
  assert.ok(allText.includes('主人爱吃大白饭'), '要能看到条目正文')
  assert.ok(allText.includes('关于主人'), '分类要显示中文标签')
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

test('接口返回非 JSON 时给出能定位的错,而不是 undefined', async () => {
  const { mod, log, React } = loadBundle({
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
