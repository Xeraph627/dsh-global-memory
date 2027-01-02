/**
 * 记忆操作层:把「写一条 / 查 / 归档 / 整理」四个动作落到 Domain 的三张表上。
 *
 * 这一层不碰 DSH 事件,只接受一个已打开的 `Domain` 和一个操作者身份,
 * 所以它能在单测里用一个内存版 Domain 替身跑通。
 *
 * 两层设计:
 * - `raw` 是流水,只追加。模型随口记的东西都在这,允许乱、允许重复。
 * - `organized` 是整理过的正式条目。AI 整理产出、用户确认后才写进来。
 *   注入系统提示的内容**只来自 organized**,raw 只用来给整理当素材,
 *   这样用户始终能掌控「模型到底被告知了什么」。
 *
 * @module @xeraph627/dsh-global-memory/src/store
 */

import {
  MAX_TEXT_CHARS,
  findDuplicate,
  makeEntryId,
  categoryNames,
  normalizeCategory,
  normalizeCategoryList,
  sanitizeCategoryName,
  normalizeText,
  scanSecrets,
} from './pure.js'
import { buildIndex, selectRecall } from './recall.js'
import { organizeEntryKey } from './organize.js'

/**
 * `search` 兜底那层(词法近似)的最低分。
 *
 * 比自动召回的 0.25 低一档:这是模型明确知道自己要找什么才调的,
 * 多给几条让它自己筛,比回一句「没找到」把可能有用的东西挡在外面要好。
 */
export const SEARCH_FALLBACK_MIN_SCORE = 0.15

/** 写入被拒时的原因码。调用方据此拼给模型的提示语。 */
export const REJECT = {
  EMPTY: 'empty',
  TOO_LONG: 'too-long',
  SECRET: 'secret',
  DUPLICATE: 'duplicate',
  WRITE_LIMIT: 'write-limit',
}

/**
 * 计数器:每回合最多写 N 条。按 sessionId 记,回合结束由调用方 reset。
 * 放这里是因为它是「写入口」的一部分,不该散在插件主体里。
 */
export class WriteLimiter {
  /**
   * @param {number} max 每回合上限
   */
  constructor(max) {
    this.max = Math.max(1, Number(max) || 3)
    /** @type {Map<string, number>} */
    this.counts = new Map()
  }

  /**
   * 改每回合上限。设置页可以在运行时调,不用重建 limiter ——
   * 重建会把当前回合已用掉的额度一起忘掉,模型就能超发。
   * @param {number} max 新上限
   */
  setMax(max) {
    this.max = Math.max(1, Number(max) || 3)
  }

  /**
   * 尝试占用一个写入名额。
   * @param {string} turnKey 回合标识,一般用 `${sessionId}#${turn}`
   * @returns {boolean} 还有名额返回 true 并 +1
   */
  take(turnKey) {
    const used = this.counts.get(turnKey) || 0
    if (used >= this.max) return false
    this.counts.set(turnKey, used + 1)
    return true
  }

  /**
   * 退还一个名额。写被拒(重复、超长、含密钥)不该吃掉配额 ——
   * 模型换个说法重试是合理的,不该因为试错就把额度耗光。
   * @param {string} turnKey 回合标识
   */
  release(turnKey) {
    const used = this.counts.get(turnKey) || 0
    if (used <= 1) this.counts.delete(turnKey)
    else this.counts.set(turnKey, used - 1)
  }

  /**
   * 清掉一个回合的计数。回合结束时调用,避免 map 无限增长。
   * @param {string} turnKey 回合标识
   */
  reset(turnKey) {
    this.counts.delete(turnKey)
  }

  /** 清空所有计数(插件卸载时用)。 */
  clear() {
    this.counts.clear()
  }
}

/**
 * 记忆库。持有已打开的 Domain,对外只暴露语义化操作。
 */
export class MemoryStore {
  /**
   * @param {object} deps
   * @param {import('./domain.js').buildDomainSpec extends Function ? any : any} deps.domain 已打开的 Domain
   * @param {{ raw: string, organized: string, archive: string }} deps.tables 表名
   * @param {() => number} [deps.now] 时间源,测试可注入
   * @param {() => Array<{ name: string, label: string }>} [deps.categories]
   *   取当前生效的分类表。用函数而不是数组,是因为分类可以在设置页
   *   运行时改,存一份快照会读到旧值。
   * @param {() => boolean} [deps.allowNewCategories]
   *   是否允许表外的新分类名。开着时新名字会被接受而不是归到兜底。
   * @param {import('./embedding.js').EmbeddingIndex|null} [deps.embedder]
   *   可选的向量索引。开启后写入/晋升去重与 memory_search 兜底层改用它;
   *   请求失败时退回词法。不传保持纯词法行为。
   */
  constructor({ domain, tables, now = () => Date.now(), categories, allowNewCategories, embedder = null }) {
    this.domain = domain
    this.tables = tables
    this.now = now
    /** @type {() => Array<{ name: string, label: string }>} */
    this.categories = typeof categories === 'function' ? categories : () => normalizeCategoryList()
    /** @type {() => boolean} */
    this.allowNewCategories = typeof allowNewCategories === 'function' ? allowNewCategories : () => false
    /** @type {import('./embedding.js').EmbeddingIndex|null} */
    this.embedder = embedder || null
  }

  /**
   * 把分类规整到当前分类表内。
   *
   * `allowNewCategories` 开着时,形状合法的新名字原样接受 —— 这是「让 AI
   * 自己拓展分类」的实现点。注意仍然要过 `sanitizeCategoryName`:允许新名字
   * 不等于允许垃圾,否则模型能写进空白、超长、带特殊符号的分类名,界面分组
   * 和注入都会跟着坏掉。
   *
   * @param {unknown} value 原始分类
   * @returns {string} 合法分类名
   */
  cat(value) {
    if (this.allowNewCategories()) {
      const fresh = sanitizeCategoryName(value)
      if (fresh !== null) {
        const known = categoryNames(this.categories())
        if (known.includes(fresh)) return fresh
        // 新名字:接受,但兜底分类名要归位(它可能不在用户的自定义表里)
        return fresh
      }
    }
    return normalizeCategory(value, this.categories())
  }

  /** @returns {any} raw 表句柄 */
  get raw() {
    return this.domain.table(this.tables.raw)
  }

  /** @returns {any} organized 表句柄 */
  get organized() {
    return this.domain.table(this.tables.organized)
  }

  /** @returns {any} archive 表句柄 */
  get archive() {
    return this.domain.table(this.tables.archive)
  }

  /** @returns {any} embeddings 向量缓存表句柄 */
  get embeddings() {
    return this.domain.table(this.tables.embeddings || 'embeddings')
  }

  /**
   * 全部 organized 条目,按写入顺序。
   * @returns {Array<object>} 条目数组
   */
  listOrganized() {
    return [...this.organized.entries()]
      .map(([, v]) => v)
      .sort((a, b) => (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id)))
  }

  /**
   * 全部 raw 流水,按写入顺序。
   * @returns {Array<object>} 条目数组
   */
  listRaw() {
    return [...this.raw.entries()]
      .map(([, v]) => v)
      .sort((a, b) => (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id)))
  }

  /**
   * 全部归档条目,按时间。
   * @returns {Array<object>} 条目数组
   */
  listArchive() {
    return [...this.archive.entries()]
      .map(([, v]) => v)
      .sort((a, b) => (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id)))
  }

  /**
   * 写一条记忆。过四道闸:规范化 → 密钥扫描 → 去重 → 落表。
   *
   * 默认写 raw;`into: 'organized'` 时直接写正式条目(用户点「记住」走这条,
   * 因为它表达的是「这条我要」的明确意图,不该再等整理)。
   *
   * @param {object} input
   * @param {string} input.text 正文
   * @param {string} [input.category] 分类
   * @param {string} [input.origin] agent / user / organize
   * @param {string} [input.into] raw / organized,默认 raw
   * @param {string} [input.sessionId] 来源会话
   * @param {string} [input.profile] 来源 profile
   * @param {string} [input.messageId] 来源消息
   * @param {boolean} [input.locked] 是否锁住(不让整理覆盖)。只对正式条目有意义
   * @param {boolean} [input.noInject] 是否不首轮注入。只对正式条目有意义
   * @returns {Promise<{ ok: boolean, id?: string, reason?: string, detail?: any, entry?: object }>}
   */
  async write(input) {
    const normalized = normalizeText(input?.text)
    if (!normalized.ok) {
      return {
        ok: false,
        reason: normalized.reason === 'too-long' ? REJECT.TOO_LONG : REJECT.EMPTY,
        detail: normalized.reason === 'too-long' ? { limit: MAX_TEXT_CHARS, actual: normalized.text.length } : undefined,
      }
    }

    const secret = scanSecrets(normalized.text)
    if (!secret.safe) {
      return { ok: false, reason: REJECT.SECRET, detail: { hits: secret.hits } }
    }

    const into = input?.into === 'organized' ? 'organized' : 'raw'
    const pool = into === 'organized' ? this.listOrganized() : this.listRaw()
    // 去重:embedding 开启且可用时用向量相似度替代词法相似度;
    // 请求失败/超时退回词法,不让记忆写入因为第三方服务挂了而失效。
    let dup
    if (this.embedder && this.embedder.isActive()) {
      try {
        dup = await this.embedder.findDuplicate(normalized.text, pool)
      } catch {
        dup = findDuplicate(normalized.text, pool)
      }
    } else {
      dup = findDuplicate(normalized.text, pool)
    }
    if (dup.duplicate) {
      return { ok: false, reason: REJECT.DUPLICATE, detail: { id: dup.match.id, score: Number(dup.match.score.toFixed(3)) } }
    }

    const ts = this.now()
    const entry = {
      id: makeEntryId(ts),
      text: normalized.text,
      category: this.cat(input?.category),
      createdAt: ts,
      updatedAt: ts,
      origin: typeof input?.origin === 'string' ? input.origin : 'agent',
    }
    if (typeof input?.sessionId === 'string' && input.sessionId !== '') entry.sourceSessionId = input.sessionId
    if (typeof input?.profile === 'string' && input.profile !== '') entry.sourceProfile = input.profile
    if (typeof input?.messageId === 'string' && input.messageId !== '') entry.sourceMessageId = input.messageId
    // 两个标记只属于正式条目:raw 流水不认它们(待整理区既锁不住也不会注入)。
    // 所以只有写进 organized 时才落字段,写 raw 时传了也丢掉 —— 否则导入带标记的
    // 条目落到流水里,标记会被悄悄擦掉,备份就还原不回去了。
    if (into === 'organized') {
      if (input?.locked === true) entry.locked = true
      if (input?.noInject === true) entry.noInject = true
    }

    await this[into].put(entry.id, entry)
    return { ok: true, id: entry.id, entry }
  }

  /**
   * 检索的公共前半段:确定范围、分类过滤,先做整词子串那一层。
   *
   * 整词命中或无需检索(没给关键词)时直接返回 `{ done: result }`;
   * 否则返回 `{ fallback: ... }`,由同步/异步入口决定兜底层怎么走。
   * @private
   */
  _prepareSearch(query = {}) {
    const scope = query.scope === 'raw' || query.scope === 'organized' ? query.scope : 'all'
    const limit = Math.max(1, Math.min(200, Math.floor(Number(query.limit) || 20)))
    const terms = typeof query.text === 'string'
      ? query.text.trim().toLowerCase().split(/\s+/).filter(Boolean)
      : []
    const category = typeof query.category === 'string' && query.category.trim() !== ''
      ? this.cat(query.category)
      : null

    /** @type {Array<{ row: object, layer: string }>} */
    const pool = []
    if (scope === 'all' || scope === 'organized') {
      for (const row of this.listOrganized()) pool.push({ row, layer: 'organized' })
    }
    if (scope === 'all' || scope === 'raw') {
      for (const row of this.listRaw()) pool.push({ row, layer: 'raw' })
    }

    const filtered = pool.filter((item) => category === null || this.cat(item.row.category) === category)

    if (terms.length === 0) {
      filtered.sort((a, b) => {
        if (a.layer !== b.layer) return a.layer === 'organized' ? -1 : 1
        return (b.row.updatedAt || 0) - (a.row.updatedAt || 0)
      })
      return {
        done: {
          rows: filtered.slice(0, limit).map(({ row, layer }) => ({ ...row, layer })),
          total: filtered.length,
          scanned: pool.length,
        },
      }
    }

    // 第一层:整词子串。全部词都要命中。
    const exact = filtered.filter(({ row }) => {
      const hay = String(row.text || '').toLowerCase()
      return terms.every((t) => hay.includes(t))
    })

    if (exact.length > 0) {
      exact.sort((a, b) => {
        if (a.layer !== b.layer) return a.layer === 'organized' ? -1 : 1
        return (b.row.updatedAt || 0) - (a.row.updatedAt || 0)
      })
      return {
        done: {
          rows: exact.slice(0, limit).map(({ row, layer }) => ({ ...row, layer })),
          total: exact.length,
          scanned: pool.length,
        },
      }
    }

    /** @type {Map<string, string>} */
    const layerOf = new Map()
    for (const item of filtered) if (typeof item.row.id === 'string') layerOf.set(item.row.id, item.layer)
    return { fallback: { filtered, terms, limit, layerOf, scanned: pool.length } }
  }

  /**
   * 词法近似兜底层(第二层)。整词一个都没命中时用 bigram + IDF 打分。
   * @private
   */
  _searchLexicalFallback({ filtered, terms, limit, layerOf, scanned }) {
    const text = terms.join(' ')
    const index = buildIndex(filtered.map((item) => item.row))
    const picked = selectRecall(text, filtered.map((item) => item.row), {
      max: limit,
      // 兜底这层的门槛比自动召回低:这是模型主动查,宁可多给几条让它自己挑,
      // 也不能回一句「没找到」把可能有用的东西挡在外面。
      minScore: SEARCH_FALLBACK_MIN_SCORE,
      maxChars: Number.MAX_SAFE_INTEGER,
      index,
    })
    return {
      rows: picked.rows.map((row) => ({ ...row, layer: layerOf.get(row.id) || 'organized' })),
      total: picked.rows.length,
      scanned,
    }
  }

  /**
   * 检索(同步,纯词法)。先 organized 再 raw。
   *
   * 检索做两层,因为**中文没有词边界,整词子串匹配会大面积漏召回**:
   *
   * 1. **整词子串**(先试):查询里每个词都得原样出现在正文里。这层很准,
   *    对「Easy-Converter」「node --test」这类专有名词和命令最有效。
   * 2. **词法近似**(兜底):整词一个都没命中时,退到 `src/recall.js` 那套
   *    bigram + IDF 打分。「记忆插件怎么召回」这种改写查不到原句,但和
   *    「记忆插件的自动召回功能」共享足够多的 gram,能捞出来。
   *
   * 不直接全用近似打分是有意的:整词命中的精度明显更高,而 `memory_search`
   * 是模型主动调的、明确知道自己要找什么,给它最准的结果比给最全的更有用。
   *
   * @param {object} query
   * @param {string} [query.text] 关键词,空格分隔多词全命中
   * @param {string} [query.category] 只看某分类
   * @param {string} [query.scope] organized / raw / all,默认 all
   * @param {number} [query.limit] 条数上限,默认 20
   * @returns {{ rows: Array<object>, total: number, scanned: number }}
   */
  search(query = {}) {
    const prepared = this._prepareSearch(query)
    if (prepared.done) return prepared.done
    return this._searchLexicalFallback(prepared.fallback)
  }

  /**
   * 异步检索:整词层与 `search` 完全一致,兜底层在 embedding 可用时走向量,
   * 不可用(未开启/未配置/请求失败)时退回词法近似。
   *
   * 语义兜底返回零条时**不**再跑词法 —— 向量已经给出判断,词法只做服务
   * 不可用时的兜底,不做第二意见。
   *
   * @param {object} query 同 search
   * @returns {Promise<{ rows: Array<object>, total: number, scanned: number }>}
   */
  async searchAsync(query = {}) {
    const prepared = this._prepareSearch(query)
    if (prepared.done) return prepared.done
    const ctx = prepared.fallback
    if (this.embedder && this.embedder.isActive()) {
      try {
        const picked = await this.embedder.search(ctx.terms.join(' '), ctx.filtered.map((item) => item.row), {
          max: ctx.limit,
        })
        return {
          rows: picked.rows.map((row) => ({ ...row, layer: ctx.layerOf.get(row.id) || 'organized' })),
          total: picked.rows.length,
          scanned: ctx.scanned,
        }
      } catch {
        // EmbeddingIndex 内部已经记过错误日志;这里退回词法兜底
      }
    }
    return this._searchLexicalFallback(ctx)
  }

  /**
   * 批量写入(旧记忆导入走这条)。
   *
   * 和 `write` 的区别:单条被拒**不**中断整批,而是记进 `rejected`。
   * 导入的是用户手上的存量数据,一批几百条里有一两条重复/超长很正常,
   * 为了一条把其余全丢掉才是真的糟。这一点和 AI 整理的全批拒绝相反 ——
   * 整理结果是模型生成的,用户不会逐条核;导入的是用户自己的东西,
   * 少了哪条他看得出来。
   *
   * 条目标记(`locked` / `noInject`)原样透传给 `write`,由它决定落不落盘:
   * 只有 `into: 'organized'` 才保留,写 raw 流水时一律丢掉。
   *
   * @param {Array<{ text: string, category?: string, locked?: boolean, noInject?: boolean }>} entries 待写条目
   * @param {{ into?: string, origin?: string }} [options] 落层与来源
   * @returns {Promise<{ ok: boolean, written: number, rejected: number, reasons: Record<string, number>, ids: string[] }>}
   */
  async writeMany(entries, options = {}) {
    const list = Array.isArray(entries) ? entries : []
    const into = options.into === 'organized' ? 'organized' : 'raw'
    const origin = typeof options.origin === 'string' ? options.origin : 'import'

    let written = 0
    /** @type {Record<string, number>} */
    const reasons = {}
    /** @type {string[]} */
    const ids = []

    for (const item of list) {
      const r = await this.write({
        text: item?.text,
        category: item?.category,
        locked: item?.locked === true,
        noInject: item?.noInject === true,
        into,
        origin,
      })
      if (r.ok) {
        written += 1
        if (r.id) ids.push(r.id)
      } else {
        const key = String(r.reason || 'unknown')
        reasons[key] = (reasons[key] || 0) + 1
      }
    }

    return { ok: written > 0, written, rejected: list.length - written, reasons, ids }
  }

  /**
   * 归档:从 organized 拿掉,放进 archive。文件不删,可恢复。
   * @param {string} id 条目 id
   * @returns {Promise<{ ok: boolean, reason?: string, entry?: object }>}
   */
  async archiveEntry(id) {
    const key = String(id || '')
    if (key === '') return { ok: false, reason: 'missing-id' }
    const found = this.organized.get(key)
    if (found === undefined) {
      const inRaw = this.raw.get(key)
      if (inRaw === undefined) return { ok: false, reason: 'not-found' }
      await this.raw.delete(key)
      await this.archive.put(inRaw.id, { ...inRaw, updatedAt: this.now() })
      return { ok: true, entry: inRaw }
    }
    await this.organized.delete(key)
    const archived = { ...found, updatedAt: this.now() }
    await this.archive.put(archived.id, archived)
    return { ok: true, entry: archived }
  }

  /**
   * 彻底删除一条记忆。**不可恢复。**
   *
   * 三张表都找一遍:归档页要能删归档条目,但同一个入口删 organized / raw
   * 也说得通,分开做两套没有意义。
   *
   * 为什么不在这里留一份副本:删除的语义就是「我不要了」。偷偷留一份
   * 会让用户以为删干净了,那是更坏的结果。想要后悔药就用归档,别用删除。
   *
   * @param {string} id 条目 id
   * @returns {Promise<{ ok: boolean, reason?: string, entry?: object, from?: string }>}
   */
  async deleteEntry(id) {
    const key = String(id || '')
    if (key === '') return { ok: false, reason: 'missing-id' }

    const tables = [
      ['organized', this.organized],
      ['raw', this.raw],
      ['archive', this.archive],
    ]
    for (const [label, table] of tables) {
      const found = table.get(key)
      if (found === undefined) continue
      await table.delete(key)
      return { ok: true, entry: found, from: label }
    }
    return { ok: false, reason: 'not-found' }
  }

  /**
   * 更新一条条目(用户手改正文/分类走这条)。**两张表都认**:正式条目和待整理流水。
   *
   * 为什么必须连 raw 一起认:设置页「待整理」页签的卡片上也有「编辑」,
   * 但只查 organized 的话,那条记录其实躺在 raw 里 → 查不到 → 路由报 404,
   * 用户看到的就是「保存失败: HTTP 404」,而界面上明明什么都没错。
   *
   * 层与层的差别只有 `locked` 和 `noInject` 这两个「条目标记」:
   * - organized:手改过的条目自动 `locked: true`,免得下次 AI 整理把它改回去。
   * - raw:两个标记都不认。整理只读 raw 当素材、不负责改写它,「别让整理动这条」
   *   在那儿不存在;raw 也**永远不注入**,「不首轮注入」在那儿是恒真的废话。
   *   传进来就顺手擦掉,免得留下没人看、也没人认的脏标记。
   *
   * `noInject` 在 organized 上是个例外:**单独切换它不算「手改正文」**,
   * 不该顺手把条目锁住。「这条不注入」是个展示策略,不是对内容的确认;
   * 顺手加锁会让用户以为自己动过内容,之后 AI 整理也再碰不了这条,那就过了。
   *
   * @param {string} id 条目 id
   * @param {{ text?: string, category?: string, locked?: boolean, noInject?: boolean }} patch 改动
   * @returns {Promise<{ ok: boolean, reason?: string, detail?: any, entry?: object, layer?: string }>}
   */
  async updateEntry(id, patch = {}) {
    const key = String(id || '')
    if (key === '') return { ok: false, reason: 'missing-id' }

    // 先正式条目、再流水。两边都可能命中同一个 id 的概率是 0(id 带时间戳+随机段),
    // 所以不需要处理「同时存在」。
    const inOrganized = this.organized.get(key)
    const layer = inOrganized !== undefined ? 'organized' : this.raw.get(key) !== undefined ? 'raw' : null
    if (layer === null) return { ok: false, reason: 'not-found' }
    const current = layer === 'organized' ? inOrganized : this.raw.get(key)

    const next = { ...current }
    if (patch.text !== undefined) {
      const normalized = normalizeText(patch.text)
      if (!normalized.ok) {
        return { ok: false, reason: normalized.reason === 'too-long' ? REJECT.TOO_LONG : REJECT.EMPTY }
      }
      const secret = scanSecrets(normalized.text)
      if (!secret.safe) return { ok: false, reason: REJECT.SECRET, detail: { hits: secret.hits } }
      next.text = normalized.text
    }
    if (patch.category !== undefined) next.category = this.cat(patch.category)

    if (layer === 'organized') {
      if (patch.locked !== undefined) next.locked = patch.locked === true
      // 内容真的变了才自动加锁。只改 noInject 时 locked 保持不变。
      else if (patch.text !== undefined || patch.category !== undefined) next.locked = true

      if (patch.noInject !== undefined) {
        if (patch.noInject === true) next.noInject = true
        else delete next.noInject
      }
    } else {
      // 待整理区两个标记都不认,顺手擦掉历史遗留的
      delete next.locked
      delete next.noInject
    }

    next.updatedAt = this.now()

    await this[layer].put(key, next)
    return { ok: true, entry: next, layer }
  }

  /**
   * 把一条「待整理」流水直接提升为正式条目。
   *
   * 这是给「模型调不动的时候」准备的手动通路:用户自己判断这条值不值得
   * 进正式层,不需要 AI 整理。所以它走的是和「记住」一样的语义 ——
   * 用户亲手确认过,写入即 `locked: true`,以后 AI 整理不许改它。
   *
   * 和 write({into:'organized'}) 的区别:那条是「新增」,这条是「搬家」,
   * 成功后要把 raw 里的原件删掉,否则同一件事会在待整理区再出现一次,
   * 用户会以为没搬成。
   *
   * @param {string} id 待整理条目的 id
   * @param {{ text?: string, category?: string }} [patch] 顺带改正文/分类
   * @returns {Promise<{ ok: boolean, reason?: string, detail?: any, entry?: object }>}
   */
  async promoteRaw(id, patch = {}) {
    const key = String(id || '')
    if (key === '') return { ok: false, reason: 'missing-id' }
    const source = this.raw.get(key)
    if (source === undefined) return { ok: false, reason: 'not-found' }

    // 用户在界面上可能改过正文/分类,照样过闸:规范化 + 密钥扫描。
    // 这一步不能省 —— 手动晋升绕过了 AI 整理,但绕不过写入的基本约束。
    const rawText = patch.text !== undefined ? patch.text : source.text
    const normalized = normalizeText(rawText)
    if (!normalized.ok) {
      return { ok: false, reason: normalized.reason === 'too-long' ? REJECT.TOO_LONG : REJECT.EMPTY }
    }
    const secret = scanSecrets(normalized.text)
    if (!secret.safe) return { ok: false, reason: REJECT.SECRET, detail: { hits: secret.hits } }

    // 去重:正式层已经有同一条了就别再塞一遍。用户手动操作更要防这个,
    // 因为重复的正式条目会一起被注入,白白占上下文。
    // embedding 开启且可用时按向量相似度判,失败退回词法。
    const existing = this.listOrganized()
    let dup
    if (this.embedder && this.embedder.isActive()) {
      try {
        dup = await this.embedder.findDuplicate(normalized.text, existing)
      } catch {
        dup = findDuplicate(normalized.text, existing)
      }
    } else {
      dup = findDuplicate(normalized.text, existing)
    }
    if (dup.duplicate) {
      return { ok: false, reason: REJECT.DUPLICATE, detail: { match: dup.match } }
    }

    const now = this.now()
    const entry = {
      id: makeEntryId(now),
      text: normalized.text,
      category: this.cat(patch.category !== undefined ? patch.category : source.category),
      createdAt: now,
      updatedAt: now,
      origin: 'user',
      locked: true,
    }
    // 来源信息跟着搬,方便以后回溯这条是从哪台机器/profile 来的
    if (typeof source.sourceProfile === 'string' && source.sourceProfile !== '') {
      entry.sourceProfile = source.sourceProfile
    }
    if (typeof source.sourceSessionId === 'string' && source.sourceSessionId !== '') {
      entry.sourceSessionId = source.sourceSessionId
    }
    await this.organized.put(entry.id, entry)
    // 搬完把原件从 raw 拿掉。放在 organized 写成功之后 —— 反过来的话,
    // 中途失败就成了「流水没了、正式条目也没有」,那是最坏的结果。
    await this.raw.delete(key)
    return { ok: true, entry }
  }

  /**
   * 用一批条目整表替换 organized。AI 整理确认后保存走这条。
   *
   * 实现是「先删后写」而不是「diff 后增量」:整理会改 id、合并多条、
   * 拆开一条,增量对齐的复杂度不值得,而整表替换是事务性最清楚的语义。
   * 会先把上一代快照压进 global.organizationGenerations,保证能回滚。
   *
   * @param {Array<{ text: string, category?: string }>} entries 新条目
   * @param {{ by?: string, keepGenerations?: number, origin?: string }} [options]
   * @returns {Promise<{ ok: boolean, reason?: string, written?: number, generationId?: string }>}
   */
  async replaceOrganized(entries, options = {}) {
    const list = Array.isArray(entries) ? entries : []
    const keep = Math.max(1, Math.min(20, Math.floor(Number(options.keepGenerations) || 5)))
    const now = this.now()

    // 先把现有的 noInject 标记记下来,整理后按正文对回去。
    // 为什么不挂在 locked 上:标「不注入」不是对内容的确认,不该让 AI 整理
    // 从此碰不了这条。但标记本身是用户的决定,整理一次就丢也太糙了 ——
    // 所以跟着正文走:能对上原条就保留,对不上(正文被改写)就自然失效。
    const previous = this.listOrganized()
    const flagByText = new Map()
    for (const row of previous) {
      if (row?.noInject === true && typeof row.text === 'string') flagByText.set(row.text.trim(), true)
    }

    // 先校验全部条目,一条不合法就整体不写 —— 整理结果要么全对要么全不动。
    /** @type {Array<object>} */
    const prepared = []
    for (const raw of list) {
      const normalized = normalizeText(raw?.text)
      if (!normalized.ok) {
        return { ok: false, reason: normalized.reason === 'too-long' ? REJECT.TOO_LONG : REJECT.EMPTY, detail: { text: String(raw?.text ?? '').slice(0, 80) } }
      }
      const secret = scanSecrets(normalized.text)
      if (!secret.safe) {
        return { ok: false, reason: REJECT.SECRET, detail: { hits: secret.hits, text: normalized.text.slice(0, 80) } }
      }
      const entry = {
        id: makeEntryId(now),
        text: normalized.text,
        category: this.cat(raw?.category),
        createdAt: now,
        updatedAt: now,
        origin: typeof options.origin === 'string' ? options.origin : 'organize',
      }
      // 正文一字不差 = 还是同一条,标记跟着走
      if (flagByText.has(normalized.text)) entry.noInject = true
      prepared.push(entry)
    }

    // 压快照:保留当前 organized 全量,供回滚
    const global = this.domain.global
    const state = global.get()
    const generations = Array.isArray(state?.organizationGenerations) ? [...state.organizationGenerations] : []
    const generationId = `gen-${makeEntryId(now)}`
    generations.push({ id: generationId, createdAt: now, entries: previous, by: options.by || 'user' })
    while (generations.length > keep) generations.shift()

    // 删旧写新
    const existingKeys = [...this.organized.keys()]
    if (existingKeys.length > 0) await this.organized.deleteMany(existingKeys)
    for (const entry of prepared) await this.organized.put(entry.id, entry)

    await global.set({ ...state, lastOrganizedAt: now, organizationGenerations: generations })
    return { ok: true, written: prepared.length, generationId }
  }

  /**
   * 整理之后处置 raw 流水。
   *
   * 为什么需要这个:整理只读 raw 当素材,读完不消费,于是下次整理会把
   * 同一批流水再喂一遍,模型反复加工已经整理过的内容,越整越啰嗦。
   *
   * 三种去向:
   * - `keep`   不动。适合「流水还想留着当证据」的人。
   * - `archive` 挪进 archive。默认值 —— 素材收起来但不丢,随时能翻回来。
   * - `delete`  真删。**不可恢复**,只给明确知道自己在干什么的人。
   *
   * 注意这只影响 raw,不碰 organized;回退(rollbackTo)只回滚 organized,
   * 所以归档/删除 raw 不会让回退失效 —— 但删掉的那些流水确实回不来。
   *
   * **只处置这次真的送进模型的流水。** 预算不够时有一部分流水没被带进
   * 提示词,模型没见过它们;把它们一起归档/删除等于无声丢掉从没被整理过
   * 的东西。调用方传 `includedKeys` 时只动这些,其余原样留在 raw 等下次;
   * 不传(旧调用方/测试)则照旧处置全部。
   *
   * @param {'keep'|'archive'|'delete'} disposition 去向
   * @param {{ includedKeys?: string[] }} [options] 本次送进模型的流水 key
   * @returns {Promise<{ ok: boolean, disposition: string, moved: number, kept: number }>}
   */
  async disposeRawAfterOrganize(disposition, options = {}) {
    const all = this.listRaw()
    const mode = disposition === 'archive' || disposition === 'delete' ? disposition : 'keep'
    const allowed = Array.isArray(options?.includedKeys) ? new Set(options.includedKeys) : null
    const rows = allowed === null ? all : all.filter((row) => allowed.has(organizeEntryKey(row)))
    if (mode === 'keep' || rows.length === 0) {
      return { ok: true, disposition: mode, moved: 0, kept: all.length }
    }

    const now = this.now()
    if (mode === 'archive') {
      for (const row of rows) {
        // 打上来源标记,方便以后认出「这批是整理时收起来的」
        await this.archive.put(row.id, { ...row, updatedAt: now, archivedBy: 'organize' })
      }
    }
    // delete 和 archive 都要把处置过的流水从 raw 拿掉;moved 报的是「处理掉了几条」,
    // 两种去向都算 —— 调用方要能知道这次动了几条。
    const keys = rows.map((row) => row.id)
    if (keys.length > 0) await this.raw.deleteMany(keys)
    return { ok: true, disposition: mode, moved: rows.length, kept: this.raw.size }
  }

  /**
   * 回滚到某一代整理结果。
   * @param {string} generationId 代号
   * @returns {Promise<{ ok: boolean, reason?: string, restored?: number }>}
   */
  async rollbackTo(generationId) {
    const state = this.domain.global.get()
    const generations = Array.isArray(state?.organizationGenerations) ? state.organizationGenerations : []
    const target = generations.find((g) => g.id === generationId)
    if (target === undefined) return { ok: false, reason: 'generation-not-found' }

    const existingKeys = [...this.organized.keys()]
    if (existingKeys.length > 0) await this.organized.deleteMany(existingKeys)
    for (const entry of target.entries || []) {
      if (entry && typeof entry.id === 'string') await this.organized.put(entry.id, entry)
    }
    await this.domain.global.set({
      ...state,
      lastOrganizedAt: this.now(),
      // 回滚本身不产生新代;把已回滚的那代之后的分支丢掉没有意义(用户可能想再回来),
      // 所以只更新时间戳。
    })
    return { ok: true, restored: (target.entries || []).length }
  }

  /**
   * 列出可回退的快照(最新在前)。只给元信息 —— 正文可能有几百条,
   * 界面只需要「什么时候、几条」就能让用户决定回不退。
   * @returns {Array<{ id: string, createdAt: number, count: number, by: string }>}
   */
  listGenerations() {
    const state = this.domain.global.get()
    const generations = Array.isArray(state?.organizationGenerations) ? state.organizationGenerations : []
    return generations
      .map((g) => ({
        id: String(g?.id || ''),
        createdAt: Number(g?.createdAt) || 0,
        count: Array.isArray(g?.entries) ? g.entries.length : 0,
        by: typeof g?.by === 'string' ? g.by : 'user',
      }))
      .filter((g) => g.id !== '')
      .reverse()
  }

  /** @returns {{ lastOrganizedAt: number, generations: number, organizedCount: number, rawCount: number, archiveCount: number }} */
  stats() {
    const state = this.domain.global.get()
    const generations = Array.isArray(state?.organizationGenerations) ? state.organizationGenerations.length : 0
    return {
      lastOrganizedAt: Number(state?.lastOrganizedAt) || 0,
      generations,
      organizedCount: this.organized.size,
      rawCount: this.raw.size,
      archiveCount: this.archive.size,
    }
  }
}
