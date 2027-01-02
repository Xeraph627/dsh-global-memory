/**
 * 第三方 embedding 接入的测试:纯函数、请求层、向量缓存、召回/检索/去重,
 * 以及和 MemoryStore 的联动(全部用假 fetch,不联网)。
 *
 * 跑法:`node --test test/embedding.test.mjs`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeDomain, makeTable } from './helpers.mjs'
import { MemoryStore } from '../src/store.js'
import {
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_ENV_KEY,
  EMBEDDING_DEFAULT_MIN_SCORE,
  EMBEDDING_DEFAULT_DEDUPE_SCORE,
  EMBEDDING_RECALL_TIMEOUT_MS,
  EMBEDDING_TIMEOUT_MS,
  EmbeddingIndex,
  cosineSimilarity,
  findVectorDuplicate,
  normalizeEmbeddingEndpoint,
  rankByVector,
  requestEmbeddings,
  resolveEmbeddingConfig,
  vectorCacheKey,
} from '../src/embedding.js'

/** 造一个 Response 形状的假对象 */
function jsonRes(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : body
    },
    async text() {
      return text
    },
  }
}

/**
 * 按输入文本映射出向量的假 embedding 服务。
 * @param {Record<string, number[]>} map 文本 → 向量
 * @param {{ reverse?: boolean }} [options] reverse = 故意把 data 顺序打乱
 */
function fakeFetch(map, options = {}) {
  const calls = []
  const impl = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, headers: init.headers, body })
    const vectors = (Array.isArray(body.input) ? body.input : [body.input]).map((text) => {
      const hit = map[text]
      if (!hit) throw new Error(`测试没有为文本准备向量: ${text}`)
      return hit
    })
    const data = vectors.map((embedding, index) => ({ index, embedding }))
    if (options.reverse) data.reverse()
    return jsonRes(200, { data })
  }
  impl.calls = calls
  return impl
}

/** 构造一个启用 embedding 的 EmbeddingIndex(配置可覆盖) */
function makeIndex(overrides = {}) {
  const cfg = {
    enabled: true,
    baseUrl: 'https://api.example.com/v1',
    model: 'embed-v1',
    apiKey: '',
    minScore: 0.45,
    dedupeMinScore: 0.92,
    ...overrides.cfg,
  }
  const table = overrides.table || makeTable()
  const fetchImpl = overrides.fetchImpl || fakeFetch({ '连接测试': [1, 0] })
  const index = new EmbeddingIndex({
    getConfig: () => cfg,
    getTable: () => table,
    fetchImpl,
    env: overrides.env || {},
    now: overrides.now || (() => 1_700_000_000_000),
    timeoutMs: overrides.timeoutMs,
    batchSize: overrides.batchSize,
    cooldownMs: overrides.cooldownMs,
  })
  return { index, cfg, table, fetchImpl }
}

// ---------- 纯函数 ----------

test('normalizeEmbeddingEndpoint 自动补 /embeddings 并去尾斜杠', () => {
  assert.equal(normalizeEmbeddingEndpoint('https://api.openai.com/v1'), 'https://api.openai.com/v1/embeddings')
  assert.equal(normalizeEmbeddingEndpoint(' https://api.openai.com/v1/ '), 'https://api.openai.com/v1/embeddings')
  assert.equal(normalizeEmbeddingEndpoint('https://api.openai.com/v1/embeddings'), 'https://api.openai.com/v1/embeddings')
  assert.equal(normalizeEmbeddingEndpoint('https://api.openai.com/v1/embeddings/'), 'https://api.openai.com/v1/embeddings')
  assert.equal(normalizeEmbeddingEndpoint(''), '')
  assert.equal(normalizeEmbeddingEndpoint(null), '')
})

test('resolveEmbeddingConfig:各原因码', () => {
  assert.equal(resolveEmbeddingConfig({ enabled: false }, {}).reason, 'disabled')
  assert.equal(resolveEmbeddingConfig({ enabled: true, model: 'm' }, {}).reason, 'missing-base-url')
  assert.equal(resolveEmbeddingConfig({ enabled: true, baseUrl: 'not a url', model: 'm' }, {}).reason, 'invalid-base-url')
  assert.equal(resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1' }, {}).reason, 'missing-model')
  const ok = resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm' }, {})
  assert.equal(ok.ready, true)
  assert.equal(ok.reason, '')
  assert.equal(ok.endpoint, 'https://x/v1/embeddings')
})

test('resolveEmbeddingConfig:key 配置优先,留空读环境变量,都没有也能用', () => {
  const fromConfig = resolveEmbeddingConfig(
    { enabled: true, baseUrl: 'https://x/v1', model: 'm', apiKey: 'k1' },
    { [EMBEDDING_ENV_KEY]: 'k2' },
  )
  assert.equal(fromConfig.apiKey, 'k1')
  assert.equal(fromConfig.apiKeySource, 'config')

  const fromEnv = resolveEmbeddingConfig(
    { enabled: true, baseUrl: 'https://x/v1', model: 'm', apiKey: '  ' },
    { [EMBEDDING_ENV_KEY]: 'k2' },
  )
  assert.equal(fromEnv.apiKey, 'k2')
  assert.equal(fromEnv.apiKeySource, 'env')

  const noKey = resolveEmbeddingConfig({ enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'm' }, {})
  assert.equal(noKey.apiKey, '')
  assert.equal(noKey.apiKeySource, '')
  assert.equal(noKey.ready, true, '本地无鉴权服务不需要 key 也能用')
})

test('resolveEmbeddingConfig:阈值默认与夹取', () => {
  const d = resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm' }, {})
  assert.equal(d.minScore, EMBEDDING_DEFAULT_MIN_SCORE)
  assert.equal(d.dedupeMinScore, EMBEDDING_DEFAULT_DEDUPE_SCORE)
  assert.equal(resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm', minScore: 2 }, {}).minScore, 1)
  assert.equal(resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm', dedupeMinScore: -1 }, {}).dedupeMinScore, 0)
})

test('resolveEmbeddingConfig:超时与批量默认值及夹取', () => {
  const d = resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm' }, {})
  assert.equal(d.timeoutMs, EMBEDDING_TIMEOUT_MS)
  assert.equal(d.batchSize, EMBEDDING_BATCH_SIZE)
  assert.equal(
    resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm', timeoutMs: 1 }, {}).timeoutMs,
    1000,
  )
  assert.equal(
    resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm', timeoutMs: 999999 }, {}).timeoutMs,
    60000,
  )
  assert.equal(
    resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm', batchSize: 0 }, {}).batchSize,
    EMBEDDING_BATCH_SIZE,
  )
  assert.equal(
    resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm', batchSize: 999 }, {}).batchSize,
    64,
  )
  assert.equal(
    resolveEmbeddingConfig({ enabled: true, baseUrl: 'https://x/v1', model: 'm', batchSize: 7 }, {}).batchSize,
    7,
  )
})

test('resolveEmbeddingConfig:显式 apiKeySource 原样带出(如凭据库来源 file)', () => {
  const fromStore = resolveEmbeddingConfig(
    { enabled: true, baseUrl: 'https://x/v1', model: 'm', apiKey: 'k', apiKeySource: 'file' },
    { [EMBEDDING_ENV_KEY]: 'env-k' },
  )
  assert.equal(fromStore.apiKey, 'k')
  assert.equal(fromStore.apiKeySource, 'file')
})

test('EmbeddingIndex:resolveKey 每次操作重新解析,Key 改了立即生效且不读错环境变量', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    seen.push(init.headers.authorization)
    return jsonRes(200, { data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) })
  }
  let key = { value: 'k1', source: 'file' }
  const index = new EmbeddingIndex({
    getConfig: () => ({ enabled: true, baseUrl: 'https://x/v1', model: 'm', minScore: 0.45 }),
    resolveKey: async () => key,
    getTable: () => makeTable(),
    fetchImpl,
    env: { [EMBEDDING_ENV_KEY]: 'wrong-default-env' },
  })
  const first = await index.test()
  assert.equal(first.ok, true)
  assert.equal(first.apiKeySource, 'file')
  key = { value: 'k2', source: 'env' }
  await index.test()
  assert.deepEqual(seen, ['Bearer k1', 'Bearer k2'], '每次操作都重新解析,不用启动时的旧 Key')
  assert.equal(index.settings().apiKeySource, 'env')

  // resolveKey 返回空值时,不能拿 env 里默认引用名的值兜底
  key = { value: '', source: '' }
  await index.test()
  assert.equal(seen[2], undefined, '自定义/空 Key 时不带 Authorization 头')
})

test('EmbeddingIndex:resolveKey 抛错时按未配置 Key 处理,不带鉴权头', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    seen.push(init.headers.authorization)
    return jsonRes(200, { data: body.input.map((_, index) => ({ index, embedding: [1] })) })
  }
  const index = new EmbeddingIndex({
    getConfig: () => ({ enabled: true, baseUrl: 'https://x/v1', model: 'm' }),
    resolveKey: async () => {
      throw new Error('credentials boom')
    },
    getTable: () => makeTable(),
    fetchImpl,
    env: { [EMBEDDING_ENV_KEY]: 'wrong-default-env' },
  })
  const out = await index.test()
  assert.equal(out.ok, true)
  assert.equal(seen[0], undefined)
})

test('cosineSimilarity:正常、正交、反方向与非法输入', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-9)
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9)
  assert.ok(Math.abs(cosineSimilarity([1, 0], [-1, 0]) + 1) < 1e-9)
  assert.ok(Math.abs(cosineSimilarity([0.98, 0.2], [1, 0]) - 0.9798) < 0.001)
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0, '维度不同返回 0')
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0, '零向量返回 0')
  assert.equal(cosineSimilarity('x', [1]), 0)
  assert.equal(cosineSimilarity([], []), 0)
})

test('vectorCacheKey:确定性且区分端点/模型/文本', () => {
  const a = vectorCacheKey('https://x/v1/embeddings', 'm', '正文')
  const again = vectorCacheKey('https://x/v1/embeddings', 'm', '正文')
  assert.equal(a, again)
  assert.match(a, /^[a-f0-9]{64}$/)
  assert.notEqual(a, vectorCacheKey('https://y/v1/embeddings', 'm', '正文'))
  assert.notEqual(a, vectorCacheKey('https://x/v1/embeddings', 'm2', '正文'))
  assert.notEqual(a, vectorCacheKey('https://x/v1/embeddings', 'm', '别的正文'))
})

// ---------- 请求层 ----------

test('requestEmbeddings:发 POST、带 Bearer、按 index 放回顺序', async () => {
  const fetchImpl = fakeFetch(
    { '甲': [1, 0], '乙': [0, 1] },
    { reverse: true },
  )
  const out = await requestEmbeddings(['甲', '乙'], {
    endpoint: 'https://api.example.com/v1/embeddings',
    apiKey: 'sk-test',
    model: 'embed-v1',
    fetchImpl,
  })
  assert.deepEqual(out.vectors, [[1, 0], [0, 1]])
  assert.equal(out.dim, 2)
  const call = fetchImpl.calls[0]
  assert.equal(call.url, 'https://api.example.com/v1/embeddings')
  assert.equal(call.headers.authorization, 'Bearer sk-test')
  assert.deepEqual(call.body, { model: 'embed-v1', input: ['甲', '乙'] })
})

test('requestEmbeddings:没有 key 时不带 Authorization 头', async () => {
  const fetchImpl = fakeFetch({ '甲': [1] })
  await requestEmbeddings(['甲'], {
    endpoint: 'http://127.0.0.1:11434/v1/embeddings',
    apiKey: '',
    model: 'local',
    fetchImpl,
  })
  assert.equal(fetchImpl.calls[0].headers.authorization, undefined)
})

test('requestEmbeddings:空输入不发请求', async () => {
  let called = 0
  const out = await requestEmbeddings([], {
    endpoint: 'https://x/v1/embeddings',
    model: 'm',
    fetchImpl: async () => {
      called++
      return jsonRes(200, { data: [] })
    },
  })
  assert.deepEqual(out, { vectors: [], dim: 0 })
  assert.equal(called, 0)
})

test('requestEmbeddings:HTTP 错误带上服务端消息', async () => {
  await assert.rejects(
    () =>
      requestEmbeddings(['甲'], {
        endpoint: 'https://x/v1/embeddings',
        model: 'm',
        fetchImpl: async () => jsonRes(401, { error: { message: 'invalid api key' } }),
      }),
    /HTTP 401: invalid api key/,
  )
})

test('requestEmbeddings:数量不对、向量非法、维度不一致都拒绝', async () => {
  await assert.rejects(
    () =>
      requestEmbeddings(['甲'], {
        endpoint: 'https://x/v1/embeddings',
        model: 'm',
        fetchImpl: async () => jsonRes(200, { data: [] }),
      }),
    /数量不对/,
  )
  await assert.rejects(
    () =>
      requestEmbeddings(['甲'], {
        endpoint: 'https://x/v1/embeddings',
        model: 'm',
        fetchImpl: async () => jsonRes(200, { data: [{ index: 0, embedding: ['x'] }] }),
      }),
    /格式不合法/,
  )
  await assert.rejects(
    () =>
      requestEmbeddings(['甲', '乙'], {
        endpoint: 'https://x/v1/embeddings',
        model: 'm',
        fetchImpl: async () =>
          jsonRes(200, {
            data: [
              { index: 0, embedding: [1, 0] },
              { index: 1, embedding: [1] },
            ],
          }),
      }),
    /维度不一致/,
  )
})

test('requestEmbeddings:超时报超时,外部取消报取消', async () => {
  const hang = (url, init) =>
    new Promise((resolve, reject) => {
      if (init.signal.aborted) {
        reject(new Error('aborted'))
        return
      }
      init.signal.addEventListener('abort', () => reject(new Error('aborted')))
    })
  await assert.rejects(
    () =>
      requestEmbeddings(['甲'], {
        endpoint: 'https://x/v1/embeddings',
        model: 'm',
        fetchImpl: hang,
        timeoutMs: 20,
      }),
    /超时/,
  )
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () =>
      requestEmbeddings(['甲'], {
        endpoint: 'https://x/v1/embeddings',
        model: 'm',
        fetchImpl: hang,
        timeoutMs: 1000,
        signal: controller.signal,
      }),
    /已取消/,
  )
})

test('requestEmbeddings:响应头回来但 body 卡住也会超时,不会永久挂起', async () => {
  const stuck = async () => ({
    ok: true,
    status: 200,
    json: () => new Promise(() => {}),
    text: () => new Promise(() => {}),
  })
  const call = requestEmbeddings(['甲'], {
    endpoint: 'https://x/v1/embeddings',
    model: 'm',
    fetchImpl: stuck,
    timeoutMs: 30,
  })
  const guard = new Promise((_, reject) => setTimeout(() => reject(new Error('请求没有被超时打断')), 500))
  await assert.rejects(() => Promise.race([call, guard]), /超时/)
})

test('requestEmbeddings:错误响应读取正文卡住也会超时', async () => {
  const stuckErr = async () => ({
    ok: false,
    status: 500,
    json: async () => ({}),
    text: () => new Promise(() => {}),
  })
  const call = requestEmbeddings(['甲'], {
    endpoint: 'https://x/v1/embeddings',
    model: 'm',
    fetchImpl: stuckErr,
    timeoutMs: 30,
  })
  const guard = new Promise((_, reject) => setTimeout(() => reject(new Error('请求没有被超时打断')), 500))
  await assert.rejects(() => Promise.race([call, guard]), /超时/)
})

test('requestEmbeddings:服务端错误回显 Key 时会被抹掉,不进错误/日志/状态', async () => {
  const key = 'sk-very-secret-key-1234567890'
  const fetchImpl = async () =>
    jsonRes(401, { error: { message: `Incorrect API key provided: ${key}. Check your key.` } })
  await assert.rejects(
    () =>
      requestEmbeddings(['甲'], {
        endpoint: 'https://x/v1/embeddings',
        apiKey: key,
        model: 'm',
        fetchImpl,
      }),
    (error) => {
      assert.ok(!error.message.includes(key), '错误消息里不能带 Key')
      assert.match(error.message, /\*\*\*/)
      return true
    },
  )

  // 走 EmbeddingIndex 时,状态里的 lastError 和 warn 日志也不能带 Key
  const logs = []
  const index = new EmbeddingIndex({
    getConfig: () => ({ enabled: true, baseUrl: 'https://x/v1', model: 'm' }),
    resolveKey: async () => ({ value: key, source: 'file' }),
    getTable: () => makeTable(),
    fetchImpl,
    env: {},
    logger: { warn: (msg) => logs.push(String(msg)) },
  })
  await index.ensureVectors([{ id: '1', text: '甲' }]).catch(() => {})
  assert.ok(index.lastError && !index.lastError.message.includes(key), 'lastError 不能泄露 Key')
  assert.ok(index.lastError.message.includes('***'))
  assert.ok(logs.every((line) => !line.includes(key)), '日志不能泄露 Key')
})

test('requestEmbeddings:网络错误消息里就算带出 Key 也会被抹掉', async () => {
  const key = 'sk-leaked-in-fetch-error'
  const fetchImpl = async () => {
    throw new Error(`request failed with Authorization: Bearer ${key}`)
  }
  await assert.rejects(
    () =>
      requestEmbeddings(['甲'], {
        endpoint: 'https://x/v1/embeddings',
        apiKey: key,
        model: 'm',
        fetchImpl,
      }),
    (error) => {
      assert.ok(!error.message.includes(key))
      assert.match(error.message, /Bearer \*\*\*/)
      return true
    },
  )
})

// ---------- 排序与去重 ----------

test('rankByVector:阈值、降序、同分新的在前、预算整条跳过', () => {
  const rows = [
    { id: 'a', text: '甲', updatedAt: 1 },
    { id: 'b', text: '乙', updatedAt: 3 },
    { id: 'c', text: '丙', updatedAt: 2 },
    { id: 'd', text: '丁', updatedAt: 9 },
  ]
  const vectors = {
    a: [0.2, 0.98], // 相似度约 0.2,低于阈值
    b: [1, 0],
    c: [1, 0],
    d: [1, 0],
  }
  const out = rankByVector([1, 0], rows, (r) => vectors[r.id], { minScore: 0.45, max: 2, maxChars: 100 })
  assert.deepEqual(out.rows.map((r) => r.id), ['d', 'b'], '同分时 updatedAt 大的在前,且只取 max 条')
  assert.equal(out.rows[0].score, 1)
  assert.equal(out.considered, 4)
  assert.equal(out.dropped, 1, '过阈值的有 3 条,只取了 2 条')

  const budget = rankByVector([1, 0], rows, (r) => vectors[r.id], { minScore: 0.45, max: 5, maxChars: 100 })
  // maxChars 下限 100,换成长文本测试预算跳过
  const longRows = [
    { id: 'x', text: 'x'.repeat(120), updatedAt: 1 },
    { id: 'y', text: 'y'.repeat(30), updatedAt: 2 },
  ]
  const out2 = rankByVector([1, 0], longRows, () => [1, 0], { minScore: 0.1, max: 5, maxChars: 100 })
  assert.deepEqual(out2.rows.map((r) => r.id), ['y'], '装不下的整条跳过')
  assert.equal(budget.rows.length, 3)
})

test('rankByVector:缺向量/空正文/维度不符的条目被跳过', () => {
  const rows = [
    { id: 'no-vector', text: '没有向量' },
    { id: 'empty', text: '  ' },
    { id: 'bad-dim', text: '维度不对' },
    { id: 'ok', text: '正常' },
  ]
  const out = rankByVector([1, 0, 0], rows, (r) => {
    if (r.id === 'bad-dim') return [1, 0]
    if (r.id === 'ok') return [1, 0, 0]
    return null
  }, { minScore: 0.1 })
  assert.deepEqual(out.rows.map((r) => r.id), ['ok'])
})

test('findVectorDuplicate:达到阈值才算重复,取最像的那条', () => {
  const rows = [
    { id: 'a', text: '甲' },
    { id: 'b', text: '乙' },
  ]
  const vectors = { a: [0.9, 0.44], b: [1, 0] }
  const hit = findVectorDuplicate([1, 0], rows, (r) => vectors[r.id], 0.9)
  assert.equal(hit.duplicate, true)
  assert.equal(hit.match.id, 'b')
  assert.equal(hit.match.score, 1)

  const miss = findVectorDuplicate([1, 0], rows, (r) => vectors[r.id], 0.99)
  assert.equal(miss.duplicate, true, 'b 的 1.0 仍过 0.99')
  const miss2 = findVectorDuplicate([0, 1], rows, (r) => vectors[r.id], 0.5)
  assert.equal(miss2.duplicate, false)
})

// ---------- EmbeddingIndex ----------

test('EmbeddingIndex:ensureVectors 只补缺的,第二次不请求', async () => {
  const map = { '记忆一': [1, 0], '记忆二': [0, 1] }
  const { index, table, fetchImpl } = makeIndex({ fetchImpl: fakeFetch(map) })
  const rows = [
    { id: '1', text: '记忆一' },
    { id: '2', text: '记忆二' },
    { id: '3', text: '记忆一' },
  ]
  const vectorOf = await index.ensureVectors(rows)
  assert.deepEqual(vectorOf(rows[0]), [1, 0])
  assert.deepEqual(vectorOf(rows[1]), [0, 1])
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].body.input.length, 2, '重复正文只请求一次')
  assert.equal(table.size, 2)

  const vectorOf2 = await index.ensureVectors(rows)
  assert.deepEqual(vectorOf2(rows[0]), [1, 0])
  assert.equal(fetchImpl.calls.length, 1, '全部命中缓存,不再请求')
})

test('EmbeddingIndex:ensureVectors 新增条目只补新文本', async () => {
  const map = { '旧': [1, 0], '新': [0, 1] }
  const { index, fetchImpl } = makeIndex({ fetchImpl: fakeFetch(map) })
  await index.ensureVectors([{ id: '1', text: '旧' }])
  await index.ensureVectors([
    { id: '1', text: '旧' },
    { id: '2', text: '新' },
  ])
  assert.equal(fetchImpl.calls.length, 2)
  assert.deepEqual(fetchImpl.calls[1].body.input, ['新'])
})

test('EmbeddingIndex:换模型后缓存键不同,会重新嵌入', async () => {
  const map = { '正文': [1, 0] }
  const { index, cfg, table, fetchImpl } = makeIndex({ fetchImpl: fakeFetch(map) })
  await index.ensureVectors([{ id: '1', text: '正文' }])
  assert.equal(table.size, 1)
  cfg.model = 'embed-v2'
  await index.ensureVectors([{ id: '1', text: '正文' }])
  assert.equal(fetchImpl.calls.length, 2, '模型变了不能拿旧模型向量顶替')
  assert.equal(table.size, 2)
})

test('EmbeddingIndex:批次被拒(413)时对半拆批重试,结果顺序不变', async () => {
  const map = { a: [1], b: [2], c: [3], d: [4], e: [5] }
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body.input)
    if (body.input.length > 2) return jsonRes(413, { error: { message: 'too large' } })
    return jsonRes(200, { data: body.input.map((text, index) => ({ index, embedding: map[text] })) })
  }
  const { index } = makeIndex({ fetchImpl, batchSize: 16 })
  const vectors = await index.embedTexts(['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(vectors, [[1], [2], [3], [4], [5]])
  assert.deepEqual(calls[0], ['a', 'b', 'c', 'd', 'e'])
  assert.ok(calls.length > 1, '应当拆批后重试')
})

test('EmbeddingIndex:鉴权失败(401)不拆批,直接抛错', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return jsonRes(401, { error: { message: 'bad key' } })
  }
  const { index } = makeIndex({ fetchImpl, batchSize: 16 })
  await assert.rejects(() => index.embedTexts(['a', 'b', 'c']), /HTTP 401/)
  assert.equal(calls, 1)
})

test('EmbeddingIndex:失败后冷却期内直接走词法不再请求,冷却结束可重试', async () => {
  let now = 1_700_000_000_000
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    throw new Error('network down')
  }
  const { index } = makeIndex({ fetchImpl, now: () => now, cooldownMs: 1000 })
  await assert.rejects(() => index.embedTexts(['甲']), /network down/)
  assert.equal(calls, 1)
  assert.equal(index.isActive(), false, '冷却期内 isActive 为 false')
  assert.equal(index.isCoolingDown(), true)
  assert.ok(index.lastError && /network down/.test(index.lastError.message))
  await assert.rejects(() => index.recall('甲', [{ id: '1', text: '甲' }]), /冷却/)
  assert.equal(calls, 1, '冷却期内不该再发请求')
  now += 1001
  assert.equal(index.isActive(), true, '冷却结束后恢复')
  await assert.rejects(() => index.embedTexts(['甲']), /network down/)
  assert.equal(calls, 2)
})

test('EmbeddingIndex:配置改变后清掉冷却与最近错误', async () => {
  const fetchImpl = async () => {
    throw new Error('network down')
  }
  const { index, cfg } = makeIndex({ fetchImpl, cooldownMs: 60000 })
  await assert.rejects(() => index.embedTexts(['甲']), /network down/)
  assert.equal(index.isCoolingDown(), true)
  cfg.model = 'embed-v2'
  assert.equal(index.isActive(), true, '配置指纹变了马上按新配置再试')
  assert.equal(index.isCoolingDown(), false)
  assert.equal(index.lastError, null)
})

test('EmbeddingIndex:test() 不受冷却限制,成功会清掉冷却与错误', async () => {
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.input.length === 1 && body.input[0] === '连接测试') {
      return jsonRes(200, { data: [{ index: 0, embedding: [1, 0] }] })
    }
    throw new Error('network down')
  }
  const { index } = makeIndex({ fetchImpl, cooldownMs: 60000 })
  await assert.rejects(() => index.embedTexts(['甲']), /network down/)
  assert.equal(index.isCoolingDown(), true)
  const result = await index.test()
  assert.equal(result.ok, true)
  assert.equal(index.isCoolingDown(), false)
  assert.equal(index.lastError, null)
})

test('EmbeddingIndex:recall 查询向量超时上限短于通用超时', () => {
  const { index } = makeIndex()
  const settings = index.settings()
  assert.equal(index._timeoutFor(settings, false), EMBEDDING_TIMEOUT_MS)
  assert.equal(index._timeoutFor(settings, true), EMBEDDING_RECALL_TIMEOUT_MS)
})

test('EmbeddingIndex:缓存未补齐时 recall 抛出 warming 并后台补算,补完再走向量', async () => {
  const map = {
    '小蓝是谁': [1, 0],
    '小蓝是用户的昵称': [0.99, 0.1],
    '今天天气不错': [0, 1],
  }
  const fetchImpl = fakeFetch(map)
  const { index, table } = makeIndex({ fetchImpl })
  const rows = [
    { id: 'a', text: '小蓝是用户的昵称', updatedAt: 1 },
    { id: 'b', text: '今天天气不错', updatedAt: 2 },
  ]
  await assert.rejects(
    () => index.recall('小蓝是谁', rows, { minScore: 0.45 }),
    (error) => error.code === 'embedding-warming',
  )
  assert.equal(index.isCoolingDown(), false, '缓存未补齐不算服务失败')
  await index.warm(rows)
  assert.deepEqual(fetchImpl.calls[0].body.input, ['小蓝是用户的昵称', '今天天气不错'], '冷启动先补条目,不先发查询向量')
  assert.equal(table.size, 2)
  const out = await index.recall('小蓝是谁', rows, { minScore: 0.45 })
  assert.deepEqual(out.rows.map((r) => r.id), ['a'])
  assert.ok(out.rows[0].score > 0.9)
})

test('EmbeddingIndex:warm 失败只记冷却不抛错,冷却期间不重复请求', async () => {
  let now = 1_700_000_000_000
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    throw new Error('network down')
  }
  const { index } = makeIndex({ fetchImpl, now: () => now, cooldownMs: 1000 })
  await index.warm([{ id: '1', text: '甲' }])
  assert.equal(index.isCoolingDown(), true)
  assert.equal(calls, 1)
  await index.warm([{ id: '1', text: '甲' }])
  assert.equal(calls, 1, '冷却期间 warm 不再请求')
  now += 1001
  await index.warm([{ id: '1', text: '甲' }])
  assert.equal(calls, 2)
})

test('EmbeddingIndex:recall 按向量召回', async () => {
  const map = {
    '小蓝是谁': [1, 0],
    '小蓝是用户的昵称': [0.99, 0.1],
    '今天天气不错': [0, 1],
    '完全无关': [-1, 0],
  }
  const { index } = makeIndex({ fetchImpl: fakeFetch(map) })
  const rows = [
    { id: 'a', text: '小蓝是用户的昵称', updatedAt: 1 },
    { id: 'b', text: '今天天气不错', updatedAt: 2 },
    { id: 'c', text: '完全无关', updatedAt: 3 },
  ]
  await index.ensureVectors(rows)
  const out = await index.recall('小蓝是谁', rows, { max: 3, minScore: 0.45, maxChars: 1200 })
  assert.deepEqual(out.rows.map((r) => r.id), ['a'])
  assert.ok(out.rows[0].score > 0.9)
})

test('EmbeddingIndex:search 的阈值比 recall 松一档', async () => {
  const map = {
    '那个工具': [1, 0],
    '转换工具': [0.4, 0.9165], // cos ≈ 0.4
  }
  const { index } = makeIndex({ fetchImpl: fakeFetch(map) })
  const rows = [{ id: 'a', text: '转换工具', updatedAt: 1 }]
  await index.ensureVectors(rows)
  const recall = await index.recall('那个工具', rows, { minScore: 0.45 })
  assert.equal(recall.rows.length, 0, '0.4 低于 recall 阈值 0.45')
  const searched = await index.search('那个工具', rows, { max: 5 })
  assert.equal(searched.rows.length, 1, 'search 阈值 = 0.45 - 0.1 = 0.35,能捞到')
})

test('EmbeddingIndex:findDuplicate 按向量判重', async () => {
  const map = {
    '用户养了一只猫': [1, 0],
    '家里有一只喵星人': [0.98, 0.2],
  }
  const { index } = makeIndex({ fetchImpl: fakeFetch(map) })
  const rows = [{ id: 'old', text: '用户养了一只猫' }]
  await index.ensureVectors(rows)
  const hit = await index.findDuplicate('家里有一只喵星人', rows)
  assert.equal(hit.duplicate, true)
  assert.equal(hit.match.id, 'old')
})

test('EmbeddingIndex:test 成功与失败都不抛错', async () => {
  const ok = makeIndex({ fetchImpl: fakeFetch({ '连接测试': [1, 2, 3] }) })
  const r1 = await ok.index.test()
  assert.equal(r1.ok, true)
  assert.equal(r1.dim, 3)
  assert.equal(r1.model, 'embed-v1')

  const bad = makeIndex({
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED')
    },
  })
  const r2 = await bad.index.test()
  assert.equal(r2.ok, false)
  assert.match(r2.message, /ECONNREFUSED/)

  const missing = makeIndex({ cfg: { enabled: true, baseUrl: '', model: 'm' } })
  const r3 = await missing.index.test()
  assert.equal(r3.ok, false)
  assert.equal(r3.error, 'missing-base-url')
  assert.match(r3.message, /服务地址/)
})

test('EmbeddingIndex:isActive 只在开启且配好地址/模型时为真', () => {
  assert.equal(makeIndex().index.isActive(), true)
  assert.equal(makeIndex({ cfg: { enabled: false } }).index.isActive(), false)
  assert.equal(makeIndex({ cfg: { baseUrl: '' } }).index.isActive(), false)
  assert.equal(makeIndex({ cfg: { baseUrl: 'nope' } }).index.isActive(), false)
  assert.equal(makeIndex({ cfg: { model: '' } }).index.isActive(), false)
})

// ---------- 与 MemoryStore 联动 ----------

/** 构造一个带真实 EmbeddingIndex 的 MemoryStore */
function makeEmbeddedStore(fetchImpl, cfgOverrides = {}) {
  const domain = makeDomain()
  const cfg = {
    enabled: true,
    baseUrl: 'https://api.example.com/v1',
    model: 'embed-v1',
    apiKey: '',
    minScore: 0.45,
    dedupeMinScore: 0.92,
    ...cfgOverrides,
  }
  /** @type {MemoryStore} */
  let store
  const embedder = new EmbeddingIndex({
    getConfig: () => cfg,
    getTable: () => store.embeddings,
    fetchImpl,
    env: {},
  })
  store = new MemoryStore({
    domain,
    tables: { raw: 'raw', organized: 'organized', archive: 'archive', embeddings: 'embeddings' },
    embedder,
    now: () => 1_700_000_000_000,
  })
  return { store, cfg, embedder }
}

test('MemoryStore.write:embedding 开启时按语义判重,不再只看字面', async () => {
  const fetchImpl = fakeFetch({
    '用户养了一只猫': [1, 0],
    '家里有一只喵星人': [0.98, 0.2],
  })
  const { store, embedder } = makeEmbeddedStore(fetchImpl)
  const first = await store.write({ text: '用户养了一只猫', category: 'fact' })
  assert.equal(first.ok, true)
  // 向量缓存为空时先用词法兜底并后台补算;补齐后再写入走语义判重
  await embedder.ensureVectors(store.listRaw())
  const second = await store.write({ text: '家里有一只喵星人', category: 'fact' })
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'duplicate')
  assert.equal(second.detail.id, first.id)
})

test('MemoryStore.write:embedding 失败时退回词法去重,写入不中断', async () => {
  const fetchImpl = async () => {
    throw new Error('network down')
  }
  const { store } = makeEmbeddedStore(fetchImpl)
  const first = await store.write({ text: '用户养了一只猫', category: 'fact' })
  assert.equal(first.ok, true)
  // 字面完全一致:词法兜底仍能拦住
  const dup = await store.write({ text: '用户养了一只猫', category: 'fact' })
  assert.equal(dup.ok, false)
  assert.equal(dup.reason, 'duplicate')
  // 换了说法的重复:向量不可用时词法拦不住,写入照常成功
  const different = await store.write({ text: '家里有一只喵星人', category: 'fact' })
  assert.equal(different.ok, true)
})

test('MemoryStore.promoteRaw:embedding 开启时语义判重', async () => {
  const fetchImpl = fakeFetch({
    '用户养了一只猫': [1, 0],
    '家里有一只喵星人': [0.98, 0.2],
  })
  const { store, embedder } = makeEmbeddedStore(fetchImpl)
  await store.write({ text: '用户养了一只猫', category: 'fact', into: 'organized' })
  const raw = await store.write({ text: '家里有一只喵星人', category: 'fact' })
  await embedder.ensureVectors(store.listOrganized())
  const promoted = await store.promoteRaw(raw.id)
  assert.equal(promoted.ok, false)
  assert.equal(promoted.reason, 'duplicate')
})

test('MemoryStore.searchAsync:整词没中走向量;精确命中不调 embedding', async () => {
  const map = {
    '查一下那个东西': [1, 0],
    '记忆插件支持自动召回功能': [0.95, 0.31],
    '今天天气不错': [0, 1],
  }
  const fetchImpl = fakeFetch(map)
  const { store, embedder } = makeEmbeddedStore(fetchImpl)
  await store.write({ text: '记忆插件支持自动召回功能', category: 'project', into: 'organized' })
  await store.write({ text: '今天天气不错', category: 'fact', into: 'organized' })
  await embedder.ensureVectors(store.listOrganized())

  const semantic = await store.searchAsync({ text: '查一下那个东西' })
  assert.equal(semantic.rows.length, 1)
  assert.equal(semantic.rows[0].text, '记忆插件支持自动召回功能')
  assert.equal(semantic.rows[0].layer, 'organized')
  assert.ok(semantic.rows[0].score > 0.9)

  const callsBefore = fetchImpl.calls.length
  const exact = await store.searchAsync({ text: '自动召回' })
  assert.equal(exact.rows.length, 1)
  assert.equal(fetchImpl.calls.length, callsBefore, '精确层命中时不该调用 embedding')
})

test('MemoryStore.searchAsync:embedding 失败时退回词法近似', async () => {
  const fetchImpl = async () => {
    throw new Error('network down')
  }
  const { store } = makeEmbeddedStore(fetchImpl)
  await store.write({ text: '记忆插件支持自动召回功能', category: 'project', into: 'organized' })
  // 整词不命中,但 bigram 近似能命中(词法兜底层)
  const out = await store.searchAsync({ text: '记忆插件怎么召回' })
  assert.ok(out.rows.length >= 1, 'embedding 挂了也要靠词法兜底找到')
  assert.equal(out.rows[0].text, '记忆插件支持自动召回功能')
})

test('MemoryStore.searchAsync:未开启 embedding 时行为与同步 search 一致', async () => {
  const fetchImpl = fakeFetch({})
  const { store } = makeEmbeddedStore(fetchImpl, { enabled: false })
  await store.write({ text: '记忆插件支持自动召回功能', category: 'project', into: 'organized' })
  const a = await store.searchAsync({ text: '记忆插件怎么召回' })
  const b = store.search({ text: '记忆插件怎么召回' })
  assert.deepEqual(a, b)
  assert.equal(fetchImpl.calls.length, 0)
})

test('MemoryStore.searchAsync:向量兜底层返回零条时不再跑词法', async () => {
  const fetchImpl = fakeFetch({
    '记忆插件怎么召回': [1, 0],
    '记忆插件支持自动召回功能': [0, 1],
  })
  const { store, embedder } = makeEmbeddedStore(fetchImpl)
  await store.write({ text: '记忆插件支持自动召回功能', category: 'project', into: 'organized' })
  await embedder.ensureVectors(store.listOrganized())
  const out = await store.searchAsync({ text: '记忆插件怎么召回' })
  assert.equal(out.rows.length, 0, '向量已给判断,不再用词法补一遍')
})

test('MemoryStore.searchAsync:冷缓存时先用词法兜底并后台补算,补完转走向量', async () => {
  const map = {
    '查一下那个东西': [1, 0],
    '记忆插件支持自动召回功能': [0.95, 0.31],
  }
  const fetchImpl = fakeFetch(map)
  const { store, embedder } = makeEmbeddedStore(fetchImpl)
  await store.write({ text: '记忆插件支持自动召回功能', category: 'project', into: 'organized' })
  const first = await store.searchAsync({ text: '查一下那个东西' })
  assert.equal(first.rows.length, 0, '冷缓存不阻塞,先走词法')
  assert.equal(fetchImpl.calls.length, 1, '后台开始补算条目向量')
  assert.deepEqual(fetchImpl.calls[0].body.input, ['记忆插件支持自动召回功能'], '冷启动不先发查询向量')
  await embedder.warm(store.listOrganized())
  const second = await store.searchAsync({ text: '查一下那个东西' })
  assert.equal(second.rows.length, 1)
  assert.ok(second.rows[0].score > 0.9)
})
