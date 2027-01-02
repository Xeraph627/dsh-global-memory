/**
 * 第三方 embedding 服务接入。
 *
 * 宿主(DSH)不提供 embedding 服务,所以这里按 OpenAI 兼容的
 * `POST {baseUrl}/embeddings` 协议直接调第三方端点:一套配置覆盖 OpenAI、
 * 硅基流动、Ollama、vLLM 等。纯词法检索仍是默认引擎,这里只在
 * `embeddingEnabled` 打开时启用。
 *
 * 本模块不碰 DSH 事件,只依赖:
 * - 一个取当前配置的函数(配置能在设置页运行时改);
 * - 一张向量缓存表(和记忆同域的 `embeddings` 表,同步 KV 接口);
 * - 可注入的 fetch(单测用假实现,不联网)。
 *
 * 失败策略:
 * - 所有对外检索方法遇到网络错误、超时、响应格式不对都会抛错;调用方
 *   (自动召回 / memory_search / 写入与晋升去重)捕获后退回原来的词法检索。
 * - 请求失败后进入一段冷却期(默认 60 秒),期间 isActive() 直接为 false,
 *   调用方连请求都不会发,避免每轮对话都等一次超时。
 * - 候选池的向量在后台补算(warm),缓存还没补齐时本次直接退回词法,
 *   不让第一次召回/写入被整库向量计算拖住。
 *
 * @module @xeraph627/dsh-global-memory/src/embedding
 */

import { createHash } from 'node:crypto'
import { RECALL_DEFAULT_MAX_CHARS } from './recall.js'

/** API Key 的环境变量兜底。配置文件里的 key 留空时读它。 */
export const EMBEDDING_ENV_KEY = 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY'

/** 向量召回的默认余弦相似度阈值。不同模型分布不同,可在选项里调。 */
export const EMBEDDING_DEFAULT_MIN_SCORE = 0.45

/** 向量去重(写入/晋升)的默认余弦相似度阈值。宁可漏一点,也别误拦新记忆。 */
export const EMBEDDING_DEFAULT_DEDUPE_SCORE = 0.92

/**
 * memory_search 兜底层比自动召回松多少。
 *
 * 模型主动查记忆时明确知道自己在找什么,多给几条让它自己筛,比只给零条好。
 */
export const EMBEDDING_SEARCH_SLACK = 0.1

/** 单次 embedding 请求的默认超时(毫秒)。 */
export const EMBEDDING_TIMEOUT_MS = 10000

/**
 * 自动召回取查询向量时的超时上限(毫秒)。
 *
 * 自动召回挂在每轮对话的第一步,等太久会直接卡住整轮;查询只有一段短文本,
 * 正常几百毫秒就回来了,给个比通用超时更短的上限。
 */
export const EMBEDDING_RECALL_TIMEOUT_MS = 4000

/** 一次请求默认最多送多少段文本。太大的批次容易撞接口的 token/条数上限。 */
export const EMBEDDING_BATCH_SIZE = 16

/** 请求失败后的冷却时长(毫秒):期间直接走词法,不再尝试请求。 */
export const EMBEDDING_COOLDOWN_MS = 60000

/** 送去 embedding 的单段文本最多截多长。记忆正文上限 2000,用户整条消息可能更长。 */
export const EMBEDDING_MAX_INPUT_CHARS = 2000

/** 错误日志节流窗口:持续失败时别每轮都刷一条。 */
const ERROR_LOG_INTERVAL_MS = 60000

/**
 * 把用户填的服务地址补成 embeddings 端点。
 *
 * 接受三种写法:
 * - `https://api.openai.com/v1` → `.../v1/embeddings`
 * - `https://api.openai.com/v1/` → 同上(去尾斜杠)
 * - 已经写全的 `.../v1/embeddings` → 原样保留
 *
 * 不自动补 `/v1`:有些兼容服务把前缀挂在别的路径上,猜错了反而更糟。
 *
 * @param {unknown} value 服务地址
 * @returns {string} 规范化后的端点;空白输入返回空串
 */
export function normalizeEmbeddingEndpoint(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return ''
  const trimmed = raw.replace(/\/+$/, '')
  if (/\/embeddings$/i.test(trimmed)) return trimmed
  return `${trimmed}/embeddings`
}

/**
 * 解析一份 embedding 配置,决定现在能不能用。
 *
 * API Key 可以为空:本地 Ollama / vLLM 这类端点通常不需要鉴权。填了就用
 * 配置里的,留空才读环境变量 `DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY`。
 *
 * @param {{ enabled?: boolean, baseUrl?: string, model?: string, apiKey?: string, minScore?: number, dedupeMinScore?: number, timeoutMs?: number, batchSize?: number }} input 原始配置
 * @param {Record<string, string|undefined>} [env] 环境变量表(单测可注入)
 * @returns {{
 *   enabled: boolean, endpoint: string, model: string, apiKey: string, apiKeySource: 'config'|'env'|'',
 *   minScore: number, dedupeMinScore: number, timeoutMs: number, batchSize: number,
 *   ready: boolean, reason: string
 * }}
 */
export function resolveEmbeddingConfig(input = {}, env = process.env) {
  const enabled = input?.enabled === true
  const endpoint = normalizeEmbeddingEndpoint(input?.baseUrl)
  const model = typeof input?.model === 'string' ? input.model.trim() : ''
  const configKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : ''
  const envKey = typeof env?.[EMBEDDING_ENV_KEY] === 'string' ? env[EMBEDDING_ENV_KEY].trim() : ''
  const explicitSource = typeof input?.apiKeySource === 'string' ? input.apiKeySource.trim() : ''
  const apiKey = configKey !== '' ? configKey : envKey
  const apiKeySource = configKey !== '' ? explicitSource || 'config' : envKey !== '' ? 'env' : ''

  const minScoreRaw = Number(input?.minScore)
  const minScore = Number.isFinite(minScoreRaw)
    ? Math.max(0, Math.min(1, minScoreRaw))
    : EMBEDDING_DEFAULT_MIN_SCORE
  const dedupeRaw = Number(input?.dedupeMinScore)
  const dedupeMinScore = Number.isFinite(dedupeRaw)
    ? Math.max(0, Math.min(1, dedupeRaw))
    : EMBEDDING_DEFAULT_DEDUPE_SCORE
  const timeoutRaw = Number(input?.timeoutMs)
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0
    ? Math.max(1000, Math.min(60000, Math.floor(timeoutRaw)))
    : EMBEDDING_TIMEOUT_MS
  const batchRaw = Number(input?.batchSize)
  const batchSize = Number.isFinite(batchRaw) && batchRaw > 0
    ? Math.max(1, Math.min(64, Math.floor(batchRaw)))
    : EMBEDDING_BATCH_SIZE

  let reason = ''
  if (!enabled) reason = 'disabled'
  else if (endpoint === '') reason = 'missing-base-url'
  else if (!isHttpUrl(endpoint)) reason = 'invalid-base-url'
  else if (model === '') reason = 'missing-model'

  return {
    enabled,
    endpoint,
    model,
    apiKey,
    apiKeySource,
    minScore,
    dedupeMinScore,
    timeoutMs,
    batchSize,
    ready: reason === '',
    reason,
  }
}

/**
 * 是不是一个合法的 http/https 地址。
 * @param {string} value 地址
 * @returns {boolean}
 */
function isHttpUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 把「为什么没就绪」翻成给界面/测试路由看的中文。
 * @param {string} reason resolveEmbeddingConfig 给出的原因码
 * @returns {string}
 */
export function embeddingReasonMessage(reason) {
  switch (reason) {
    case 'disabled':
      return 'embedding 语义检索未开启'
    case 'missing-base-url':
      return '缺少服务地址(baseUrl)'
    case 'invalid-base-url':
      return '服务地址不是合法的 http/https URL'
    case 'missing-model':
      return '缺少 embedding 模型名'
    default:
      return reason || ''
  }
}

/**
 * 校验一个向量:非空数字数组,每个元素有限。
 * @param {unknown} value 候选
 * @returns {value is number[]} 是否合法
 */
export function isVector(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n))
  )
}

/**
 * 余弦相似度,取值 -1..1(浮点误差会夹回边界)。
 * @param {number[]} a 向量 a
 * @param {number[]} b 向量 b
 * @returns {number} 相似度;维度不一致或非法向量返回 0
 */
export function cosineSimilarity(a, b) {
  if (!isVector(a) || !isVector(b) || a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 0
  const value = dot / (Math.sqrt(na) * Math.sqrt(nb))
  return Math.max(-1, Math.min(1, value))
}

/**
 * 向量缓存键:端点 + 模型 + 正文的 sha256。
 *
 * 把端点和模型算进去,是为了换服务或换模型后旧向量自动失效,不会拿
 * 不同模型的向量硬比。键是十六进制串,符合宿主 per-record 表的 key 规则。
 *
 * @param {string} endpoint 规范化端点
 * @param {string} model 模型名
 * @param {string} text 文本
 * @returns {string} 64 位十六进制 key
 */
export function vectorCacheKey(endpoint, model, text) {
  return createHash('sha256')
    .update(`${String(endpoint || '').trim()}\n${String(model || '').trim()}\n${String(text ?? '').trim()}`)
    .digest('hex')
}

/**
 * 把送入模型的向量压一下精度。JSON 存储体积能小不少,余弦相似度几乎不变。
 * @param {number[]} vector 原始向量
 * @returns {number[]} 压精度后的新数组
 */
function compactVector(vector) {
  return vector.map((n) => Math.round(n * 1e7) / 1e7)
}

/**
 * 把数组按固定大小切块。
 * @param {string[]} list 输入
 * @param {number} size 块大小
 * @returns {string[][]} 块列表
 */
function chunk(list, size) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/**
 * 把文本里出现的密钥抹掉。服务端错误正文有时会回显请求里的 Key
 * (例如 "Incorrect API key provided: sk-..."),这些信息会进日志和界面状态,
 * 所以所有对外错误消息都要先过这里。
 * @param {unknown} text 原始文本
 * @param {string} secret 当前使用的 Key(空串则原样返回)
 * @returns {string}
 */
function redactSecret(text, secret) {
  const value = String(text ?? '')
  if (typeof secret !== 'string' || secret === '') return value
  return value.split(secret).join('***')
}

/**
 * 构造一个「带状态码的 HTTP 错误」,方便上层判断要不要拆批重试。
 * @param {number} status HTTP 状态码
 * @param {string} message 可读消息
 * @returns {Error & { code: string, status: number }}
 */
function httpError(status, message) {
  const error = new Error(message)
  error.code = 'embedding-http'
  error.status = status
  return error
}

/**
 * 这批请求是否因为「批量太大/参数被拒」而失败,值得对半拆开重试。
 *
 * 400/413/422 是各家服务商单请求条数或 token 超限时最常见的返回;401/403
 * 是鉴权问题、404 是地址错,拆了也没用。
 * @param {unknown} error 错误
 * @returns {boolean}
 */
function isBatchTooLargeError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code !== 'embedding-http') return false
  return error.status === 400 || error.status === 413 || error.status === 422
}

/**
 * 调一次 OpenAI 兼容的 embeddings 接口(可含多段输入)。
 *
 * 请求体用最常见的 `{ model, input: string[] }`;响应要求 `data[].embedding`
 * 是数字数组,允许 `index` 乱序(按 index 放回原位)。
 *
 * 超时和外部取消覆盖**整个请求**,包括响应体读取:计时器和取消监听在
 * 最外层 finally 里清理,响应体的读取也会和取消信号赛跑,服务端发完
 * 响应头后卡住 body 也不会把调用方挂死。
 *
 * @param {string[]} inputs 待向量化文本
 * @param {{ endpoint: string, apiKey?: string, model: string, fetchImpl?: Function, timeoutMs?: number, signal?: AbortSignal }} options
 * @returns {Promise<{ vectors: number[][], dim: number }>} 与 inputs 等长、顺序一致的向量
 */
export async function requestEmbeddings(inputs, options) {
  const list = Array.isArray(inputs) ? inputs.map((t) => String(t ?? '').slice(0, EMBEDDING_MAX_INPUT_CHARS)) : []
  if (list.length === 0) return { vectors: [], dim: 0 }

  const fetchImpl = options?.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前环境没有可用的 fetch,无法调用 embedding 服务')

  const timeoutMs =
    Number.isFinite(Number(options?.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : EMBEDDING_TIMEOUT_MS

  const controller = new AbortController()
  /** 只记录第一个取消原因(超时或外部取消) */
  let abortError = null
  let rejectAbort
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject
  })
  // 先挂一个空 catch:外部信号在发请求前就已取消时,不会留下未处理的拒绝。
  abortPromise.catch(() => {})
  const fireAbort = (message) => {
    if (abortError === null) abortError = new Error(message)
    controller.abort()
    rejectAbort(abortError)
  }

  const timer = setTimeout(() => fireAbort(`embedding 请求超时(${timeoutMs}ms)`), timeoutMs)
  const external = options?.signal
  const onExternalAbort = () => fireAbort('embedding 请求已取消')
  if (external) {
    if (external.aborted) onExternalAbort()
    else external.addEventListener?.('abort', onExternalAbort, { once: true })
  }
  /** 让任何一步(发请求、读响应体)都能被超时/取消打断 */
  const raceAbort = (promise) => Promise.race([promise, abortPromise])

  try {
    const apiKey = typeof options?.apiKey === 'string' ? options.apiKey : ''
    const headers = { 'content-type': 'application/json' }
    if (apiKey !== '') {
      headers.authorization = `Bearer ${apiKey}`
    }

    let res
    try {
      res = await raceAbort(
        fetchImpl(options.endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: options.model, input: list }),
          signal: controller.signal,
        }),
      )
    } catch (error) {
      if (abortError !== null) throw abortError
      const detail = redactSecret(error instanceof Error ? error.message : String(error), apiKey)
      throw new Error(`embedding 请求失败: ${detail}`)
    }

    if (!res || !res.ok) {
      const status = res?.status ?? 0
      let detail = ''
      try {
        const text = typeof res?.text === 'function' ? await raceAbort(res.text()) : ''
        if (text !== '') {
          try {
            const body = JSON.parse(text)
            detail = String(body?.error?.message || body?.message || body?.error || '').slice(0, 300)
          } catch {
            detail = text.slice(0, 300)
          }
        }
      } catch (error) {
        if (abortError !== null) throw abortError
        /* 读错误正文失败不影响报状态码 */
      }
      detail = redactSecret(detail, apiKey)
      throw httpError(status, `embedding 服务返回 HTTP ${status}${detail !== '' ? `: ${detail}` : ''}`)
    }

    let payload
    try {
      payload = await raceAbort(res.json())
    } catch (error) {
      if (abortError !== null) throw abortError
      throw new Error('embedding 服务返回的不是合法 JSON')
    }
    const data = payload?.data
    if (!Array.isArray(data)) throw new Error('embedding 服务响应缺少 data 数组')
    if (data.length !== list.length) {
      throw new Error(`embedding 服务返回的向量数量不对(期望 ${list.length},实际 ${data.length})`)
    }

    const vectors = new Array(list.length)
    let dim = 0
    for (let i = 0; i < data.length; i += 1) {
      const item = data[i]
      const index = Number.isInteger(item?.index) ? item.index : i
      const vector = item?.embedding
      if (index < 0 || index >= list.length || !isVector(vector)) {
        throw new Error(`embedding 服务返回的第 ${i + 1} 条向量格式不合法`)
      }
      if (dim === 0) dim = vector.length
      else if (vector.length !== dim) throw new Error('embedding 服务返回的向量维度不一致')
      if (vectors[index] !== undefined) throw new Error('embedding 服务返回了重复的 index')
      vectors[index] = vector
    }
    if (vectors.some((v) => v === undefined)) throw new Error('embedding 服务返回的向量不完整')
    return { vectors, dim }
  } finally {
    clearTimeout(timer)
    external?.removeEventListener?.('abort', onExternalAbort)
  }
}

/**
 * 按向量相似度给候选条目打分并裁剪。
 *
 * 排序与预算规则沿用词法召回:分数降序、同分新的在前;超出字数预算的
 * 条目整条跳过,不截半条。
 *
 * @param {number[]} queryVector 查询向量
 * @param {Array<object>} rows 候选条目
 * @param {(row: object) => number[]|null|undefined} vectorOf 取条目向量
 * @param {{ minScore?: number, max?: number, maxChars?: number }} [options]
 * @returns {{ rows: Array<object & { score: number }>, considered: number, dropped: number }}
 */
export function rankByVector(queryVector, rows, vectorOf, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const minScore = Number.isFinite(Number(options.minScore)) ? Number(options.minScore) : EMBEDDING_DEFAULT_MIN_SCORE
  const max = Math.max(1, Math.floor(Number(options.max) || 3))
  const maxChars = Math.max(100, Number(options.maxChars) || RECALL_DEFAULT_MAX_CHARS)

  const scored = []
  for (const row of list) {
    if (!row || typeof row.text !== 'string' || row.text.trim() === '') continue
    const vector = typeof vectorOf === 'function' ? vectorOf(row) : null
    if (!isVector(vector) || vector.length !== queryVector.length) continue
    const score = cosineSimilarity(queryVector, vector)
    if (!Number.isFinite(score) || score < minScore) continue
    scored.push({
      row,
      score,
      at: Number(row.updatedAt || row.createdAt || 0),
    })
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.at - a.at))

  const picked = []
  let used = 0
  for (const item of scored) {
    if (picked.length >= max) break
    const cost = String(item.row.text || '').length
    if (used + cost > maxChars) continue
    used += cost
    picked.push({ ...item.row, score: Number(item.score.toFixed(3)) })
  }
  return { rows: picked, considered: list.length, dropped: scored.length - picked.length }
}

/**
 * 在候选条目里找和查询向量最相似、且达到阈值的那条,用于去重。
 *
 * @param {number[]} queryVector 待写入正文的向量
 * @param {Array<object>} rows 候选池
 * @param {(row: object) => number[]|null|undefined} vectorOf 取条目向量
 * @param {number} threshold 阈值(0..1)
 * @returns {{ duplicate: false } | { duplicate: true, match: { id?: string, text: string, score: number } }}
 */
export function findVectorDuplicate(queryVector, rows, vectorOf, threshold) {
  const limit = Number.isFinite(Number(threshold)) ? Number(threshold) : EMBEDDING_DEFAULT_DEDUPE_SCORE
  let best = null
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.text !== 'string') continue
    const vector = typeof vectorOf === 'function' ? vectorOf(row) : null
    if (!isVector(vector) || vector.length !== queryVector.length) continue
    const score = cosineSimilarity(queryVector, vector)
    if (score >= limit && (best === null || score > best.score)) {
      best = { id: row.id, text: row.text, score: Number(score.toFixed(3)) }
    }
  }
  return best === null ? { duplicate: false } : { duplicate: true, match: best }
}

/**
 * 造一个「缓存还没补齐,本次先用词法」的标记错误。
 * @returns {Error & { code: string }}
 */
function warmingError() {
  const error = new Error('embedding 向量缓存尚未补齐,正在后台补算,本次先用词法检索')
  error.code = 'embedding-warming'
  return error
}

/**
 * 向量索引服务:负责算查询向量、维护持久化向量缓存、提供召回/检索/去重。
 */
export class EmbeddingIndex {
  /**
   * @param {object} deps
   * @param {() => { enabled?: boolean, baseUrl?: string, model?: string, apiKey?: string, minScore?: number, dedupeMinScore?: number, timeoutMs?: number, batchSize?: number }} deps.getConfig
   *   取当前 embedding 配置。每次调用都重读,设置页改了立即生效。
   * @param {() => any} deps.getTable 取 embeddings 表(同步 KV 接口)。在调用时才取,
   *   因为插件启动时存储域是异步打开的。
   * @param {object} [deps.logger] 日志
   * @param {Function} [deps.fetchImpl] fetch 实现(单测可注入)
   * @param {Record<string, string|undefined>} [deps.env] 环境变量表(单测可注入)
   * @param {() => Promise<{ value?: string, source?: string } | undefined>} [deps.resolveKey]
   *   异步解析当前 API Key(通常走 DSH 凭据服务)。给了它之后每次操作前都会重新
   *   解析,Key 不进配置文件;没给则沿用 getConfig() 里的 apiKey/apiKeySource(单测用)。
   * @param {() => number} [deps.now] 时间源
   * @param {number} [deps.timeoutMs] 固定单次请求超时(单测用;不给则读配置)
   * @param {number} [deps.batchSize] 固定单批条数(单测用;不给则读配置)
   * @param {number} [deps.cooldownMs] 失败后的冷却时长(单测用)
   */
  constructor({ getConfig, getTable, logger, fetchImpl, env, resolveKey, now, timeoutMs, batchSize, cooldownMs }) {
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({})
    this.getTable = typeof getTable === 'function' ? getTable : () => null
    this.logger = logger || null
    this.fetchImpl = fetchImpl
    this.env = env
    this.resolveKey = typeof resolveKey === 'function' ? resolveKey : null
    /** 最近一次异步解析出来的 Key(只放内存,不落配置) */
    this._keyCache = { value: '', source: '' }
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.timeoutOverride =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 0
    this.batchSizeOverride =
      Number.isFinite(Number(batchSize)) && Number(batchSize) > 0 ? Math.floor(Number(batchSize)) : 0
    this.cooldownMs =
      Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) > 0 ? Number(cooldownMs) : EMBEDDING_COOLDOWN_MS
    /** @type {{ message: string, at: number } | null} 最近一次错误,给界面/测试排查 */
    this.lastError = null
    /** 冷却截止时间戳(毫秒);now 小于它时直接走词法 */
    this.cooldownUntil = 0
    this._fingerprint = ''
    this._lastLogAt = 0
    /** @type {Promise<void> | null} 正在进行中的后台向量补算 */
    this._warmPromise = null
  }

  /** 把配置(配合最近解析到的 Key)解析成生效设置,并在配置指纹变化时清冷却。 */
  _buildSettings() {
    let raw
    try {
      raw = this.getConfig() || {}
    } catch {
      raw = { enabled: false }
    }
    const input = { ...raw }
    if (this.resolveKey) {
      input.apiKey = this._keyCache.value
      input.apiKeySource = this._keyCache.source
    }
    // 有 resolveKey 时 Key 完全由它给(包含它的环境变量/凭据库回退),
    // 不能再让 resolveEmbeddingConfig 拿内置默认环境变量名兜底,否则自定义
    // 引用名没配时可能错读默认环境变量。
    const resolved = resolveEmbeddingConfig(input, this.resolveKey ? {} : this.env || process.env)
    const fingerprint = `${resolved.enabled ? '1' : '0'}\n${resolved.endpoint}\n${resolved.model}\n${resolved.apiKey}`
    if (fingerprint !== this._fingerprint) {
      this._fingerprint = fingerprint
      this.cooldownUntil = 0
      this.lastError = null
    }
    return resolved
  }

  /**
   * 当前生效的 embedding 设置(用最近一次解析到的 Key,供同步判断和状态展示)。
   * @returns {ReturnType<typeof resolveEmbeddingConfig>}
   */
  settings() {
    return this._buildSettings()
  }

  /**
   * 异步刷新凭据并返回最新设置。所有发请求的方法都会先走这里,
   * 因此凭据库/环境变量改了不需要重启插件。
   * @returns {Promise<ReturnType<typeof resolveEmbeddingConfig>>}
   */
  async _loadSettings() {
    if (this.resolveKey) {
      try {
        const hit = await this.resolveKey()
        const value = hit && typeof hit.value === 'string' ? hit.value.trim() : ''
        const source = value === '' ? '' : hit && typeof hit.source === 'string' ? hit.source : ''
        this._keyCache = { value, source }
      } catch {
        // 凭据解析失败:本次按未配置 Key 处理(无鉴权服务仍可用),不沿用过期 Key
        this._keyCache = { value: '', source: '' }
      }
    }
    return this._buildSettings()
  }

  /**
   * 给外部(状态展示/路由)主动刷新一次设置与凭据。
   * @returns {Promise<ReturnType<typeof resolveEmbeddingConfig>>}
   */
  async refreshSettings() {
    return this._loadSettings()
  }

  /** @returns {boolean} 是否处于失败冷却期 */
  isCoolingDown() {
    return this.cooldownUntil > this.now()
  }

  /** @returns {boolean} 开关打开、地址/模型配好,且不在冷却期 */
  isActive() {
    return this.settings().ready && !this.isCoolingDown()
  }

  /** 冷却中直接抛错,免得调用方真去发请求。 */
  _throwIfCooling() {
    const now = this.now()
    if (this.cooldownUntil > now) {
      const remaining = Math.max(1, Math.ceil((this.cooldownUntil - now) / 1000))
      const error = new Error(`embedding 服务冷却中(${remaining}s 后重试),本次先用词法检索`)
      error.code = 'embedding-cooling'
      throw error
    }
  }

  /**
   * 记一条错误:开冷却+节流打日志。调用方仍可自行回退,这里只做可观测性。
   * @param {unknown} error 错误
   */
  reportError(error) {
    const settings = this.settings()
    const raw = error instanceof Error ? error.message : String(error)
    // 兜底再抹一次 Key:错误可能来自服务端回显,不能让它进日志或状态接口
    const message = redactSecret(raw, settings.apiKey)
    const at = this.now()
    this.lastError = { message, at }
    this.cooldownUntil = at + this.cooldownMs
    if (this.logger?.warn && at - this._lastLogAt >= ERROR_LOG_INTERVAL_MS) {
      this._lastLogAt = at
      this.logger.warn(`[global-memory] embedding 不可用,本次退回词法检索: ${message}`)
    }
  }

  /** 一次成功请求:清掉错误和冷却。 */
  reportSuccess() {
    this.lastError = null
    this.cooldownUntil = 0
  }

  /**
   * 标记错误是否已经处理过,避免同一次失败被多层重复记。
   * 取消、冷却、缓存未补齐不属于「服务坏了」,不触发冷却。
   * @param {any} error 错误
   * @param {AbortSignal} [signal] 外部取消信号
   */
  _reportOnce(error, signal) {
    if (!error || typeof error !== 'object') return error
    if (error.reported === true) return error
    if (signal?.aborted || error.code === 'embedding-warming' || error.code === 'embedding-cooling') {
      error.reported = true
      return error
    }
    this.reportError(error)
    error.reported = true
    return error
  }

  /** 当前生效的单次请求超时;recall 为 true 时再用更短上限封顶。 */
  _timeoutFor(settings, recall = false) {
    const base = this.timeoutOverride > 0 ? this.timeoutOverride : settings.timeoutMs
    return recall ? Math.min(base, EMBEDDING_RECALL_TIMEOUT_MS) : base
  }

  /** 当前生效的单批条数 */
  _batchSizeFor(settings) {
    return this.batchSizeOverride > 0 ? this.batchSizeOverride : settings.batchSize
  }

  /**
   * 调一次接口,批次太大被拒(400/413/422)且不止一条时对半拆开重试。
   * @param {string[]} texts 文本
   * @param {{ settings: any, timeoutMs: number, signal?: AbortSignal }} options
   * @returns {Promise<number[][]>}
   */
  async _embedBatch(texts, { settings, timeoutMs, signal }) {
    try {
      const out = await requestEmbeddings(texts, {
        endpoint: settings.endpoint,
        apiKey: settings.apiKey,
        model: settings.model,
        fetchImpl: this.fetchImpl,
        timeoutMs,
        signal,
      })
      return out.vectors
    } catch (error) {
      if (texts.length > 1 && !signal?.aborted && isBatchTooLargeError(error)) {
        const mid = Math.ceil(texts.length / 2)
        const left = await this._embedBatch(texts.slice(0, mid), { settings, timeoutMs, signal })
        const right = await this._embedBatch(texts.slice(mid), { settings, timeoutMs, signal })
        return [...left, ...right]
      }
      throw error
    }
  }

  /**
   * 读缓存:按条目文本找已有向量,顺带列出缺哪些。
   * @param {Array<{ text?: string }>} list 已过滤的条目
   * @param {any} settings 当前设置
   */
  _readCache(list, settings) {
    const table = this.getTable()
    if (!table) throw new Error('向量缓存表不可用')
    /** @type {Map<string, string>} 文本 → key */
    const keyOfText = new Map()
    /** @type {Map<string, number[]>} key → 向量 */
    const vectors = new Map()
    /** @type {Map<string, string>} 缺失 key → 文本 */
    const missing = new Map()
    for (const row of list) {
      const key = vectorCacheKey(settings.endpoint, settings.model, row.text)
      keyOfText.set(row.text, key)
      if (vectors.has(key)) continue
      const record = table.get(key)
      if (record && isVector(record.vector)) {
        vectors.set(key, record.vector)
      } else if (!missing.has(key)) {
        missing.set(key, row.text)
      }
    }
    const vectorOf = (row) => {
      if (!row || typeof row.text !== 'string') return null
      const key = keyOfText.get(row.text) || vectorCacheKey(settings.endpoint, settings.model, row.text)
      return vectors.get(key) || null
    }
    return { table, vectors, missing, vectorOf }
  }

  /**
   * 批量算向量(不走缓存,按批请求;批次过大被拒会自动拆半)。
   * @param {string[]} texts 文本数组
   * @param {{ signal?: AbortSignal, timeoutMs?: number, bypassCooldown?: boolean }} [options]
   * @returns {Promise<number[][]>} 与 texts 顺序一致的向量
   */
  async embedTexts(texts, options = {}) {
    const settings = await this._loadSettings()
    if (!settings.ready) throw new Error(embeddingReasonMessage(settings.reason))
    if (options.bypassCooldown !== true) this._throwIfCooling()
    const list = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : []
    if (list.length === 0) return []
    const timeoutMs =
      Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : this._timeoutFor(settings)
    const batchSize = this._batchSizeFor(settings)
    try {
      const vectors = []
      for (const part of chunk(list, batchSize)) {
        const partVectors = await this._embedBatch(part, { settings, timeoutMs, signal: options.signal })
        vectors.push(...partVectors)
      }
      this.reportSuccess()
      return vectors
    } catch (error) {
      this._reportOnce(error, options.signal)
      throw error
    }
  }

  /**
   * 保证一批条目都有缓存向量:缺的批量补算并写进 embeddings 表。
   *
   * @param {Array<{ id?: string, text?: string }>} rows 条目
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<(row: object) => number[] | null>} 按条目取向量的函数
   */
  async ensureVectors(rows, options = {}) {
    const settings = await this._loadSettings()
    if (!settings.ready) throw new Error(embeddingReasonMessage(settings.reason))
    this._throwIfCooling()
    return this._ensureVectors(rows, settings, options)
  }

  /**
   * ensureVectors 的内部实现:设置已经解析好,直接读缓存/补算。
   * @param {Array<{ id?: string, text?: string }>} rows 条目
   * @param {any} settings 已解析设置
   * @param {{ signal?: AbortSignal }} options
   */
  async _ensureVectors(rows, settings, options = {}) {
    const list = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r.text === 'string' && r.text.trim() !== '')
    const cache = this._readCache(list, settings)

    if (cache.missing.size > 0) {
      const batchSize = this._batchSizeFor(settings)
      const timeoutMs = this._timeoutFor(settings)
      try {
        const entries = [...cache.missing.entries()]
        for (const part of chunk(entries, batchSize)) {
          const outVectors = await this._embedBatch(
            part.map(([, text]) => text),
            { settings, timeoutMs, signal: options.signal },
          )
          const ts = this.now()
          for (let i = 0; i < part.length; i += 1) {
            const [key] = part[i]
            const vector = compactVector(outVectors[i])
            cache.vectors.set(key, vector)
            await cache.table.put(key, {
              id: key,
              model: settings.model,
              dim: vector.length,
              vector,
              updatedAt: ts,
            })
          }
        }
        this.reportSuccess()
      } catch (error) {
        this._reportOnce(error, options.signal)
        throw error
      }
    }

    return cache.vectorOf
  }

  /**
   * 后台补算候选池缺失的向量(不阻塞当前调用,失败只记冷却)。
   *
   * 同一时间只跑一个补算任务;跑完后当前调用里的条目都在缓存里了。
   * @param {Array<object>} rows 候选条目
   * @returns {Promise<void>} 补算结束时 resolve(从不 reject)
   */
  warm(rows) {
    if (this._warmPromise) return this._warmPromise
    const list = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r.text === 'string' && r.text.trim() !== '')
    if (list.length === 0) return Promise.resolve()
    const run = (async () => {
      try {
        // 先异步解析凭据与设置;未就绪或在冷却期就直接结束
        const settings = await this._loadSettings()
        if (!settings.ready || this.isCoolingDown()) return
        await this._ensureVectors(list, settings, {})
      } catch {
        /* ensureVectors 已经记过错误并打开冷却;后台任务不向外抛 */
      } finally {
        if (this._warmPromise === run) this._warmPromise = null
      }
    })()
    this._warmPromise = run
    return run
  }

  /**
   * 按语义召回(自动召回用)。
   *
   * 缓存没补齐时不等待补算,直接抛 `embedding-warming` 让调用方先走词法,
   * 同时在后台把缺失向量补上;下一次调用就能走向量。
   *
   * @param {string} query 查询文本
   * @param {Array<object>} rows 候选条目
   * @param {{ max?: number, minScore?: number, maxChars?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ rows: Array<object & { score: number }>, considered: number, dropped: number }>}
   */
  async recall(query, rows, options = {}) {
    const settings = await this._loadSettings()
    if (!settings.ready) throw new Error(embeddingReasonMessage(settings.reason))
    this._throwIfCooling()
    const list = Array.isArray(rows) ? rows : []
    if (list.length === 0) return { rows: [], considered: 0, dropped: 0 }
    try {
      const cache = this._readCache(list, settings)
      if (cache.missing.size > 0) {
        this.warm(list)
        throw warmingError()
      }
      const [queryVector] = await this.embedTexts([query], {
        signal: options.signal,
        timeoutMs: this._timeoutFor(settings, true),
      })
      return rankByVector(queryVector, list, cache.vectorOf, {
        minScore: options.minScore !== undefined ? options.minScore : settings.minScore,
        max: options.max,
        maxChars: options.maxChars !== undefined ? options.maxChars : RECALL_DEFAULT_MAX_CHARS,
      })
    } catch (error) {
      this._reportOnce(error, options.signal)
      throw error
    }
  }

  /**
   * 按语义检索(memory_search 兜底层用),阈值比自动召回松一档。
   *
   * @param {string} query 查询文本
   * @param {Array<object>} rows 候选条目
   * @param {{ max?: number, minScore?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ rows: Array<object & { score: number }>, considered: number, dropped: number }>}
   */
  async search(query, rows, options = {}) {
    const settings = await this._loadSettings()
    if (!settings.ready) throw new Error(embeddingReasonMessage(settings.reason))
    this._throwIfCooling()
    const list = Array.isArray(rows) ? rows : []
    if (list.length === 0) return { rows: [], considered: 0, dropped: 0 }
    try {
      const cache = this._readCache(list, settings)
      if (cache.missing.size > 0) {
        this.warm(list)
        throw warmingError()
      }
      const [queryVector] = await this.embedTexts([query], { signal: options.signal })
      const minScore =
        options.minScore !== undefined
          ? options.minScore
          : Math.max(0.1, settings.minScore - EMBEDDING_SEARCH_SLACK)
      return rankByVector(queryVector, list, cache.vectorOf, {
        minScore,
        max: options.max,
        maxChars: Number.MAX_SAFE_INTEGER,
      })
    } catch (error) {
      this._reportOnce(error, options.signal)
      throw error
    }
  }

  /**
   * 向量去重:看 text 是否和候选池里某条达到去重阈值。
   *
   * @param {string} text 待写入正文
   * @param {Array<object>} rows 候选池(同层已有条目)
   * @param {{ threshold?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ duplicate: false } | { duplicate: true, match: { id?: string, text: string, score: number } }>}
   */
  async findDuplicate(text, rows, options = {}) {
    const settings = await this._loadSettings()
    if (!settings.ready) throw new Error(embeddingReasonMessage(settings.reason))
    this._throwIfCooling()
    const list = Array.isArray(rows) ? rows : []
    if (list.length === 0) return { duplicate: false }
    try {
      const cache = this._readCache(list, settings)
      if (cache.missing.size > 0) {
        this.warm(list)
        throw warmingError()
      }
      const [queryVector] = await this.embedTexts([text], { signal: options.signal })
      const threshold = options.threshold !== undefined ? options.threshold : settings.dedupeMinScore
      return findVectorDuplicate(queryVector, list, cache.vectorOf, threshold)
    } catch (error) {
      this._reportOnce(error, options.signal)
      throw error
    }
  }

  /**
   * 测试连接:实际发一次最小 embedding 请求,回报维度、延迟与 key 来源。
   * 不受冷却期限制;成功会清掉上一次的错误和冷却。不抛错,失败以
   * `{ ok: false }` 返回给界面。
   *
   * @returns {Promise<{ ok: true, model: string, dim: number, latencyMs: number, endpoint: string, apiKeySource: string } | { ok: false, error: string, message: string }>}
   */
  async test() {
    const settings = await this._loadSettings()
    if (!settings.ready) {
      return { ok: false, error: settings.reason || 'not-ready', message: embeddingReasonMessage(settings.reason) }
    }
    const started = this.now()
    try {
      const [vector] = await this.embedTexts(['连接测试'], { bypassCooldown: true })
      return {
        ok: true,
        model: settings.model,
        dim: vector.length,
        latencyMs: Math.max(0, Math.round(this.now() - started)),
        endpoint: settings.endpoint,
        apiKeySource: settings.apiKeySource,
      }
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      const message = redactSecret(raw, settings.apiKey)
      return { ok: false, error: 'request-failed', message }
    }
  }
}
