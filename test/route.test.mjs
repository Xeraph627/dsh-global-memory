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
async function boot({ allowLanAccess = false, surfaceEvents = [], remember } = {}) {
  const routes = new Map()
  const tools = new Map()
  const tables = {}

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
    get(key) {
      if (key === 'webServer') {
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
  return { routes, tools }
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
  const { routes } = await boot({ surfaceEvents })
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
  const { routes } = await boot({ surfaceEvents: [] })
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
