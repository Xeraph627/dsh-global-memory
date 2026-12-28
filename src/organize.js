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

import { CATEGORIES, normalizeCategory, normalizeForCompare, normalizeText, scanSecrets, similarity, MAX_TEXT_CHARS } from './pure.js'

/** 一次整理最多把一个条目写多长。比 MAX_TEXT_CHARS 松一点,合并后的条目本来就长。 */
export const ORGANIZE_MAX_ENTRY_CHARS = MAX_TEXT_CHARS

/** 一次整理最多产出多少条。防止模型失控吐几百条。 */
export const ORGANIZE_MAX_ENTRIES = 200

/** 送进模型的正文总预算(字符)。超了就按新旧截断,避免把上下文撑爆。 */
export const ORGANIZE_INPUT_BUDGET = 12000

/** 用户补充的整理要求最多多长(字符)。防止把一整篇需求塞进提示词。 */
export const ORGANIZE_INSTRUCTION_MAX = 2000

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
    '7. 用户可能附带补充要求(如「精简记忆」「合并相关度高的条目」)。在不违反以上规则的前提下,优先按补充要求整理。',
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
/**
 * 条目的稳定标识,用来对「这一条到底送没送进模型」。
 * 优先 id;没有 id(纯函数测试里手造的合成条目)退回正文。
 *
 * @param {{ id?: string, text?: string }} entry
 * @returns {string}
 */
export function organizeEntryKey(entry) {
  const id = typeof entry?.id === 'string' ? entry.id : ''
  if (id !== '') return `id:${id}`
  return `text:${typeof entry?.text === 'string' ? entry.text.trim() : ''}`
}

/**
 * 把列表按预算装进提示词里,从**旧到新**丢弃、保留最新的。
 *
 * @param {Array<object>} entries
 * @param {number} budget 剩余字符预算
 * @param {boolean} showMeta
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {{ lines: string[], used: number, dropped: number, includedKeys: string[] }}
 */
function takeWithinBudget(entries, budget, showMeta, categories) {
  const list = Array.isArray(entries) ? entries : []
  const lines = []
  const includedKeys = []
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
    includedKeys.unshift(organizeEntryKey(list[i]))
    used += line.length + 1
  }
  return { lines, used, dropped, includedKeys }
}

/**
 * 拼出一次整理请求的用户消息正文。
 *
 * @param {object} input
 * @param {Array<{text:string,category?:string,locked?:boolean}>} input.organized 现有正式条目
 * @param {Array<{text:string,category?:string}>} input.raw 待整理的流水条目
 * @param {string} [input.instruction] 用户补充的整理要求(如「精简记忆」),附在提示词末尾,超长截断
 * @param {number} [input.budgetChars]
 * @param {Array<{ name: string, label: string }>} [input.categories] 当前分类表
 * @returns {{
 *   text: string, includedRaw: number, droppedRaw: number,
 *   includedRawKeys: string[], droppedOrganized: number, includedOrganizedKeys: string[],
 *   totalOrganized: number, totalRaw: number
 * }}
 */
export function buildOrganizeInput(input) {
  const organized = Array.isArray(input?.organized) ? input.organized : []
  const raw = Array.isArray(input?.raw) ? input.raw : []
  const budget = Math.max(1000, Number(input?.budgetChars) || ORGANIZE_INPUT_BUDGET)
  const categories = input?.categories

  // 正式条目优先:先让 organized 吃满预算,剩下的才给 raw。
  //
  // 旧实现给 organized 硬切了 40%(budget * 0.4)的上限 —— 库稍大一点
  // (几十条、七八千字)就有半数正式条目被挡在模型视野之外。模型手里
  // 是一份残缺清单,却被要求「输出完整清单」,它照着看到的写,没看到的
  // 那些就被当成「被删除」,一张草稿能静默干掉十几个条目。
  //
  // 现在只有 organized 自己就超预算时才截断;截断后没送进模型的条目
  // 由调用方(reapplyUnseen)原样保留,模型没见过就没有发言权。
  const existing = takeWithinBudget(organized, budget, true, categories)
  const flow = takeWithinBudget(raw, Math.max(0, budget - existing.used), false, categories)

  const parts = []
  parts.push(existing.lines.length === 0 ? '【已有】\n(还没有整理过的记忆)' : `【已有】\n${existing.lines.join('\n')}`)
  parts.push(
    flow.lines.length === 0
      ? flow.dropped > 0
        ? '【流水】\n(预算用尽,本次没有流水条目能带上)'
        : '【流水】\n(没有新的流水条目)'
      : `【流水】\n${flow.lines.join('\n')}`,
  )
  if (existing.dropped > 0) parts.push(`(已有记忆过多,省略了 ${existing.dropped} 条最旧的)`)
  if (flow.dropped > 0) parts.push(`(流水过多,省略了 ${flow.dropped} 条最旧的)`)
  const rawInstruction = typeof input?.instruction === 'string' ? input.instruction.trim() : ''
  const instruction = rawInstruction.slice(0, ORGANIZE_INSTRUCTION_MAX)
  if (instruction !== '') parts.push(`【用户补充要求】\n${instruction}`)
  parts.push('现在输出整理后的完整 JSON 数组。')

  return {
    text: parts.join('\n\n'),
    includedRaw: flow.lines.length,
    droppedRaw: flow.dropped,
    includedRawKeys: flow.includedKeys,
    droppedOrganized: existing.dropped,
    includedOrganizedKeys: existing.includedKeys,
    totalOrganized: organized.length,
    totalRaw: raw.length,
  }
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
 * 判定「这一条算不算被改写」的相似度下限。
 *
 * 0.55 是试出来的:低于它多半是两条不同的记忆(模型只是用了相近的句式),
 * 高于它通常是同一条被润色、合并或补充。完全相等另有分支,不走这里。
 *
 * 单靠这个阈值不够 —— 短句一改词相似度就掉到 0.4 上下(「项目在 D 盘」
 * vs「项目路径是 D 盘」只有 0.40),而它们显然同一条。所以另有一条
 * 包含关系判定兜底,见 isRewriteOf。
 */
export const REWRITE_THRESHOLD = 0.55

/**
 * 判断一条新正文是不是某条旧正文的改写。
 *
 * 两道判定,满足任一即算:
 * 1. 相似度够高(Dice 系数 >= 阈值);
 * 2. **一方包含另一方**且较短的那方不太短 —— 模型改写短句时常常是
 *    「加几个字」或「删几个字」,Dice 系数对这种变化很敏感,但包含关系
 *    是确凿的同源信号。「项目在 D 盘」被改写成「项目路径是 D 盘」不满足
 *    包含,但「用户喜欢吃大白饭」→「用户喜欢吃大白饭,每天三顿」满足。
 *
 * 较短方的长度下限(4 个字)是防「好」这种字出现在两条无关记忆里就误判。
 *
 * @param {string} a 新正文
 * @param {string} b 旧正文
 * @returns {boolean} 是否算改写
 */
function isRewriteOf(a, b) {
  const na = normalizeForCompare(a)
  const nb = normalizeForCompare(b)
  if (na === '' || nb === '') return false
  if (na === nb) return true
  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length <= nb.length ? nb : na
  if (shorter.length >= 4 && longer.includes(shorter)) return true
  return similarity(a, b) >= REWRITE_THRESHOLD
}

/**
 * 逐条标注草稿相对现状的变化,给界面做高亮用。
 *
 * 为什么要逐条:原来只返回四个数字,用户得自己在页面上翻来翻去比对,
 * 条目一多根本看不出哪条被改过。数字告诉你「改了 5 条」,但说不出
 * 是哪 5 条,那这个数字就没法用来核对。
 *
 * 每条草稿会被打上 `change`:
 * - `added`    现有没有的新条目
 * - `rewritten` 能对上某条旧的,但文字不同(模型改写过)
 * - `kept`     和旧的一字不差
 *
 * 另外单独给出 `removedEntries` —— 被删掉的旧条目。它们不在草稿里,
 * 只能从「现状」那一侧算出来。
 *
 * @param {Array<{text:string,category?:string}>} draft 草稿条目
 * @param {Array<{id?:string,text:string,category?:string,locked?:boolean}>} current 当前正式条目
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {{
 *   added: number, kept: number, rewritten: number, removed: number, lockedKept: number,
 *   byCategory: Record<string, number>,
 *   entries: Array<{ text: string, category: string, change: string, matchedText?: string, score?: number, categoryChanged?: boolean }>,
 *   removedEntries: Array<{ text: string, category: string, locked: boolean }>
 * }}
 */
export function diffOrganize(draft, current, categories) {
  const draftList = Array.isArray(draft) ? draft : []
  const currentList = Array.isArray(current) ? current : []
  const clean = (v) => (typeof v === 'string' ? v.trim() : '')

  // 现状按正文索引:一字不差的那些直接命中,不用算相似度
  /** @type {Map<string, object>} */
  const currentByText = new Map()
  for (const entry of currentList) {
    const text = clean(entry?.text)
    if (text !== '' && !currentByText.has(text)) currentByText.set(text, entry)
  }

  /** 已被某条草稿「认领」的旧条目正文,防止一条旧记忆被两条草稿重复对上 */
  const claimed = new Set()

  let added = 0
  let kept = 0
  let rewritten = 0
  const byCategory = {}

  /** @type {Array<{ text: string, category: string, change: string, matchedText?: string, score?: number, categoryChanged?: boolean }>} */
  const entries = []

  for (const entry of draftList) {
    const text = clean(entry?.text)
    if (text === '') continue
    const category = normalizeCategory(entry?.category, categories)
    byCategory[category] = (byCategory[category] || 0) + 1

    const exact = currentByText.get(text)
    if (exact !== undefined) {
      kept += 1
      claimed.add(text)
      entries.push({
        text,
        category,
        change: 'kept',
        matchedText: text,
        // 正文没变但分类换了,这也是「改了」,界面该标出来
        categoryChanged: normalizeCategory(exact?.category, categories) !== category,
      })
      continue
    }

    // 找不到一字不差的,就在还没被认领的旧条目里找最像的那条。
    // 用 isRewriteOf 而不是直接比阈值:短句改几个字相似度会掉到 0.4 上下,
    // 只按阈值判会把它们全当成「新增」,用户就看不到这些改写了。
    let best = null
    for (const old of currentList) {
      const oldText = clean(old?.text)
      if (oldText === '' || claimed.has(oldText)) continue
      if (!isRewriteOf(text, oldText)) continue
      const score = similarity(text, oldText)
      if (best === null || score > best.score) {
        best = { text: oldText, score, entry: old }
      }
    }

    if (best !== null) {
      rewritten += 1
      claimed.add(best.text)
      entries.push({
        text,
        category,
        change: 'rewritten',
        matchedText: best.text,
        score: Math.round(best.score * 100) / 100,
        categoryChanged: normalizeCategory(best.entry?.category, categories) !== category,
      })
    } else {
      added += 1
      entries.push({ text, category, change: 'added' })
    }
  }

  // 没被任何草稿认领的旧条目 = 被删掉的
  /** @type {Array<{ text: string, category: string, locked: boolean }>} */
  const removedEntries = []
  let lockedKept = 0
  for (const entry of currentList) {
    const text = clean(entry?.text)
    if (text === '' || claimed.has(text)) continue
    if (entry?.locked === true) {
      lockedKept += 1
      continue
    }
    removedEntries.push({
      text,
      category: normalizeCategory(entry?.category, categories),
      locked: false,
    })
  }

  return {
    added,
    kept,
    rewritten,
    removed: removedEntries.length,
    lockedKept,
    byCategory,
    entries,
    removedEntries,
  }
}

/**
 * 把锁定条目并回草稿。
 *
 * 用户手动锁定的条目(「记住」按钮写的、设置页改过的)不该被 AI 整理干掉,
 * 所以**无论模型有没有保留它们**,都按原文补回草稿。这是权威性边界:
 * 整理可以改写机器记的东西,不能改写用户亲手确认过的东西。
 *
 * 另外把 `noInject` 标记按正文对回去:模型产出的条目正文若和某条现有条目
 * 一字不差,说明还是同一条,「不首轮注入」的选择该跟着走。正文被改写了就
 * 不认 —— 那已经是另一句话,原来的展示策略不一定还适用。
 *
 * @param {Array<{text:string,category?:string}>} draft
 * @param {Array<{text:string,category?:string,locked?:boolean,noInject?:boolean}>} current
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {{ entries: Array<{text:string,category:string,noInject?:boolean}>, restored: number }}
 */
export function reapplyLocked(draft, current, categories) {
  const list = Array.isArray(draft)
    ? draft.map((e) => ({ text: e.text, category: normalizeCategory(e.category, categories) }))
    : []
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

  // noInject 跟着正文走。放在补回锁定条目之后做,这样补回来的那条也能拿到
  // 自己的标记。
  /** @type {Map<string, boolean>} */
  const flagByText = new Map()
  for (const entry of Array.isArray(current) ? current : []) {
    if (entry?.noInject !== true) continue
    const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
    if (text !== '') flagByText.set(text, true)
  }
  for (const item of list) {
    if (flagByText.has(item.text.trim())) item.noInject = true
  }

  return { entries: list, restored }
}

/**
 * 把「这次根本没送进模型」的条目并回草稿。
 *
 * 和 `reapplyLocked` 的区别:锁是用户的决定,这里是**模型没见过**。
 * 预算不够时最旧的几条被挡在提示词外面,模型不知道它们存在;它照着
 * 手里的残缺清单输出,这些条目就不在结果里 —— 那不是模型想删,是它
 * 没发言权。所以保存前一律按原文补回,不允许被判为删除。
 *
 * 文案相同就不重复添加(同一条已经由草稿/锁定恢复覆盖过)。
 *
 * @param {Array<{text:string,category?:string}>} draft
 * @param {Array<{text:string,category?:string}>} unseen 这次未送进模型的条目
 * @param {Array<{ name: string, label: string }>} [categories]
 * @returns {{ entries: Array<{text:string,category:string}>, restored: number }}
 */
export function reapplyUnseen(draft, unseen, categories) {
  const list = Array.isArray(draft)
    ? draft.map((e) => ({ text: e.text, category: normalizeCategory(e.category, categories) }))
    : []
  const has = new Set(list.map((e) => String(e.text || '').trim()))
  let restored = 0
  for (const entry of Array.isArray(unseen) ? unseen : []) {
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
 *
 * `noInject` 会原样带过去 —— 排序不该顺手改变条目的语义,丢了标记会让
 * 用户标好的「不注入」在一次整理后无声失效。
 *
 * @param {Array<{text:string,category?:string,noInject?:boolean}>} entries
 * @param {Array<{ name: string, label: string }>} [categories] 当前分类表
 * @returns {Array<{text:string,category:string,noInject?:boolean}>}
 */
export function sortByCategory(entries, categories) {
  const names = Array.isArray(categories) && categories.length > 0 ? categories.map((c) => c.name) : CATEGORIES
  const order = new Map(names.map((c, i) => [c, i]))
  return (Array.isArray(entries) ? entries : [])
    .map((e, i) => ({
      text: String(e?.text ?? '').trim(),
      category: normalizeCategory(e?.category, categories),
      noInject: e?.noInject === true ? true : undefined,
      i,
    }))
    .filter((e) => e.text !== '')
    .sort((a, b) => (order.get(a.category) ?? 99) - (order.get(b.category) ?? 99) || a.i - b.i)
    .map(({ text, category, noInject }) => (noInject ? { text, category, noInject } : { text, category }))
}
