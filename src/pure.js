/**
 * 纯函数层:不依赖 DSH,不碰文件系统,可独立单测。
 *
 * 这里放的是「一条记忆写进去之前要过哪些闸」和「条目怎么规范化」——
 * 插件主体(apply)只负责把 DSH 的事件接到这些函数上,判断逻辑全在这。
 *
 * @module @xeraph627/dsh-global-memory/src/pure
 */

/** 记忆条目正文的硬上限(字符)。超过就拒写,让模型自己压缩。 */
export const MAX_TEXT_CHARS = 2000

/** 一回合最多写入条数。 */
export const DEFAULT_MAX_WRITES_PER_TURN = 3

/** 注入提示的字数上限。 */
export const MAX_HINT_CHARS = 200

/** 相似度阈值:超过它视为重复,拒写。 */
export const DEDUPE_THRESHOLD = 0.9

/**
 * 合法分类白名单。分类只用来分桶展示,不参与检索权重。
 * 用户可以在设置页改条目的分类,但类别本身保持有限,避免标签碎片化。
 */
export const CATEGORIES = [
  'user',      // 关于主人:偏好、习惯、称呼、禁忌
  'project',   // 项目与环境:路径、命令、架构决定
  'rule',      // 长期规则:怎么说、怎么做、别做什么
  'fact',      // 事实:人物、事件、日期、结论
  'meme',      // 梗与名场面
  'other',     // 兜底
]

/** 分类的展示名(中文),只在插件内部兜底用,正式文案走 locale。 */
export const CATEGORY_LABELS = {
  user: '关于主人',
  project: '项目与环境',
  rule: '长期规则',
  fact: '事实',
  meme: '梗与名场面',
  other: '其它',
}

/**
 * 把任意输入规整成一个合法分类。
 * @param {unknown} value 原始输入
 * @returns {string} 白名单内的分类,兜底 `other`
 */
export function normalizeCategory(value) {
  if (typeof value !== 'string') return 'other'
  const key = value.trim().toLowerCase()
  return CATEGORIES.includes(key) ? key : 'other'
}

/**
 * 规范化正文:去首尾空白、折叠连续空行、截断到上限。
 * 不改变语义,只清掉排版噪声。
 * @param {unknown} value 原始正文
 * @returns {{ ok: boolean, text: string, reason?: string }}
 */
export function normalizeText(value) {
  if (typeof value !== 'string') return { ok: false, text: '', reason: 'empty' }
  const collapsed = value
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (collapsed === '') return { ok: false, text: '', reason: 'empty' }
  if (collapsed.length > MAX_TEXT_CHARS) {
    return { ok: false, text: collapsed, reason: 'too-long' }
  }
  return { ok: true, text: collapsed }
}

/**
 * 密钥/凭证扫描。宁可误杀也不要把 key 写进长期记忆——
 * 记忆是全 profile 共享的,一旦落盘就一直跟着用户。
 *
 * 命中任意一条就拒写,并告诉模型原因,让它换个说法或删掉那一段。
 * @param {string} text 正文
 * @returns {{ safe: boolean, hits: string[] }} 命中的模式名列表
 */
export function scanSecrets(text) {
  if (typeof text !== 'string' || text === '') return { safe: true, hits: [] }
  /** @type {Array<[string, RegExp]>} */
  const patterns = [
    ['openai-key', /\bsk-[A-Za-z0-9_-]{16,}/],
    ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}/],
    ['github-pat', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
    ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
    ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
    ['google-key', /\bAIza[0-9A-Za-z_-]{30,}/],
    ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/],
    ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['assigned-secret', /\b(?:password|passwd|secret|token|api[_-]?key|apikey)\s*[:=]\s*\S{8,}/i],
    ['bearer-header', /\bBearer\s+[A-Za-z0-9._-]{20,}/],
  ]
  const hits = []
  for (const [label, re] of patterns) {
    if (re.test(text)) hits.push(label)
  }
  return { safe: hits.length === 0, hits }
}

/**
 * 文本归一化,用于相似度比较:去空白、去标点、统一小写。
 * @param {string} text 原始文本
 * @returns {string} 归一化结果
 */
export function normalizeForCompare(text) {
  if (typeof text !== 'string') return ''
  return text
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[，。、；：！？""''（）【】《》,.;:!?"'()\[\]{}<>~`@#$%^&*+=|\\/-]/g, '')
}

/**
 * 把字符串切成 bigram 集合。中文没有天然空格,bigram 比按词切更稳。
 * @param {string} text 已归一化的文本
 * @returns {Set<string>} bigram 集合
 */
export function bigrams(text) {
  const set = new Set()
  if (text.length === 0) return set
  if (text.length === 1) {
    set.add(text)
    return set
  }
  for (let i = 0; i < text.length - 1; i++) set.add(text.slice(i, i + 2))
  return set
}

/**
 * Dice 系数相似度,取值 0..1。
 * @param {string} a 文本 a
 * @param {string} b 文本 b
 * @returns {number} 相似度
 */
export function similarity(a, b) {
  const na = normalizeForCompare(a)
  const nb = normalizeForCompare(b)
  if (na === '' && nb === '') return 1
  if (na === '' || nb === '') return 0
  if (na === nb) return 1
  const ga = bigrams(na)
  const gb = bigrams(nb)
  let shared = 0
  for (const g of ga) if (gb.has(g)) shared++
  return (2 * shared) / (ga.size + gb.size)
}

/**
 * 在一批已有条目里找和新正文重复的那条。
 * 只比正文,不比分类——同一条事实换个分类写进来仍是重复。
 * @param {string} text 待写入正文
 * @param {Array<{ id?: string, text?: string }>} existing 已有条目
 * @param {number} [threshold] 阈值
 * @returns {{ duplicate: boolean, match?: { id?: string, text?: string, score: number } }}
 */
export function findDuplicate(text, existing, threshold = DEDUPE_THRESHOLD) {
  let best = null
  for (const row of existing) {
    if (!row || typeof row.text !== 'string') continue
    const score = similarity(text, row.text)
    if (score >= threshold && (best === null || score > best.score)) {
      best = { id: row.id, text: row.text, score }
    }
  }
  return best === null ? { duplicate: false } : { duplicate: true, match: best }
}

/**
 * 生成一个条目 id:时间戳 + 随机后缀,天然按写入顺序排序,且不会撞。
 * @param {number} [now] 毫秒时间戳
 * @param {() => number} [rand] 随机源(测试可注入)
 * @returns {string} 形如 `20261208T230647-a1b2c3` 的 id
 */
export function makeEntryId(now = Date.now(), rand = Math.random) {
  const d = new Date(now)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  const stamp =
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  const suffix = Math.floor(rand() * 0xffffff).toString(16).padStart(6, '0')
  return `${stamp}-${suffix}`
}

/**
 * 按分类把条目分桶,桶内保持传入顺序(即写入顺序)。
 * @param {Array<{ category?: string, text?: string }>} rows 条目
 * @returns {Map<string, Array<object>>} 分类 → 条目
 */
export function bucketByCategory(rows) {
  const out = new Map()
  for (const cat of CATEGORIES) out.set(cat, [])
  for (const row of rows) {
    const cat = normalizeCategory(row?.category)
    out.get(cat).push(row)
  }
  // 空桶不占位置,但保留顺序
  for (const [cat, list] of out) if (list.length === 0) out.delete(cat)
  return out
}

/**
 * 把记忆正文拼成注入用的文本,并按字符预算截断。
 *
 * 截断策略:先按分类整块裁,裁到装不下就停,并在末尾明说省略了多少条——
 * 不要静默丢弃,模型需要知道记忆不完整。
 *
 * @param {Array<{ category?: string, text?: string }>} rows 条目
 * @param {{ budgetChars?: number, labels?: Record<string, string> }} [options]
 * @returns {{ text: string, included: number, omitted: number, truncated: boolean }}
 */
export function renderMemoryBlock(rows, options = {}) {
  const budget = Math.max(200, Number(options.budgetChars) || 4000)
  const labels = options.labels || CATEGORY_LABELS
  const valid = rows.filter((r) => r && typeof r.text === 'string' && r.text.trim() !== '')
  if (valid.length === 0) return { text: '', included: 0, omitted: 0, truncated: false }

  const buckets = bucketByCategory(valid)
  /** @type {string[]} */
  const parts = []
  let used = 0
  let included = 0
  let budgetExhausted = false

  for (const [cat, list] of buckets) {
    if (budgetExhausted) break
    const head = `【${labels[cat] || cat}】`
    /** @type {string[]} */
    const lines = []
    for (const row of list) {
      const line = `- ${row.text.trim()}`
      // +1 是换行
      if (used + head.length + line.length + 1 > budget) {
        budgetExhausted = true
        break
      }
      lines.push(line)
      used += line.length + 1
      included++
    }
    if (lines.length > 0) {
      parts.push(head + '\n' + lines.join('\n'))
      used += head.length + 1
    }
  }

  const omitted = valid.length - included
  let text = parts.join('\n\n')
  if (omitted > 0) {
    const note = `\n\n（还有 ${omitted} 条记忆没放进来:需要时用 memory_search 查）`
    text += note
  }
  return { text, included, omitted, truncated: omitted > 0 }
}

/**
 * 生成「记忆有更新」的增量提示正文。
 * 只报条数和分类,不带正文——正文一旦进提示就会每轮重复计费。
 * @param {Array<{ category?: string }>} newRows 本轮新增
 * @param {{ labels?: Record<string, string>, maxChars?: number }} [options]
 * @returns {string} 提示正文,没有新增时返回空串
 */
export function renderHint(newRows, options = {}) {
  const rows = Array.isArray(newRows) ? newRows.filter(Boolean) : []
  if (rows.length === 0) return ''
  const labels = options.labels || CATEGORY_LABELS
  const maxChars = Math.max(20, Number(options.maxChars) || MAX_HINT_CHARS)
  const counts = new Map()
  for (const row of rows) {
    const cat = normalizeCategory(row.category)
    counts.set(cat, (counts.get(cat) || 0) + 1)
  }
  const detail = [...counts.entries()]
    .map(([cat, n]) => `${labels[cat] || cat} ×${n}`)
    .join('、')
  const text =
    `【记忆更新】本轮之前新增 ${rows.length} 条长期记忆（${detail}）。\n` +
    `需要全文用 memory_search 查；和当前对话冲突时以当前对话为准。`
  return text.length <= maxChars ? text : text.slice(0, maxChars - 1) + '…'
}

/**
 * 从一条消息的 content 块里抽纯文本。
 *
 * 只要 text 块:reasoning 是模型的内心戏,不该进记忆;image/file 没有文字;
 * tool-call 的参数是代码不是结论。按钮记的是「这句回复值得记」,不是整条消息。
 * @param {unknown} blocks 消息的 content(数组或单个块)
 * @returns {string} 用空行连接的纯文本
 */
export function extractTextFromBlocks(blocks) {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== 'text') continue
    if (typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n\n').trim()
}

/**
 * 把一段回复裁成适合长期记忆的正文。
 *
 * 点「记住」记的是整条回复,而回复常常有引用块、大段代码、表格。
 * 这些内容放进跨会话记忆后,每轮注入都在为它们付 token,收益极低。
 * 所以:去掉围栏代码块与行内代码、去掉表格行、折叠空白,再按字数截断。
 *
 * 注意这不是「提炼」——提炼要模型,那是 AI 整理的事。这里只做无损语义的裁剪,
 * 裁完还要让用户能改(按钮写入后可在设置页编辑)。
 * @param {string} text 原始正文
 * @param {{ maxChars?: number }} [options]
 * @returns {{ text: string, truncated: boolean }} 裁剪结果
 */
export function condenseForMemory(text, options = {}) {
  const maxChars = Math.max(40, Number(options.maxChars) || 400)
  const source = typeof text === 'string' ? text : ''
  const condensed = source
    .replace(/\r\n?/g, '\n')
    // 围栏代码块整块丢掉(含 ```js / ~~~ 两种围栏)
    .replace(/^[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?^[ \t]*(?:```|~~~)[ \t]*$/gm, '')
    // 行内代码只留内容,去掉反引号
    .replace(/`([^`\n]+)`/g, '$1')
    // Markdown 表格行对长期记忆没意义
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, '')
    // 标题、列表前缀的符号留着无益
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (condensed === '') return { text: '', truncated: false }
  if (condensed.length <= maxChars) return { text: condensed, truncated: false }
  // 尽量在句子边界断开,断不开就硬截
  const slice = condensed.slice(0, maxChars)
  const boundary = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('\n'), slice.lastIndexOf('. '))
  const cut = boundary > maxChars * 0.5 ? slice.slice(0, boundary + 1) : slice
  return { text: cut.trim() + '…', truncated: true }
}
