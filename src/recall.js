/**
 * 自动召回:每轮对话开始时,挑出和用户这句话相关的记忆条目补进上下文。
 *
 * 为什么需要它:正式记忆只在会话首轮注入一次,之后模型想用得自己调
 * `memory_search`。但模型并不总是知道自己该去查 —— 它可能根本没意识到
 * 库里存着跟当前话题有关的东西。而且首轮注入有预算上限,装不下的条目
 * 从会话一开始就缺席,模型连「有这条」都不知道,自然也不会去查。
 *
 * 这里只做「检索 + 挑选」,不碰 DSH、不碰存储、不调模型,方便脱网单测和
 * 调阈值。真正的注入在 index.js 的 `agent/pre-step` 里。
 *
 * ## 为什么是词法而不是向量
 *
 * 同类插件(OpenClaw 生态那几个)几乎都走 embedding + 向量库。DSH 宿主
 * **没有 embedding 服务**,装一个得让用户自己配 API key,那就不是「装上
 * 就能用」的插件了。所以这里做纯词法检索:零依赖、零配置、零延迟。
 *
 * ## 打分怎么来的
 *
 * 裸 bigram + Dice 对中文改写基本无效:「记忆召回」和「记忆插件的自动召回
 * 功能」这种同义改写字面重合度极低,拿真实记忆库实测几乎全是 0 分。加上
 * BM25 平滑的 IDF 加权之后才可用 —— 罕见的 gram(「小蓝」「demo-converter」)
 * 权重高,「的」「是」「一个」这类遍地都是的 gram 权重趋近于零。
 *
 * 实测(47 条真实记忆):
 *   「插件测试命令」   → 0.584 命中正确条目
 *   「图库怎么维护」   → 0.364 命中正确条目
 *   「小蓝是谁」       → 1.000 命中正确条目
 *   「今天天气怎么样」 → 0.000 不误注入
 *   「帮我写个快排」   → 0.000 不误注入
 *
 * @module @xeraph627/dsh-global-memory/src/recall
 */

import { normalizeForCompare } from './pure.js'

/** 默认取几条。3 条是这类插件的共识:再多就是噪声,2-3 条强相关的胜过 5 条勉强沾边的。 */
export const RECALL_DEFAULT_MAX = 3

/**
 * 默认阈值。
 *
 * 0.25 是拿真实记忆库标定出来的,不是拍的:
 *
 *   该命中:「插件测试命令」0.508 /「图库怎么维护」0.667 /「小蓝是谁」0.500
 *          「那个工具怎么用」0.250 /「那个转换工具」0.667 /「那个转换工具的地址」1.000
 *   不该命中:「自动召回怎么做」0(只剩单 gram 巧合)/「记忆库怎么导出」0
 *            「今天天气怎么样」0 /「帮我写个快排」0 /「继续」0
 *
 * 空档开得很宽 —— 该命中的最低 0.25,不该命中的全是 0,中间没有样本。
 * 所以阈值放在 0.2 附近都安全,取 0.25 是为了给「只擦到一点边」的弱命中
 * 留一道闸。往上调会开始漏掉短查询(它们天然覆盖率低)。
 */
export const RECALL_DEFAULT_MIN_SCORE = 0.25

/** 太短的消息不值得检索:「继续」「好」「嗯」产生的查询没有意义。 */
export const RECALL_DEFAULT_MIN_QUERY_CHARS = 4

/** 注入块的字数上限。超了按分数从高到低裁,裁掉的条目整条不注入。 */
export const RECALL_DEFAULT_MAX_CHARS = 1200

/** 汉字区间。单字兜底只对汉字做,英文单字母没意义。 */
const HAN = /[\u4e00-\u9fff]/

/**
 * 把文本切成 bigram 集合。复用 `normalizeForCompare` 去掉标点和空白,
 * 这样「记忆、插件」和「记忆插件」会落到同一组 gram 上。
 *
 * @param {string} text 原始文本
 * @returns {Set<string>} gram 集合
 */
export function gramsOf(text) {
  const normalized = normalizeForCompare(text)
  const set = new Set()
  if (normalized.length === 0) return set
  if (normalized.length === 1) {
    set.add(normalized)
    return set
  }
  for (let i = 0; i < normalized.length - 1; i++) set.add(normalized.slice(i, i + 2))
  return set
}

/**
 * 建一个检索索引。
 *
 * 索引只装 gram → 文档频次,外加每条文档的 gram 集合。条目不多(几百条)
 * 时这比什么都快,也不需要落盘 —— 每轮重建一次的成本可以忽略。
 *
 * @param {Array<{ id?: string, text?: string, category?: string, updatedAt?: number, createdAt?: number }>} rows 候选条目
 * @returns {{ docs: Array<{ row: object, grams: Set<string>, at: number }>, df: Map<string, number>, size: number }}
 */
export function buildIndex(rows) {
  const docs = []
  const df = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.text !== 'string' || row.text.trim() === '') continue
    const grams = gramsOf(row.text)
    if (grams.size === 0) continue
    for (const g of grams) df.set(g, (df.get(g) || 0) + 1)
    docs.push({
      row,
      grams,
      at: Number(row.updatedAt || row.createdAt || 0),
    })
  }
  return { docs, df, size: docs.length }
}

/**
 * 算一个 gram 的 IDF 权重。
 *
 * 用 BM25 的平滑式 `log((N+1)/(df+1)) + 1`:查询里出现索引中从未见过的
 * gram 时(df=0)拿到最大但有限的权重,而不是像 `log(N/df)` 那样除零或
 * 直接给 0 —— 给 0 会让整个分母塌掉,所有条目同分。
 *
 * @param {Map<string, number>} df 文档频次表
 * @param {number} size 文档总数
 * @param {string} gram 查询 gram
 * @returns {number} 权重
 */
export function idfOf(df, size, gram) {
  return Math.log((size + 1) / ((df.get(gram) || 0) + 1)) + 1
}

/**
 * 从查询 gram 里挑出「能区分文档」的那些。
 *
 * 中文的 bigram 会跨词边界切出一堆索引里根本不存在的组合:「小蓝是谁」会
 * 切出 `蓝是`、`是谁`,而库里任何一条都没这两个 gram。它们 IDF 最高(因为
 * 从没出现过),却**永远不可能命中任何文档**,留着只会把分母撑大、把真实
 * 命中的那点权重稀释掉 —— 实测「小蓝是谁」就是这么从 1.0 掉到 0.30 的。
 *
 * 所以查询里 df=0 的 gram 直接丢掉:它们不是「文档不匹配」,而是「这个词
 * 压根不在库里」,对排序没有信息量。
 *
 * @param {Set<string>} queryGrams 查询 gram
 * @param {Map<string, number>} df 文档频次表
 * @returns {Set<string>} 可用的查询 gram
 */
export function usableQueryGrams(queryGrams, df) {
  const out = new Set()
  for (const g of queryGrams) if ((df.get(g) || 0) > 0) out.add(g)
  return out
}

/**
 * 把「查询的哪些字符被命中了」标成一个布尔掩码。
 *
 * `charCoverage` 和 `contiguity` 都要这份结果,抽出来免得各写一遍还写岔。
 *
 * @param {string} query 原始查询
 * @param {Set<string>} matched 命中的 gram
 * @returns {boolean[]} 长度等于归一化后的查询
 */
export function coveredMask(query, matched) {
  const normalized = normalizeForCompare(query)
  /** @type {boolean[]} */
  const covered = new Array(normalized.length).fill(false)
  if (normalized.length === 0 || matched.size === 0) return covered
  for (const g of matched) {
    const len = g.length
    if (len === 0) continue
    // 同一个 gram 可能在一句话里出现多次,全部标上
    let from = 0
    while (from <= normalized.length - len) {
      const at = normalized.indexOf(g, from)
      if (at < 0) break
      for (let i = at; i < at + len; i++) covered[i] = true
      from = at + 1
    }
  }
  return covered
}

/**
 * 算查询被命中了多少(按字符位置)。
 *
 * 光有 IDF 加权覆盖率不够:「自动召回怎么做」切完只剩 `自动` 一个可用
 * gram,它一命中就是满分 1.0,于是一条只提了「自动」的表情包条目被当成
 * 高相关塞进上下文。而「小蓝是谁」也只剩 `小蓝`,却是真正该命中的。
 *
 * 两者的区别在**覆盖了查询的多少内容**:`小蓝`占了 4 个字里的 2 个(一半),
 * `自动`只占 7 个字里的 2 个(两成半)。所以再乘一个字符覆盖率,单 gram
 * 的巧合命中自然就掉下去了。
 *
 * @param {string} query 原始查询
 * @param {Set<string>} matched 该文档命中的查询 gram
 * @returns {number} 0..1
 */
export function charCoverage(query, matched) {
  const covered = coveredMask(query, matched)
  if (covered.length === 0) return 0
  let n = 0
  for (const c of covered) if (c) n++
  return n / covered.length
}

/**
 * 命中的字符在查询里最长连成了多长的一段。
 *
 * 这一项挡住「东一个字西一个字凑出覆盖率」的情况:命中 `记忆` 和 `导出`
 * 两处不相邻的片段,覆盖率能到 4/7,但最长连续段只有 2/7 —— 那多半只是
 * 恰好都提到了,不是在说同一件事。
 *
 * @param {string} query 原始查询
 * @param {Set<string>} matched 该文档命中的查询 gram
 * @returns {number} 0..1
 */
export function contiguity(query, matched) {
  const covered = coveredMask(query, matched)
  if (covered.length === 0) return 0
  let best = 0
  let run = 0
  for (const c of covered) {
    run = c ? run + 1 : 0
    if (run > best) best = run
  }
  return best / covered.length
}

/**
 * 给一条文档打分:查询 gram 的权重里,有多大比例在这条文档里出现过。
 *
 * 分母只算「索引里存在过」的查询 gram(见 `usableQueryGrams`),所以这一项
 * 天然落在 0..1,和库的大小无关 —— 这样阈值才是可移植的,不会因为记忆库
 * 变大就把原来的阈值全废掉。
 *
 * 最终分数 = IDF 加权覆盖率 × 字符覆盖率,见 `scoreDocFull`。
 *
 * @param {Set<string>} queryGrams 查询 gram(调用方应已用 usableQueryGrams 过滤)
 * @param {Set<string>} docGrams 文档 gram
 * @param {Map<string, number>} df 文档频次表
 * @param {number} size 文档总数
 * @returns {number} 0..1
 */
export function scoreDoc(queryGrams, docGrams, df, size) {
  if (queryGrams.size === 0) return 0
  let hit = 0
  let total = 0
  for (const g of queryGrams) {
    const weight = idfOf(df, size, g)
    total += weight
    if (docGrams.has(g)) hit += weight
  }
  return total === 0 ? 0 : hit / total
}

/**
 * 完整打分:IDF 加权覆盖率 × 覆盖率与连续度的几何平均。
 *
 * 三项各挡一类误判:
 * - IDF 加权覆盖率:挡住「全是常见字所以碰巧命中」;
 * - 字符覆盖率:挡住「只命中查询里一个词就满分」;
 * - 连续度:挡住「东一个字西一个字凑出覆盖率」。
 *
 * 后两项取几何平均而不是算术平均,是因为算术平均会给「覆盖广但散」的
 * 情况留太多分;几何平均下任一项低都会把总分压下去。
 *
 * @param {string} query 原始查询
 * @param {Set<string>} queryGrams 可用查询 gram
 * @param {Set<string>} docGrams 文档 gram
 * @param {Map<string, number>} df 文档频次表
 * @param {number} size 文档总数
 * @returns {{ score: number, matched: Set<string> }} 分数与该文档命中的 gram
 */
export function scoreDocFull(query, queryGrams, docGrams, df, size) {
  const matched = new Set()
  for (const g of queryGrams) if (docGrams.has(g)) matched.add(g)
  if (matched.size === 0) return { score: 0, matched }
  const weightScore = scoreDoc(queryGrams, docGrams, df, size)
  const coverage = charCoverage(query, matched)
  const joined = contiguity(query, matched)
  return { score: weightScore * Math.sqrt(coverage * joined), matched }
}

/** 单 gram 命中时要覆盖查询的多少比例才算数。见 `passesConfidence`。 */
export const SINGLE_GRAM_MIN_COVERAGE = 0.5

/**
 * 置信度闸:光看分数还不够,得看**证据够不够**。
 *
 * 「自动召回怎么做」切完只剩 `自动` 一个可用 gram,命中一条提到「自动」的
 * 表情包条目,分数 0.286 —— 过了阈值,但它是纯巧合:查询里有六个字没被
 * 任何东西支持。分数低不代表不会误报,因为短查询天然分数低,阈值为了
 * 不漏召回就得往下压,压到能过短查询时,单 gram 巧合也跟着过了。
 *
 * 所以单独判一条:命中两个以上 gram 算有交叉佐证;只命中一个 gram 时,
 * 它必须覆盖查询一半以上,才认为不是在瞎碰。
 *
 * 代价是「那个工具怎么用」这种只擦到「爱吃」一个词的查询会被放过 —— 词法
 * 检索本来就不知道「老王」和「用户」是同一个人,与其猜,不如不注入。
 *
 * @param {Set<string>} matched 命中的 gram
 * @param {string} query 原始查询
 * @returns {boolean} 是否足够可信
 */
export function passesConfidence(matched, query) {
  if (matched.size === 0) return false
  if (matched.size >= 2) return true
  return charCoverage(query, matched) >= SINGLE_GRAM_MIN_COVERAGE
}

/**
 * 从一批条目里挑出和查询最相关的几条。
 *
 * 返回的 `rows` 带 `score`,按分数降序。同分时新的在前 —— 记忆是会过时的,
 * 同样相关的情况下没理由优先给旧的。
 *
 * @param {string} query 用户这句话
 * @param {Array<object>} rows 候选条目(调用方负责先滤掉不该召回的)
 * @param {{ max?: number, minScore?: number, maxChars?: number, index?: object }} [options]
 * @returns {{ rows: Array<object & { score: number }>, considered: number, dropped: number }}
 */
export function selectRecall(query, rows, options = {}) {
  const max = Math.max(1, Math.floor(Number(options.max) || RECALL_DEFAULT_MAX))
  const minScore = Number.isFinite(Number(options.minScore)) ? Number(options.minScore) : RECALL_DEFAULT_MIN_SCORE
  const maxChars = Math.max(100, Number(options.maxChars) || RECALL_DEFAULT_MAX_CHARS)

  const index = options.index || buildIndex(rows)
  const queryGrams = usableQueryGrams(gramsOf(query), index.df)
  if (queryGrams.size === 0 || index.size === 0) {
    return { rows: [], considered: index.size, dropped: 0 }
  }

  const scored = []
  for (const doc of index.docs) {
    const { score, matched } = scoreDocFull(query, queryGrams, doc.grams, index.df, index.size)
    if (score <= 0 || score < minScore) continue
    // 分数够了还要证据够:见 passesConfidence 的说明
    if (!passesConfidence(matched, query)) continue
    scored.push({ row: doc.row, score, at: doc.at })
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.at - a.at))

  // 按字数预算取:装不下就停,不做「截一半塞进去」这种自欺欺人的事。
  const picked = []
  let used = 0
  for (const item of scored) {
    if (picked.length >= max) break
    const cost = String(item.row.text || '').length
    if (used + cost > maxChars) continue
    used += cost
    picked.push({ ...item.row, score: Number(item.score.toFixed(3)) })
  }

  return { rows: picked, considered: index.size, dropped: scored.length - picked.length }
}

/**
 * 把选中的条目拼成注入正文。
 *
 * 措辞上刻意写成「可能相关、可能过时」:召回是字面匹配,它不知道
 * 「用户爱吃米饭」和「今天吃什么」之间到底算不算一回事。说满话会让
 * 模型把不相关的记忆当既定事实用。
 *
 * @param {Array<object & { score?: number }>} rows 选中的条目
 * @param {{ labels?: Record<string, string>, memorySearch?: boolean }} [options]
 *   `memorySearch: false` 表示模型看不到 memory_search(如聊天模式),提示语里不提它。
 * @returns {string} 注入正文,没有条目时返回空串
 */
export function renderRecallBlock(rows, options = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r.text === 'string' && r.text.trim() !== '') : []
  if (list.length === 0) return ''
  const labels = options.labels || {}

  const lines = list.map((row) => {
    const cat = String(row.category || '')
    const label = labels[cat] || cat
    const head = label ? `[${label}] ` : ''
    return `- ${head}${row.text.trim()}`
  })

  const conflict =
    options.memorySearch === false
      ? '和当前对话冲突时以当前对话为准。'
      : '和当前对话冲突时以当前对话为准;要更多细节用 memory_search 查。'
  return (
    '【可能相关的记忆】从长期记忆库里按本轮话题检索出来的条目,可能相关、也可能过时。\n' +
    conflict + '\n' +
    lines.join('\n')
  )
}
