/**
 * 旧记忆导入:把「用户手上任意格式的一份旧记忆」拆成能写进 raw 的条目。
 *
 * 为什么不自动磁盘扫描:每个记忆插件存数据的文件名、目录、结构都不一样,
 * 去猜它们等于赌运气;猜错了就是静默丢数据,而且用户看不出来丢了什么。
 * 所以只做两件事 —— 用户给路径,或者用户直接粘文本,剩下的交给这里的解析器。
 *
 * 解析策略是「贪心尝试」:
 * 1. 能当 JSON 解 → 按已知结构抠(数组 / 对象数组 / 键值对象 / 带 memories 字段的包装)
 * 2. 不是 JSON → 按空行分段,再兜底按行切
 *
 * 所有路径都不抛错,解不出东西就返回空数组 + 原因,由调用方报给用户。
 *
 * @module @xeraph627/dsh-global-memory/src/import
 */

import { MAX_TEXT_CHARS, normalizeCategory, sanitizeCategoryName } from './pure.js'

/** 一次导入最多接受多少条。超出的部分丢弃并在结果里报数。 */
export const IMPORT_MAX_ENTRIES = 500

/** 单条导入正文的硬上限(比正常写入宽松一点,导入时截断而不是拒绝)。 */
export const IMPORT_MAX_ENTRY_CHARS = MAX_TEXT_CHARS

/**
 * 一条记忆在 JSON 里可能叫什么字段。不同插件的命名五花八门,
 * 这里按「越可能是正文的越靠前」排序,取第一个非空字符串。
 */
const TEXT_FIELDS = ['text', 'content', 'memory', 'body', 'value', 'note', 'fact', 'summary', 'title']

/** 分类字段的候选名。 */
const CATEGORY_FIELDS = ['category', 'type', 'kind', 'tag', 'bucket']

/** 可能装着条目数组的包装字段名。 */
const LIST_FIELDS = ['memories', 'entries', 'items', 'records', 'data', 'list', 'facts', 'notes']

/**
 * 从一个任意值里抠出正文字符串。
 * @param {any} value 候选
 * @returns {string} 正文(空串 = 抠不出)
 */
function textOf(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || typeof value !== 'object') return ''
  for (const field of TEXT_FIELDS) {
    const hit = value[field]
    if (typeof hit === 'string' && hit.trim() !== '') return hit.trim()
  }
  return ''
}

/**
 * 把外来条目里的分类名规整进当前配置。
 *
 * 和 `MemoryStore.cat` 的校验保持一致:开着 `allowNewCategories` 时,形状合法
 * 的表外名字原样保留(AI 自己长出来的分类不能因为导出再导入就变成 other);
 * 没开时表外一律归 `other`。
 *
 * @param {unknown} value 原始分类名
 * @param {{ allowed?: Array<{ name: string }>|string[], allowNewCategories?: boolean }} [options]
 * @returns {string} 分类名
 */
function importCategory(value, options = {}) {
  const allowed = options.allowed
  if (options.allowNewCategories === true) {
    const fresh = sanitizeCategoryName(value)
    if (fresh !== null) return fresh
  }
  return normalizeCategory(value, allowed)
}

/**
 * 从一个任意值里抠出分类。
 * @param {any} value 候选
 * @param {{ allowed?: Array<{ name: string }>|string[], allowNewCategories?: boolean }} [options]
 * @returns {string} 分类(兜底 other)
 */
function categoryOf(value, options = {}) {
  if (value === null || typeof value !== 'object') return 'other'
  for (const field of CATEGORY_FIELDS) {
    const hit = value[field]
    if (typeof hit === 'string' && hit.trim() !== '') return importCategory(hit, options)
  }
  return 'other'
}

/**
 * 条目级的两个标记:只认严格的 `true`,不是真值就不带字段。
 *
 * 没带标记的条目保持原来的 `{ text, category }` 形状,旧导出/别的插件给的
 * 文件解析出来不会凭空多出 `locked: false` 之类的东西。
 *
 * @param {any} node 单条对象
 * @param {{ locked?: boolean, noInject?: boolean }} entry 待写入的条目
 */
function copyEntryMarks(node, entry) {
  if (node.locked === true) entry.locked = true
  if (node.noInject === true) entry.noInject = true
}

/**
 * 把一条原始正文切成适合存的长度。导入时宁可截断也不丢,
 * 因为用户已经把东西交过来了,丢掉他也不知道。
 * @param {string} text 原始正文
 * @returns {string} 截断后的正文
 */
function clampText(text) {
  const collapsed = String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (collapsed.length <= IMPORT_MAX_ENTRY_CHARS) return collapsed
  return collapsed.slice(0, IMPORT_MAX_ENTRY_CHARS).trim()
}

/**
 * 尝试把输入当 JSON 解析。
 * @param {string} raw 原文
 * @returns {{ ok: boolean, value?: any }}
 */
function tryParseJson(raw) {
  const text = raw.trim()
  if (text === '') return { ok: false }
  // 只对看起来像 JSON 的输入尝试,避免把普通文本硬解出奇怪结果
  const first = text[0]
  if (first !== '[' && first !== '{') return { ok: false }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/**
 * 把解析出来的 JSON 值展开成待入队的条目。
 * 支持:数组、对象数组、包装对象、纯键值对象。
 * @param {any} value 已解析的 JSON
 * @param {{ allowed?: Array<{ name: string }>|string[], allowNewCategories?: boolean }} [options] 分类校验选项
 * @returns {Array<{ text: string, category: string, locked?: boolean, noInject?: boolean }>} 条目
 */
function entriesFromJson(value, options = {}) {
  const out = []

  /** 递归展开一个值。 */
  const walk = (node, depth) => {
    if (depth > 4 || node === null || node === undefined) return

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
      return
    }

    if (typeof node === 'string') {
      const text = clampText(node)
      if (text !== '') out.push({ text, category: 'other' })
      return
    }

    if (typeof node !== 'object') return

    // 包装对象:优先找列表字段
    for (const field of LIST_FIELDS) {
      const hit = node[field]
      if (Array.isArray(hit) || (hit && typeof hit === 'object')) {
        walk(hit, depth + 1)
        return
      }
    }

    // 单条对象
    const text = textOf(node)
    if (text !== '') {
      const clamped = clampText(text)
      if (clamped !== '') {
        const entry = { text: clamped, category: categoryOf(node, options) }
        // 自家导出格式带 locked / noInject:原样认回来,导入时才能回到正式层并保住标记
        copyEntryMarks(node, entry)
        out.push(entry)
      }
      return
    }

    // 没有可识别的正文字段 → 当成纯键值表:键是分类,值是条目
    for (const [key, val] of Object.entries(node)) {
      if (Array.isArray(val)) {
        const cat = importCategory(key, options)
        for (const item of val) {
          const t = clampText(textOf(item) || (typeof item === 'string' ? item : ''))
          if (t !== '') out.push({ text: t, category: cat })
        }
      } else if (typeof val === 'string' && val.trim() !== '') {
        const t = clampText(val)
        if (t !== '') out.push({ text: t, category: importCategory(key, options) })
      }
    }
  }

  walk(value, 0)
  return out
}

/**
 * 纯文本:先按空行分段;分段结果太少说明是逐行格式,退化成按行切。
 * @param {string} raw 原文
 * @returns {Array<{ text: string, category: string }>} 条目
 */
function entriesFromText(raw) {
  const text = String(raw).replace(/\r\n?/g, '\n').trim()
  if (text === '') return []

  // 先试空行分段
  const blocks = text
    .split(/\n\s*\n/)
    .map((s) => s.trim())
    .filter((s) => s !== '')

  // 只有一块(或者块数远少于行数)→ 说明是列表式文本,按行切
  const lines = text
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s !== '')

  const useLines = blocks.length <= 1 && lines.length > 1
  const chunks = useLines ? lines : blocks

  const out = []
  for (const chunk of chunks) {
    // 去掉常见的列表前缀:- * 1. 1、 等
    const stripped = chunk.replace(/^\s*(?:[-*+•]|\d+[.、)])\s*/, '').trim()
    if (stripped === '') continue
    const clamped = clampText(stripped)
    if (clamped !== '') out.push({ text: clamped, category: 'other' })
  }
  return out
}

/**
 * 解析一份旧记忆。
 *
 * 不抛错。失败的信号是 `entries` 为空 + `reason` 有值。
 *
 * @param {string} raw 原文(文件内容或用户粘贴的文本)
 * @param {{ categories?: Array<{ name: string }>|string[], allowNewCategories?: boolean }} [options]
 *   当前配置的分类表与 `allowNewCategories`。不传就按内置分类校验,和旧行为一致。
 * @returns {{ entries: Array<{ text: string, category: string, locked?: boolean, noInject?: boolean }>, reason?: string, dropped: number, format: string }}
 *   `dropped` 是超出上限被丢弃的条数;`format` 是识别到的格式(json / text / empty)。
 *   带 `locked` / `noInject` 的条目来自带标记的 JSON(例如本插件导出的备份)。
 */
export function parseLegacyMemory(raw, options = {}) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { entries: [], reason: 'empty-input', dropped: 0, format: 'empty' }
  }

  const parseOptions = {
    allowed: Array.isArray(options?.categories) ? options.categories : undefined,
    allowNewCategories: options?.allowNewCategories === true,
  }

  let entries = []
  let format = 'text'

  const parsed = tryParseJson(raw)
  if (parsed.ok) {
    format = 'json'
    entries = entriesFromJson(parsed.value, parseOptions)
    // JSON 解出来是空(比如 `{}`、`[]`)→ 退回按文本切,总比什么都没有强
    if (entries.length === 0) {
      entries = entriesFromText(raw)
      if (entries.length > 0) format = 'text'
    }
  } else {
    entries = entriesFromText(raw)
  }

  if (entries.length === 0) {
    return { entries: [], reason: 'nothing-parsed', dropped: 0, format }
  }

  // 批内去重(一模一样的正文只留第一条)
  const seen = new Set()
  const unique = []
  for (const entry of entries) {
    const key = entry.text
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(entry)
  }

  const dropped = Math.max(0, unique.length - IMPORT_MAX_ENTRIES)
  return {
    entries: unique.slice(0, IMPORT_MAX_ENTRIES),
    dropped,
    format,
  }
}
