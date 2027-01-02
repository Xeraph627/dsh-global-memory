/**
 * 冒烟测试:用假 ctx 真跑一遍 `apply()`,验证插件在宿主契约下能立起来。
 *
 * 这里**不测业务逻辑**(那是 pure/store 的活),只测契约:
 * - 三个工具确实注册了
 * - `system-prompt/assemble` 挂上了,且段带 `order` 与 `interpolate:false`
 * - `agent/pre-step` 挂上了,`{prepend:true}`
 * - `agent/pre-step` 返回 reject 时原样透传(不吞决策)
 * - 记忆正文含 `{{` 不会让整轮炸
 *
 * 跑法:`node --test test/plugin.test.mjs`
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

/** 造一个够用的假 ctx:记录注册了什么,能手动触发监听器。 */
function makeCtx() {
  const tools = new Map()
  const listeners = []
  const effects = []
  /** @type {any[]} 假装打开过的 domain */
  const domains = []

  const history = []
  function makeKvTable() {
    const map = new Map()
    return {
      get: (k) => map.get(k),
      entries: () => [...map.entries()],
      keys: () => [...map.keys()],
      get size() {
        return map.size
      },
      put: (k, v) => map.set(k, structuredClone(v)),
      delete: (k) => map.delete(k),
      deleteMany: (ks) => ks.forEach((k) => map.delete(k)),
      update: (k, fn) => map.set(k, fn(map.get(k))),
    }
  }
  const tables = { raw: makeKvTable(), organized: makeKvTable(), archive: makeKvTable(), embeddings: makeKvTable() }
  const globalState = { lastOrganizedAt: 0, organizationGenerations: [] }
  /** 记录 ctx.inject 的声明,用来断言界面层是「等依赖」而不是「开机时 if 一下」 */
  const injected = []

  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    /**
     * `ctx.get()` 是 Cordis 的真实 API,插件用它**可选地**取 webServer / sessionQuery。
     * 这里的假 ctx 一律返回 undefined:正好覆盖「宿主没装 webServer」的降级路径。
     */
    get: () => undefined,
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    on(event, handler, options) {
      listeners.push({ event, handler, options })
      return () => {}
    },
    effect(fn, label) {
      effects.push({ fn, label })
      return () => {}
    },
    /**
     * 真宿主里 `ctx.inject(deps, cb)` 只在依赖可用时才调 cb。
     * 这个假 ctx 的 `get` 一律 undefined(没有 webServer),所以这里
     * **故意不执行回调** —— 正好模拟「纯终端/QQ 环境」,用来证明
     * 界面层缺失时工具照常注册。
     */
    inject(deps, cb) {
      injected.push({ deps, cb })
      return { dispose() {} }
    },
    storageDomain: {
      async open(spec) {
        domains.push(spec)
        return {
          name: spec.name,
          global: {
            get: () => structuredClone(globalState),
            set: (v) => Object.assign(globalState, v),
          },
          table: (n) => tables[n],
          close: async () => {},
        }
      },
    },
  }
  return { ctx, tools, listeners, effects, tables, domains, history, injected }
}

/** 取某个事件的监听器。 */
function listenerOf(listeners, event) {
  return listeners.filter((l) => l.event === event)
}

const plugin = await import('../index.js')

test('apply 注册三个工具且名字正确', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  assert.deepEqual([...h.tools.keys()].sort(), ['memory_archive', 'memory_search', 'memory_write'])
})

test('每个工具都有 description / parameters / execute', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  for (const [name, tool] of h.tools) {
    assert.equal(typeof tool.description, 'string', `${name}.description`)
    assert.ok(tool.description.length > 10, `${name}.description 太短`)
    assert.equal(typeof tool.execute, 'function', `${name}.execute`)
    assert.ok(tool.parameters && typeof tool.parameters === 'object', `${name}.parameters`)
    assert.equal(typeof tool.output?.render, 'function', `${name}.output.render`)
  }
})

test('memory_write 的参数是标准 JSON Schema,分类枚举与分类表一致', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  const w = h.tools.get('memory_write')
  // defineTool 会把 parameters 规整成 {type:'object', properties:{...}}
  assert.equal(w.parameters.type, 'object')
  const props = w.parameters.properties
  assert.equal(props.text.type, 'string')
  assert.deepEqual(props.category.enum, ['user', 'project', 'rule', 'fact', 'meme', 'other'])
})

test('模型写入只进 raw,不直接改注入内容', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))

  const w = h.tools.get('memory_write')
  const r = await w.execute({ text: '模型自己觉得该记的一条', category: 'fact' }, { agent: { session: { id: 's6' } }, turn: 1 })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.pending, true, '应标记为待整理')
  assert.equal(h.tables.raw.size, 1, '进 raw')
  assert.equal(h.tables.organized.size, 0, '不该直接进正式条目')
})

test('被拒的写入不消耗本回合额度', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { maxWritesPerTurn: 1 })
  await new Promise((r) => setImmediate(r))
  const w = h.tools.get('memory_write')
  const execCtx = { agent: { session: { id: 's7' } }, turn: 1 }

  // 第一条含密钥 → 拒
  const secret = await w.execute({ text: '我的 key 是 sk-abcdefghijklmnopqrstuvwxyz012345', category: 'other' }, execCtx)
  assert.equal(secret.ok, false)
  assert.ok(secret.message.includes('凭证'), secret.message)

  // 额度没被吃掉,正常的一条还能写
  const ok = await w.execute({ text: '正常的一条记忆内容', category: 'fact' }, execCtx)
  assert.equal(ok.ok, true, `被拒不占额度,这条应该写得进去: ${ok.message}`)
})

test('system-prompt/assemble 监听器带 order 和 interpolate:false', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))

  const ls = listenerOf(h.listeners, 'system-prompt/assemble')
  assert.equal(ls.length, 1, '应当挂一个 assemble 监听器')

  // 空库时不注入
  const empty = await ls[0].handler({ sections: [], contexts: [], variables: {} }, {}, () => ({ sections: [], contexts: [], variables: {} }))
  assert.equal(empty.sections.length, 0, '空库不该塞空段')
})

/** 往 organized 表直接塞一条正式条目(模拟「用户已确认」的状态)。 */
function seedOrganized(h, text, category = 'user', extra = {}) {
  const now = Date.now()
  const id = extra.id || `seed-${h.tables.organized.size + 1}`
  h.tables.organized.put(id, {
    id,
    text,
    category,
    createdAt: now,
    updatedAt: now,
    origin: 'user',
    ...extra,
  })
  return id
}

test('有记忆时注入段,且 order 是数字、interpolate 为 false', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '主人不吃香菜', 'user')

  const ls = listenerOf(h.listeners, 'system-prompt/assemble')
  const assembly = { sections: [], contexts: [], variables: {} }
  const out = await ls[0].handler(assembly, { agent: { session: { id: 's1' } } }, async () => assembly)

  assert.equal(out.sections.length, 1, '应当注入一段')
  const sec = out.sections[0]
  assert.equal(typeof sec.order, 'number', 'order 必须是数字,否则整轮对话会失败')
  assert.equal(sec.interpolate, false, 'interpolate 必须 false,否则记忆里的 {{ 会抛错')
  assert.equal(typeof sec.name, 'string')
  assert.ok(sec.text.includes('香菜'), '正文要进段')
})

test('记忆正文带 {{ }} 也不会抛错(interpolate:false 的意义)', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '模板写法是 {{ user.name }} 这种', 'fact', { id: 'tpl' })

  const ls = listenerOf(h.listeners, 'system-prompt/assemble')
  const assembly = { sections: [], contexts: [], variables: { user: { name: 'x' } } }
  const out = await ls[0].handler(assembly, { agent: { session: { id: 's2' } } }, async () => assembly)
  assert.equal(out.sections.length, 1)
  assert.ok(out.sections[0].text.includes('{{ user.name }}'), '原文保留,不做插值')
})

test('同一会话第二次 assemble 取到同一段文字(前缀缓存前提)', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '项目路径在 D 盘', 'project')

  const ls = listenerOf(h.listeners, 'system-prompt/assemble')
  const mk = () => ({ sections: [], contexts: [], variables: {} })
  const first = await ls[0].handler(mk(), { agent: { session: { id: 's3' } } }, async () => mk())

  // 中途新增一条正式条目:首轮快照不该变
  seedOrganized(h, '后来才记的一条事实', 'fact', { id: 'later' })
  const second = await ls[0].handler(mk(), { agent: { session: { id: 's3' } } }, async () => mk())

  assert.equal(first.sections[0].text, second.sections[0].text, '同会话注入正文必须字节不变')
  assert.ok(!second.sections[0].text.includes('后来才记的'), '中途新增不该改首轮前缀')
})

test('pre-step 监听器注册时带 prepend:true', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  const ls = listenerOf(h.listeners, 'agent/pre-step')
  assert.ok(ls.length >= 1)
  assert.equal(ls[0].options?.prepend, true, 'prepend:true 才能在最前拿到决策')
})

test('不监听 turn/end(它不是 cordis 事件,挂上去永远不触发)', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  assert.equal(listenerOf(h.listeners, 'turn/end').length, 0, 'turn/end 只是会话记录类型,不是事件')
})

test('hint 水位按会话累积,首轮注入过的不会被立刻重报', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { hintEnabled: true })
  await new Promise((r) => setImmediate(r))

  // 库里先有一条老记忆:首轮注入已包含它
  seedOrganized(h, '老的一条记忆', 'fact', { id: 'old', createdAt: 1000, updatedAt: 1000 })

  // 插消息那个监听器是第一个注册的(prepend),清 limiter 那个在后
  const hint = listenerOf(h.listeners, 'agent/pre-step')[0].handler
  const run = (turn, step) =>
    hint({ agent: { session: { id: 'sh' } }, turn, step, signal: { aborted: false } }, async () => ({ kind: 'proceed', messages: [] }))

  // 第一回合:老记忆不该被当「新增」重报
  const first = await run(1, 1)
  assert.equal(first.messages.length, 0, '首轮注入过的旧记忆不该再提示一遍')

  // 中途新增一条正式条目
  seedOrganized(h, '刚整理进来的新条目', 'user', { id: 'fresh', createdAt: 2000, updatedAt: 2000 })
  const second = await run(2, 1)
  assert.equal(second.messages.length, 1, '新增条目应当提示一次')
  assert.ok(second.messages[0].content[0].text.includes('1'), '提示里要有条数')

  // 第三回合:已经报过了,不该重复
  const third = await run(3, 1)
  assert.equal(third.messages.length, 0, '同样的条目不该每回合重报')

  // 每回合的第二步不插
  seedOrganized(h, '又一条新的', 'user', { id: 'fresh2', createdAt: 3000, updatedAt: 3000 })
  const step2 = await run(4, 2)
  assert.equal(step2.messages.length, 0, '只在第一步插')
})

test('pre-step 遇到 reject 决策原样透传', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  const ls = listenerOf(h.listeners, 'agent/pre-step')
  const reject = { kind: 'reject', reason: 'nope' }
  const out = await ls[0].handler({ agent: { session: { id: 's9' } }, turn: 1, step: 1, signal: { aborted: false } }, async () => reject)
  assert.equal(out, reject, 'reject 必须原样返回,不能包装')
})

test('hintEnabled 关闭时 pre-step 不插消息', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { hintEnabled: false })
  await new Promise((r) => setImmediate(r))

  const w = h.tools.get('memory_write')
  await w.execute({ text: '一条新记忆', category: 'fact' }, { agent: { session: { id: 's4' } }, turn: 1 })

  const ls = listenerOf(h.listeners, 'agent/pre-step')
  const decision = { kind: 'proceed', messages: [] }
  const out = await ls[0].handler(
    { agent: { session: { id: 's4' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => decision,
  )
  assert.equal(out.messages.length, 0, 'hintEnabled=false 时不该插消息')
})

test('插件导出形状符合宿主约定(name/inject/apply/Config)', () => {
  assert.equal(plugin.name, 'global-memory')
  // webServer 不能进 inject —— 这里的服务是必需的,放进来会让纯终端/QQ
  // 环境下整个插件不激活,记忆工具跟着一起没了。
  assert.deepEqual(plugin.inject, ['tools', 'storageDomain'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.Config, 'function', 'schemastery 的 Config 是函数')
})

test('界面层用 ctx.inject 等 webServer,而不是开机时 get 一下', () => {
  // 回归用例:曾经写成 `const webServer = ctx.get('webServer'); if (webServer) {...}`,
  // 开机时 webServer 还没就绪 → 界面层被静默跳过 → 接口 404,
  // 得禁用再启用才好。现在必须声明成子插件,由宿主等到依赖可用再调。
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  assert.equal(h.injected.length, 1, '应当声明一个等 webServer 的子插件')
  assert.deepEqual(h.injected[0].deps, ['webServer'])
  assert.equal(typeof h.injected[0].cb, 'function')
})

test('Config 默认值:autoMemory 关、hint 关', () => {
  // 注意:标了 volatile 的字段,Config() 给的是 { get() } 句柄而不是裸值,
  // 所以这里必须经 readConfig 读 —— 那才是运行时真正的读法。
  const parsed = plugin.readConfig(plugin.Config({}))
  assert.equal(parsed.autoMemory, false)
  assert.equal(parsed.hintEnabled, false)
  assert.equal(parsed.injectBudgetChars, 4000)
  assert.equal(parsed.maxWritesPerTurn, 3)
  assert.equal(parsed.organizedRawDisposition, 'archive', '整理后流水默认归档')
  assert.equal(parsed.allowLanAccess, false)
  assert.equal(parsed.completePromptInject, true, '完整提示词预设里的首轮记忆兜底默认开')
})

test('readConfig 能解包 volatile 句柄,不会把 true 读成 false', () => {
  // 回归用例。标了 .volatile() 的字段被 schemastery 包成 { get(), [write] },
  // 直接跟字面量比永远不相等 —— 曾经因此让「让模型自己记忆」开关形同虚设:
  // 界面勾上了、写进文件了,运行时读到的却还是 false。
  const parsed = plugin.readConfig(plugin.Config({ autoMemory: true, hintEnabled: true, organizedRawDisposition: 'delete' }))
  assert.equal(parsed.autoMemory, true, 'volatile 字段的 true 必须读得出来')
  assert.equal(parsed.hintEnabled, true)
  assert.equal(parsed.organizedRawDisposition, 'delete')

  // 普通对象(settings.describe() 那种已经解包过的)也照常工作
  const plain = plugin.readConfig({ autoMemory: true, organizedRawDisposition: 'keep', organizeModel: '  m1  ' })
  assert.equal(plain.autoMemory, true)
  assert.equal(plain.organizedRawDisposition, 'keep')
  assert.equal(plain.organizeModel, 'm1', '字符串要 trim')
})

test('Config:分批时流水默认按勾选分类筛,可切回 all 旧行为', () => {
  // 默认:分批整理只整理勾选分类里的流水,和正式条目同一个范围。
  assert.equal(plugin.readConfig(plugin.Config({})).organizeBatchRawScope, 'selected')
  // 显式切回旧行为:分批时全部流水都参与。
  assert.equal(
    plugin.readConfig(plugin.Config({ organizeBatchRawScope: 'all' })).organizeBatchRawScope,
    'all',
  )
  // 普通对象和认不出的值都兜到默认 selected。
  assert.equal(plugin.readConfig({ organizeBatchRawScope: 'all' }).organizeBatchRawScope, 'all')
  assert.equal(plugin.readConfig({ organizeBatchRawScope: 'nonsense' }).organizeBatchRawScope, 'selected')

  // 这个选项要能在界面里改,必须标 volatile。
  const refs = Object.values(plugin.Config.toJSON().refs || {})
  const f = refs.find(
    (r) => typeof r.meta?.description === 'string' && r.meta.description.includes('分批 AI 整理') && r.meta.description.includes('流水'),
  )
  assert.ok(f, 'Config 里要有 organizeBatchRawScope 字段')
  assert.equal(f.meta.volatile, true, '分批流水范围必须在选项界面里能改')
})

test('可改字段必须标 volatile,否则宿主拒绝写配置', () => {
  // 回归用例。宿主的 settings 服务只把标了 meta.volatile 的字段当成
  // 「可以不重挂载就改」的活字段;一个都没有时 volatileForm() 返回
  // undefined,写配置直接报 `Plugin entry "..." has no volatile fields`。
  // 第一次做选项界面就是漏了这个,界面上点保存必失败。
  //
  // 测试环境里没有 schemastery 依赖,所以直接读 toJSON() 的 refs:
  // 每个字段的 meta 都在那儿,按描述文字认出是哪个字段。
  const refs = Object.values(plugin.Config.toJSON().refs || {})
  /** 按描述里的一段特征文字找字段。 */
  const field = (needle) => refs.find((r) => typeof r.meta?.description === 'string' && r.meta.description.includes(needle))

  const editable = [
    ['模型自己判断', 'autoMemory'],
    ['会话中途', 'hintEnabled'],
    ['注入系统提示', 'injectBudgetChars'],
    ['完整系统提示词', 'completePromptInject'],
    ['每个回合', 'maxWritesPerTurn'],
    ['待整理', 'organizedRawDisposition'],
    ['整理用哪个模型', 'organizeModel'],
    ['provider', 'organizeProvider'],
  ]
  for (const [needle, name] of editable) {
    const f = field(needle)
    assert.ok(f, `找不到字段 ${name}(描述含「${needle}」)`)
    assert.equal(f.meta.volatile, true, `字段 ${name} 必须标 volatile,否则界面改不了`)
  }

  // 安全项刻意不标:它只能改文件,界面里不提供开关
  const lan = field('局域网')
  assert.ok(lan, 'allowLanAccess 仍要在 schema 里')
  assert.notEqual(lan.meta.volatile, true, 'allowLanAccess 不能标 volatile')

  // 宿主那一侧会认为「至少有一个可改字段」,写配置才不会报错
  assert.ok(
    refs.some((r) => r.meta?.volatile === true),
    '至少要有一个 volatile 字段,否则写配置报 no volatile fields',
  )
})

test('domain spec 合法:名字匹配、global 不接受 null', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  assert.equal(h.domains.length, 1, '应当打开一个 domain')
  const spec = h.domains[0]
  assert.match(spec.name, /^[a-z][a-z0-9_]*$/)
  assert.equal(spec.global.schema.safeParse(null).success, false, 'global 不能接受 null')
  for (const t of Object.keys(spec.tables)) assert.match(t, /^[a-z][a-z0-9_]*$/)
})

test('store 打不开时工具报可读错误而不是抛', async () => {
  const h = makeCtx()
  h.ctx.storageDomain.open = async () => {
    throw new Error('后端没挂')
  }
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))

  const w = h.tools.get('memory_write')
  const r = await w.execute({ text: '随便一条', category: 'fact' }, { agent: { session: { id: 's5' } }, turn: 1 })
  assert.equal(r.ok, false)
  assert.ok(r.message.includes('后端没挂'), `错误信息要带上原因: ${r.message}`)
})

// ---------- 自动召回 ----------

/** 造一条「用户说的话」,形状对齐宿主 createUserMessage 的产物。 */
function userMessage(text) {
  return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/**
 * 一条够长的「占位」记忆,用来把首轮注入预算吃掉。
 *
 * 必须超过 `renderMemoryBlock` 的下限 200 字(它内部有 `Math.max(200, budget)`,
 * 所以把 injectBudgetChars 设成 120 其实会被抬回 200)。放 `user` 分类是因为
 * 分桶顺序是 user → project → rule → … → other,它排第一才能先吃掉预算。
 */
const FILLER_TEXT =
  '这是一条会占满首轮预算的无关记忆,里面塞满很多字让预算在第一个分类就用完,后面全都装不下。'.repeat(4)

/**
 * 跑一次 pre-step。
 *
 * `agent/pre-step` 上挂了三个 handler:hint(带 prepend)、recall(带 prepend)、
 * 清 limiter(不带 options)。**hint 注册在 recall 之前**,所以取「带 prepend
 * 的最后一个」才是召回那个 —— 取第一个会拿到 hint,测出来的行为完全对不上。
 *
 * @param {any} h makeCtx() 的产物
 * @param {{ session?: string, step?: number, turn?: number, messages?: any[] }} options
 * @returns {Promise<any>} 决策
 */
async function runRecall(h, options = {}) {
  const session = options.session || 'recall-session'
  const messages = options.messages || []
  const ls = listenerOf(h.listeners, 'agent/pre-step')
  const prepended = ls.filter((l) => l.options?.prepend === true)
  assert.equal(prepended.length, 2, '应当有 hint 和 recall 两个 prepend 监听器')
  const handler = prepended[prepended.length - 1].handler
  const decision = { kind: 'proceed', messages: [...messages] }
  return handler(
    {
      agent: { session: { id: session } },
      turn: options.turn ?? 1,
      step: options.step ?? 1,
      messages,
      signal: { aborted: false },
    },
    async () => decision,
  )
}

test('autoRecall 关闭时不召回(默认行为)', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))

  // 塞一条本来会被召回的记忆,但首轮预算装满它之后仍不该有召回消息
  seedOrganized(h, '图库维护时,meme_update 只改索引里的分类和描述。', 'rule', { id: 'r1' })
  const out = await runRecall(h, { messages: [userMessage('图库怎么维护')] })
  assert.equal(out.messages.length, 1, 'autoRecall 默认关,不该追加任何消息')
})

test('autoRecall 打开时,按话题召回并追加一条上下文消息', async () => {
  const h = makeCtx()
  // 预算刻意设小:让首轮只装得下 user 分类里那条长的,rule 那条留给召回补。
  // (分桶顺序是 user → project → rule → … → other,所以 filler 要放 user 才
  //  能先吃掉预算,放 other 的话它在最后,前面的 target 反而先被装进去。)
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 120 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'rule', { id: 'target' })

  // 先走一次 assemble,让首轮注入集合算出来
  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  const injectedSection = await asm(assembly, { agent: { session: { id: 'recall-session' } } }, async () => assembly)
  assert.ok(!injectedSection.sections[0].text.includes('meme_update'), '前提:target 没进首轮注入')

  const out = await runRecall(h, { messages: [userMessage('图库怎么维护')] })
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 1, `应当追加一条召回消息,实际 ${injected.length}`)
  assert.ok(injected[0].content[0].text.includes('meme_update'), '召回正文要带上命中的条目')
  assert.ok(injected[0].content[0].text.includes('过时'), '要声明可能过时')
})

test('autoRecall 不重复召回首轮已经注入过的条目', async () => {
  const h = makeCtx()
  // 预算给大,首轮就把那条装进去
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 20000 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'rule', { id: 'target' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  const injectedSection = await asm(assembly, { agent: { session: { id: 'recall-session' } } }, async () => assembly)
  assert.ok(injectedSection.sections[0].text.includes('meme_update'), '前提:这条已经进了首轮注入')

  const out = await runRecall(h, { messages: [userMessage('图库怎么维护')] })
  const injected = out.messages.filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 0, '已经在系统提示里的条目不该再补一遍')
})

test('autoRecall 跳过太短的消息', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, recallMinPromptChars: 6 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述。', 'rule', { id: 'target' })
  const out = await runRecall(h, { messages: [userMessage('继续')] })
  const injected = out.messages.filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 0, '短消息不检索')
})

test('autoRecall 只在第一步召回,同一轮后续步骤不重复注入', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 120 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述。', 'rule', { id: 'target' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  await asm(assembly, { agent: { session: { id: 'recall-session' } } }, async () => assembly)

  const first = await runRecall(h, { messages: [userMessage('图库怎么维护')], step: 1 })
  assert.equal(first.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND).length, 1)

  const second = await runRecall(h, { messages: [userMessage('图库怎么维护')], step: 2 })
  assert.equal(
    second.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND).length,
    0,
    '第 2 步不该再召回',
  )
})

test('autoRecall 不会把自己注入的内容当成用户查询', async () => {
  // 关键回归:上一轮召回的内容会留在消息历史里,如果把它也当查询,
  // 就会自己检索自己,越滚越偏。
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 120 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述。', 'rule', { id: 'target' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  await asm(assembly, { agent: { session: { id: 'recall-session' } } }, async () => assembly)

  const injectedBefore = {
    role: 'user',
    content: [{ type: 'text', text: '【可能相关的记忆】图库维护时,meme_update 只修改索引里的分类和描述。' }],
    source: { kind: plugin.internals.RECALL_KIND },
  }
  // 历史里只有注入内容、没有真正的用户消息 → 取不到查询 → 不召回
  const out = await runRecall(h, { messages: [injectedBefore] })
  assert.equal(
    out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND).length,
    0,
    '注入内容不能当查询',
  )
})

test('userTextOf 取最后一条用户消息', () => {
  const messages = [userMessage('第一句'), userMessage('第二句')]
  assert.equal(plugin.internals.userTextOf(messages), '第二句')
})

test('userTextOf 跳过本插件注入的消息', () => {
  const messages = [
    userMessage('真的用户消息'),
    { role: 'user', content: [{ type: 'text', text: '注入的' }], source: { kind: plugin.internals.RECALL_KIND } },
    { role: 'user', content: [{ type: 'text', text: '提示的' }], source: { kind: plugin.internals.HINT_KIND } },
  ]
  assert.equal(plugin.internals.userTextOf(messages), '真的用户消息')
})

test('userTextOf 对空输入和非数组都不抛', () => {
  assert.equal(plugin.internals.userTextOf([]), '')
  assert.equal(plugin.internals.userTextOf(null), '')
  assert.equal(plugin.internals.userTextOf([{ role: 'assistant', content: [{ type: 'text', text: 'x' }] }]), '')
})

test('Config 默认值:autoRecall 关,阈值与条数有合理默认', () => {
  const parsed = plugin.readConfig(plugin.Config({}))
  assert.equal(parsed.autoRecall, false, '自动召回默认必须关:它会改变模型行为')
  assert.equal(parsed.recallMaxResults, 3)
  assert.equal(parsed.recallMinScore, 0.25)
  assert.equal(parsed.recallMinPromptChars, 4)
})

test('recallMinScore 越界会被夹回 0..1', () => {
  const low = plugin.readConfig(plugin.Config({ recallMinScore: -5 }))
  const high = plugin.readConfig(plugin.Config({ recallMinScore: 99 }))
  assert.equal(low.recallMinScore, 0)
  assert.equal(high.recallMinScore, 1)
})

test('recallMaxResults 越界会被夹回 1..10', () => {
  assert.equal(plugin.readConfig(plugin.Config({ recallMaxResults: 0 })).recallMaxResults, 3, '0 视为没填,用默认')
  assert.equal(plugin.readConfig(plugin.Config({ recallMaxResults: 999 })).recallMaxResults, 10)
})

// ---------- 首轮注入的选择性(条目标记 + 分类排除) ----------

/** 跑一次 assemble,返回注入正文。 */
async function assembleText(h, session = 'inject-session') {
  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  const out = await asm(assembly, { agent: { session: { id: session } } }, async () => assembly)
  return out.sections.length > 0 ? out.sections[0].text : ''
}

test('标了 noInject 的条目不进首轮注入', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { injectBudgetChars: 20000 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '这条要注入', 'user', { id: 'a' })
  seedOrganized(h, '这条不注入', 'user', { id: 'b', noInject: true })

  const text = await assembleText(h)
  assert.ok(text.includes('这条要注入'))
  assert.ok(!text.includes('这条不注入'), '标了 noInject 的不该出现在系统提示里')
})

test('分类级排除:整类不进首轮注入', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { injectBudgetChars: 20000, noInjectCategories: ['meme'] })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '一个梗', 'meme', { id: 'm1' })
  seedOrganized(h, '用户的事', 'user', { id: 'u1' })

  const text = await assembleText(h)
  assert.ok(text.includes('用户的事'))
  assert.ok(!text.includes('一个梗'))
})

test('noInjectCategories 传数组或 Set 都能生效', async () => {
  // 配置里存的是数组,readConfig 归一成 Set。两种输入都该认。
  const h = makeCtx()
  plugin.apply(h.ctx, { injectBudgetChars: 20000, noInjectCategories: new Set(['meme']) })
  await new Promise((r) => setImmediate(r))
  seedOrganized(h, '一个梗', 'meme', { id: 'm1' })
  const text = await assembleText(h)
  assert.ok(!text.includes('一个梗'))
})

test('被主动关掉的条目不计入「还有 N 条没放进来」', async () => {
  // 那句提示是给「预算不够」用的。把用户主动关掉的算进去会误导 ——
  // 用户会去找那 N 条,结果发现是自己关的。
  const h = makeCtx()
  plugin.apply(h.ctx, { injectBudgetChars: 20000 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '注入的一条', 'user', { id: 'a' })
  seedOrganized(h, '关掉的一条', 'user', { id: 'b', noInject: true })

  const text = await assembleText(h)
  assert.ok(!text.includes('没放进来'), '没有预算截断就不该出现省略提示')
})

test('条目标记优先于分类:分类没排除但条目自己关了', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { injectBudgetChars: 20000 })
  await new Promise((r) => setImmediate(r))
  seedOrganized(h, '同类里被单独关掉的', 'user', { id: 'a', noInject: true })
  seedOrganized(h, '同类里正常的', 'user', { id: 'b' })
  const text = await assembleText(h)
  assert.ok(text.includes('同类里正常的'))
  assert.ok(!text.includes('同类里被单独关掉的'))
})

// ---------- 自动召回与 noInject 的关系 ----------

test('recallIgnoredEntries 默认 true:标了不注入的条目照样能召回', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 20000 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'rule', {
    id: 'target',
    noInject: true,
  })
  await assembleText(h, 'recall-session')

  const out = await runRecall(h, { messages: [userMessage('图库怎么维护')] })
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 1, '不注入只是为了省首轮上下文,按话题命中时该出现')
  assert.ok(injected[0].content[0].text.includes('meme_update'))
})

test('recallIgnoredEntries 关闭:标了不注入的条目不能被召回', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 20000, recallIgnoredEntries: false })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和文件。', 'rule', {
    id: 'target',
    noInject: true,
  })
  await assembleText(h, 'recall-session')

  const out = await runRecall(h, { messages: [userMessage('图库怎么维护')] })
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 0, '关掉之后这些条目只能靠 memory_search 主动查')
})

test('recallIgnoredEntries 关闭不影响正常条目召回', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 120, recallIgnoredEntries: false })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'rule', { id: 'target' })
  await assembleText(h, 'recall-session')

  const out = await runRecall(h, { messages: [userMessage('图库怎么维护')] })
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 1, '没标 noInject 的条目照常召回')
})

// ---------- 自定义分类表进注入三处(0.3.2) ----------

const CUSTOM_CATEGORIES = [
  { name: 'food', label: '吃的' },
  { name: 'rule', label: '规矩' },
  { name: 'other', label: '其它' },
]

test('首轮注入按当前配置的分类表显示自定义分类名,不再掉进其它', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { injectBudgetChars: 20000, categories: CUSTOM_CATEGORIES })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '主人最爱大白饭', 'food', { id: 'f1' })
  seedOrganized(h, '别叫胖', 'rule', { id: 'r1' })

  const text = await assembleText(h)
  assert.ok(text.includes('【吃的】'), `自定义分类要用配置里的展示名: ${text}`)
  assert.ok(text.includes('【规矩】'), text)
  assert.ok(!text.includes('【其它】'), '自定义分类不该被归到 other')
  assert.ok(!text.includes('【关于用户】'), '不传内置表时不该冒出内置分类标题')
})

test('增量提示按当前配置的分类表报自定义分类名', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { hintEnabled: true, categories: CUSTOM_CATEGORIES })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '老的一条记忆', 'food', { id: 'old', createdAt: 1000, updatedAt: 1000 })
  const hint = listenerOf(h.listeners, 'agent/pre-step')[0].handler
  const run = (turn) =>
    hint({ agent: { session: { id: 'sh' } }, turn, step: 1, signal: { aborted: false } }, async () => ({ kind: 'proceed', messages: [] }))

  assert.equal((await run(1)).messages.length, 0, '老记忆不重报')

  seedOrganized(h, '新整理进来的吃的记忆', 'food', { id: 'fresh', createdAt: 2000, updatedAt: 2000 })
  const second = await run(2)
  assert.equal(second.messages.length, 1)
  const text = second.messages[0].content[0].text
  assert.ok(text.includes('吃的 ×1'), `增量提示要用自定义展示名: ${text}`)
  assert.ok(!text.includes('其它 ×1'), `不该被算进 other: ${text}`)
})

test('自动召回按当前配置的分类表显示自定义分类名', async () => {
  const h = makeCtx()
  // 预算设小,让 food 那条装不进首轮,留给自动召回补
  plugin.apply(h.ctx, {
    autoRecall: true,
    injectBudgetChars: 120,
    categories: [{ name: 'rule', label: '规矩' }, { name: 'food', label: '吃的' }, { name: 'other', label: '其它' }],
  })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'rule', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'food', { id: 'target' })

  const section = await assembleText(h, 'recall-session')
  assert.ok(!section.includes('meme_update'), '前提:target 没进首轮注入')

  const out = await runRecall(h, { messages: [userMessage('图库怎么维护')] })
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 1)
  const text = injected[0].content[0].text
  assert.ok(text.includes('[吃的] '), `召回要带自定义分类的展示名: ${text}`)
  assert.ok(!text.includes('[food] '), '展示名不是原始分类名')
})

test('allowNewCategories 开着时,表外但合法的分类在首轮注入保住自己的桶和名字', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {
    injectBudgetChars: 20000,
    categories: [{ name: 'other', label: '其它' }],
    allowNewCategories: true,
  })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '主人爱喝豆浆', 'drink', { id: 'd1' })
  seedOrganized(h, '主人爱喝汽水', 'drink', { id: 'd2' })

  const section = await assembleText(h, 'newcat-session')
  assert.ok(section.includes('【drink】'), `表外分类要用自己的名字当标题: ${section}`)
  assert.ok(!section.includes('【其它】'), `开着 allowNewCategories 时不该被归 other: ${section}`)
  // 同桶两条归在一起,不拆成两段
  assert.equal((section.match(/【drink】/g) || []).length, 1, section)
})

test('allowNewCategories 开着时,增量提示对表外合法分类报它自己的名字', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {
    hintEnabled: true,
    categories: [{ name: 'other', label: '其它' }],
    allowNewCategories: true,
  })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '老的一条记忆', 'drink', { id: 'old-d', createdAt: 1000, updatedAt: 1000 })
  const hint = listenerOf(h.listeners, 'agent/pre-step')[0].handler
  const run = (turn) =>
    hint(
      { agent: { session: { id: 'newcat-hint' } }, turn, step: 1, signal: { aborted: false } },
      async () => ({ kind: 'proceed', messages: [] }),
    )

  assert.equal((await run(1)).messages.length, 0, '老记忆不重报')

  seedOrganized(h, '新的一条饮料记忆', 'drink', { id: 'fresh-d', createdAt: 2000, updatedAt: 2000 })
  const second = await run(2)
  assert.equal(second.messages.length, 1)
  const text = second.messages[0].content[0].text
  assert.ok(text.includes('drink ×1'), `增量提示要用表外分类自己的名字: ${text}`)
  assert.ok(!text.includes('其它 ×1'), `不该被合并进 other: ${text}`)
})

test('allowNewCategories 开着时,自动召回对表外合法分类用自己的名字打标签', async () => {
  const h = makeCtx()
  // 分类表里只有 other(filler 用它先吃光预算),drink 是表外合法分类;
  // 桶顺序 other 在前,所以 target 装不进首轮,留给自动召回补。
  plugin.apply(h.ctx, {
    autoRecall: true,
    injectBudgetChars: 120,
    categories: [{ name: 'other', label: '其它' }],
    allowNewCategories: true,
  })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'other', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'drink', { id: 'target' })

  const section = await assembleText(h, 'newcat-recall-session')
  assert.ok(!section.includes('meme_update'), '前提:target 没进首轮注入')

  const out = await runRecall(h, { session: 'newcat-recall-session', messages: [userMessage('图库怎么维护')] })
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 1)
  const text = injected[0].content[0].text
  assert.ok(text.includes('[drink] '), `召回要带表外分类自己的名字: ${text}`)
  assert.ok(text.includes('meme_update'), text)
})

test('运行时改了分类表:已冻结的首轮注入不变,新会话、新提示立刻用新展示名', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {
    hintEnabled: true,
    injectBudgetChars: 20000,
    categories: [{ name: 'food', label: '吃的' }],
  })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, '主人爱吃大白饭', 'food', { id: 'f1', createdAt: 1000, updatedAt: 1000 })

  // 旧会话先算一次首轮注入,文本被冻结
  const first = await assembleText(h, 'old-session')
  assert.ok(first.includes('【吃的】'), first)

  // 模拟设置页在运行时改写分类表:假 settings 的 describe 返回新值。
  let current = { hintEnabled: true, injectBudgetChars: 20000, categories: [{ name: 'food', label: '吃的' }] }
  const fakeSettings = {
    describe: () => [{ ns: 'global-memory', value: current }],
  }
  const fakeWebServer = {
    register({ path, handler }) {
      baseRoutes.set(path, handler)
      return () => baseRoutes.delete(path)
    },
  }
  const baseRoutes = new Map()
  h.ctx.get = (key) => (key === 'settings' ? fakeSettings : key === 'webServer' ? fakeWebServer : undefined)
  // 走插件注册的 webServer 子插件,把路由挂到假 webServer 上(effect 立即执行)
  assert.equal(h.injected.length, 1, '应声明一个等 webServer 的子插件')
  h.injected[0].cb({
    ...h.ctx,
    webServer: fakeWebServer,
    effect(fn) {
      fn()
      return () => {}
    },
  })
  assert.ok(baseRoutes.has('/dsh-global-memory-api/settings/read'), '设置路由应已挂上')

  // 改写后的配置,借 /settings/read 触发 refreshConfig
  current = { hintEnabled: true, injectBudgetChars: 20000, categories: [{ name: 'food', label: '伙食' }] }
  const res = {
    status: 200,
    headers: {},
    body: '',
    writeHead(s) {
      this.status = s
    },
    end(t) {
      this.body = String(t)
    },
  }
  await baseRoutes.get('/dsh-global-memory-api/settings/read')({ method: 'GET', url: '/dsh-global-memory-api/settings/read', socket: {} }, res)
  assert.equal(res.status, 200)
  assert.ok(JSON.parse(res.body).categories.some((c) => c.label === '伙食'), '刷新后运行时配置应已换新')

  // 同一旧会话:已冻结的首轮注入字节不变
  const again = await assembleText(h, 'old-session')
  assert.equal(again, first, '已冻结的首轮注入不该因改配置而变')

  // 新会话:立刻用新展示名
  const fresh = await assembleText(h, 'new-session')
  assert.ok(fresh.includes('【伙食】'), `新会话要用新展示名: ${fresh}`)
  assert.ok(!fresh.includes('【吃的】'), `新会话不该再用旧展示名: ${fresh}`)

  // 新提示:增量提示也立刻用新展示名
  const hint = listenerOf(h.listeners, 'agent/pre-step')[0].handler
  const run = (turn) =>
    hint(
      { agent: { session: { id: 'hint-after-change' } }, turn, step: 1, signal: { aborted: false } },
      async () => ({ kind: 'proceed', messages: [] }),
    )
  assert.equal((await run(1)).messages.length, 0, '老条目不该重报')
  seedOrganized(h, '新加的一条', 'food', { id: 'f2', createdAt: 2000, updatedAt: 2000 })
  const second = await run(2)
  assert.equal(second.messages.length, 1)
  const hintText = second.messages[0].content[0].text
  assert.ok(hintText.includes('伙食 ×1'), `新提示要用新展示名: ${hintText}`)
  assert.ok(!hintText.includes('吃的 ×1'), hintText)
})

// ---------- 完整系统提示词预设(聊天模式、极简模式)的首轮记忆兜底(0.4.0) ----------

/** 一份「完整系统提示词」预设的组装结果:只有人设那一段,带 complete: true。 */
const completeAssembly = () => ({
  sections: [
    { name: 'deployment:persona-prefix', order: 0, text: '该助手为DeepSeek，由深度求索公司创造。', complete: true },
  ],
  contexts: [],
  variables: {},
})

/** 取「首轮记忆消息兜底」那个 pre-step 监听器(注册在最后)。 */
const fallbackOf = (h) => listenerOf(h.listeners, 'agent/pre-step').at(-1).handler

/** 跑一次 pre-step 兜底监听器。 */
const runFallback = (h, session, turn = 1, step = 1) =>
  fallbackOf(h)(
    { agent: { session: { id: session } }, turn, step, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [] }),
  )

test('完整提示词预设:assemble 不追加系统段,首轮记忆改走第一步的上下文消息', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  seedOrganized(h, '主人不吃香菜', 'user', { id: 'c1' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = completeAssembly()
  const out = await asm(assembly, { agent: { session: { id: 'chat-1' } } }, async () => assembly)
  assert.equal(out.sections.length, 1, 'complete 段存在时不该往系统提示追加记忆段')
  assert.equal(out.sections[0].complete, true, '原有 complete 段要原样保留')

  const decision = await runFallback(h, 'chat-1')
  const mine = decision.messages.filter((m) => m.source?.kind === plugin.internals.FIRST_TURN_KIND)
  assert.equal(mine.length, 1, '应当在会话第一步投递一条首轮记忆消息')
  assert.ok(mine[0].content[0].text.includes('主人不吃香菜'), '正文里要有记忆')
  assert.ok(mine[0].content[0].text.includes('以当前对话为准'), '要带冲突时以当前对话为准的告诫')
})

test('完整提示词预设:首轮记忆消息只投一次,后续步骤和回合不再重复', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  seedOrganized(h, '主人爱吃大白饭', 'user', { id: 'c2' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = completeAssembly()
  await asm(assembly, { agent: { session: { id: 'chat-2' } } }, async () => assembly)

  const first = await runFallback(h, 'chat-2', 1, 1)
  assert.equal(first.messages.length, 1, '第一步要投递')
  const again = await runFallback(h, 'chat-2', 1, 2)
  assert.equal(again.messages.length, 0, '同一回合的第二步不该再投')
  const nextTurn = await runFallback(h, 'chat-2', 2, 1)
  assert.equal(nextTurn.messages.length, 0, '下一个回合不该再投首轮记忆')
})

test('完整提示词预设:关掉 completePromptInject 后不投递消息', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { completePromptInject: false })
  await new Promise((r) => setImmediate(r))
  seedOrganized(h, '主人不吃香菜', 'user', { id: 'c3' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = completeAssembly()
  const out = await asm(assembly, { agent: { session: { id: 'chat-3' } } }, async () => assembly)
  assert.equal(out.sections.length, 1)

  const decision = await runFallback(h, 'chat-3')
  assert.equal(decision.messages.length, 0, '开关关掉后不该投递首轮记忆消息')
})

test('标准模式未受兜底影响:系统段照旧,pre-step 不多投消息', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  seedOrganized(h, '项目和 D 盘有关', 'project', { id: 'c4' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  const out = await asm(assembly, { agent: { session: { id: 'std-1' } } }, async () => assembly)
  assert.equal(out.sections.length, 1, '标准模式仍走系统提示段')
  assert.ok(out.sections[0].text.includes('项目和 D 盘有关'))

  const decision = await runFallback(h, 'std-1')
  assert.equal(decision.messages.length, 0, '标准模式不该多一条 pre-step 记忆消息')
})

test('工具不可见(如聊天模式只放行 web 工具)时注入文案不提 memory_search', async () => {
  const h = makeCtx()
  // 模拟聊天模式的工具根:只暴露白名单里的工具,memory_search 不在其中
  h.ctx.tools.getAll = () => []
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  seedOrganized(h, '主人不吃香菜', 'user', { id: 'c5' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  const injected = await asm(assembly, { agent: { session: { id: 'chat-5' } } }, async () => assembly)
  assert.ok(injected.sections[0].text.includes('主人不吃香菜'))
  assert.ok(!injected.sections[0].text.includes('memory_search'), '模型看不到 memory_search 时不该教它去查')

  // 完整提示词预设里的兜底消息同样不提
  const complete = completeAssembly()
  await asm(complete, { agent: { session: { id: 'chat-5b' } } }, async () => complete)
  const decision = await runFallback(h, 'chat-5b')
  const mine = decision.messages.filter((m) => m.source?.kind === plugin.internals.FIRST_TURN_KIND)
  assert.equal(mine.length, 1)
  assert.ok(!mine[0].content[0].text.includes('memory_search'), '兜底消息也不该提不可见的工具')
  assert.ok(mine[0].content[0].text.includes('主人不吃香菜'))
})

test('PTC 预设的根只列 run_code,但程序里仍能调 memory_search:保留工具指引', async () => {
  const h = makeCtx()
  h.ctx.tools.getAll = () => [{ name: 'run_code' }]
  h.ctx.tools.getRegistration = (name) => (name === 'memory_search' ? { name: 'memory_search' } : undefined)
  plugin.apply(h.ctx, {})
  await new Promise((r) => setImmediate(r))
  seedOrganized(h, '主人不吃香菜', 'user', { id: 'c6' })

  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  const out = await asm(assembly, { agent: { session: { id: 'ptc-1' } } }, async () => assembly)
  assert.ok(out.sections[0].text.includes('memory_search'), 'PTC 程序能调到时应保留 memory_search 指引')
})

test('工具不可见时:增量提示和自动召回文案也不提 memory_search', async () => {
  const h = makeCtx()
  h.ctx.tools.getAll = () => []
  plugin.apply(h.ctx, { hintEnabled: true, autoRecall: true, injectBudgetChars: 120 })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'rule', { id: 'target' })

  // 先走一次 assemble,算出首轮注入集合
  const asm = listenerOf(h.listeners, 'system-prompt/assemble')[0].handler
  const assembly = { sections: [], contexts: [], variables: {} }
  const injected = await asm(assembly, { agent: { session: { id: 'recall-session' } } }, async () => assembly)
  assert.ok(!injected.sections[0].text.includes('memory_search'), '首轮注入段也不该提 memory_search')

  // 自动召回
  const recallOut = await runRecall(h, { messages: [userMessage('图库怎么维护')] })
  const recalled = recallOut.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(recalled.length, 1)
  assert.ok(recalled[0].content[0].text.includes('meme_update'))
  assert.ok(!recalled[0].content[0].text.includes('memory_search'), '召回文案不该提不可见的工具')

  // 增量提示:先跑一次建立水位,再塞新条目
  const hint = listenerOf(h.listeners, 'agent/pre-step')[0].handler
  const runHint = (turn) =>
    hint(
      { agent: { session: { id: 'hint-invisible' } }, turn, step: 1, signal: { aborted: false } },
      async () => ({ kind: 'enter', messages: [] }),
    )
  const first = await runHint(1)
  assert.equal(first.messages.length, 0, '无论库里有什么,第一次运行只建立水位、不提示')
  const later = Date.now() + 10000
  seedOrganized(h, '新的一条', 'fact', { id: 'fresh', createdAt: later, updatedAt: later })
  const second = await runHint(2)
  assert.equal(second.messages.length, 1)
  const hintText = second.messages[0].content[0].text
  assert.ok(!hintText.includes('memory_search'), `增量提示不该提不可见的工具: ${hintText}`)
  assert.ok(hintText.includes('以当前对话为准'), hintText)
})

// ---------- Embedding 语义召回(0.4.2) ----------

/** 临时替换 globalThis.fetch 跑一段异步逻辑,结束后恢复。 */
async function withFetch(impl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

/** 按文本查表返回向量的假 embedding 服务,记录调用次数。 */
function vectorFetch(map, calls = []) {
  const impl = async (url, init) => {
    const body = JSON.parse(init.body)
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    calls.push({ url, body })
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          data: inputs.map((text, index) => {
            const vec = map[text]
            if (!vec) throw new Error(`测试没有为文本准备向量: ${text}`)
            return { index, embedding: vec }
          }),
        }
      },
      async text() {
        return ''
      },
    }
  }
  impl.calls = calls
  return impl
}

const EMBED_CFG = {
  embeddingEnabled: true,
  embeddingBaseUrl: 'https://api.example.com/v1',
  embeddingModel: 'embed-v1',
  embeddingApiKey: '',
  embeddingMinScore: 0.45,
}

/**
 * 冷缓存时第一次召回会先用词法兜底、同时在后台补算向量。先用一条无关
 * 消息把那轮补算触发并等它落完,再跑真正要验证的召回。
 */
async function warmEmbeddingCache(h, fetchImpl) {
  await withFetch(fetchImpl, () =>
    runRecall(h, { session: 'embed-warm', messages: [userMessage('今天下午要开会吗')] }),
  )
  await new Promise((r) => setTimeout(r, 30))
}

test('自动召回开启 embedding 时按向量补条目,不再只认字面', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 120, ...EMBED_CFG })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  seedOrganized(h, '小蓝是家里那只布偶猫', 'rule', { id: 'target' })
  const section = await assembleText(h, 'embed-recall')
  assert.ok(!section.includes('布偶猫'), '前提:target 没进首轮注入')

  const calls = []
  const fetchImpl = vectorFetch(
    { '喵星人叫什么名字': [1, 0], '小蓝是家里那只布偶猫': [0.99, 0.1], [FILLER_TEXT]: [0, 1] },
    calls,
  )
  await warmEmbeddingCache(h, fetchImpl)
  const out = await withFetch(fetchImpl, () =>
    runRecall(h, { session: 'embed-recall', messages: [userMessage('喵星人叫什么名字')] }),
  )
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 1, '应当补一条召回消息')
  const text = injected[0].content[0].text
  assert.ok(text.includes('小蓝是家里那只布偶猫'), `向量命中的条目要注入: ${text}`)
  assert.ok(calls.length >= 1, '应当真的调用了 embedding 接口')
})

test('embedding 判断都不够相关时不再退回词法互补', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 120, ...EMBED_CFG })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  const targetText = '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。'
  seedOrganized(h, targetText, 'rule', { id: 'target' })
  await assembleText(h, 'embed-nofallback')

  const calls = []
  // 词法上「图库怎么维护」本该命中 target;向量故意判成完全无关
  const fetchImpl = vectorFetch(
    { '图库怎么维护': [0, 1], [targetText]: [1, 0], [FILLER_TEXT]: [0, 1] },
    calls,
  )
  await warmEmbeddingCache(h, fetchImpl)
  const out = await withFetch(fetchImpl, () =>
    runRecall(h, { session: 'embed-nofallback', messages: [userMessage('图库怎么维护')] }),
  )
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 0, '向量已给判断,不该再拿词法补一遍')
  assert.ok(calls.length >= 1, '向量路径确实跑过')
})

test('embedding 请求失败时自动召回退回词法检索', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, { autoRecall: true, injectBudgetChars: 120, ...EMBED_CFG })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'rule', { id: 'target' })
  await assembleText(h, 'embed-fallback')

  const failing = async () => {
    throw new Error('network down')
  }
  const out = await withFetch(failing, () =>
    runRecall(h, { session: 'embed-fallback', messages: [userMessage('图库怎么维护')] }),
  )
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 1, '向量挂了也要靠词法兜底召回')
  assert.ok(injected[0].content[0].text.includes('meme_update'))
})

test('embedding 配置不全时直接走词法,不调用 embedding 接口', async () => {
  const h = makeCtx()
  plugin.apply(h.ctx, {
    autoRecall: true,
    injectBudgetChars: 120,
    embeddingEnabled: true,
    embeddingBaseUrl: '',
    embeddingModel: 'embed-v1',
  })
  await new Promise((r) => setImmediate(r))

  seedOrganized(h, FILLER_TEXT, 'user', { id: 'filler' })
  seedOrganized(h, '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', 'rule', { id: 'target' })
  await assembleText(h, 'embed-incomplete')

  let called = 0
  const counting = async () => {
    called++
    throw new Error('不该被调用')
  }
  const out = await withFetch(counting, () =>
    runRecall(h, { session: 'embed-incomplete', messages: [userMessage('图库怎么维护')] }),
  )
  const injected = out.messages.slice(1).filter((m) => m.source?.kind === plugin.internals.RECALL_KIND)
  assert.equal(injected.length, 1)
  assert.equal(called, 0, '配置不完整时 isActive 为假,不该发请求')
})

test('readConfig 读出 embedding 配置并夹取阈值,默认关闭', () => {
  const defaults = plugin.readConfig(plugin.Config({}))
  assert.equal(defaults.embeddingEnabled, false)
  assert.equal(defaults.embeddingBaseUrl, '')
  assert.equal(defaults.embeddingModel, '')
  assert.equal(defaults.embeddingApiKeyRef, 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY')
  assert.equal(defaults.embeddingApiKey, '', '旧明文 Key 字段默认空')
  assert.equal(defaults.embeddingMinScore, 0.45)
  assert.equal(defaults.embeddingDedupeMinScore, 0.92)
  assert.equal(defaults.embeddingTimeoutMs, 10000)
  assert.equal(defaults.embeddingBatchSize, 16)

  const custom = plugin.readConfig(
    plugin.Config({
      embeddingEnabled: true,
      embeddingBaseUrl: '  https://api.example.com/v1  ',
      embeddingModel: ' embed-v1 ',
      embeddingApiKeyRef: 'MY_EMBED_KEY',
      embeddingMinScore: 9,
      embeddingDedupeMinScore: -2,
      embeddingTimeoutMs: 5,
      embeddingBatchSize: 999,
    }),
  )
  assert.equal(custom.embeddingEnabled, true)
  assert.equal(custom.embeddingBaseUrl, 'https://api.example.com/v1')
  assert.equal(custom.embeddingModel, 'embed-v1')
  assert.equal(custom.embeddingApiKeyRef, 'MY_EMBED_KEY')
  assert.equal(custom.embeddingApiKey, '')
  assert.equal(custom.embeddingMinScore, 1)
  assert.equal(custom.embeddingDedupeMinScore, 0)
  assert.equal(custom.embeddingTimeoutMs, 1000, '超时下限夹到 1000ms')
  assert.equal(custom.embeddingBatchSize, 64, '批量上限夹到 64')

  const badRef = plugin.readConfig(plugin.Config({ embeddingApiKeyRef: 'not a ref!' }))
  assert.equal(badRef.embeddingApiKeyRef, 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY', '非法引用名回落默认值')
})
