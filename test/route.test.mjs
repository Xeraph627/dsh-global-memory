/**
 * 测 HTTP 路由层:用假 webServer 抓住插件注册的 handler,直接喂请求。
 *
 * 为什么单独一个文件:`plugin.test.mjs` 的假 ctx 没有 `webServer`
 * (专门覆盖「宿主没装 webServer」的降级路径)。界面层的错都是在这里
 * 现形的 —— 尤其是「按钮点了没反应」这类,往往就是路由提前 return。
 *
 * 跑法:`node --test test/route.test.mjs`
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

/** 造一个能把请求体喂给 handler 的假 req(异步可迭代 + socket)。 */
function makeReq(method, url, body, remoteAddress = '127.0.0.1') {
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  const chunks = payload === '' ? [] : [Buffer.from(payload, 'utf8')]
  return {
    method,
    url,
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c
    },
  }
}

/** 造一个记录响应的假 res。 */
function makeRes() {
  const out = { status: 0, headers: {}, text: '' }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      out.headers = headers || {}
    },
    end(text) {
      out.text = text === undefined ? '' : String(text)
    },
  }
}

/** 造一个够用的假 ctx,返回捕获到的路由表。 */
async function boot({ allowLanAccess = false, surfaceEvents = [], remember, llm, selection, noWebServer = false } = {}) {
  const routes = new Map()
  const tools = new Map()
  const tables = {}
  /** 模型被调用的次数与最后一次请求,给「只读不写」的断言用 */
  const llmCalls = []

  const makeKvTable = () => {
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
  for (const name of ['raw', 'organized', 'archive']) tables[name] = makeKvTable()

  const globalState = { lastOrganizedAt: 0, organizationGenerations: [] }
  // domain 的真实形状:`table(name)` 取表、`global.get/set` 读全局状态
  const domain = {
    table: (name) => tables[name],
    global: {
      get: () => structuredClone(globalState),
      async set(next) {
        Object.assign(globalState, next)
      },
    },
    async close() {},
    async flush() {},
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    /** 子插件里用 `ctx.webServer` 取;和真宿主一致,它是个属性不是方法。 */
    get webServer() {
      return this.get('webServer')
    },
    get(key) {
      if (key === 'webServer') {
        if (noWebServer) return undefined
        return {
          register({ path, handler }) {
            routes.set(path, handler)
            return () => routes.delete(path)
          },
        }
      }
      if (key === 'sessionQuery') {
        return {
          async readSurface() {
            return { events: surfaceEvents }
          },
        }
      }
      if (key === 'llm') {
        if (llm === undefined) return undefined
        return {
          stream(options) {
            llmCalls.push(options)
            return llm(options)
          },
        }
      }
      if (key === 'agentDefaultModel') {
        if (selection === undefined) return undefined
        return { currentSelection: () => selection }
      }
      return undefined
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    on() {
      return () => {}
    },
    effect(fn) {
      fn()
      return () => {}
    },
    /**
     * 真宿主里 `ctx.inject(deps, cb)` 会等到依赖可用才调 cb。
     * 这里假 ctx 的 `get` 已经能立刻给出 webServer,所以直接同步调 ——
     * 效果等价于「webServer 已就绪」这个正常场景。
     */
    inject(deps, cb) {
      cb(ctx)
      return { dispose() {} }
    },
    get storageDomain() {
      return {
        async open() {
          return domain
        },
      }
    },
  }

  const mod = await import('../index.js')
  mod.apply(ctx, { allowLanAccess })
  return { routes, tools, llmCalls }
}

/** 打一次接口。`path` 可以带查询串,查路由表时只看 pathname。 */
async function call(routes, path, { method = 'GET', body, remoteAddress } = {}) {
  const pathname = path.split('?')[0]
  const handler = routes.get(pathname)
  assert.ok(handler, `没有注册路由 ${pathname}`)
  const req = makeReq(method, path, body, remoteAddress)
  const res = makeRes()
  await handler(req, res)
  return res.out
}

test('/remember 缺 sessionId 或 messageId 时给 missing-id,而不是 message-not-found', async () => {
  const { routes } = await boot()
  // 两个 id 都不给:是调用方的错
  const a = await call(routes, '/dsh-global-memory-api/remember', { method: 'POST', body: {} })
  assert.equal(a.status, 400)
  assert.equal(JSON.parse(a.text).error, 'missing-id')

  // 只给 sessionId:还是同一个错
  const b = await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { sessionId: 'session-x' },
  })
  assert.equal(b.status, 400)
  assert.equal(JSON.parse(b.text).error, 'missing-id')
})

test('/remember 按 messageId 取到正文就存,并以 user 身份锁住', async () => {
  const surfaceEvents = [
    { type: 'user/message', seq: 1, time: 1, data: { id: 'm-user', role: 'user', content: [] } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 2,
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          id: 'm-target',
          role: 'assistant',
          content: [{ type: 'reasoning', text: '这段不该被记下来' }, { type: 'text', text: '主人在做记忆插件' }],
        },
      },
    },
  ]
  const { routes, tools } = await boot({ surfaceEvents })
  const out = await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { messageId: 'm-target', sessionId: 'session-x' },
  })
  assert.equal(out.status, 200)
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, true)
  assert.equal(payload.text, '主人在做记忆插件', '只收 text 块,reasoning 不能混进来')

  // 写进正式库,锁住,来源是用户点击
  const list = await call(routes, '/dsh-global-memory-api/list?scope=organized')
  const rows = JSON.parse(list.text).rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].origin, 'user')
  assert.equal(rows[0].locked, true)
})

test('/remember 的 messageId 在会话里找不到时给 404', async () => {
  const { routes, tools } = await boot({ surfaceEvents: [] })
  const out = await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { messageId: 'nope', sessionId: 'session-x' },
  })
  assert.equal(out.status, 404)
  assert.equal(JSON.parse(out.text).error, 'message-not-found')
})

test('/remember 显式传 text 时不查会话,空正文给 empty-after-condense', async () => {
  const { routes } = await boot()
  const blank = await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '    ' },
  })
  assert.equal(blank.status, 400)
  assert.equal(JSON.parse(blank.text).error, 'empty-after-condense')
})

test('/list 的 scope 参数非法时落回 organized,不会 500', async () => {
  const { routes } = await boot()
  await call(routes, '/dsh-global-memory-api/remember', { method: 'POST', body: { text: '一条正式记忆' } })
  const out = await call(routes, '/dsh-global-memory-api/list?scope=../../etc/passwd')
  assert.equal(out.status, 200)
  const payload = JSON.parse(out.text)
  assert.equal(payload.scope, 'organized')
  assert.equal(payload.rows.length, 1)
})

test('非本机请求默认被拒,放开开关后才放行', async () => {
  const blocked = await boot()
  const out = await call(blocked.routes, '/dsh-global-memory-api/list', { remoteAddress: '192.168.1.9' })
  assert.equal(out.status, 403)
  assert.equal(JSON.parse(out.text).error, 'forbidden')

  const allowed = await boot({ allowLanAccess: true })
  const out2 = await call(allowed.routes, '/dsh-global-memory-api/list', { remoteAddress: '192.168.1.9' })
  assert.equal(out2.status, 200)
})

// ---------- AI 整理 ----------

/** 造一个假模型:按顺序吐出给定的正文,再给一个 stop 收尾。 */
function fakeModel(text, { finish = 'stop' } = {}) {
  return async function* () {
    // 故意切成两段,验证多 chunk 能拼对
    const half = Math.ceil(text.length / 2)
    yield { type: 'text-delta', index: 0, text: text.slice(0, half) }
    yield { type: 'text-delta', index: 0, text: text.slice(half) }
    yield { type: 'finish', reason: { kind: finish } }
  }
}

/**
 * 往 raw 层种流水条目。
 *
 * 必须走 `memory_write` 工具而不是 `/remember`:后者是「记住」按钮的路径,
 * 直接写 organized 并锁住,落在流水层之外。搞错这一步会让整理测试看起来
 * 全都失败,而实际错的是夹具。
 */
async function seedRaw(tools, texts, turn = 1) {
  const w = tools.get('memory_write')
  assert.ok(w, '没有注册 memory_write 工具')
  for (const text of texts) {
    const r = await w.execute({ text, category: 'fact' }, { agent: { session: { id: 'seed' } }, turn })
    assert.equal(r.ok, true, `种流水失败(${text}): ${JSON.stringify(r)}`)
  }
}

test('/organize/draft 只生成草稿,绝不改动正式记忆', async () => {
  const draftJson = '[{"category":"user","text":"主人喜欢大白饭"}]'
  const { routes, tools, llmCalls } = await boot({
    llm: fakeModel(draftJson),
    selection: { provider: 'p', model: 'm' },
  })
  await seedRaw(tools, ['主人说他爱吃大白饭', '主人今天吃了两碗饭'])

  const before = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text)

  const out = await call(routes, '/dsh-global-memory-api/organize/draft', {
    method: 'POST',
    body: {},
  })
  assert.equal(out.status, 200)
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.draft, [{ text: '主人喜欢大白饭', category: 'user' }])
  assert.equal(payload.meta.provider, 'p')
  assert.equal(payload.meta.source, 'host-default')
  assert.equal(llmCalls.length, 1)

  // 关键:正式记忆一条都没动
  const after = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text)
  assert.deepEqual(after.rows, before.rows, '生成草稿不该写库')

  // 提示词里两组材料都在
  const sent = llmCalls[0].messages[0].content[0].text
  assert.match(sent, /【已有】/)
  assert.match(sent, /【流水】/)
  assert.match(sent, /爱吃大白饭/)
})

test('/organize/draft 把用户锁定的条目补进草稿,不让整理吞掉', async () => {
  const { routes, tools } = await boot({
    llm: fakeModel('[{"category":"fact","text":"模型整合出来的一条"}]'),
    selection: { provider: 'p', model: 'm' },
  })
  // 用户亲手锁一条(remember 走 organized + locked)
  await call(routes, '/dsh-global-memory-api/remember', { method: 'POST', body: { text: '用户亲手锁定的规矩' } })
  await seedRaw(tools, ['一条流水'])

  const out = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/organize/draft', { method: 'POST', body: {} })).text,
  )
  assert.equal(out.ok, true)
  assert.ok(
    out.draft.some((e) => e.text === '用户亲手锁定的规矩'),
    '锁定条目必须被补回草稿',
  )
  assert.equal(out.meta.restoredLocked, 1)
})

test('/organize/draft 在模型胡扯时整体报错,不返回半份草稿', async () => {
  const { routes, tools } = await boot({
    llm: fakeModel('抱歉,我无法完成这个任务。'),
    selection: { provider: 'p', model: 'm' },
  })
  await seedRaw(tools, ['一条流水'])
  const out = await call(routes, '/dsh-global-memory-api/organize/draft', { method: 'POST', body: {} })
  assert.equal(out.status, 502)
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, false)
  assert.equal(payload.error, 'bad-result')
})

test('/organize/draft 没有流水时给 nothing-to-organize 而不是报错', async () => {
  const { routes, tools } = await boot({ llm: fakeModel('[]'), selection: { provider: 'p', model: 'm' } })
  const out = await call(routes, '/dsh-global-memory-api/organize/draft', { method: 'POST', body: {} })
  assert.equal(out.status, 200)
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, false)
  assert.equal(payload.error, 'nothing-to-organize')
})

test('/organize/draft 宿主没 llm 时给 no-llm', async () => {
  const { routes, tools } = await boot({ selection: { provider: 'p', model: 'm' } })
  await seedRaw(tools, ['一条流水'])
  const payload = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/organize/draft', { method: 'POST', body: {} })).text,
  )
  assert.equal(payload.error, 'no-llm')
})

test('/organize/apply 只在显式调用时整表替换,并保留锁定条目', async () => {
  const { routes, tools } = await boot({ llm: fakeModel('[]'), selection: { provider: 'p', model: 'm' } })
  await call(routes, '/dsh-global-memory-api/remember', { method: 'POST', body: { text: '锁定的那条' } })
  await seedRaw(tools, ['流水一'])

  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: { entries: [{ text: '整理后的甲', category: 'fact' }, { text: '整理后的乙', category: 'rule' }] },
  })
  assert.equal(out.status, 200)
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, true)
  assert.equal(payload.written, 3, '两条草稿 + 一条被补回的锁定条目')
  assert.ok(payload.generationId, '要留下可回滚的代号')

  const rows = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text).rows
  const texts = rows.map((r) => r.text).sort()
  assert.deepEqual(texts, ['整理后的甲', '整理后的乙', '锁定的那条'].sort())
})

test('/organize/apply 缺 entries 时拒绝', async () => {
  const { routes, tools } = await boot({ llm: fakeModel('[]'), selection: { provider: 'p', model: 'm' } })
  const out = await call(routes, '/dsh-global-memory-api/organize/apply', { method: 'POST', body: {} })
  assert.equal(out.status, 400)
  assert.equal(JSON.parse(out.text).error, 'missing-entries')
})

test('/organize/apply 条目含密钥时整体拒绝,不写半份', async () => {
  const { routes, tools } = await boot({ llm: fakeModel('[]'), selection: { provider: 'p', model: 'm' } })
  await seedRaw(tools, ['流水一'])
  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: { entries: [{ text: '正常的' }, { text: 'key: sk-abcdefghijklmnopqrstuvwxyz012345' }] },
  })
  assert.equal(out.status, 400)
  const rows = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text).rows
  assert.equal(rows.length, 0, '拒绝时一条都不该写进去')
})

test('/organize/rollback 能把整表退回上一代', async () => {
  const { routes, tools } = await boot({ llm: fakeModel('[]'), selection: { provider: 'p', model: 'm' } })
  await call(routes, '/dsh-global-memory-api/remember', { method: 'POST', body: { text: '原来的那条' } })

  const applied = JSON.parse(
    (
      await call(routes, '/dsh-global-memory-api/organize/apply', {
        method: 'POST',
        body: { entries: [{ text: '换掉的一条', category: 'fact' }] },
      })
    ).text,
  )
  assert.equal(applied.ok, true)

  const undone = await call(routes, '/dsh-global-memory-api/organize/rollback', {
    method: 'POST',
    body: { generationId: applied.generationId },
  })
  assert.equal(undone.status, 200)
  const rows = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text).rows
  assert.ok(rows.some((r) => r.text === '原来的那条'), '回滚后原来那条要回来')
})

test('/organize/rollback 代号不存在时给 404', async () => {
  const { routes, tools } = await boot({ llm: fakeModel('[]'), selection: { provider: 'p', model: 'm' } })
  const out = await call(routes, '/dsh-global-memory-api/organize/rollback', {
    method: 'POST',
    body: { generationId: 'gen-nope' },
  })
  assert.equal(out.status, 404)
})

// ---------- 加载顺序回归 ----------

test('没有 webServer 时插件照常活着,三个工具都在,只是没挂路由', async () => {
  // 回归用例。曾经写成 `const webServer = ctx.get('webServer')` 然后 if 一下,
  // 开机时 webServer 还没就绪 → 整个界面层被静默跳过 → 用户看到接口 404,
  // 得禁用再启用才好。现在改成 ctx.inject(['webServer'], cb) 子插件,
  // 没有它就只是不挂路由,工具不受影响。
  const { routes, tools } = await boot({ noWebServer: true })
  assert.equal(routes.size, 0, '没有 webServer 就不该有路由')
  for (const t of ['memory_write', 'memory_search', 'memory_archive']) {
    assert.ok(tools.has(t), `工具 ${t} 必须还在`)
  }
})

test('有 webServer 时全部界面路由都挂上', async () => {
  const { routes } = await boot()
  for (const suffix of [
    '/remember',
    '/list',
    '/update',
    '/archive',
    '/organize/draft',
    '/organize/apply',
    '/organize/rollback',
    '/import/preview',
    '/import/apply',
  ]) {
    assert.ok(routes.has('/dsh-global-memory-api' + suffix), `缺路由 ${suffix}`)
  }
})
