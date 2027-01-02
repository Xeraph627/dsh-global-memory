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
async function boot({
  allowLanAccess = false,
  surfaceEvents = [],
  remember,
  llm,
  selection,
  noWebServer = false,
  noSettings = false,
  failMutate = false,
  settingsValue: initialSettings,
  config: extraConfig,
  llmProviders,
  llmModels = {},
  llmModelThrows = [],
  /** 模拟某个宿主版本在 describe() 里也把 secret 字段剥掉的情况 */
  redactSecretsOnDescribe = false,
  /** 假 DSH 凭据库初始内容: { 引用名: key } */
  credentialStore: initialCredentials,
  /** 不挂载凭据服务(模拟没有 dsh-credentials-local 的环境) */
  noCredentials = false,
} = {}) {
  const routes = new Map()
  const tools = new Map()
  const tables = {}
  /** 模型被调用的次数与最后一次请求,给「只读不写」的断言用 */
  const llmCalls = []
  /** 假 settings 服务当前的配置值与版本号,describe/mutate 共用 */
  let settingsValue = {
    autoMemory: false,
    injectBudgetChars: 4000,
    maxWritesPerTurn: 3,
    hintEnabled: false,
    allowLanAccess,
    organizeModel: '',
    organizeProvider: '',
    organizedRawDisposition: 'archive',
    ...initialSettings,
  }
  let settingsRevision = 0
  /** 记下每次 mutate 的入参,给「只发白名单字段」的断言用 */
  const mutateCalls = []
  /** 假 DSH 凭据库(.credentials.yaml 那层的引用 → 值) */
  const credentialValues = new Map(Object.entries(initialCredentials || {}))
  const credentialCalls = []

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
  for (const name of ['raw', 'organized', 'archive', 'embeddings']) tables[name] = makeKvTable()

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
        if (llm === undefined && llmProviders === undefined) return undefined
        return {
          stream(options) {
            llmCalls.push(options)
            return llm(options)
          },
          // 模型目录:设置页的下拉靠这两个枚举
          listProviders: () => (Array.isArray(llmProviders) ? llmProviders : []),
          async listModels(provider) {
            if (llmModelThrows.includes(provider)) throw new Error('拉不到目录')
            return llmModels[provider] || []
          },
        }
      }
      if (key === 'agentDefaultModel') {
        if (selection === undefined) return undefined
        return { currentSelection: () => selection }
      }
      if (key === 'settings') {
        if (noSettings) return undefined
        return {
          /** 描述当前命名空间。读的是 settingsValue,写会改它 —— 和真宿主一样往返。 */
          describe() {
            const value = { ...settingsValue }
            if (redactSecretsOnDescribe) delete value.embeddingApiKey
            return [
              { ns: 'other-plugin', value: { whatever: 1 }, revision: 0 },
              { ns: 'global-memory', value, revision: settingsRevision },
            ]
          },
          async mutate(ns, ops, expectedRevision) {
            mutateCalls.push({ ns, ops, expectedRevision })
            if (failMutate) throw new Error('版本冲突')
            // 和真宿主一样做乐观锁:传了 expectedRevision 就必须和当前一致
            if (typeof expectedRevision === 'number' && expectedRevision !== settingsRevision) {
              throw new Error(
                `settings namespace "${ns}" changed since it was read (expected revision ${expectedRevision}, now ${settingsRevision})`,
              )
            }
            for (const op of ops) {
              if (op.op === 'set' && Array.isArray(op.path)) settingsValue[op.path[0]] = op.value
            }
            settingsRevision += 1
          },
        }
      }
      if (key === 'credentials') {
        if (noCredentials) return undefined
        return {
          async resolve(ref) {
            if (credentialValues.has(ref)) return { value: credentialValues.get(ref), source: 'file' }
            const env = process.env[ref]
            if (typeof env === 'string' && env.trim() !== '') return { value: env.trim(), source: 'env' }
            return undefined
          },
          async describe(ref) {
            if (credentialValues.has(ref)) {
              return { configured: true, source: 'file', writable: true }
            }
            const env = process.env[ref]
            if (typeof env === 'string' && env.trim() !== '') {
              return { configured: true, source: 'env', writable: true }
            }
            return { configured: false, writable: true }
          },
          async set(ref, value) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) throw new Error('bad credential ref')
            if (typeof value !== 'string' || value === '') throw new Error('empty credential')
            credentialCalls.push({ action: 'set', ref, value })
            credentialValues.set(ref, value)
          },
          async unset(ref) {
            credentialCalls.push({ action: 'unset', ref })
            credentialValues.delete(ref)
          },
        }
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
  // settingsValue 代表「配置文件里当前的值」,启动配置要和它一致 ——
  // 否则模拟出来的场景是「文件里是 A、插件启动时读到 B」,那不真实。
  mod.apply(ctx, { allowLanAccess, ...settingsValue, ...extraConfig })
  return {
    routes,
    tools,
    tables,
    llmCalls,
    mutateCalls,
    credentialCalls,
    /** 当前假 settings 里的值,断言写完之后用 */
    settingsOf: () => ({ ...settingsValue }),
    /** 当前假凭据库里的内容 */
    credentialsOf: () => Object.fromEntries(credentialValues),
  }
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
    '/settings/read',
    '/settings/write',
  ]) {
    assert.ok(routes.has('/dsh-global-memory-api' + suffix), `缺路由 ${suffix}`)
  }
})

// ---------- 选项界面:读配置 / 写配置 ----------

test('/settings/read 读出可改项和只读的安全项', async () => {
  const { routes } = await boot({ allowLanAccess: true, settingsValue: { autoMemory: true } })
  const out = await call(routes, '/dsh-global-memory-api/settings/read')
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.equal(body.ns, 'global-memory')
  assert.equal(body.editable.autoMemory, true, '要读出当前值')
  assert.equal(body.editable.organizedRawDisposition, 'archive', '默认归档')
  // 安全项:给出值、文件名和键名,但不提供修改入口
  assert.equal(body.locked.allowLanAccess, true)
  assert.equal(body.locked.configKey, 'allowLanAccess')
  assert.match(body.locked.configFile, /cordis\.patch\.yml$/)
  // 注入类要标注生效时机
  assert.ok(body.nextSessionOnly.includes('injectBudgetChars'), '注入预算要标「下个会话」')
})

test('/settings/write 只写白名单字段,allowLanAccess 被忽略', async () => {
  const { routes, mutateCalls } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { autoMemory: true, allowLanAccess: true, 不存在的字段: 1 } },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.equal(body.editable.autoMemory, true, '改完要回填新值')

  assert.equal(mutateCalls.length, 1)
  const ops = mutateCalls[0].ops
  assert.equal(mutateCalls[0].ns, 'global-memory', '要写自己的命名空间')
  assert.deepEqual(ops.map((op) => op.path[0]), ['autoMemory'], '白名单外的字段必须被丢掉')
})

test('/settings/write 会做值域归一:越界数字拉回边界,乱填的枚举回默认', async () => {
  const { routes, mutateCalls } = await boot()
  await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: {
      patch: {
        injectBudgetChars: 999999,
        maxWritesPerTurn: 0,
        organizedRawDisposition: 'nonsense',
      },
    },
  })
  const ops = mutateCalls[0].ops
  const byKey = Object.fromEntries(ops.map((op) => [op.path[0], op.value]))
  assert.equal(byKey.injectBudgetChars, 20000, '上限要夹住')
  assert.equal(byKey.maxWritesPerTurn, 3, '0 当没填,回默认 3')
  assert.equal(byKey.organizedRawDisposition, 'archive', '认不出的枚举回默认归档')
})

test('/settings/write 空 patch 时拒绝,不发空 ops', async () => {
  const { routes, mutateCalls } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: {} },
  })
  assert.equal(out.status, 400)
  assert.equal(JSON.parse(out.text).error, 'nothing-to-write')
  assert.equal(mutateCalls.length, 0, '不该发空 ops')
})

test('/settings/write 在宿主没有 settings 服务时给 503,不崩', async () => {
  const { routes } = await boot({ noSettings: true })
  const out = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { autoMemory: true } },
  })
  assert.equal(out.status, 503)
  assert.equal(JSON.parse(out.text).error, 'settings-unavailable')
})

test('/settings/write 写失败时回 409 并带上原因', async () => {
  const { routes } = await boot({ failMutate: true })
  const out = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { autoMemory: true } },
  })
  assert.equal(out.status, 409)
  const body = JSON.parse(out.text)
  assert.equal(body.error, 'write-failed')
  assert.match(body.message, /版本冲突/)
})

test('/settings/write 改完 maxWritesPerTurn 会立刻影响写入额度', async () => {
  // 配置改了但运行时还用旧值,是这类界面最容易出的 bug:界面显示已保存,
  // 行为却没变。这里直接验额度。
  const { routes, tools } = await boot({ settingsValue: { maxWritesPerTurn: 1 } })
  const tool = tools.get('memory_write')
  const write = (text) => tool.execute({ text, category: 'fact' }, { sessionId: 's1', turn: 1 })

  // 初始上限 1:第一条成功,第二条被挡
  assert.equal((await write('第一条')).ok, true)
  assert.equal((await write('第二条')).ok, false)

  // 界面上把上限调到 5
  await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { maxWritesPerTurn: 5 } },
  })

  // 新上限立刻生效
  assert.equal((await write('第三条')).ok, true, '改完上限要立刻生效')
})

test('/settings/write 成功时回传新 revision,否则第二次保存必冲突', async () => {
  // 回归用例。宿主的 mutate 是乐观锁:带 expectedRevision 就必须和当前一致,
  // 每次写入把 revision 加一。接口如果不把新 revision 返回,前端只能一直用
  // 打开页面时那个旧值 —— 于是「改一个保存成功,再改一个就报
  // changed since it was read」。
  const { routes } = await boot()
  const first = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/settings/read')).text,
  )
  assert.equal(first.revision, 0, '初始 revision 是 0')

  const w1 = JSON.parse(
    (
      await call(routes, '/dsh-global-memory-api/settings/write', {
        method: 'POST',
        body: { patch: { autoMemory: true }, revision: first.revision },
      })
    ).text,
  )
  assert.equal(w1.ok, true)
  assert.equal(w1.revision, 1, '写完必须回传新 revision')

  // 用回传的 revision 再写一次,不该冲突
  const w2out = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { hintEnabled: true }, revision: w1.revision },
  })
  assert.equal(w2out.status, 200, '用新 revision 第二次保存要成功')
  assert.equal(JSON.parse(w2out.text).revision, 2)

  // 反过来:故意用旧 revision 才该冲突,并且冲突时也要带回最新 revision
  const w3 = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { autoMemory: false }, revision: 0 },
  })
  assert.equal(w3.status, 409)
  const body3 = JSON.parse(w3.text)
  assert.equal(body3.error, 'write-failed')
  assert.equal(body3.revision, 2, '冲突时要带回最新 revision,好让前端重试')
})

test('/settings/models 枚举宿主可用的 provider 和模型', async () => {
  const { routes } = await boot({
    llmProviders: [
      { id: 'p1', name: 'P1' },
      { id: 'p2', name: 'P2' },
      { id: 'empty', name: '空' }, // 没有模型的 provider 不该出现
    ],
    llmModels: {
      p1: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }],
      p2: [{ id: 'm3', name: 'M3' }],
      empty: [],
    },
  })
  const out = await call(routes, '/dsh-global-memory-api/settings/models')
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.equal(body.providers.length, 2, '没有模型的 provider 要跳过')
  assert.deepEqual(body.providers[0].models.map((m) => m.id), ['m1', 'm2'])
  assert.equal(body.providers[1].id, 'p2')
})

test('/settings/models 在宿主没有 llm 时给空目录并说明原因', async () => {
  const { routes } = await boot() // 不传 llm
  const out = await call(routes, '/dsh-global-memory-api/settings/models')
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true, '这不是错误,只是没有目录可用')
  assert.deepEqual(body.providers, [])
  assert.equal(body.unavailable, 'no-llm')
})

test('/settings/models 单个 provider 拉目录失败不影响其他', async () => {
  const { routes } = await boot({
    llmProviders: [{ id: 'bad', name: '坏' }, { id: 'good', name: '好' }],
    llmModels: { good: [{ id: 'm1', name: 'M1' }] },
    llmModelThrows: ['bad'],
  })
  const out = await call(routes, '/dsh-global-memory-api/settings/models')
  const body = JSON.parse(out.text)
  assert.equal(body.providers.length, 1, '坏的那个跳过,好的照常给')
  assert.equal(body.providers[0].id, 'good')
})

test('/organize/apply 成功后按配置处置 raw:默认归档', async () => {
  const { routes } = await boot({ settingsValue: { organizedRawDisposition: 'archive' } })
  // 先塞两条流水
  await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '流水一', sessionId: 's1', messageId: 'm1' },
  })
  // 「记住」是进 organized 的,所以直接用 import 往 raw 塞更贴近真实场景
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '流水二', category: 'fact' }] },
  })

  const before = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  assert.ok(before.rows.length > 0, '整理前该有流水')

  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: { entries: [{ text: '整理后的正式条目', category: 'fact' }] },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.equal(body.rawDisposition.disposition, 'archive', '默认该归档')
  assert.ok(body.rawDisposition.moved > 0, '要报出处理了几条')

  const after = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  assert.equal(after.rows.length, 0, '归档后 raw 该空了')

  const archived = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=archive')).text)
  assert.ok(archived.rows.length > 0, '流水要进归档')
})

test('/organize/apply 配置成 keep 时不动 raw', async () => {
  const { routes } = await boot({ settingsValue: { organizedRawDisposition: 'keep' } })
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '流水一', category: 'fact' }] },
  })
  const before = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)

  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: { entries: [{ text: '正式条目', category: 'fact' }] },
  })
  assert.equal(JSON.parse(out.text).rawDisposition.disposition, 'keep')

  const after = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  assert.equal(after.rows.length, before.rows.length, 'keep 不该动 raw')
})

test('/organize/apply 失败时绝不处置 raw', async () => {
  // 整理都没成,素材当然要原样留着 —— 不然用户既没得到正式条目,流水也没了。
  const { routes } = await boot({ settingsValue: { organizedRawDisposition: 'delete' } })
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '流水一', category: 'fact' }] },
  })

  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: { entries: [{ text: 'x'.repeat(5000), category: 'fact' }] }, // 超长,整体拒绝
  })
  assert.equal(out.status, 400)

  const after = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  assert.equal(after.rows.length, 1, '整理失败时 raw 必须原样保留')
})

// ---------- 整理不再静默丢条目:没送进模型的条目自动保留 ----------

/** 造 n 条近 190 字的正式条目(每条含可识别的序号)。 */
function bigOrganized(n, prefix = '正式条') {
  return Array.from({ length: n }, (_, i) => ({
    text: `${prefix}-${i}-` + '鲸'.repeat(184),
    category: 'fact',
  }))
}

/** 先把正式层替换成给定条目(空库起步,条目不带 locked)。 */
async function seedOrganized(routes, entries) {
  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: { entries },
  })
  assert.equal(out.status, 200, '种正式条目失败: ' + out.text)
}

test('回归:超预算没送进模型的正式条目,不会在草稿里被当成删除', async () => {
  const { routes } = await boot({
    selection: { provider: 'p', model: 'm' },
    settingsValue: { organizeBudgetChars: 3000 },
    llm: fakeModel('[]'), // 模型说「都不要」:送进去的算它真删,没送进去的不算
  })
  await seedOrganized(routes, bigOrganized(40))
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '一条流水', category: 'fact' }] },
  })

  const out = JSON.parse((await call(routes, '/dsh-global-memory-api/organize/draft', { method: 'POST', body: {} })).text)
  assert.equal(out.ok, true)
  assert.equal(out.meta.budgetChars, 3000, '预算要来自配置')
  assert.ok(out.meta.droppedOrganized > 0, '40 条约 7800 字塞不进 3000,必须报出漏了多少')
  assert.equal(out.meta.restoredUnseen, out.meta.droppedOrganized, '漏掉的条数要等于自动保下来的条数')

  // 按 meta 真实上报的「已送达 key」区分看见的与没看见的(同毫秒写入,
  // id 顺序是随机的,不能拿序号当新旧)。
  const rows = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text).rows
  const seen = new Set(out.meta.includedOrganizedKeys)
  const unseenRows = rows.filter((r) => !seen.has('id:' + r.id))
  const seenRows = rows.filter((r) => seen.has('id:' + r.id))
  assert.ok(unseenRows.length > 0 && seenRows.length > 0, '这个夹具必须同时有看见和没看见的')

  const texts = out.draft.map((e) => e.text)
  for (const r of unseenRows) {
    assert.ok(texts.includes(r.text), '没送进模型的必须原样留在草稿里')
    assert.ok(!out.meta.diff.removedEntries.some((x) => x.text === r.text), '也不该出现在「将被删除」里吓人')
  }
  for (const r of seenRows) assert.ok(!texts.includes(r.text), '送进模型的条目模型说不要,草稿里才该没有')
  assert.equal(out.meta.diff.removed, seenRows.length, '只该把「看见的」算进移除')
})

test('/organize/apply: 没送进模型的正式条目保存时也补回来', async () => {
  const { routes } = await boot({
    selection: { provider: 'p', model: 'm' },
    settingsValue: { organizeBudgetChars: 3000 },
    llm: fakeModel('[]'),
  })
  await seedOrganized(routes, bigOrganized(40))
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '一条流水', category: 'fact' }] },
  })
  const draft = JSON.parse((await call(routes, '/dsh-global-memory-api/organize/draft', { method: 'POST', body: {} })).text)
  const unseenTexts = draft.draft.map((e) => e.text)

  // 用户在草稿里把条目删光再保存。没送进模型的那些依然不能被删。
  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: {
      entries: [],
      includedOrganizedKeys: draft.meta.includedOrganizedKeys,
      includedRawKeys: draft.meta.includedRawKeys,
    },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.restoredUnseen, draft.meta.droppedOrganized)
  const after = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text)
  assert.equal(after.rows.length, draft.meta.droppedOrganized, '没送进模型的条目一条都不能少')
  for (const t of unseenTexts) assert.ok(after.rows.some((r) => r.text === t), '保下来的正文要一字不差')
})

test('/organize/apply: 没送进模型的流水留在待整理区,不会被一起归档', async () => {
  const { routes } = await boot({
    selection: { provider: 'p', model: 'm' },
    settingsValue: { organizeBudgetChars: 2000, organizedRawDisposition: 'archive' },
    llm: fakeModel('[{"category":"fact","text":"整理后的正式条目"}]'),
  })
  await seedOrganized(routes, bigOrganized(5))
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: bigOrganized(10, '流水条') },
  })

  const draft = JSON.parse((await call(routes, '/dsh-global-memory-api/organize/draft', { method: 'POST', body: {} })).text)
  assert.equal(draft.ok, true)
  assert.ok(draft.meta.includedRaw > 0, '剩余预算要给流水')
  assert.ok(draft.meta.droppedRaw > 0, '10 条流水塞不进剩余预算,必须有漏掉的')

  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: {
      entries: draft.draft,
      includedOrganizedKeys: draft.meta.includedOrganizedKeys,
      includedRawKeys: draft.meta.includedRawKeys,
    },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.rawDisposition.moved, draft.meta.includedRaw, '只处置送进模型的那几条')
  assert.equal(body.rawDisposition.kept, draft.meta.droppedRaw)

  const rawAfter = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text).rows
  const archived = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=archive')).text).rows
  assert.equal(rawAfter.length, draft.meta.droppedRaw, '没送进模型的流水要留在待整理区')
  assert.equal(archived.length, draft.meta.includedRaw, '送进模型的才进归档')
  // 留下的正是没被送进模型的那几条,进归档的正是送进去的那几条
  const sent = new Set(draft.meta.includedRawKeys)
  for (const r of rawAfter) assert.ok(!sent.has('id:' + r.id), '留下的流水不该是送进模型的')
  for (const r of archived) assert.ok(sent.has('id:' + r.id), '进归档的流水必须送进过模型')
})

test('/settings/read 和 /settings/write 管得住 organizeBudgetChars', async () => {
  const { routes, settingsOf } = await boot()
  const read = JSON.parse((await call(routes, '/dsh-global-memory-api/settings/read')).text)
  assert.equal(read.editable.organizeBudgetChars, 12000, '默认 12000')

  const w = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { organizeBudgetChars: 30000 }, revision: 0 },
  })
  assert.equal(w.status, 200)
  const wBody = JSON.parse(w.text)
  assert.equal(wBody.editable.organizeBudgetChars, 30000)
  assert.equal(settingsOf().organizeBudgetChars, 30000)

  // 越界会被夹在 1000~200000 之间,不会写进离谱的值
  const low = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/settings/write', {
      method: 'POST',
      body: { patch: { organizeBudgetChars: 5 }, revision: wBody.revision },
    })).text,
  )
  assert.equal(low.editable.organizeBudgetChars, 1000)
  const high = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/settings/write', {
      method: 'POST',
      body: { patch: { organizeBudgetChars: 999999 }, revision: low.revision },
    })).text,
  )
  assert.equal(high.editable.organizeBudgetChars, 200000)
})

// ---------- 分批整理 ----------

test('/organize/draft 只整理选定的分类,其余原样保留', async () => {
  const { routes, llmCalls } = await boot({
    selection: { provider: 'p', model: 'm' },
    llm: fakeModel('[{"category":"fact","text":"事实类整理后的条目"}]'),
  })
  // 三个分类各一条正式记忆
  await seedOrganized(routes, [
    { text: '事实类的一条', category: 'fact' },
    { text: '规则类的一条', category: 'rule' },
    { text: '用户类的一条', category: 'user' },
  ])
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '一条流水', category: 'fact' }] },
  })

  const out = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/organize/draft', {
      method: 'POST',
      body: { scopeCategories: ['fact'] },
    })).text,
  )
  assert.equal(out.ok, true)
  assert.deepEqual(out.meta.scopeCategories, ['fact'])
  assert.equal(out.meta.outOfScope, 2, '批外还有两条没碰')

  // 提示词里只该出现 fact 那条,别的分类不进模型
  const sent = llmCalls[0].messages[0].content[0].text
  assert.match(sent, /事实类的一条/)
  assert.doesNotMatch(sent, /规则类的一条/, '批外条目不该进提示词')
  assert.doesNotMatch(sent, /用户类的一条/)

  // 草稿里:模型产出 + 批外两条原样保留
  const texts = out.draft.map((e) => e.text)
  assert.ok(texts.includes('事实类整理后的条目'))
  assert.ok(texts.includes('规则类的一条'), '批外条目要原样留在草稿里')
  assert.ok(texts.includes('用户类的一条'))
  assert.ok(!texts.includes('事实类的一条'), '批内的条目模型没保留,才是真删')
  // 批内的那条被换掉,算删除是对的;批外的两条绝不能出现在「将被删除」里
  const removedTexts = out.meta.diff.removedEntries.map((r) => r.text)
  assert.ok(!removedTexts.includes('规则类的一条'), '批外条目不能算进「将被删除」')
  assert.ok(!removedTexts.includes('用户类的一条'), '批外条目不能算进「将被删除」')
  assert.deepEqual(removedTexts, ['事实类的一条'], '只有批内那条算被换掉')
})

test('/organize/apply 分批保存不会碰批外分类', async () => {
  const { routes } = await boot({
    selection: { provider: 'p', model: 'm' },
    llm: fakeModel('[{"category":"fact","text":"事实类整理后的条目"}]'),
  })
  await seedOrganized(routes, [
    { text: '事实类的一条', category: 'fact' },
    { text: '规则类的一条', category: 'rule' },
    { text: '用户类的一条', category: 'user' },
  ])
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '一条流水', category: 'fact' }] },
  })
  const draft = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/organize/draft', {
      method: 'POST',
      body: { scopeCategories: ['fact'] },
    })).text,
  )

  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: {
      entries: draft.draft,
      includedOrganizedKeys: draft.meta.includedOrganizedKeys,
      includedRawKeys: draft.meta.includedRawKeys,
      scopeCategories: ['fact'],
    },
  })
  assert.equal(out.status, 200)

  const after = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text).rows
  const texts = after.map((r) => r.text)
  assert.ok(texts.includes('规则类的一条'), '批外分类必须原封不动')
  assert.ok(texts.includes('用户类的一条'), '批外分类必须原封不动')
  assert.ok(texts.includes('事实类整理后的条目'), '批内被替换')
  assert.ok(!texts.includes('事实类的一条'), '批内旧的被模型换掉了')
})

test('/organize/apply 只给 scopeCategories、不给 key 列表也保得住批外条目', async () => {
  // 兜底:前端漏传 includedOrganizedKeys 时,scopeCategories 是最后一道保护。
  // 少了它,「整理 fact 类」会顺手删光 rule/user。
  const { routes } = await boot({ selection: { provider: 'p', model: 'm' } })
  await seedOrganized(routes, [
    { text: '事实类的一条', category: 'fact' },
    { text: '规则类的一条', category: 'rule' },
    { text: '用户类的一条', category: 'user' },
  ])

  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: { entries: [{ text: '只留下这条事实', category: 'fact' }], scopeCategories: ['fact'] },
  })
  assert.equal(out.status, 200)

  const after = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text).rows
  const texts = after.map((r) => r.text)
  assert.ok(texts.includes('规则类的一条'), '没给 key 列表也必须保住批外条目')
  assert.ok(texts.includes('用户类的一条'))
  assert.ok(texts.includes('只留下这条事实'))
  assert.ok(!texts.includes('事实类的一条'), '批内的还是按草稿替换')
})

test('/organize/draft 选了没有条目的分类时给 nothing-to-organize', async () => {
  const { routes } = await boot({ selection: { provider: 'p', model: 'm' }, llm: fakeModel('[]') })
  await seedOrganized(routes, [{ text: '只有事实类', category: 'fact' }])
  const out = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/organize/draft', {
      method: 'POST',
      body: { scopeCategories: ['meme'], includeRaw: false },
    })).text,
  )
  assert.equal(out.ok, false)
  assert.equal(out.error, 'nothing-to-organize')
})

test('/organize/draft 分批时 includeRaw:false 不带流水进提示词', async () => {
  const { routes, llmCalls } = await boot({
    selection: { provider: 'p', model: 'm' },
    llm: fakeModel('[{"category":"fact","text":"整理后的"}]'),
  })
  await seedOrganized(routes, [{ text: '事实类的一条', category: 'fact' }])
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '这批不该带的流水', category: 'fact' }] },
  })

  const out = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/organize/draft', {
      method: 'POST',
      body: { scopeCategories: ['fact'], includeRaw: false },
    })).text,
  )
  assert.equal(out.ok, true)
  assert.equal(out.meta.batchRaw, false)
  assert.doesNotMatch(llmCalls[0].messages[0].content[0].text, /这批不该带的流水/, '后续批不该重复喂流水')
})

test('/organize/draft 分批默认连流水也只看勾选的分类', async () => {
  const { routes, llmCalls } = await boot({
    selection: { provider: 'p', model: 'm' },
    llm: fakeModel('[{"category":"fact","text":"事实类整理后的条目"}]'),
  })
  await seedOrganized(routes, [
    { text: '事实类的一条', category: 'fact' },
    { text: '规则类的一条', category: 'rule' },
  ])
  // raw 里的流水同样带分类:一条 fact、一条 rule
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: {
      entries: [
        { text: '事实类的流水', category: 'fact' },
        { text: '规则类的流水', category: 'rule' },
      ],
    },
  })

  const out = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/organize/draft', {
      method: 'POST',
      body: { scopeCategories: ['fact'] },
    })).text,
  )
  assert.equal(out.ok, true)
  assert.equal(out.meta.batchRawScope, 'selected', '默认只整理勾选分类的流水')
  assert.equal(out.meta.rawOutOfScope, 1, '批外还有一条 rule 流水没动')
  assert.equal(out.meta.includedRaw, 1, '只送进 fact 那一条流水')
  assert.equal(out.meta.droppedRaw, 0, '批外流水不算预算截断')

  const sent = llmCalls[0].messages[0].content[0].text
  assert.match(sent, /事实类的流水/, '勾中的 fact 流水要进提示词')
  assert.doesNotMatch(sent, /规则类的流水/, '没勾的 rule 流水不该进提示词')

  const applied = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: {
      entries: out.draft,
      includedOrganizedKeys: out.meta.includedOrganizedKeys,
      includedRawKeys: out.meta.includedRawKeys,
      scopeCategories: ['fact'],
    },
  })
  assert.equal(applied.status, 200)
  const rawAfter = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text).rows
  const archived = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=archive')).text).rows
  assert.deepEqual(rawAfter.map((r) => r.text), ['规则类的流水'], '批外流水要原样留在待整理区')
  assert.deepEqual(archived.map((r) => r.text), ['事实类的流水'], '只有本批整理过的流水才被归档')
})

test('/organize/draft 选项为 all 时回到旧行为:分批也带上全部流水', async () => {
  const { routes, llmCalls } = await boot({
    selection: { provider: 'p', model: 'm' },
    settingsValue: { organizeBatchRawScope: 'all' },
    llm: fakeModel('[{"category":"fact","text":"事实类整理后的条目"}]'),
  })
  await seedOrganized(routes, [
    { text: '事实类的一条', category: 'fact' },
    { text: '规则类的一条', category: 'rule' },
  ])
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: {
      entries: [
        { text: '事实类的流水', category: 'fact' },
        { text: '规则类的流水', category: 'rule' },
      ],
    },
  })

  const out = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/organize/draft', {
      method: 'POST',
      body: { scopeCategories: ['fact'] },
    })).text,
  )
  assert.equal(out.ok, true)
  assert.equal(out.meta.batchRawScope, 'all')
  assert.equal(out.meta.rawOutOfScope, 0, '旧行为不按分类筛流水')
  assert.equal(out.meta.includedRaw, 2, '两条流水都要进提示词')

  const sent = llmCalls[0].messages[0].content[0].text
  assert.match(sent, /事实类的流水/)
  assert.match(sent, /规则类的流水/, '旧行为下批外分类的流水也照旧送进模型')
  assert.doesNotMatch(sent, /规则类的一条/, '正式条目仍然只送勾选分类')

  const applied = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: {
      entries: out.draft,
      includedOrganizedKeys: out.meta.includedOrganizedKeys,
      includedRawKeys: out.meta.includedRawKeys,
      scopeCategories: ['fact'],
    },
  })
  assert.equal(applied.status, 200)
  const rawAfter = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text).rows
  assert.equal(rawAfter.length, 0, '旧行为下送进模型的流水按原去向处理')
})

test('/organize/apply 分批兜底也不会处置批外分类的流水', async () => {
  // 前端漏传 includedRawKeys 时,新默认下也只能处置本批分类的流水。
  const { routes } = await boot({ selection: { provider: 'p', model: 'm' } })
  await seedOrganized(routes, [
    { text: '事实类的一条', category: 'fact' },
    { text: '规则类的一条', category: 'rule' },
  ])
  const imported = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/import/apply', {
      method: 'POST',
      body: {
        entries: [
          { text: '事实类的流水', category: 'fact' },
          { text: '规则类的流水', category: 'rule' },
        ],
      },
    })).text,
  )
  assert.equal(imported.ok, true)

  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: { entries: [{ text: '只留下这条事实', category: 'fact' }], scopeCategories: ['fact'] },
  })
  assert.equal(out.status, 200)

  const rawAfter = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text).rows
  const archived = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=archive')).text).rows
  assert.deepEqual(rawAfter.map((r) => r.text), ['规则类的流水'], '批外流水必须原样留在待整理区')
  assert.deepEqual(archived.map((r) => r.text), ['事实类的流水'], '只处置本批分类里的流水')
  const organizedAfter = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text).rows
  assert.ok(organizedAfter.some((r) => r.text === '规则类的一条'), '批外正式条目也仍然原样保留')
})

test('/organize/apply 收到批外流水的 key 也不会处置它们', async () => {
  const { routes } = await boot({ selection: { provider: 'p', model: 'm' } })
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: {
      entries: [
        { text: '事实类的流水', category: 'fact' },
        { text: '规则类的流水', category: 'rule' },
      ],
    },
  })
  const rawBefore = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text).rows
  const out = await call(routes, '/dsh-global-memory-api/organize/apply', {
    method: 'POST',
    body: {
      entries: [{ text: '整理后的正式条目', category: 'fact' }],
      includedOrganizedKeys: [],
      includedRawKeys: rawBefore.map((r) => 'id:' + r.id),
      scopeCategories: ['fact'],
    },
  })
  assert.equal(out.status, 200)
  const rawAfter = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text).rows
  assert.deepEqual(rawAfter.map((r) => r.text), ['规则类的流水'], '默认分批时批外流水绝不能被顺手处置')
})

test('/settings/read 和 /settings/write 管得住 organizeBatchRawScope', async () => {
  const { routes, settingsOf } = await boot()
  const read = JSON.parse((await call(routes, '/dsh-global-memory-api/settings/read')).text)
  assert.equal(read.editable.organizeBatchRawScope, 'selected', '默认只整理勾选分类的流水')

  const w = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { organizeBatchRawScope: 'all' }, revision: 0 },
  })
  assert.equal(w.status, 200)
  const wBody = JSON.parse(w.text)
  assert.equal(wBody.editable.organizeBatchRawScope, 'all')
  assert.equal(settingsOf().organizeBatchRawScope, 'all')

  // 认不出的值回到默认的 selected,不写脏数据进去
  const bad = JSON.parse(
    (await call(routes, '/dsh-global-memory-api/settings/write', {
      method: 'POST',
      body: { patch: { organizeBatchRawScope: 'nonsense' }, revision: wBody.revision },
    })).text,
  )
  assert.equal(bad.editable.organizeBatchRawScope, 'selected')
})

// ---------- 可配置分类 ----------

test('/settings/read 带回分类表', async () => {
  const { routes } = await boot({
    settingsValue: { categories: [{ name: 'persona', label: '人设' }] },
  })
  const body = JSON.parse((await call(routes, '/dsh-global-memory-api/settings/read')).text)
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.categories), '要带回分类表')
  const names = body.categories.map((c) => c.name)
  assert.ok(names.includes('persona'), '自定义分类要在')
  assert.ok(names.includes('other'), '兜底分类要自动补上')
})

test('/settings/read 没配分类时给内置表', async () => {
  const { routes } = await boot()
  const body = JSON.parse((await call(routes, '/dsh-global-memory-api/settings/read')).text)
  const names = body.categories.map((c) => c.name)
  assert.deepEqual(names, ['user', 'project', 'rule', 'fact', 'meme', 'other'], '默认用内置表')
})

test('/settings/write 能改分类表和 allowNewCategories', async () => {
  const { routes, mutateCalls } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: {
      patch: {
        categories: [{ name: 'persona', label: '人设' }],
        allowNewCategories: true,
      },
    },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.editable.allowNewCategories, true)

  const ops = mutateCalls[0].ops
  const byKey = Object.fromEntries(ops.map((op) => [op.path[0], op.value]))
  assert.equal(byKey.allowNewCategories, true)
  assert.ok(Array.isArray(byKey.categories), '分类表要以数组形式写进配置')
  assert.ok(byKey.categories.some((c) => c.name === 'persona'))
  assert.ok(byKey.categories.some((c) => c.name === 'other'), '存之前要补上兜底分类')
})

test('/settings/write 传空分类表 = 回到内置表', async () => {
  const { routes, mutateCalls } = await boot()
  await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { categories: [] } },
  })
  const byKey = Object.fromEntries(mutateCalls[0].ops.map((op) => [op.path[0], op.value]))
  assert.deepEqual(byKey.categories, [], '空数组原样存,表示用内置表')
})

test('/remember 的分类也按当前分类表归一', async () => {
  const { routes } = await boot({
    settingsValue: { categories: [{ name: 'persona', label: '人设' }] },
  })
  // 表内分类
  const a = await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '人设一条', category: 'persona', sessionId: 's1', messageId: 'm1' },
  })
  assert.equal(a.status, 200)
  assert.equal(JSON.parse(a.text).category, 'persona')

  // 表外分类归兜底
  const b = await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '别的一条', category: 'project', sessionId: 's1', messageId: 'm2' },
  })
  assert.equal(JSON.parse(b.text).category, 'other')
})
// ---------- 锁定 / 解锁 / 删除 ----------

test('/update 能锁定和解锁', async () => {
  const { routes } = await boot()
  const w = JSON.parse((await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '一条记忆', category: 'user', sessionId: 's1', messageId: 'm1' },
  })).text)

  const lock = await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id: w.id, locked: true },
  })
  assert.equal(lock.status, 200)
  assert.equal(JSON.parse(lock.text).entry.locked, true)

  const unlock = await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id: w.id, locked: false },
  })
  assert.equal(unlock.status, 200)
  assert.equal(JSON.parse(unlock.text).entry.locked, false, '解锁要真的生效')
})

test('/update 没有可改字段时报 400', async () => {
  const { routes } = await boot()
  const w = JSON.parse((await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '一条记忆', category: 'user', sessionId: 's1', messageId: 'm1' },
  })).text)
  const out = await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id: w.id },
  })
  assert.equal(out.status, 400)
  assert.equal(JSON.parse(out.text).error, 'empty-patch')
})

test('/delete 没带 confirm 时拒绝', async () => {
  // 误发一个 {id} 的请求不该直接删掉记忆。
  const { routes } = await boot()
  const w = JSON.parse((await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '一条记忆', category: 'user', sessionId: 's1', messageId: 'm1' },
  })).text)

  const out = await call(routes, '/dsh-global-memory-api/delete', {
    method: 'POST',
    body: { id: w.id },
  })
  assert.equal(out.status, 400)
  assert.equal(JSON.parse(out.text).error, 'confirm-required')

  // 还在
  const list = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text)
  assert.equal(list.rows.length, 1, '没确认就不该删')
})

test('/delete 带 confirm 才真删', async () => {
  const { routes } = await boot()
  const w = JSON.parse((await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '一条记忆', category: 'user', sessionId: 's1', messageId: 'm1' },
  })).text)

  const out = await call(routes, '/dsh-global-memory-api/delete', {
    method: 'POST',
    body: { id: w.id, confirm: true },
  })
  assert.equal(out.status, 200)

  const list = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text)
  assert.equal(list.rows.length, 0)
})

test('/delete 能删归档条目', async () => {
  const { routes } = await boot()
  const w = JSON.parse((await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '先归档再删', category: 'user', sessionId: 's1', messageId: 'm1' },
  })).text)
  await call(routes, '/dsh-global-memory-api/archive', { method: 'POST', body: { id: w.id } })

  const out = await call(routes, '/dsh-global-memory-api/delete', {
    method: 'POST',
    body: { id: w.id, confirm: true },
  })
  assert.equal(out.status, 200)

  const list = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=archive')).text)
  assert.equal(list.rows.length, 0)
})

test('/delete 不存在的 id 返回 404', async () => {
  const { routes } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/delete', {
    method: 'POST',
    body: { id: 'nope', confirm: true },
  })
  assert.equal(out.status, 404)
})
// ---------- 导出 ----------

test('/export 默认导正式条目', async () => {
  const { routes } = await boot()
  await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '正式一条', category: 'user', sessionId: 's1', messageId: 'm1' },
  })
  // 再写一条进 raw
  const tools = (await import('../index.js'))
  const out = await call(routes, '/dsh-global-memory-api/export', { method: 'POST', body: {} })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.equal(body.scope, 'organized')
  const parsed = JSON.parse(body.text)
  assert.equal(parsed.entries.length, 1)
  assert.equal(parsed.entries[0].text, '正式一条')
  assert.equal(parsed.entries[0].category, 'user')
})

test('/export scope=all 带上待整理', async () => {
  const { routes } = await boot({ remember: true })
  // remember 走 organized,这里再用导入落一条 raw
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '流水一条', category: 'fact' }] },
  })
  const out = await call(routes, '/dsh-global-memory-api/export', {
    method: 'POST',
    body: { scope: 'all' },
  })
  const body = JSON.parse(out.text)
  const parsed = JSON.parse(body.text)
  assert.equal(parsed.entries.length, 1)
  assert.equal(parsed.entries[0].text, '流水一条')
})

test('/export 默认不含归档,要了就带上', async () => {
  const { routes } = await boot()
  const w = JSON.parse((await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '会被归档的', category: 'user', sessionId: 's1', messageId: 'm1' },
  })).text)
  await call(routes, '/dsh-global-memory-api/archive', { method: 'POST', body: { id: w.id } })

  const without = JSON.parse((await call(routes, '/dsh-global-memory-api/export', { method: 'POST', body: {} })).text)
  assert.equal(JSON.parse(without.text).entries.length, 0, '默认不带归档')

  const withArc = JSON.parse((await call(routes, '/dsh-global-memory-api/export', {
    method: 'POST',
    body: { includeArchive: true },
  })).text)
  assert.equal(JSON.parse(withArc.text).entries.length, 1, '要了就带上')
})

test('/export 空库返回空数组而不是报错', async () => {
  const { routes } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/export', { method: 'POST', body: {} })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.count, 0)
  assert.deepEqual(JSON.parse(body.text).entries, [])
})

test('导出的内容能原样导回来', async () => {
  // 这是导出的核心承诺:格式和导入对齐,备份过半年还读得回去。
  const { routes } = await boot()
  await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '第一条要备份的', category: 'user', sessionId: 's1', messageId: 'm1' },
  })
  await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '第二条要备份的', category: 'project', sessionId: 's1', messageId: 'm2' },
  })

  const exported = JSON.parse((await call(routes, '/dsh-global-memory-api/export', { method: 'POST', body: {} })).text)

  // 拿导出文本走一遍导入预览
  const preview = await call(routes, '/dsh-global-memory-api/import/preview', {
    method: 'POST',
    body: { text: exported.text },
  })
  assert.equal(preview.status, 200)
  const previewBody = JSON.parse(preview.text)
  assert.equal(previewBody.ok, true, '导出的文件要能被导入解析')
  assert.equal(previewBody.entries.length, 2)
  const texts = previewBody.entries.map((e) => e.text).sort()
  assert.deepEqual(texts, ['第一条要备份的', '第二条要备份的'])
})
// ---------- 手动晋升 ----------

test('/promote 把流水移进正式条目', async () => {
  const { routes } = await boot()
  // 先造一条 raw:导入落 raw
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '待晋升的一条', category: 'fact' }] },
  })
  const raw = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  assert.equal(raw.rows.length, 1)

  const out = await call(routes, '/dsh-global-memory-api/promote', {
    method: 'POST',
    body: { id: raw.rows[0].id },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.equal(body.entry.locked, true)

  const organized = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text)
  assert.equal(organized.rows.length, 1)
  const rawAfter = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  assert.equal(rawAfter.rows.length, 0, '流水里要没了')
})

test('/promote 找不到 id 时 404', async () => {
  const { routes } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/promote', {
    method: 'POST',
    body: { id: 'nope' },
  })
  assert.equal(out.status, 404)
})

test('/promote 重复时 409', async () => {
  const { routes } = await boot()
  await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '同一条内容', category: 'fact', sessionId: 's1', messageId: 'm1' },
  })
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '同一条内容', category: 'fact' }] },
  })
  const raw = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  const out = await call(routes, '/dsh-global-memory-api/promote', {
    method: 'POST',
    body: { id: raw.rows[0].id },
  })
  assert.equal(out.status, 409)
})

// ---------- 待整理条目的编辑(回归:以前一律 404) ----------

test('/update 能改待整理流水,不再报 404', async () => {
  // 回归用例。设置页「待整理」页签的卡片上有「编辑」,但 updateEntry 只查
  // organized,流水的 id 在 raw 里 → not-found → 404 → 界面「保存失败: HTTP 404」。
  const { routes } = await boot()
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '流水原文', category: 'fact' }] },
  })
  const raw = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  const id = raw.rows[0].id

  const out = await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id, text: '流水改过的文字', category: 'user' },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.equal(body.layer, 'raw')
  assert.equal(body.entry.text, '流水改过的文字')
  assert.equal(body.entry.category, 'user')

  const after = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  assert.equal(after.rows[0].text, '流水改过的文字', '改完要落进 raw')
  const organized = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=organized')).text)
  assert.equal(organized.rows.length, 0, '不能顺手在正式层造一条')
})

test('/update 改 raw 时不带 locked/noInject,回的是真实落盘状态', async () => {
  const { routes } = await boot()
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '流水一条', category: 'fact' }] },
  })
  const raw = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  const id = raw.rows[0].id

  const out = await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id, locked: true, noInject: true },
  })
  assert.equal(out.status, 200)
  const entry = JSON.parse(out.text).entry
  assert.equal(entry.locked, undefined, '待整理区没有锁')
  assert.equal(entry.noInject, undefined, '待整理区本来就不注入')
})

test('/update 失败时给出可读的 message,不只是 reason', async () => {
  // 客户端拼提示语读 message/error。只回 reason 的话界面就只剩「HTTP 404」。
  const { routes } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id: '根本没有这条', text: 'x' },
  })
  assert.equal(out.status, 404)
  const body = JSON.parse(out.text)
  assert.equal(body.error, 'not-found')
  assert.ok(body.message && body.message.length > 0, '要有给人看的话')
})

test('/update 正文不合法时是 409,不是 404', async () => {
  const { routes } = await boot()
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '流水一条', category: 'fact' }] },
  })
  const raw = JSON.parse((await call(routes, '/dsh-global-memory-api/list?scope=raw')).text)
  const out = await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id: raw.rows[0].id, text: '   ' },
  })
  assert.equal(out.status, 409)
  assert.equal(JSON.parse(out.text).error, 'empty')
})
// ---------- 导出/导入保留条目标记 ----------

/** POST /export,把返回的 text 再 JSON.parse 成 entries。 */
async function exportEntries(routes, body = {}) {
  const out = await call(routes, '/dsh-global-memory-api/export', { method: 'POST', body })
  assert.equal(out.status, 200, out.text)
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, true)
  return { payload, entries: JSON.parse(payload.text).entries }
}

/** POST /import/preview,返回整个响应体(含 entries/dropped/format)。 */
async function previewText(routes, text) {
  const out = await call(routes, '/dsh-global-memory-api/import/preview', {
    method: 'POST',
    body: { text },
  })
  assert.equal(out.status, 200, out.text)
  return JSON.parse(out.text)
}

/** POST /import/apply,返回整个响应体。 */
async function applyEntries(routes, entries) {
  const out = await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries },
  })
  return { status: out.status, body: JSON.parse(out.text) }
}

/** 读某层的全部行。 */
async function listRows(routes, scope) {
  return JSON.parse((await call(routes, `/dsh-global-memory-api/list?scope=${scope}`)).text).rows
}

test('/export 只在标记为真时写出 locked/noInject,默认条目还是 {text,category}', async () => {
  const { routes } = await boot()
  // 三种来源:普通写入(无标记)、/remember(locked:true)、再给一条补 noInject。
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '普通无标记的一条', category: 'fact' }, { text: '只锁了一条', category: 'user', locked: true }, { text: '只不注入的一条', category: 'rule', noInject: true }, { text: '两个都有的一条', category: 'project', locked: true, noInject: true }] },
  })
  await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '点记住的一条', sessionId: 's1', messageId: 'm1' },
  })

  // 默认只导正式层:无标记的那条进了待整理区,要 scope=all 才带上
  const { entries } = await exportEntries(routes, { scope: 'all' })
  const byText = new Map(entries.map((e) => [e.text, e]))
  assert.equal(entries.length, 5)
  assert.deepEqual(byText.get('普通无标记的一条'), { text: '普通无标记的一条', category: 'fact' }, '没标记的条目形状不变')
  assert.deepEqual(byText.get('只锁了一条'), { text: '只锁了一条', category: 'user', locked: true })
  assert.deepEqual(byText.get('只不注入的一条'), { text: '只不注入的一条', category: 'rule', noInject: true })
  assert.deepEqual(byText.get('两个都有的一条'), { text: '两个都有的一条', category: 'project', locked: true, noInject: true })
  assert.deepEqual(byText.get('点记住的一条'), { text: '点记住的一条', category: 'other', locked: true })
  // 字段只在 true 时出现,不写 locked:false / noInject:false
  assert.ok(!('noInject' in byText.get('只锁了一条')), '只锁的条目不该多出 noInject 键')
  assert.ok(!('locked' in byText.get('只不注入的一条')), '只不注入的条目不该多出 locked 键')
  // 反查:列表里的标记从哪来
  const organized = await listRows(routes, 'organized')
  assert.equal(organized.length, 4, '带标记的四条都回正式层,普通旧格式才进待整理')
  const raw = await listRows(routes, 'raw')
  assert.deepEqual(raw.map((r) => r.text), ['普通无标记的一条'])

  const onlyOrg = await exportEntries(routes)
  assert.equal(onlyOrg.entries.length, 4, '默认导出只有正式层四条')
  assert.ok(!onlyOrg.entries.some((e) => e.text === '普通无标记的一条'))
})

test('/export 的 locked/noInject 严格按 true 判:false 和真值字符串不算', async () => {
  const { routes, tables } = await boot()
  // 正常路径:锁了又解开,导出不该再带这个键。
  const remembered = await call(routes, '/dsh-global-memory-api/remember', {
    method: 'POST',
    body: { text: '锁了又解开', category: 'fact', sessionId: 's1', messageId: 'm1' },
  })
  const id = JSON.parse(remembered.text).id
  await call(routes, '/dsh-global-memory-api/update', { method: 'POST', body: { id, locked: false, noInject: false } })
  const { entries } = await exportEntries(routes)
  const out = entries.find((e) => e.text === '锁了又解开')
  assert.deepEqual(out, { text: '锁了又解开', category: 'fact' }, '解开的条目导出不该带 locked/noInject')

  // 旧数据/手改数据里的非 true 值:导出只认严格 true,不能把它们写出成真标记。
  const rows = [...tables.organized.entries()].map(([, v]) => v)
  for (const row of rows) {
    row.locked = row.locked === true ? 'true' : false
    row.noInject = 1
    tables.organized.put(row.id, row)
  }
  const { entries: again } = await exportEntries(routes)
  assert.deepEqual(again, [{ text: '锁了又解开', category: 'fact' }], '非 true 的标记不出现在导出里')
})

test('导出的条目原样导回:带标记的回正式层并保留标记,无标记的仍进待整理区', async () => {
  const { routes } = await boot()
  await seedOrganized(routes, [
    { text: '平时写的一条', category: 'fact' },
    { text: '只锁的', category: 'fact' },
    { text: '只禁注入的', category: 'fact' },
    { text: '既锁又禁注入的', category: 'fact' },
  ])
  // 用 /update 在正式层上打标记
  const rows = await listRows(routes, 'organized')
  const byText = new Map(rows.map((r) => [r.text, r]))
  await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id: byText.get('只锁的').id, locked: true },
  })
  await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id: byText.get('只禁注入的').id, noInject: true, locked: false },
  })
  await call(routes, '/dsh-global-memory-api/update', {
    method: 'POST',
    body: { id: byText.get('既锁又禁注入的').id, locked: true, noInject: true },
  })

  const { payload, entries } = await exportEntries(routes)
  assert.equal(payload.count, 4)
  const exported = Object.fromEntries(entries.map((e) => [e.text, e]))
  assert.deepEqual(exported['平时写的一条'], { text: '平时写的一条', category: 'fact' })
  assert.deepEqual(exported['只锁的'], { text: '只锁的', category: 'fact', locked: true })
  assert.deepEqual(exported['只禁注入的'], { text: '只禁注入的', category: 'fact', noInject: true })
  assert.deepEqual(exported['既锁又禁注入的'], { text: '既锁又禁注入的', category: 'fact', locked: true, noInject: true })

  // 导进一个全新的库
  const other = await boot()
  const preview = await previewText(other.routes, payload.text)
  assert.equal(preview.ok, true, '自家导出一眼能识别')
  assert.equal(preview.entries.length, 4)
  const pv = Object.fromEntries(preview.entries.map((e) => [e.text, e]))
  assert.equal(pv['只锁的'].locked, true)
  assert.equal(pv['只锁的'].noInject, undefined)
  assert.equal(pv['只禁注入的'].locked, undefined)
  assert.equal(pv['只禁注入的'].noInject, true)
  assert.equal(pv['既锁又禁注入的'].locked, true)
  assert.equal(pv['既锁又禁注入的'].noInject, true)
  assert.equal(pv['平时写的一条'].locked, undefined)
  assert.equal(pv['平时写的一条'].noInject, undefined)

  const applied = await applyEntries(other.routes, preview.entries)
  assert.equal(applied.status, 200)
  assert.equal(applied.body.ok, true)
  assert.equal(applied.body.written, 4)
  assert.equal(applied.body.restored, 3, '三条带标记的回正式层')
  assert.equal(applied.body.pending, 1, '无标记的一条还是待整理')
  assert.equal(applied.body.rejected, 0)
  assert.deepEqual(applied.body.reasons, {})
  assert.equal(applied.body.ids.length, 4, '每条成功落盘的 id 都要返回')
  assert.equal(applied.body.stats.organizedCount, 3)
  assert.equal(applied.body.stats.rawCount, 1)

  const organized = await listRows(other.routes, 'organized')
  const org = new Map(organized.map((r) => [r.text, r]))
  assert.equal(org.get('只锁的').locked, true)
  assert.equal(org.get('只锁的').noInject, undefined)
  assert.equal(org.get('只禁注入的').noInject, true)
  assert.equal(org.get('只禁注入的').locked, undefined, '只禁注入的条目不该顺手被锁')
  assert.equal(org.get('既锁又禁注入的').locked, true)
  assert.equal(org.get('既锁又禁注入的').noInject, true)
  assert.equal(org.get('只锁的').origin, 'import')
  assert.equal(org.get('只禁注入的').category, 'fact')
  assert.ok(!org.has('平时写的一条'), '无标记的不该出现在正式层')
  const raw = await listRows(other.routes, 'raw')
  assert.deepEqual(raw.map((r) => r.text), ['平时写的一条'])
  assert.equal(raw[0].origin, 'import')
  assert.equal(raw[0].locked, undefined)
  assert.equal(raw[0].noInject, undefined)
  // 四个返回的 id 都真实落盘了
  const allIds = new Set([...organized.map((r) => r.id), ...raw.map((r) => r.id)])
  for (const id of applied.body.ids) assert.ok(allIds.has(id), `ids 里的 ${id} 应在库里`)

  // 再导出一次,格式和标记应与第一次完全一致
  const again = await exportEntries(other.routes, { scope: 'all' })
  assert.deepEqual(
    [...again.entries].sort((a, b) => a.text.localeCompare(b.text)),
    [...entries].sort((a, b) => a.text.localeCompare(b.text)),
    '备份 → 还原 → 再备份,内容不该走样',
  )
})

test('旧格式导出(没有标记)导入照旧全部进待整理区,行为不变', async () => {
  const { routes } = await boot()
  const legacy = JSON.stringify({ entries: [{ text: '旧备份甲', category: 'fact' }, { text: '旧备份乙', category: 'user' }] })
  const preview = await previewText(routes, legacy)
  assert.equal(preview.ok, true)
  assert.equal(preview.entries.length, 2)
  assert.ok(preview.entries.every((e) => !('locked' in e) && !('noInject' in e)))

  const applied = await applyEntries(routes, preview.entries)
  assert.equal(applied.status, 200)
  assert.equal(applied.body.ok, true)
  assert.equal(applied.body.written, 2)
  assert.equal(applied.body.restored, 0, '没有标记就没有回正式层的')
  assert.equal(applied.body.pending, 2)
  assert.equal(applied.body.rejected, 0)
  assert.deepEqual((await listRows(routes, 'organized')).length, 0)
  assert.equal((await listRows(routes, 'raw')).length, 2)
})

test('/import/preview 只把严格 true 的 locked/noInject 认作标记,其余值不带进来', async () => {
  const { routes } = await boot()
  const text = JSON.stringify({
    entries: [
      { text: '两个标记都真', category: 'fact', locked: true, noInject: true },
      { text: '假标记和字符串', category: 'fact', locked: 'true', noInject: 1 },
      { text: '显式 false', category: 'fact', locked: false, noInject: false },
      { text: '只带 locked', category: 'user', locked: true },
    ],
  })
  const preview = await previewText(routes, text)
  assert.equal(preview.ok, true)
  const pv = Object.fromEntries(preview.entries.map((e) => [e.text, e]))
  const first = pv['两个标记都真']
  assert.equal(first.locked, true)
  assert.equal(first.noInject, true)
  const second = pv['假标记和字符串']
  assert.ok(second.locked === undefined && second.noInject === undefined, '非 true 的标记不能当成真标记传下去')
  const third = pv['显式 false']
  assert.ok(third.locked === undefined && third.noInject === undefined)
  const fourth = pv['只带 locked']
  assert.equal(fourth.locked, true)
  assert.equal(fourth.noInject, undefined)

  const applied = await applyEntries(routes, preview.entries)
  assert.equal(applied.status, 200)
  assert.equal(applied.body.written, 4)
  assert.equal(applied.body.restored, 2, '只有严格 true 的两条回正式层')
  assert.equal(applied.body.pending, 2)
  const organized = await listRows(routes, 'organized')
  const org = new Map(organized.map((r) => [r.text, r]))
  assert.equal(org.get('两个标记都真').locked, true)
  assert.equal(org.get('两个标记都真').noInject, true)
  assert.equal(org.get('只带 locked').locked, true)
  assert.equal(org.get('只带 locked').noInject, undefined)
  const raw = await listRows(routes, 'raw')
  assert.deepEqual(raw.map((r) => r.text).sort(), ['假标记和字符串', '显式 false'].sort())
  for (const r of raw) assert.ok(r.locked === undefined && r.noInject === undefined, '待整理区不认标记')
})

test('/import/apply 一批里好坏混着:坏条目单条计入 rejected,好条目照常落盘且计数分得清', async () => {
  const { routes } = await boot()
  // 先放一条已存在的正式条目,再导一份和它重复的带标记条目
  await seedOrganized(routes, [{ text: '已经有的正式条目', category: 'fact' }])

  const res = await applyEntries(routes, [
    { text: '已锁定要还原的', category: 'fact', locked: true },
    { text: '已经有的正式条目', category: 'fact', locked: true }, // duplicate → organized 拒绝
    { text: '已经有的正式条目', category: 'fact' }, // 无标记 → raw,不查正式层的重 → 可以进
    { text: '带密钥 sk-abcdefghijklmnopqrstuvwxyz012345', category: 'fact', locked: true }, // secret
    { text: 'x'.repeat(2001), category: 'fact', noInject: true }, // too-long
    { text: '   ', category: 'fact', locked: true }, // empty
    { text: '普通的新条目', category: 'user' }, // raw ok
  ])
  assert.equal(res.status, 200)
  const body = res.body
  assert.equal(body.ok, true, '有一条成功就 ok')
  assert.equal(body.written, 3, '1 条正式 + 2 条流水')
  assert.equal(body.restored, 1)
  assert.equal(body.pending, 2)
  assert.equal(body.rejected, 4)
  assert.equal(body.reasons.duplicate, 1)
  assert.equal(body.reasons.secret, 1)
  assert.equal(body.reasons['too-long'], 1)
  assert.equal(body.reasons.empty, 1)
  assert.equal(body.ids.length, 3)
  assert.equal(body.stats.organizedCount, 2, '原有 1 + 还原 1')
  assert.equal(body.stats.rawCount, 2)

  const organized = await listRows(routes, 'organized')
  const org = new Map(organized.map((r) => [r.text, r]))
  assert.equal(org.get('已锁定要还原的').locked, true)
  assert.equal(org.get('已锁定要还原的').origin, 'import')
  assert.equal(org.get('已经有的正式条目').locked, undefined, '重复的那条带标记也不该覆盖原件')
  const raw = await listRows(routes, 'raw')
  assert.deepEqual(raw.map((r) => r.text).sort(), ['已经有的正式条目', '普通的新条目'].sort())
  assert.equal(raw[0].origin, 'import')
})

test('/import/apply 全被拒时 ok:false 且什么都不写', async () => {
  const { routes } = await boot()
  const res = await applyEntries(routes, [
    { text: 'key: sk-abcdefghijklmnopqrstuvwxyz012345', category: 'fact', locked: true },
    { text: '   ', category: 'fact' },
  ])
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.written, 0)
  assert.equal(res.body.restored, 0)
  assert.equal(res.body.pending, 0)
  assert.equal(res.body.rejected, 2)
  assert.equal(res.body.reasons.secret, 1)
  assert.equal(res.body.reasons.empty, 1)
  assert.deepEqual(res.body.ids, [])
  assert.equal((await listRows(routes, 'organized')).length, 0)
  assert.equal((await listRows(routes, 'raw')).length, 0)
})

test('scope=all 与 includeArchive 导出时也保留条目标记', async () => {
  const { routes } = await boot()
  // organized: 一条带 locked+noInject;raw: 一条流水;archive: 一条带标记的归档
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: {
      entries: [
        { text: '正式带标记的', category: 'user', locked: true, noInject: true },
        { text: '归档带标记的', category: 'rule', locked: true },
      ],
    },
  })
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '一条流水', category: 'fact', locked: true, noInject: true }, { text: '一条普通流水', category: 'fact' }] },
  })
  const org = await listRows(routes, 'organized')
  assert.equal(org.length, 3, '带标记的正式条目 + 带标记却写成流水的,都回正式层')
  const stray = org.find((r) => r.text === '一条流水')
  assert.equal(stray.locked, true, '带标记的条目进正式层并保留标记')
  assert.equal(stray.noInject, true)
  const archivedId = org.find((r) => r.text === '归档带标记的').id
  await call(routes, '/dsh-global-memory-api/archive', { method: 'POST', body: { id: archivedId } })
  assert.equal((await listRows(routes, 'archive')).length, 1)
  const rawRows = await listRows(routes, 'raw')
  assert.deepEqual(rawRows.map((r) => r.text), ['一条普通流水'])

  // 默认 organized:不带流水、不带归档
  const base = await exportEntries(routes, { scope: 'raw' })
  assert.deepEqual(base.entries, [{ text: '一条普通流水', category: 'fact' }], '普通流水导出不带任何标记')

  // scope=all:普通流水没有标记;带标记的条目落在正式层,原样带着标记
  const all = await exportEntries(routes, { scope: 'all' })
  const allMap = new Map(all.entries.map((e) => [e.text, e]))
  assert.equal(allMap.get('正式带标记的').locked, true)
  assert.equal(allMap.get('正式带标记的').noInject, true)
  assert.deepEqual(allMap.get('一条流水'), { text: '一条流水', category: 'fact', locked: true, noInject: true }, '带标记的条目导出要保住标记')
  assert.deepEqual(allMap.get('一条普通流水'), { text: '一条普通流水', category: 'fact' }, '普通流水不带标记')
  assert.ok(!allMap.has('归档带标记的'), '没要归档就不带')

  // includeArchive:归档里的正式条目带着自己的标记出来
  const arc = await exportEntries(routes, { includeArchive: true })
  const arcMap = new Map(arc.entries.map((e) => [e.text, e]))
  assert.deepEqual(arcMap.get('归档带标记的'), { text: '归档带标记的', category: 'rule', locked: true })

  // 全部都要
  const everything = await exportEntries(routes, { scope: 'all', includeArchive: true })
  assert.equal(everything.entries.length, 4)
  assert.equal(everything.payload.includeArchive, true)
  assert.equal(everything.payload.scope, 'all')
  const ev = new Map(everything.entries.map((e) => [e.text, e]))
  assert.equal(ev.get('归档带标记的').locked, true)
  assert.equal(ev.get('正式带标记的').noInject, true)
  assert.equal(ev.get('一条普通流水').locked, undefined)
  assert.equal(ev.get('一条流水').locked, true)
})

test('同一正文在多层出现时导出只留先出现的:带标记的正式条目优先,不被流水副本盖掉', async () => {
  const { routes } = await boot()
  // 先放一条无标记的同正文流水,再放一条带标记的正式条目(反过来也行,顺序按层)
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '同名正文', category: 'fact' }] },
  })
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '同名正文', category: 'fact', locked: true, noInject: true }] },
  })
  assert.equal((await listRows(routes, 'raw')).length, 1)
  assert.equal((await listRows(routes, 'organized')).length, 1)

  const out = await exportEntries(routes, { scope: 'all' })
  assert.equal(out.entries.length, 1, '同正文去重')
  assert.deepEqual(out.entries[0], { text: '同名正文', category: 'fact', locked: true, noInject: true }, '留下的应是带标记的那份')
})

test('同一正文在 raw 和 archive 重复时 scope=all+includeArchive 保留先出现的 raw 那份(不带标记)', async () => {
  const { routes } = await boot()
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '待整理同名', category: 'fact' }, { text: '会被归档的同名', category: 'fact' }] },
  })
  // 归档一份正文相同的(用正式条目写进归档)
  await call(routes, '/dsh-global-memory-api/import/apply', {
    method: 'POST',
    body: { entries: [{ text: '待整理同名', category: 'fact', locked: true }] },
  })
  const org = await listRows(routes, 'organized')
  await call(routes, '/dsh-global-memory-api/archive', { method: 'POST', body: { id: org[0].id } })

  const out = await exportEntries(routes, { scope: 'all', includeArchive: true })
  const hits = out.entries.filter((e) => e.text === '待整理同名')
  assert.equal(hits.length, 1, '只要一条')
  // 顺序是 正式→待整理→归档;此时正式层已空,raw 先出现,归档(带锁定标记)在后被跳过
  assert.deepEqual(hits[0], { text: '待整理同名', category: 'fact' }, '先出现的是 raw 那份')
})

test('自定义分类表下带标记条目往返:分类名原样保留,表外名归 current 兜底', async () => {
  const { routes } = await boot({
    settingsValue: { categories: [{ name: 'food', label: '吃的' }, { name: 'other', label: '其它' }] },
  })
  const applied = await applyEntries(routes, [
    { text: '主人爱吃大白饭', category: 'food', locked: true },
    { text: '表外分类的一条', category: 'work', locked: true, noInject: true },
    { text: '普通流水', category: 'food' },
  ])
  assert.equal(applied.status, 200)
  assert.equal(applied.body.restored, 2)
  assert.equal(applied.body.pending, 1)

  const organized = await listRows(routes, 'organized')
  const org = new Map(organized.map((r) => [r.text, r]))
  assert.equal(org.get('主人爱吃大白饭').category, 'food', '自定义分类原样保留')
  assert.equal(org.get('主人爱吃大白饭').locked, true)
  assert.equal(org.get('表外分类的一条').category, 'other', '不允许新分类时表外归兜底')
  assert.equal(org.get('表外分类的一条').noInject, true)
  const raw = await listRows(routes, 'raw')
  assert.equal(raw[0].category, 'food', '流水的自定义分类也保留')

  const { entries } = await exportEntries(routes, { scope: 'all' })
  const byText = new Map(entries.map((e) => [e.text, e]))
  assert.deepEqual(byText.get('主人爱吃大白饭'), { text: '主人爱吃大白饭', category: 'food', locked: true })
  assert.deepEqual(byText.get('表外分类的一条'), { text: '表外分类的一条', category: 'other', locked: true, noInject: true })
  assert.deepEqual(byText.get('普通流水'), { text: '普通流水', category: 'food' })
})

test('allowNewCategories 开着时,带标记条目导入保留表外合法分类,预览也认它', async () => {
  const { routes } = await boot({
    settingsValue: {
      categories: [{ name: 'other', label: '其它' }],
      allowNewCategories: true,
    },
  })
  const preview = await previewText(
    routes,
    JSON.stringify({
      entries: [
        { text: '爱喝豆浆', category: 'drink', locked: true, noInject: true },
        { text: '饮料记录', category: 'Drink' },
      ],
    }),
  )
  assert.equal(preview.ok, true)
  const pv = Object.fromEntries(preview.entries.map((e) => [e.text, e]))
  assert.equal(pv['爱喝豆浆'].category, 'drink', '开着开关时预览就保留表外合法分类')
  assert.equal(pv['爱喝豆浆'].locked, true)
  assert.equal(pv['饮料记录'].category, 'drink', '分类名会规整为小写')

  const applied = await applyEntries(routes, preview.entries)
  assert.equal(applied.body.restored, 1)
  assert.equal(applied.body.pending, 1)
  const organized = await listRows(routes, 'organized')
  assert.equal(organized[0].category, 'drink')
  assert.equal(organized[0].locked, true)
  assert.equal(organized[0].noInject, true)
  const raw = await listRows(routes, 'raw')
  assert.equal(raw[0].category, 'drink')

  const { entries } = await exportEntries(routes, { scope: 'all' })
  assert.deepEqual(
    entries.sort((a, b) => a.text.localeCompare(b.text)),
    [
      { text: '爱喝豆浆', category: 'drink', locked: true, noInject: true },
      { text: '饮料记录', category: 'drink' },
    ].sort((a, b) => a.text.localeCompare(b.text)),
  )
})

// ---------- AI 整理:用户补充要求(0.4.1) ----------

test('/organize/draft 把用户补充要求带给模型,并在 meta 里回显', async () => {
  const draftJson = '[{"category":"user","text":"主人喜欢大白饭"}]'
  const { routes, tools, llmCalls } = await boot({
    llm: fakeModel(draftJson),
    selection: { provider: 'p', model: 'm' },
  })
  await seedRaw(tools, ['主人说他爱吃大白饭'])

  const out = await call(routes, '/dsh-global-memory-api/organize/draft', {
    method: 'POST',
    body: { instruction: '  精简记忆，合并相关度高的条目  ' },
  })
  assert.equal(out.status, 200)
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, true)

  const sent = llmCalls[0].messages[0].content[0].text
  assert.match(sent, /【用户补充要求】\n精简记忆，合并相关度高的条目/, '要求要进模型输入')
  assert.ok(llmCalls[0].system.includes('补充要求'), '系统提示也要告诉模型有补充要求这回事')
  assert.equal(payload.meta.instruction, '精简记忆，合并相关度高的条目', 'meta 要回显这次用的要求(trim 过)')
})

test('/organize/draft 不传要求时照旧,meta.instruction 是空串', async () => {
  const { routes, tools, llmCalls } = await boot({
    llm: fakeModel('[{"category":"user","text":"主人喜欢大白饭"}]'),
    selection: { provider: 'p', model: 'm' },
  })
  await seedRaw(tools, ['主人说他爱吃大白饭'])
  const out = await call(routes, '/dsh-global-memory-api/organize/draft', { method: 'POST', body: {} })
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, true)
  assert.ok(!llmCalls[0].messages[0].content[0].text.includes('【用户补充要求】'), '没要求就不该多这一段')
  assert.equal(payload.meta.instruction, '')
})

test('/organize/draft 的补充要求超长会截断,不会无限撑大提示词', async () => {
  const { routes, tools, llmCalls } = await boot({
    llm: fakeModel('[{"category":"user","text":"主人喜欢大白饭"}]'),
    selection: { provider: 'p', model: 'm' },
  })
  await seedRaw(tools, ['主人说他爱吃大白饭'])
  const out = await call(routes, '/dsh-global-memory-api/organize/draft', {
    method: 'POST',
    body: { instruction: '精'.repeat(5000) },
  })
  const payload = JSON.parse(out.text)
  assert.equal(payload.ok, true)
  const sent = llmCalls[0].messages[0].content[0].text
  const m = /【用户补充要求】\n(精+)/.exec(sent)
  assert.ok(m, '要有补充要求段')
  assert.equal(m[1].length, 2000, '截到 2000 字')
  assert.equal(payload.meta.instruction.length, 2000, '回显的也是截断后的')
})

// ---------- Embedding 语义检索(0.4.2) ----------

/** 假的全局 fetch:模拟 OpenAI 兼容的 /embeddings 响应 */
function withFakeEmbeddingFetch(handler, fn) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : {}
    calls.push({ url, headers: (init && init.headers) || {}, body })
    return handler(url, body, calls.length)
  }
  return Promise.resolve()
    .then(() => fn(calls))
    .finally(() => {
      globalThis.fetch = original
    })
}

function embeddingResponse(inputs, vector = [1, 0, 0]) {
  const list = Array.isArray(inputs) ? inputs : [inputs]
  return {
    ok: true,
    status: 200,
    async json() {
      return { data: list.map((_, index) => ({ index, embedding: vector })) }
    },
    async text() {
      return ''
    },
  }
}

test('/settings/read 回显 embedding 配置但不回传 API Key;Key 状态来自凭据库', async () => {
  const { routes } = await boot({
    settingsValue: {
      embeddingEnabled: true,
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
      embeddingApiKeyRef: 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY',
    },
    credentialStore: { DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY: 'sk-super-secret' },
  })
  const out = await call(routes, '/dsh-global-memory-api/settings/read')
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.equal(body.editable.embeddingEnabled, true)
  assert.equal(body.editable.embeddingBaseUrl, 'https://api.example.com/v1')
  assert.equal(body.editable.embeddingModel, 'embed-v1')
  assert.equal(body.editable.embeddingApiKeyRef, 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY')
  assert.equal(body.editable.embeddingApiKey, undefined, 'editable 里不能带 key 字段')
  assert.equal(body.editable.embeddingMinScore, 0.45)
  assert.equal(body.editable.embeddingDedupeMinScore, 0.92)
  assert.equal(body.embeddingReady, true)
  assert.equal(body.embeddingKey.configured, true)
  assert.equal(body.embeddingKey.source, 'file')
  assert.equal(body.embeddingKey.ref, 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY')
  assert.ok(!out.text.includes('sk-super-secret'), '响应正文不能出现 API Key')
})

test('/settings/read 在凭据库没有时识别同名环境变量兜底', async () => {
  const old = process.env.DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY
  process.env.DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY = 'env-secret-key'
  try {
    const { routes } = await boot({
      settingsValue: {
        embeddingEnabled: true,
        embeddingBaseUrl: 'https://api.example.com/v1',
        embeddingModel: 'embed-v1',
      },
    })
    const out = await call(routes, '/dsh-global-memory-api/settings/read')
    const body = JSON.parse(out.text)
    assert.equal(body.embeddingKey.configured, true)
    assert.equal(body.embeddingKey.source, 'env')
    assert.equal(body.embeddingKey.envVar, 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY')
    assert.ok(!out.text.includes('env-secret-key'), '环境变量里的 key 也不能回传')
  } finally {
    if (old === undefined) delete process.env.DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY
    else process.env.DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY = old
  }
})

test('/settings/read 未配置 key 时也报状态;未开启时 embeddingReady 为 false', async () => {
  const { routes } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/settings/read')
  const body = JSON.parse(out.text)
  assert.equal(body.embeddingKey.configured, false)
  assert.equal(body.embeddingKey.source, '')
  assert.equal(body.embeddingReady, false)
  assert.match(body.embeddingReason, /未开启/)
})

test('/settings/write 能保存 embedding 非敏感配置,但绝不接收明文 Key', async () => {
  const { routes, settingsOf, credentialsOf } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: {
      patch: {
        embeddingEnabled: true,
        embeddingBaseUrl: '  https://api.example.com/v1  ',
        embeddingModel: ' embed-v1 ',
        embeddingMinScore: 2,
        embeddingDedupeMinScore: -3,
        // 旧客户端可能还在发这个字段:必须被忽略,不能落进配置或凭据库
        embeddingApiKey: ' sk-new-key ',
      },
    },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.ok(!out.text.includes('sk-new-key'), '写完的响应同样不能回显 key')
  assert.equal(body.editable.embeddingBaseUrl, 'https://api.example.com/v1')
  assert.equal(body.editable.embeddingModel, 'embed-v1')
  assert.equal(body.editable.embeddingMinScore, 1, '越界阈值夹回 1')
  assert.equal(body.editable.embeddingDedupeMinScore, 0, '越界阈值夹回 0')
  assert.equal(body.embeddingReady, true)
  assert.equal(settingsOf().embeddingApiKey, undefined, '明文 key 不能写进配置')
  assert.equal(JSON.stringify(settingsOf()).includes('sk-new-key'), false)
  assert.deepEqual(credentialsOf(), {}, 'settings/write 不该碰凭据库')
})

test('/settings/write 只含明文 embeddingApiKey 时直接拒绝(nothing-to-write)', async () => {
  const { routes, settingsOf } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { embeddingApiKey: 'sk-should-not-write' } },
  })
  assert.equal(out.status, 400)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, false)
  assert.equal(body.error, 'nothing-to-write')
  assert.equal(JSON.stringify(settingsOf()).includes('sk-should-not-write'), false)
})

test('/embedding/test 未配置时给出可读原因,不抛 500', async () => {
  const { routes } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/embedding/test', { method: 'POST', body: {} })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, false)
  assert.equal(body.error, 'disabled')
  assert.match(body.message, /未开启/)
})

test('/embedding/test 实际调用 OpenAI 兼容接口并返回维度与延迟', async () => {
  await withFakeEmbeddingFetch(
    (url, body) => embeddingResponse(body.input, [0.5, 0.5, 0.5]),
    async (calls) => {
      const { routes } = await boot({
        settingsValue: {
          embeddingEnabled: true,
          embeddingBaseUrl: 'https://api.example.com/v1',
          embeddingModel: 'embed-v1',
        },
        credentialStore: { DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY: 'sk-test' },
      })
      const out = await call(routes, '/dsh-global-memory-api/embedding/test', { method: 'POST', body: {} })
      const body = JSON.parse(out.text)
      assert.equal(body.ok, true)
      assert.equal(body.model, 'embed-v1')
      assert.equal(body.dim, 3)
      assert.equal(body.apiKeySource, 'file')
      assert.equal(typeof body.latencyMs, 'number')
      assert.equal(body.embeddingKey.configured, true, '测试路由也顺手带回最新状态')
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, 'https://api.example.com/v1/embeddings')
      assert.equal(calls[0].headers.authorization, 'Bearer sk-test')
      assert.deepEqual(calls[0].body.input, ['连接测试'])
    },
  )
})

test('/embedding/test 服务报错时把原因带回来', async () => {
  await withFakeEmbeddingFetch(
    () => ({
      ok: false,
      status: 401,
      async json() {
        return { error: { message: 'invalid api key' } }
      },
      async text() {
        return JSON.stringify({ error: { message: 'invalid api key' } })
      },
    }),
    async () => {
      const { routes } = await boot({
        settingsValue: {
          embeddingEnabled: true,
          embeddingBaseUrl: 'https://api.example.com/v1',
          embeddingModel: 'embed-v1',
        },
        credentialStore: { DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY: 'sk-bad' },
      })
      const out = await call(routes, '/dsh-global-memory-api/embedding/test', { method: 'POST', body: {} })
      const body = JSON.parse(out.text)
      assert.equal(body.ok, false)
      assert.match(body.message, /HTTP 401: invalid api key/)
      assert.equal(body.embeddingLastError !== null, true, '失败要能在状态里看到最近错误')
    },
  )
})

test('memory_search 工具:embedding 开启后兜底层走向量', async () => {
  await withFakeEmbeddingFetch(
    (url, body) => {
      const list = Array.isArray(body.input) ? body.input : [body.input]
      const data = list.map((text, index) => ({
        index,
        embedding: text.includes('猫') || text.includes('喵') ? [1, 0] : [0, 1],
      }))
      return {
        ok: true,
        status: 200,
        async json() {
          return { data }
        },
        async text() {
          return ''
        },
      }
    },
    async (calls) => {
      const { routes, tools } = await boot({
        settingsValue: {
          embeddingEnabled: true,
          embeddingBaseUrl: 'https://api.example.com/v1',
          embeddingModel: 'embed-v1',
          embeddingApiKey: '',
          embeddingMinScore: 0.4,
        },
      })
      await seedOrganized(routes, [{ text: '小蓝是家里那只布偶猫', category: 'fact' }])
      const search = tools.get('memory_search')
      // 冷缓存:第一次调用先走词法兜底并在后台补算向量,等补算落完再查
      const warm = await search.execute({ text: '完全无关的预热问题' })
      assert.equal(warm.ok, true)
      await new Promise((r) => setTimeout(r, 30))
      const out = await search.execute({ text: '喵星人名字' })
      assert.equal(out.ok, true)
      assert.equal(out.total, 1)
      assert.equal(out.rows[0].text, '小蓝是家里那只布偶猫')
      assert.ok(calls.length >= 1, '应当真的调用了 embedding 接口')
    },
  )
})

test('/settings/read 带出 embedding 超时/批量默认值,最近错误为空且不在冷却', async () => {
  const { routes } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/settings/read')
  const body = JSON.parse(out.text)
  assert.equal(body.editable.embeddingTimeoutMs, 10000)
  assert.equal(body.editable.embeddingBatchSize, 16)
  assert.equal(body.editable.embeddingApiKeyRef, 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY')
  assert.equal(body.embeddingLastError, null)
  assert.equal(body.embeddingCoolingDown, false)
  assert.equal(body.editable.embeddingApiKey, undefined)
})

test('/settings/write 能保存并夹取 embedding 超时与批量', async () => {
  const { routes, settingsOf } = await boot()
  const res = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { embeddingTimeoutMs: 5, embeddingBatchSize: 999 } },
  })
  const body = JSON.parse(res.text)
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.editable.embeddingTimeoutMs, 1000, '超时下限 1000ms')
  assert.equal(body.editable.embeddingBatchSize, 64, '批量上限 64')
  assert.equal(settingsOf().embeddingTimeoutMs, 1000)
  assert.equal(settingsOf().embeddingBatchSize, 64)

  const res2 = await call(routes, '/dsh-global-memory-api/settings/write', {
    method: 'POST',
    body: { patch: { embeddingTimeoutMs: 5000, embeddingBatchSize: 8 }, revision: body.revision },
  })
  const body2 = JSON.parse(res2.text)
  assert.equal(body2.ok, true)
  assert.equal(body2.editable.embeddingTimeoutMs, 5000)
  assert.equal(body2.editable.embeddingBatchSize, 8)
})

test('/embedding/key 保存 Key 只写进凭据库,不写配置也不回显', async () => {
  const { routes, settingsOf, credentialsOf, credentialCalls } = await boot()
  const out = await call(routes, '/dsh-global-memory-api/embedding/key', {
    method: 'POST',
    body: { action: 'set', value: ' sk-new-key ' },
  })
  assert.equal(out.status, 200)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.ok(!out.text.includes('sk-new-key'), '响应不能回显 key')
  assert.equal(credentialsOf().DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY, 'sk-new-key', 'key 进了凭据库')
  assert.equal(credentialCalls.at(-1).action, 'set')
  assert.equal(JSON.stringify(settingsOf()).includes('sk-new-key'), false, 'key 绝不能进配置')
  assert.equal(settingsOf().embeddingApiKey, undefined)
  assert.equal(body.embeddingKey.configured, true)
  assert.equal(body.embeddingKey.source, 'file')
})

test('/embedding/key clear 清除凭据库里的 Key,回落到环境变量', async () => {
  const old = process.env.DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY
  process.env.DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY = 'env-key'
  try {
    const { routes, credentialsOf } = await boot({
      credentialStore: { DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY: 'sk-in-store' },
    })
    const out = await call(routes, '/dsh-global-memory-api/embedding/key', {
      method: 'POST',
      body: { action: 'clear' },
    })
    const body = JSON.parse(out.text)
    assert.equal(out.status, 200)
    assert.equal(body.ok, true)
    assert.deepEqual(credentialsOf(), {}, '凭据库里的 key 被清掉')
    assert.equal(body.embeddingKey.source, 'env')
    assert.equal(body.embeddingKey.configured, true)
    assert.ok(!out.text.includes('env-key'))
    assert.ok(!out.text.includes('sk-in-store'))
  } finally {
    if (old === undefined) delete process.env.DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY
    else process.env.DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY = old
  }
})

test('/embedding/key 没有凭据服务时返回 503 并提示改用环境变量', async () => {
  const { routes, settingsOf } = await boot({ noCredentials: true })
  const out = await call(routes, '/dsh-global-memory-api/embedding/key', {
    method: 'POST',
    body: { action: 'set', value: 'sk-new-key' },
  })
  assert.equal(out.status, 503)
  const body = JSON.parse(out.text)
  assert.equal(body.ok, false)
  assert.equal(body.error, 'credentials-unavailable')
  assert.match(body.message, /DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY/)
  assert.equal(JSON.stringify(settingsOf()).includes('sk-new-key'), false)
})

test('/embedding/key 参数不合法时返回 400', async () => {
  const { routes } = await boot()
  const bad = await call(routes, '/dsh-global-memory-api/embedding/key', { method: 'POST', body: { action: 'nope' } })
  assert.equal(bad.status, 400)
  const empty = await call(routes, '/dsh-global-memory-api/embedding/key', {
    method: 'POST',
    body: { action: 'set', value: '   ' },
  })
  assert.equal(empty.status, 400)
})

test('旧版配置里的明文 embeddingApiKey 自动迁移到凭据库并清空配置', async () => {
  const { routes, settingsOf, credentialsOf } = await boot({
    settingsValue: {
      embeddingEnabled: true,
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
      embeddingApiKey: 'sk-legacy-plain',
    },
  })
  const out = await call(routes, '/dsh-global-memory-api/settings/read')
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.ok(!out.text.includes('sk-legacy-plain'), '响应不能出现旧明文 Key')
  assert.equal(credentialsOf().DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY, 'sk-legacy-plain', '旧 Key 搬进凭据库')
  assert.equal(settingsOf().embeddingApiKey, '', '配置里的明文已清空')
  assert.equal(body.embeddingKey.configured, true)
  assert.equal(body.embeddingKey.source, 'file')
})

test('宿主 describe() 剥掉 secret 字段时,迁移仍能读到旧 Key 并搬进凭据库', async () => {
  const { routes, settingsOf, credentialsOf } = await boot({
    settingsValue: {
      embeddingEnabled: true,
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
      embeddingApiKey: 'sk-legacy-redacted',
    },
    redactSecretsOnDescribe: true,
  })
  const out = await call(routes, '/dsh-global-memory-api/settings/read')
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.ok(!out.text.includes('sk-legacy-redacted'))
  assert.equal(credentialsOf().DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY, 'sk-legacy-redacted')
  assert.equal(settingsOf().embeddingApiKey, '')
  assert.equal(body.embeddingKey.source, 'file')
})

test('没有凭据服务时旧版明文 Key 不会被使用,也不回显', async () => {
  const { routes, settingsOf } = await boot({
    noCredentials: true,
    settingsValue: {
      embeddingEnabled: true,
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
      embeddingApiKey: 'sk-legacy-orphan',
    },
  })
  const out = await call(routes, '/dsh-global-memory-api/settings/read')
  const body = JSON.parse(out.text)
  assert.equal(body.ok, true)
  assert.ok(!out.text.includes('sk-legacy-orphan'))
  assert.equal(body.embeddingKey.configured, false, '旧明文 Key 不再生效')
  assert.equal(settingsOf().embeddingApiKey, 'sk-legacy-orphan', '没法迁移时不擅自动配置')
})
