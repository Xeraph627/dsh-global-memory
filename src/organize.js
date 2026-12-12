/**
 * AI 整理:把 raw 里的流水条目 + 现有 organized,交给模型合并成一份整齐的分类条目。
 *
 * 这个模块**不碰 DSH,也不直接调模型**——它只负责三件事:
 * 1. 把输入拼成提示词(prompt);
 * 2. 把模型吐回来的文本解析成条目列表(parse);
 * 3. 把解析结果和现有条目对账,给出「新增/合并/丢弃」的差异(diff),供用户核对。
 *
 * 真正的模型调用在 index.js 里,因为那需要宿主服务。这样拆开的好处是:
 * 解析和差异这些最容易出错的逻辑可以脱网单测。
 *
 * @module @xeraph627/dsh-global-memory/src/organize
 */

import { CATEGORIES, normalizeCategory, normalizeText, scanSecrets, MAX_TEXT_CHARS } from './pure.js'

/** 一次整理最多把一个条目写多长。比 MAX_TEXT_CHARS 松一点,合并后的条目本来就长。 */
export const ORGANIZE_MAX_ENTRY_CHARS = MAX_TEXT_CHARS

/** 一次整理最多产出多少条。防止模型失控吐几百条。 */
export const ORGANIZE_MAX_ENTRIES = 200

/** 送进模型的正文总预算(字符)。超了就按新旧截断,避免把上下文撑爆。 */
export const ORGANIZE_INPUT_BUDGET = 12000

/**
 * 整理时给模型的系统提示。
 *
 * 刻意写得很硬:模型的毛病不是不会整理,而是爱发挥——
 * 补出用户没说过的话、把「可能」写成「就是」、丢时间点。
 */
export const ORGANIZE_SYSTEM_PROMPT = buildOrganizePrompt()

/**
 * 按当前分类表生成整理提示词。
 *
 * 分类是可配置的,提示词里的第 6 条必须跟着变 —— 否则模型会按内置的
 * 六个分类输出,而用户自定义的分类永远用不上,整理完全落进兜底。
 *
 * @param {Array<{ name: string, label: string }>} [categories] 分类表
 * @returns {string} 系统提示词
 */
export function buildOrganizePrompt(categories) {
  const list = Array.isArray(categories) && categories.length > 0 ? categories : null
  const names = list ? list.map((c) => c.name) : ['user', 'project', 'rule', 'fact', 'meme', 'other']

  // 分类说明:自定义分类没有内置注释,就只列名字
  const described = list
    ? list.map((c) => (c.label && c.label !== c.name ? `${c.name}(${c.label})` : c.name)).join('、')
    : 'user(关于用户本人)、project(项目与环境)、rule(长期规则)、fact(事实)、meme(梗)、other'

  const example = names.length >= 2 ? `[{"category":"${names[0]}","text":"……"},{"category":"${names[1]}","text":"……"}]` : '[{"category":"other","text":"……"}]'

  return [
    '你是 DeepSeek Harness 的长期记忆整理器。用户会给你两组记忆:',
    '- 【已有】已经整理过的正式记忆,是长期有效的结论。',
    '- 【流水】近期零散记录的原始条目,可能重复、可能琐碎、可能过时。',
    '',
    '你的任务是产出一份新的正式记忆清单,要求:',
    '1. 合并重复与近似重复,把同一件事的多条流水合成一条完整表述。',
    '2. 新流水里出现的事实若与已有记忆冲突,以后来的为准,并在正文里说清现状(不要保留"以前是X后来是Y"的流水账,除非用户明确在意这个变化)。',
    '3. 只写确实有长期价值的内容:稳定偏好、禁忌、项目约定、长期规则、明确事实。一次性的事务性内容(今天做了什么、临时调试)直接丢弃。',
    '4. 绝对不许编造。原材料没说的信息一个字都不要加。不确定就写得保守。',
    '5. 每条独立成句、脱离上下文也能看懂,不要写"他""那个""上面说的"。',
    `6. 每条挂一个分类,只能从这些里选:${described}。不要自创分类名。`,
    '',
    `输出格式:只输出 JSON 数组,不要解释、不要代码块围栏。形如:`,
    example,
    '',
    `约束:最多 ${ORGANIZE_MAX_ENTRIES} 条,每条的 text 不超过 ${ORGANIZE_MAX_ENTRY_CHARS} 字。`,
  ].join('\n')
}

/**
 * 把一条记忆渲染成送进模型的一行。
 * @param {{ text: string, category?: string, locked?: boolean }} entry
 * @param {boolean} showMeta 是否带上分类/锁定标记
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {string}
 */
function renderLine(entry, showMeta, categories) {
  const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
  if (text === '') return ''
  if (!showMeta) return `- ${text}`
  const marks = []
  if (typeof entry?.category === 'string') marks.push(normalizeCategory(entry.category, categories))
  if (entry?.locked === true) marks.push('已锁定')
  return marks.length === 0 ? `- ${text}` : `- [${marks.join('/')}] ${text}`
}

/**
 * 按预算裁剪列表:从**旧到新**丢弃,保留最新的。
 *
 * 为什么丢旧的:流水是按时间追加的,最新的事实最可能推翻旧的;
 * 而「已有」那一组承载的是长期结论,不该被预算裁掉。
 *
 * @param {Array<object>} entries
 * @param {number} budget 剩余字符预算
 * @param {boolean} showMeta
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {{ lines: string[], used: number, dropped: number }}
 */
function takeWithinBudget(entries, budget, showMeta, categories) {
  const list = Array.isArray(entries) ? entries : []
  const lines = []
  let used = 0
  let dropped = 0
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const line = renderLine(list[i], showMeta, categories)
    if (line === '') continue
    if (used + line.length + 1 > budget) {
      dropped += i + 1
      break
    }
    lines.unshift(line)
    used += line.length + 1
  }
  return { lines, used, dropped }
}

/**
 * 拼出一次整理请求的用户消息正文。
 *
 * @param {object} input
 * @param {Array<{text:string,category?:string,locked?:boolean}>} input.organized 现有正式条目
 * @param {Array<{text:string,category?:string}>} input.raw 待整理的流水条目
 * @param {string} [input.instruction] 用户补充要求
 * @param {number} [input.budgetChars]
 * @param {Array<{ name: string, label: string }>} [input.categories] 当前分类表
 * @returns {{ text: string, includedRaw: number, droppedRaw: number }}
 */
export function buildOrganizeInput(input) {
  const organized = Array.isArray(input?.organized) ? input.organized : []
  const raw = Array.isArray(input?.raw) ? input.raw : []
  const budget = Math.max(1000, Number(input?.budgetChars) || ORGANIZE_INPUT_BUDGET)
  const categories = input?.categories

  const existing = takeWithinBudget(organized, Math.floor(budget * 0.4), true, categories)
  const flow = takeWithinBudget(raw, budget - existing.used, false, categories)

  const parts = []
  parts.push(existing.lines.length === 0 ? '【已有】\n(还没有整理过的记忆)' : `【已有】\n${existing.lines.join('\n')}`)
  parts.push(flow.lines.length === 0 ? '【流水】\n(没有新的流水条目)' : `【流水】\n${flow.lines.join('\n')}`)
  if (existing.dropped > 0) parts.push(`(已有记忆过多,省略了 ${existing.dropped} 条最旧的)`)
  if (flow.dropped > 0) parts.push(`(流水过多,省略了 ${flow.dropped} 条最旧的)`)
  const instruction = typeof input?.instruction === 'string' ? input.instruction.trim() : ''
  if (instruction !== '') parts.push(`【用户补充要求】\n${instruction}`)
  parts.push('现在输出整理后的完整 JSON 数组。')

  return { text: parts.join('\n\n'), includedRaw: flow.lines.length, droppedRaw: flow.dropped }
}

/**
 * 从模型输出里抠出 JSON 数组文本。
 *
 * 模型十次里有一次会包 ```json 围栏,或者前面来一句「好的,这是整理结果:」。
 * 这里做的是**宽容提取**而不是严格校验:先剥围栏,再找第一个 `[` 到最后一个 `]`。
 *
 * @param {string} text 模型原始输出
 * @returns {string} 可能的 JSON 片段(可能仍然不合法)
 */
export function extractJsonArray(text) {
  let out = typeof text === 'string' ? text.trim() : ''
  if (out === '') return ''
  // 剥 markdown 代码围栏(允许语言标注)
  out = out.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim()
  const start = out.indexOf('[')
  const end = out.lastIndexOf(']')
  if (start < 0 || end <= start) return ''
  return out.slice(start, end + 1)
}

/**
 * 解析整理结果。**严格**:任何一条不合法都整体拒绝。
 *
 * 为什么不像模型那样宽容:整理结果会整表替换正式记忆,
 * 半对半错比全错更危险——用户看到"成功"就不会逐条核对。
 *
 * @param {string} text 模型输出
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {{ ok: true, entries: Array<{text:string,category:string}> } | { ok: false, reason: string, detail?: string }}
 */
export function parseOrganizeResult(text, categories) {
  const json = extractJsonArray(text)
  if (json === '') return { ok: false, reason: 'no-json' }

  let data
  try {
    data = JSON.parse(json)
  } catch (error) {
    return { ok: false, reason: 'bad-json', detail: error instanceof Error ? error.message : String(error) }
  }
  // 不必再判 Array.isArray:extractJsonArray 只从 `[` 切到 `]`,解析出来必然是数组。
  if (data.length === 0) return { ok: true, entries: [] }
  if (data.length > ORGANIZE_MAX_ENTRIES) return { ok: false, reason: 'too-many', detail: String(data.length) }

  /** @type {Array<{text:string,category:string}>} */
  const entries = []
  /** @type {Set<string>} */
  const seen = new Set()

  for (let i = 0; i < data.length; i += 1) {
    const item = data[i]
    if (item === null || typeof item !== 'object') return { ok: false, reason: 'bad-item', detail: `#${i}` }
    const normalized = normalizeText(item.text)
    if (!normalized.ok) return { ok: false, reason: normalized.reason === 'too-long' ? 'too-long' : 'empty-text', detail: `#${i}` }
    if (normalized.text.length > ORGANIZE_MAX_ENTRY_CHARS) return { ok: false, reason: 'too-long', detail: `#${i}` }
    if (!scanSecrets(normalized.text).safe) return { ok: false, reason: 'secret', detail: `#${i}` }

    // 同一批里出现字面重复,静默去掉(这是模型的常见冗余,不值得整批失败)
    if (seen.has(normalized.text)) continue
    seen.add(normalized.text)

    entries.push({ text: normalized.text, category: normalizeCategory(item.category, categories) })
  }

  return { ok: true, entries }
}

/**
 * 计算草稿相对现状的差异,给用户核对用。
 *
 * @param {Array<{text:string,category?:string}>} draft 草稿条目
 * @param {Array<{text:string,category?:string,locked?:boolean}>} current 当前正式条目
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {{ added: number, kept: number, removed: number, lockedKept: number, byCategory: Record<string, number> }}
 */
export function diffOrganize(draft, current, categories) {
  const draftList = Array.isArray(draft) ? draft : []
  const currentList = Array.isArray(current) ? current : []
  const currentTexts = new Set(currentList.map((e) => (typeof e?.text === 'string' ? e.text.trim() : '')).filter(Boolean))

  let added = 0
  let kept = 0
  const byCategory = {}
  for (const entry of draftList) {
    const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
    if (text === '') continue
    if (currentTexts.has(text)) kept += 1
    else added += 1
    const cat = normalizeCategory(entry?.category, categories)
    byCategory[cat] = (byCategory[cat] || 0) + 1
  }

  const draftTexts = new Set(draftList.map((e) => (typeof e?.text === 'string' ? e.text.trim() : '')).filter(Boolean))
  let removed = 0
  let lockedKept = 0
  for (const entry of currentList) {
    const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
    if (text === '') continue
    if (draftTexts.has(text)) continue
    if (entry?.locked === true) lockedKept += 1
    else removed += 1
  }

  return { added, kept, removed, lockedKept, byCategory }
}

/**
 * 把锁定条目并回草稿。
 *
 * 用户手动锁定的条目(「记住」按钮写的、设置页改过的)不该被 AI 整理干掉,
 * 所以**无论模型有没有保留它们**,都按原文补回草稿。这是权威性边界:
 * 整理可以改写机器记的东西,不能改写用户亲手确认过的东西。
 *
 * @param {Array<{text:string,category?:string}>} draft
 * @param {Array<{text:string,category?:string,locked?:boolean}>} current
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {{ entries: Array<{text:string,category:string}>, restored: number }}
 */
export function reapplyLocked(draft, current, categories) {
  const list = Array.isArray(draft) ? draft.map((e) => ({ text: e.text, category: normalizeCategory(e.category, categories) })) : []
  const has = new Set(list.map((e) => e.text.trim()))
  let restored = 0
  for (const entry of Array.isArray(current) ? current : []) {
    if (entry?.locked !== true) continue
    const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
    if (text === '' || has.has(text)) continue
    list.push({ text, category: normalizeCategory(entry?.category, categories) })
    has.add(text)
    restored += 1
  }
  return { entries: list, restored }
}

/**
 * 草稿条目排序:按分类分组,组内保持原顺序。让设置页读起来顺。
 * @param {Array<{text:string,category?:string}>} entries
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {Array<{text:string,category:string}>}
 */
export function sortByCategory(entries, categories) {
  const names = Array.isArray(categories) && categories.length > 0 ? categories.map((c) => c.name) : CATEGORIES
  const order = new Map(names.map((c, i) => [c, i]))
  return (Array.isArray(entries) ? entries : [])
    .map((e, i) => ({ text: String(e?.text ?? '').trim(), category: normalizeCategory(e?.category, categories), i }))
    .filter((e) => e.text !== '')
    .sort((a, b) => (order.get(a.category) ?? 99) - (order.get(b.category) ?? 99) || a.i - b.i)
    .map(({ text, category }) => ({ text, category }))
}
