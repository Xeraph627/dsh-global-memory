/**
 * DSH 长期记忆插件 —— 宿主侧主体。
 *
 * 设计上的三条硬约束(改之前先读仓库根的 `记忆插件方案.md`):
 *
 * 1. **记忆正文不落在配置里。** 配置只放开关和阈值。老插件把正文写进
 *    profile 的 cordis.patch.yml,换 profile 就丢记忆 —— 那个坑不踩第二次。
 * 2. **存储走 storageDomain**,根是 `$DSH_HOME/storages`,所有 profile 共用。
 * 3. **不中途改系统提示前缀。** 首轮注入按 session 冻结,中途有新增走
 *    `agent/pre-step` 补一条提示(落盘成 context 行,不是用户气泡)。
 *
 * @module @xeraph627/dsh-global-memory
 */

import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { readFile } from 'node:fs/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  CATEGORIES,
  CATEGORY_LABELS,
  DEFAULT_MAX_WRITES_PER_TURN,
  MAX_HINT_CHARS,
  bucketByCategory,
  categoryNames,
  extractTextFromBlocks,
  normalizeCategoryList,
  renderHint,
  renderMemoryBlock,
  sanitizeCategoryName,
} from './src/pure.js'
import { ARCHIVE_TABLE, DOMAIN_NAME, EMBEDDING_TABLE, ORGANIZED_TABLE, RAW_TABLE, buildDomainSpec } from './src/domain.js'
import {
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_DEFAULT_DEDUPE_SCORE,
  EMBEDDING_DEFAULT_MIN_SCORE,
  EMBEDDING_ENV_KEY,
  EMBEDDING_TIMEOUT_MS,
  EmbeddingIndex,
  embeddingReasonMessage,
} from './src/embedding.js'
import { denyNonLoopback, prepareRememberText, readJsonBody, safeCategory, sendJson, textOfMessage } from './src/http.js'
import {
  ORGANIZE_INPUT_BUDGET,
  ORGANIZE_INSTRUCTION_MAX,
  buildOrganizeInput,
  diffOrganize,
  organizeEntryKey,
  parseOrganizeResult,
  reapplyLocked,
  reapplyUnseen,
  sortByCategory,
  buildOrganizePrompt,
} from './src/organize.js'
import { parseLegacyMemory } from './src/import.js'
import {
  RECALL_DEFAULT_MAX,
  RECALL_DEFAULT_MAX_CHARS,
  RECALL_DEFAULT_MIN_QUERY_CHARS,
  RECALL_DEFAULT_MIN_SCORE,
  buildIndex,
  renderRecallBlock,
  selectRecall,
} from './src/recall.js'
import { MemoryStore, REJECT, WriteLimiter } from './src/store.js'

/** Cordis 插件名,同时是 source.kind 与日志标签。 */
export const name = 'global-memory'

/**
 * 依赖的服务。`storageDomain` 缺了插件不激活(不抛错),
 * 这样在没装存储栈的 profile 里也不会炸。
 *
 * `webServer` / `sessionQuery` **不放进这里**:这里写的服务是**必需**的,
 * 放进来会让纯终端/QQ 环境下整个插件不激活,记忆工具也跟着没了。
 * 界面层改用 `ctx.inject(['webServer'], cb)` 起子插件 —— 等到它可用才挂路由,
 * 没有它就不挂。`sessionQuery` 同理,用 `ctx.get()` 取,取不到只是「记住」按钮
 * 拿不到正文。
 */
export const inject = ['tools', 'storageDomain']

/**
 * 提示注入用的 source.kind。**不要用 `runtime-context`** ——
 * 那是宿主的保留 kind,客户端会把它并进「运行时上下文」块;
 * 用自定义名字才会渲染成独立可折叠的「上下文注入」行,
 * 标签就显示这个字符串本身。
 */
const HINT_KIND = name

/** 注入内容的 form。'notice' 走 ModelFacingContent,按面向模型的样式渲染。 */
const HINT_FORM = 'notice'

/**
 * 自动召回的 source.kind。
 *
 * 和 HINT_KIND 分开:一个是「记忆库有更新」的计数提示,一个是「按本轮话题
 * 捞出来的条目」,界面上该显示成两种不同的东西,排查问题时也能一眼分开。
 */
const RECALL_KIND = `${name}/recall`

/**
 * 完整系统提示词预设(complete: true,如聊天模式、极简模式)里的首轮记忆
 * 走消息兜底时的 source.kind。
 *
 * 和 HINT_KIND 分开:一个是「首轮记忆」,一个是「会话中途的增量提示」,
 * 界面上该显示成两种不同的东西,排查问题时也能一眼分开。
 */
const FIRST_TURN_KIND = `${name}/first-turn`

/**
 * 从本轮认领的消息里取最后一条用户正文,当检索用的查询。
 *
 * 取**最后一条**而不是拼接:用户连发几条时,最新那句才代表当前话题。
 * 拼起来会把已经过气的上下文也带进查询,稀释掉真正在聊的东西。
 *
 * 只认 `source.kind` 不是本插件注入的那种 —— 否则上一轮召回的内容会被
 * 当成本轮的查询,自己检索自己,越滚越偏。
 *
 * @param {Array<any>} messages 本轮消息
 * @returns {string} 查询正文(空串 = 没找到)
 */
function userTextOf(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || message.role !== 'user') continue
    const kind = message.source?.kind
    // 自己注入的东西不算用户说的话
    if (kind === HINT_KIND || kind === RECALL_KIND || kind === FIRST_TURN_KIND) continue
    const text = extractTextFromBlocks(message.content)
    if (text !== '') return text
  }
  return ''
}

/**
 * 插件配置。只放开关和阈值 —— 正文永远不进这里。
 *
 * 注意这是 **schemastery**(宿主的插件 Config 用这套),不是 zod。
 * `.default()` 的字段在用户不写配置时也会出现在 config 里。
 */
/**
 * 插件配置。
 *
 * **`.volatile()` 是必须的,不是装饰。** 宿主的 settings 服务只把标了
 * `meta.volatile` 的字段当成「可以不重挂载就改」的活字段;一个都没有时
 * `volatileForm()` 返回 undefined,写配置会直接报
 * `Plugin entry "..." has no volatile fields`。
 *
 * 所以标与不标是按「这一项该不该在界面上改」来定的:
 * - 标了 = 选项界面里能改,改完立刻生效;
 * - 不标 = 只能改文件。`allowLanAccess` 故意不标 —— 安全项不放进界面。
 */
export const Config = z.object({
  autoMemory: z
    .boolean()
    .default(false)
    .volatile()
    .description('允许模型自己判断哪些内容值得记并主动调用 memory_write。关闭时只有你点「记住」才会写入。'),
  injectBudgetChars: z
    .number()
    .default(4000)
    .volatile()
    .description('首轮注入系统提示的记忆正文字符上限。超出部分按分类整块裁掉,并注明省略条数。'),
  completePromptInject: z
    .boolean()
    .default(true)
    .volatile()
    .description(
      '预设使用完整系统提示词(complete: true,如聊天模式、极简模式)时,系统提示里塞不进记忆段,' +
        '改为在会话第一步把首轮记忆作为一条上下文消息注入。关闭后这类预设里不注入首轮记忆。',
    ),
  maxWritesPerTurn: z
    .number()
    .default(DEFAULT_MAX_WRITES_PER_TURN)
    .volatile()
    .description('每个回合模型最多主动写入的记忆条数。'),
  hintEnabled: z
    .boolean()
    .default(false)
    .volatile()
    .description('会话中途有新记忆时,在下一步之前补一条提示。关闭时中途写入完全静默。'),
  allowLanAccess: z
    .boolean()
    .default(false)
    .description('允许局域网内的设备调用记忆库接口。默认只认本机回环地址 —— 记忆是隐私数据,别随手放开。'),
  organizeModel: z
    .string()
    .default('')
    .volatile()
    .description('AI 整理用哪个模型。留空 = 跟随宿主当前默认模型。'),
  organizeProvider: z
    .string()
    .default('')
    .volatile()
    .description('AI 整理的 provider。留空 = 跟随宿主当前默认。一般只需填 organizeModel。'),
  organizeBudgetChars: z
    .number()
    .default(ORGANIZE_INPUT_BUDGET)
    .volatile()
    .description(
      'AI 整理一次送给模型的记忆正文预算(字符)。正式条目优先全量带上,剩下的给待整理流水;超出预算没送进模型的条目会原样保留、不参与本次整理。库很大、模型上下文也足够时可以调大,让它一次整理更多。',
    ),
  organizedRawDisposition: z
    .union(['archive', 'keep', 'delete'])
    .default('archive')
    .volatile()
    .description(
      'AI 整理成功之后,那些已被整理进正式条目的「待整理」流水怎么处理。archive = 收进归档(可找回,默认);keep = 原样保留;delete = 删除(不可恢复)。',
    ),
  organizeBatchRawScope: z
    .union(['selected', 'all'])
    .default('selected')
    .volatile()
    .description(
      '分批 AI 整理时,待整理流水按什么范围参与。' +
        'selected = 只整理勾选分类里的流水(默认,和正式条目同一个范围);' +
        'all = 旧行为,即使勾了分类也把全部流水送进模型,不按分类筛选。',
    ),
  categories: z
    .array(z.any())
    .default([])
    .volatile()
    .description(
      '记忆分类表。留空 = 用内置的六个(user / project / rule / fact / meme / other)。' +
        '想改就整份写出来,可以只写名字(如 "persona"),也可以写 { name, label } 指定展示名。' +
        '兜底分类 other 会自动补上,不用自己加。改完之后已有条目不会自动迁移 —— ' +
        '不在新表里的分类会显示成兜底,可以在界面上逐条改。',
    ),
  allowNewCategories: z
    .boolean()
    .default(false)
    .volatile()
    .description(
      '允许 AI 在写入时使用分类表里没有的新分类名。关着(默认)时,表外的分类会被归到 other。' +
        '开着更灵活,但分类可能慢慢碎片化 —— 同一个意思被写成好几个名字。',
    ),
  autoRecall: z
    .boolean()
    .default(false)
    .volatile()
    .description(
      '每轮对话开始时,按你这轮说的话去记忆库里检索,把相关的正式条目补进上下文。' +
        '用于「模型自己没想到要查、但库里确实有」的情况。关着(默认)时只有首轮注入。',
    ),
  recallMaxResults: z
    .number()
    .default(RECALL_DEFAULT_MAX)
    .volatile()
    .description('自动召回每轮最多补几条。3 条左右比较合适:再多就是噪声。'),
  recallMinScore: z
    .number()
    .default(RECALL_DEFAULT_MIN_SCORE)
    .volatile()
    .description(
      '自动召回的相似度阈值(0-1)。低于它的条目不会注入。默认 0.25 是按真实记忆库标定的;' +
        '调低会多召回但可能夹带无关条目,调高会漏。',
    ),
  recallMinPromptChars: z
    .number()
    .default(RECALL_DEFAULT_MIN_QUERY_CHARS)
    .volatile()
    .description(
      '消息短于这个字数就不做召回。「继续」「好」「嗯」这类消息检索出来没有意义,白白花时间。',
    ),
  noInjectCategories: z
    .array(z.string())
    .default([])
    .volatile()
    .description(
      '整类不参与首轮注入的分类名。默认空 = 所有分类都注入。' +
        '只影响会话开头自动带上的内容,这些条目照样能被 memory_search 查到。',
    ),
  recallIgnoredEntries: z
    .boolean()
    .default(true)
    .volatile()
    .description(
      '标了「不首轮注入」的条目,自动召回时允不允许带上。' +
        '默认允许 —— 不注入只是为了省首轮上下文,按话题命中时才出现;' +
        '关掉则这些条目只能靠 memory_search 主动查。',
    ),
  embeddingEnabled: z
    .boolean()
    .default(false)
    .volatile()
    .description(
      '启用第三方 embedding 语义检索。开启后自动召回、memory_search 兜底层和写入去重改用向量相似度;' +
        '请求失败或超时自动退回词法检索。开启后会把记忆库正文(按候选池补算向量时可能是整库条目)与本轮提问发往配置的 embedding 服务,属于隐私外发。',
    ),
  embeddingBaseUrl: z
    .string()
    .default('')
    .volatile()
    .description('OpenAI 兼容的 embedding 服务地址,例如 https://api.openai.com/v1;插件会自动拼接 /embeddings。'),
  embeddingModel: z
    .string()
    .default('')
    .volatile()
    .description('embedding 模型名,例如 text-embedding-3-small、BAAI/bge-m3。'),
  embeddingApiKeyRef: z
    .string()
    .role('credential-ref')
    .default(EMBEDDING_ENV_KEY)
    .volatile()
    .description(
      'embedding 服务的 API Key 引用名(环境变量名)。配置文件只存这个引用,真实密钥保存在 ' +
        'DSH 凭据库($DSH_HOME/.credentials.yaml)或同名环境变量里;界面保存 Key 时写入凭据库,不会写进配置文件。',
    ),
  embeddingApiKey: z
    .string()
    .default('')
    .volatile()
    .role('secret')
    .description(
      '已废弃:旧版本曾把明文 Key 写在这里。现在只用于启动时自动迁移到 DSH 凭据库并把这里清空,请勿再填写;' +
        '新密钥请通过界面保存(写入凭据库)或设置环境变量。',
    ),
  embeddingMinScore: z
    .number()
    .default(EMBEDDING_DEFAULT_MIN_SCORE)
    .volatile()
    .description('语义召回的余弦相似度阈值(0-1)。不同模型分数分布不同,按实际效果微调。'),
  embeddingDedupeMinScore: z
    .number()
    .default(EMBEDDING_DEFAULT_DEDUPE_SCORE)
    .volatile()
    .description('写入与晋升去重时的余弦相似度阈值(0-1)。达到它才判为重复。'),
  embeddingTimeoutMs: z
    .number()
    .default(EMBEDDING_TIMEOUT_MS)
    .volatile()
    .description(
      '单次 embedding 请求的超时时间(毫秒,1000-60000)。' +
        '自动召回取查询向量时另有一个更短的上限(4 秒);请求失败后会冷却 60 秒并退回词法检索。',
    ),
  embeddingBatchSize: z
    .number()
    .default(EMBEDDING_BATCH_SIZE)
    .volatile()
    .description(
      '一次 embedding 请求最多送多少段文本(1-64)。批次太大被服务端拒绝(400/413/422)时会自动对半拆开重试。',
    ),
})

/**
 * 从会话对象里辨出 session id。字段名各版本不完全一致,按优先级试。
 * @param {any} session 会话对象
 * @returns {string|undefined} 会话 id
 */
function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return undefined
  for (const key of ['id', 'sessionId', 'key']) {
    const v = session[key]
    if (typeof v === 'string' && v !== '') return v
  }
  return undefined
}

/**
 * 把配置字段解包成裸值。
 *
 * **标了 `.volatile()` 的字段不是裸值。** schemastery 会把它包成一个
 * `{ get(), [cosmokit.volatile.write] }` 的句柄 —— 这是宿主能「原地改」
 * 活字段的机制。直接拿它跟字面量比永远不相等:
 *
 *     config.autoMemory === true   // 永远是 false,哪怕配置里写的是 true
 *
 * 所以读配置必须先解包。没标 volatile 的字段(比如 allowLanAccess)是裸值,
 * 原样返回。
 *
 * @param {any} value 配置字段
 * @returns {any} 裸值
 */
function unwrapConfigValue(value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * 把用户填的凭据引用名校验成合法环境变量名(DSH 凭据引用的语法)。
 * 不合法就返回空串,由调用方回落到默认引用名。
 * @param {unknown} value 候选引用名
 * @returns {string}
 */
function normalizeCredentialRefName(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw) ? raw : ''
}

/**
 * 从宿主配置对象里读出本插件认识的字段。
 *
 * 单独抽出来是因为配置**可以在运行时改**(设置页的选项界面走
 * `settings.mutate`),改完要让运行时立刻看到新值。所以别把它内联在
 * apply 里读一次就完事 —— 那样界面改了、行为不变,用户会以为没生效。
 *
 * @param {any} config 已校验的配置
 * @returns {object} 归一化后的配置
 */
export function readConfig(config) {
  const get = (key) => unwrapConfigValue(config?.[key])
  return {
    autoMemory: get('autoMemory') === true,
    injectBudgetChars: Math.max(200, Number(get('injectBudgetChars')) || 4000),
    // 完整系统提示词预设(聊天模式等)里,首轮记忆改走 pre-step 消息兜底。默认开。
    completePromptInject: get('completePromptInject') !== false,
    maxWritesPerTurn: Math.max(1, Number(get('maxWritesPerTurn')) || DEFAULT_MAX_WRITES_PER_TURN),
    hintEnabled: get('hintEnabled') === true,
    // 这个字段没标 volatile,所以是裸值;走 get 也一样,留个统一的读法。
    allowLanAccess: get('allowLanAccess') === true,
    organizeModel: typeof get('organizeModel') === 'string' ? get('organizeModel').trim() : '',
    organizeProvider: typeof get('organizeProvider') === 'string' ? get('organizeProvider').trim() : '',
    // 整理输入预算。模型上下文够大时可以调高,让一次整理带得动更大的记忆库。
    organizeBudgetChars: (() => {
      const n = Number(get('organizeBudgetChars'))
      return Number.isFinite(n) && n > 0
        ? Math.max(1000, Math.min(200000, Math.floor(n)))
        : ORGANIZE_INPUT_BUDGET
    })(),
    // 整理之后 raw 流水去哪:keep(保留) / archive(归档) / delete(删除)。
    // 默认归档 —— 保留会让下次整理把已整理过的流水再喂一遍,越整越啰嗦。
    organizedRawDisposition: (() => {
      const v = get('organizedRawDisposition')
      return v === 'keep' || v === 'delete' ? v : 'archive'
    })(),
    // 分批整理时流水参不参与分类筛选:selected(只整理勾选分类的流水,默认) / all(全部流水,旧行为)。
    organizeBatchRawScope: (() => {
      const v = get('organizeBatchRawScope')
      return v === 'all' ? 'all' : 'selected'
    })(),
    // 分类表。归一化在这里做一次,后面各处直接读 cfg.categories。
    categories: normalizeCategoryList(get('categories')),
    allowNewCategories: get('allowNewCategories') === true,
    // 自动召回。每轮按用户这句话去库里捞相关条目补进上下文。
    autoRecall: get('autoRecall') === true,
    recallMaxResults: Math.max(1, Math.min(10, Math.floor(Number(get('recallMaxResults')) || RECALL_DEFAULT_MAX))),
    recallMinScore: (() => {
      const n = Number(get('recallMinScore'))
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : RECALL_DEFAULT_MIN_SCORE
    })(),
    recallMinPromptChars: Math.max(
      0,
      Math.min(200, Math.floor(Number(get('recallMinPromptChars')) || RECALL_DEFAULT_MIN_QUERY_CHARS)),
    ),
    // 整类不注入的分类。归一化成 Set,渲染时按分类名查。
    // 这里**不按当前分类表过滤**:用户可能先把分类排除、之后才把它加回
    // 分类表;提前滤掉会让配置和界面对不上,而且改了分类表还要重存一次。
    noInjectCategories: (() => {
      const raw = get('noInjectCategories')
      // 配置里存的是数组,但测试或调用方可能直接给 Set —— 两种都认。
      const list = raw instanceof Set ? [...raw] : Array.isArray(raw) ? raw : []
      const out = new Set()
      for (const item of list) {
        const name = sanitizeCategoryName(item)
        if (name !== null) out.add(name)
      }
      return out
    })(),
    // 标了不首轮注入的条目,自动召回要不要带上
    recallIgnoredEntries: get('recallIgnoredEntries') !== false,
    // 第三方 embedding 语义检索(OpenAI 兼容端点)。默认关,开着也要地址/模型配好才生效。
    embeddingEnabled: get('embeddingEnabled') === true,
    embeddingBaseUrl: typeof get('embeddingBaseUrl') === 'string' ? get('embeddingBaseUrl').trim() : '',
    embeddingModel: typeof get('embeddingModel') === 'string' ? get('embeddingModel').trim() : '',
    embeddingApiKeyRef: normalizeCredentialRefName(get('embeddingApiKeyRef')) || EMBEDDING_ENV_KEY,
    // 旧版明文 Key 字段:只给启动迁移用,新代码不再把它当生效 Key,也不往这里写。
    embeddingApiKey: typeof get('embeddingApiKey') === 'string' ? get('embeddingApiKey').trim() : '',
    embeddingMinScore: (() => {
      const n = Number(get('embeddingMinScore'))
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : EMBEDDING_DEFAULT_MIN_SCORE
    })(),
    embeddingDedupeMinScore: (() => {
      const n = Number(get('embeddingDedupeMinScore'))
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : EMBEDDING_DEFAULT_DEDUPE_SCORE
    })(),
    embeddingTimeoutMs: (() => {
      const n = Number(get('embeddingTimeoutMs'))
      return Number.isFinite(n) && n > 0 ? Math.max(1000, Math.min(60000, Math.floor(n))) : EMBEDDING_TIMEOUT_MS
    })(),
    embeddingBatchSize: (() => {
      const n = Number(get('embeddingBatchSize'))
      return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(64, Math.floor(n))) : EMBEDDING_BATCH_SIZE
    })(),
  }
}

/**
 * 插件主体。
 * @param {any} ctx 插件上下文
 * @param {any} config 已校验的配置
 */
export function apply(ctx, config) {
  // 用可刷新的容器:界面改配置后,refreshConfig() 把新值写回同一个对象,
  // 所有读 `cfg.xxx` 的地方自动拿到新值,不必重启插件。
  const cfg = readConfig(config)
  const logger = ctx.logger ?? console

  /**
   * 重新从宿主读一次配置。读不到就保留旧值 —— 界面改配置失败不该让
   * 运行时退回默认值。
   * @returns {boolean} 是否读到了新配置
   */
  function refreshConfig() {
    try {
      const settings = ctx.get('settings')
      if (settings === undefined || settings === null) return false
      // 这里故意不带 redactSecrets:embeddingApiKey 是 role('secret'),脱敏后的值
      // 里没有它,重读会把刚在界面填好的 key 清空。宿主内进程读原值,但
      // 我们从不把 key 回传给客户端(/settings/read 只报是否已配置)。
      const rows = settings.describe()
      const mine = Array.isArray(rows) ? rows.find((row) => String(row?.ns) === name) : undefined
      if (mine === undefined || mine.value === undefined) return false
      const next = readConfig(mine.value)
      // 万一某版宿主在 describe() 里也把 secret 字段剥掉了,读回来的值里
      // 根本不会有 embeddingApiKey 这个键 —— 这时保留内存里已有的 key,
      // 别让它被清空(也不能拿占位串覆盖)。
      if (!Object.prototype.hasOwnProperty.call(mine.value, 'embeddingApiKey')) {
        next.embeddingApiKey = cfg.embeddingApiKey
      }
      Object.assign(cfg, next)
      return true
    } catch (error) {
      logger.warn?.(`[${name}] 重新读取配置失败,沿用旧值`, error)
      return false
    }
  }

  /**
   * 取 DSH 凭据服务(可选)。密钥存在 $DSH_HOME/.credentials.yaml 或环境变量里,
   * 配置文件只放引用名(embeddingApiKeyRef),不落明文。
   */
  function getCredentials() {
    try {
      const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
      return credentials && typeof credentials === 'object' ? credentials : null
    } catch {
      return null
    }
  }

  /**
   * 解析当前 embedding API Key。优先走 DSH 凭据服务(凭据库 > 环境变量 > .env),
   * 没有凭据服务时退回 process.env[ref]。结果只放内存,不写配置/不回传前端。
   * @returns {Promise<{ value: string, source: string }>}
   */
  async function resolveEmbeddingKey() {
    const ref = normalizeCredentialRefName(cfg.embeddingApiKeyRef) || EMBEDDING_ENV_KEY
    const credentials = getCredentials()
    if (credentials && typeof credentials.resolve === 'function') {
      try {
        const hit = await credentials.resolve(ref)
        const value = hit && typeof hit.value === 'string' ? hit.value : ''
        if (value !== '') {
          return { value, source: typeof hit.source === 'string' && hit.source !== '' ? hit.source : 'file' }
        }
        return { value: '', source: '' }
      } catch (error) {
        logger.warn?.(
          `[${name}] 读取 embedding 凭据失败,尝试环境变量: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    const envValue = typeof process.env[ref] === 'string' ? process.env[ref].trim() : ''
    return { value: envValue, source: envValue !== '' ? 'env' : '' }
  }

  /** @type {Promise<boolean> | null} 正在进行的旧明文 Key 迁移 */
  let migratingLegacyKey = null

  /**
   * 旧版本把 API Key 明文写进过配置(embeddingApiKey 字段)。发现就搬到 DSH 凭据库,
   * 成功后把配置里的明文清空 —— 凭据文件受 DSH 保护,配置文件不该留密钥。
   * @returns {Promise<boolean>} 是否已处理(没有旧值也算成功)
   */
  function migrateLegacyEmbeddingKey() {
    const legacy = typeof cfg.embeddingApiKey === 'string' ? cfg.embeddingApiKey.trim() : ''
    if (legacy === '') return Promise.resolve(true)
    if (migratingLegacyKey) return migratingLegacyKey
    const run = (async () => {
      const ref = normalizeCredentialRefName(cfg.embeddingApiKeyRef) || EMBEDDING_ENV_KEY
      const credentials = getCredentials()
      if (!credentials || typeof credentials.set !== 'function') {
        logger.warn?.(
          `[${name}] 配置文件里有明文 embeddingApiKey,但当前没有可用的凭据服务,无法自动迁移;请把密钥移到环境变量 ${ref} 或 $DSH_HOME/.credentials.yaml,并清空配置里的 embeddingApiKey`,
        )
        return false
      }
      try {
        let alreadyStored = false
        if (typeof credentials.describe === 'function') {
          try {
            const info = await credentials.describe(ref)
            alreadyStored = Boolean(info && info.configured === true && info.source === 'file')
          } catch {
            alreadyStored = false
          }
        }
        if (!alreadyStored) await credentials.set(ref, legacy)
        // 凭据已经安全落盘后再清配置里的明文;清空失败也不能再按明文用
        const settings = ctx.get('settings')
        if (settings && typeof settings.mutate === 'function') {
          try {
            await settings.mutate(name, [{ op: 'set', path: ['embeddingApiKey'], value: '' }])
          } catch (error) {
            logger.warn?.(
              `[${name}] 清空配置里的明文 embeddingApiKey 失败,请手动删除该项: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
        cfg.embeddingApiKey = ''
        logger.info?.(`[${name}] 已把配置里的明文 embeddingApiKey 迁移到凭据引用 ${ref},配置里的明文已清空`)
        return true
      } catch (error) {
        logger.warn?.(
          `[${name}] 迁移配置里的明文 embeddingApiKey 失败: ${error instanceof Error ? error.message : String(error)}`,
        )
        return false
      }
    })()
    migratingLegacyKey = run.finally(() => {
      migratingLegacyKey = null
    })
    return migratingLegacyKey
  }

  /** @type {MemoryStore|null} */
  let store = null
  /** 打开失败的原因:工具要报出可读的错,而不是静默失效 */
  let storeError = ''
  const limiter = new WriteLimiter(cfg.maxWritesPerTurn)

  /**
   * 向量索引服务。即使存储还没打开也能构造 —— 它到真正要用时才通过
   * getTable 取 embeddings 表;isActive()/settings() 只读配置,给界面状态用。
   * Key 通过 resolveKey 异步解析(走 DSH 凭据服务),不进配置文件。
   */
  const embedder = new EmbeddingIndex({
    getConfig: () => ({
      enabled: cfg.embeddingEnabled,
      baseUrl: cfg.embeddingBaseUrl,
      model: cfg.embeddingModel,
      minScore: cfg.embeddingMinScore,
      dedupeMinScore: cfg.embeddingDedupeMinScore,
      timeoutMs: cfg.embeddingTimeoutMs,
      batchSize: cfg.embeddingBatchSize,
    }),
    resolveKey: () => resolveEmbeddingKey(),
    getTable: () => (store === null ? null : store.embeddings),
    logger,
  })

  // 启动时顺手把旧版明文 Key 迁移走(不阻塞插件启动;失败会在下次 /settings/read 重试)
  migrateLegacyEmbeddingKey().catch(() => {})

  /**
   * 给界面看的 embedding 状态(不含 key 本身)。
   *
   * Key 来源与就绪状态统一用 embedder.settings() 的结果,避免这里和
   * EmbeddingIndex 各算一遍走偏;另外带上最近一次请求错误和是否在冷却期,
   * 让「连接测试能通但实际召回一直降级」这种情况在界面上看得见。
   * 调用前须先 await embedder.refreshSettings(),保证凭据是刚解析的。
   * @returns {{
   *   embeddingKey: { configured: boolean, source: string, envVar: string, ref: string },
   *   embeddingReady: boolean, embeddingReason: string,
   *   embeddingLastError: { message: string, at: number } | null,
   *   embeddingCoolingDown: boolean,
   * }}
   */
  function embeddingStatus() {
    const settings = embedder.settings()
    const source = settings.apiKeySource
    const ref = normalizeCredentialRefName(cfg.embeddingApiKeyRef) || EMBEDDING_ENV_KEY
    return {
      embeddingKey: {
        configured: source !== '' && settings.apiKey !== '',
        source,
        envVar: ref,
        ref,
      },
      embeddingReady: settings.ready,
      embeddingReason: settings.ready ? '' : embeddingReasonMessage(settings.reason),
      embeddingLastError: embedder.lastError ? { ...embedder.lastError } : null,
      embeddingCoolingDown: embedder.isCoolingDown(),
    }
  }

  /**
   * 每个 session 的注入快照:`sessionId -> text`。
   * 首轮算一次就冻结,同一会话内字节不变 → 请求前缀稳定,前缀缓存不废。
   * @type {Map<string, string>}
   */
  const frozenInject = new Map()

  /**
   * 这个会话最近一次组装是否处于「完整系统提示词」预设:存在 `complete: true`
   * 的段时,宿主会在 waterfall 结束后把它恢复成唯一段落,我们追加的系统段会被
   * 丢掉。这时首轮记忆改在 pre-step 里作为一条上下文消息投递。
   * 由 system-prompt/assemble 每次按实际可见的段设置。
   * @type {Map<string, boolean>}
   */
  const completeFallbackSessions = new Map()

  /**
   * 打开存储。失败不抛 —— 插件保持「工具报错但不炸宿主」。
   * @returns {Promise<void>}
   */
  async function openStore() {
    try {
      const domain = await ctx.storageDomain.open(buildDomainSpec({ z: zod }))
      // caller 拥有 domain 生命周期,挂到自己的 effect 上
      ctx.effect(() => () => { domain.close().catch(() => {}) }, `${name}: domain`)
      store = new MemoryStore({
        domain,
        tables: {
          raw: RAW_TABLE,
          organized: ORGANIZED_TABLE,
          archive: ARCHIVE_TABLE,
          embeddings: EMBEDDING_TABLE,
        },
        // 传函数而不是数组:分类能在设置页运行时改,store 每次校验都读当前值。
        categories: () => cfg.categories,
        allowNewCategories: () => cfg.allowNewCategories,
        embedder,
      })
      storeError = ''
      logger.info?.(`[${name}] 记忆库已打开 (${DOMAIN_NAME})`)
    } catch (error) {
      storeError = error instanceof Error ? error.message : String(error)
      logger.error?.(`[${name}] 记忆库打开失败: ${storeError}`)
    }
  }

  /** 工具可能在 open 完成前被调用,统一 await 这个 promise */
  const ready = openStore()

  /**
   * 拿 store;没就绪就抛一个能看懂的错。
   * @returns {Promise<MemoryStore>} 记忆库
   */
  async function needStore() {
    await ready
    if (store === null) throw new Error(`记忆库不可用: ${storeError || '未知原因'}`)
    return store
  }

  /**
   * 把拒写原因翻成给模型看的话。报错要能指导下一步动作。
   * @param {string} reason 原因码
   * @param {any} detail 附加信息
   * @returns {string} 中文说明
   */
  function explainReject(reason, detail) {
    switch (reason) {
      case REJECT.EMPTY:
        return '正文是空的,没写。'
      case REJECT.TOO_LONG:
        return `正文太长(${detail?.actual ?? '?'} 字,上限 ${detail?.limit ?? 2000})。压成一句结论再写。`
      case REJECT.SECRET:
        return `正文里像有凭证(${(detail?.hits || []).join('、')}),拒写。长期记忆会一直留着,凭据别记进来。`
      case REJECT.DUPLICATE:
        return `已经有一条几乎一样的了(id=${detail?.id},相似度 ${detail?.score})。要补细节就换个说法,别重复记。`
      case REJECT.WRITE_LIMIT:
        return `本回合写入额度用完了(上限 ${cfg.maxWritesPerTurn} 条),剩下的下回合再记。`
      default:
        return `没写成功: ${reason}`
    }
  }

  // ---------- 工具面 ----------

  ctx.tools.register(
    defineTool({
      name: 'memory_write',
      description:
        '把一条值得长期记住的内容写进全局记忆库(跨会话、跨 profile)。' +
        '适合记:用户稳定的偏好与禁忌、项目路径与命令、长期规则、确认过的事实、反复出现的梗。' +
        '不适合记:一次性的对话细节、能从文件里直接读到的内容、密码与令牌(会被拒)。' +
        '写入先进「待整理区」,经整理确认后才进入会注入系统提示的正式条目。' +
        '所以写的时候请写成脱离上下文也看得懂的完整句子,不要写成只有当前对话才懂的省略句。',
      parameters: {
        text: { type: 'string', description: '要记住的正文。一句完整的话,200 字以内最佳(硬上限 2000)。' },
        category: {
          type: 'string',
          // 分类表可以在设置页改,所以描述和枚举都按当前配置生成。
          // 用 getter 而不是快照:工具注册后配置仍可能变,冻结住会给出过时的枚举。
          get description() {
            const names = categoryNames(cfg.categories)
            return `分类,可选:${names.join(' / ')}。不填按 ${'other'} 处理。`
          },
          get enum() {
            return categoryNames(cfg.categories)
          },
        },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: value.message }],
      },
      async execute(args, execCtx) {
        try {
          const s = await needStore()
          const sessionId = sessionIdOf(execCtx?.agent?.session)
          const turnKey = `${sessionId ?? 'unknown'}#${execCtx?.turn ?? 'x'}`
          if (!limiter.take(turnKey)) return { ok: false, message: explainReject(REJECT.WRITE_LIMIT) }

          const result = await s.write({
            text: args.text,
            category: args.category,
            origin: 'agent',
            // 模型自己判断写的不直接进正式条目:先进流水,等用户确认或 AI 整理。
            // 这样「模型觉得自己学会了」不会越过用户直接改注入内容。
            into: 'raw',
            sessionId,
            profile: process.env.DSH_PROFILE,
          })
          if (!result.ok) {
            // 被拒不占额度:换说法重试是合理的
            limiter.release(turnKey)
            return { ok: false, message: explainReject(result.reason, result.detail) }
          }
          return {
            ok: true,
            id: result.id,
            pending: true,
            message:
              `已记入待整理区(id=${result.id},分类=${result.entry.category})。` +
              '这条会在你整理记忆后进入正式条目,当前会话的下个回合还不会自动带上它。',
          }
        } catch (error) {
          return { ok: false, message: `写记忆失败: ${error instanceof Error ? error.message : String(error)}` }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'memory_search',
      description:
        '在全局记忆库里检索。想知道以前记过什么、或当前话题可能跟旧记忆有关时用它。' +
        '默认同时搜「整理过的正式条目」和「未整理的流水」,整理过的优先。',
      parameters: {
        text: { type: 'string', description: '关键词,空格分隔多个且要求全部命中。留空则按分类全列。' },
        category: {
          type: 'string',
          // 同样跟着配置走
          get description() {
            return `只看某个分类:${categoryNames(cfg.categories).join(' / ')}。可选。`
          },
          get enum() {
            return categoryNames(cfg.categories)
          },
        },
        scope: {
          type: 'string',
          description: 'organized = 只看整理过的;raw = 只看未整理流水;all = 都看(默认)。',
          enum: ['organized', 'raw', 'all'],
        },
        limit: { type: 'number', description: '最多返回几条(默认 20,最大 200)。' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: value.message }],
      },
      async execute(args) {
        try {
          const s = await needStore()
          // 异步检索:整词层不变,兜底层在 embedding 可用时走向量、否则退回词法。
          const found = await s.searchAsync(args)
          const lines = found.rows.map(
            (r, i) => `${i + 1}. [${r.category}] ${r.text}  — id=${r.id} (${r.layer})`,
          )
          const st = s.stats()
          return {
            ok: true,
            total: found.total,
            shown: found.rows.length,
            rows: found.rows,
            message:
              found.total === 0
                ? `没找到。库里现有 ${st.organizedCount} 条正式条目、${st.rawCount} 条流水。`
                : `命中 ${found.total} 条(显示 ${found.rows.length} 条):\n${lines.join('\n')}`,
          }
        } catch (error) {
          return { ok: false, message: `查记忆失败: ${error instanceof Error ? error.message : String(error)}` }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'memory_archive',
      description:
        '归档一条记忆:它不再注入系统提示、也不再参与整理,但内容还在,可以查回来。' +
        '用于「这条过时了/记错了」,而不是「彻底删掉」。',
      parameters: {
        id: { type: 'string', description: '要归档的条目 id(memory_search 或记忆设置页里能拿到)。' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: value.message }],
      },
      async execute(args) {
        try {
          const s = await needStore()
          const r = await s.archiveEntry(args.id)
          if (!r.ok) {
            return {
              ok: false,
              message:
                r.reason === 'not-found'
                  ? `没有 id=${args.id} 这条记忆。先用 memory_search 确认 id。`
                  : `归档失败: ${r.reason}`,
            }
          }
          return { ok: true, message: `已归档 id=${args.id}。内容还在,只是不再自动带上。` }
        } catch (error) {
          return { ok: false, message: `归档失败: ${error instanceof Error ? error.message : String(error)}` }
        }
      },
    }),
  )

  // ---------- 界面接口(给 Web GUI 的按钮和设置页用) ----------

  /**
   * 界面接口的路径前缀。客户端 bundle 里写死同一个常量;
   * 改这里必须同步改 client.js 的 API_BASE。
   */
  const API_BASE = '/dsh-global-memory-api'

  /**
   * 包一层:统一处理非本机拒绝、方法限制、异常兜底。
   *
   * `webServer.register` 在同一 (kind,path) 上重复注册会**抛错**,
   * 所以必须在 `ctx.effect` 里注册 —— 插件重载时先拿到 disposer 再重新注册,
   * 否则二次 apply 直接炸(issue #20 的坑)。
   *
   * @param {any} webServer 宿主 HTTP 载体
   * @param {string} suffix 路由后缀
   * @param {(body: any, req: any) => Promise<{ status?: number, body: any }>} handler 处理体
   * @returns {() => void} disposer
   */
  function route(webServer, suffix, handler) {
    return webServer.register({
      kind: 'exact',
      path: API_BASE + suffix,
      async handler(req, res) {
        if (denyNonLoopback(req, res, cfg.allowLanAccess)) return
        try {
          // GET 允许带查询串;写操作要 POST
          const url = new URL(String(req.url || '/'), 'http://localhost')
          const query = Object.fromEntries(url.searchParams.entries())
          let body = query
          if (req.method === 'POST') {
            body = { ...query, ...(await readJsonBody(req)) }
          } else if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const out = await handler(body, req)
          sendJson(res, out.status ?? 200, out.body)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger.error?.(`[${name}] 接口 ${suffix} 失败: ${message}`)
          sendJson(res, 400, { ok: false, error: message })
        }
      },
    })
  }

  /**
   * 读会话表面,按 messageId 取回复正文。
   * @param {string} sessionId 会话 id
   * @param {string} messageId 消息 id
   * @returns {Promise<string>} 正文(空串 = 取不到)
   */
  async function messageTextFor(sessionId, messageId) {
    const sessionQuery = ctx.get('sessionQuery')
    if (!sessionQuery || !sessionId || !messageId) return ''
    try {
      const surface = await sessionQuery.readSurface(sessionId)
      return textOfMessage(surface?.events, messageId)
    } catch (error) {
      logger.error?.(`[${name}] 读会话表面失败: ${error instanceof Error ? error.message : String(error)}`)
      return ''
    }
  }

  /**
   * 读一个用户指定的旧记忆文件。
   *
   * 只读用户明确给出的那一个路径,不扫目录、不猜位置 —— 每个记忆插件
   * 存数据的文件名都不一样,自动扫描等于赌运气,猜错就是静默丢数据。
   *
   * 安全上:这是本机回环接口(见 `denyNonLoopback`),读的也是用户自己
   * 指定的文件,和「打开一个文件」同级,不需要额外限制路径。
   *
   * 大小上限 8MB:够放任何正常规模的记忆备份,又能挡住误点大文件。
   *
   * @param {string} path 文件路径
   * @returns {Promise<{ ok: boolean, text?: string, error?: string, message?: string }>}
   */
  async function readLegacyFile(path) {
    const limit = 8 * 1024 * 1024
    try {
      const buffer = await readFile(path)
      if (buffer.byteLength > limit) {
        return { ok: false, error: 'file-too-large', message: `文件超过 ${Math.floor(limit / 1024 / 1024)}MB` }
      }
      const text = buffer.toString('utf8')
      if (text.trim() === '') return { ok: false, error: 'file-empty' }
      return { ok: true, text }
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : ''
      if (code === 'ENOENT') return { ok: false, error: 'file-not-found' }
      if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: 'file-forbidden' }
      if (code === 'EISDIR') return { ok: false, error: 'is-directory' }
      return { ok: false, error: 'read-failed', message: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 把一条正文写进正式条目。
   *
   * 「记住」按钮表达的是用户明确的「这条我要」,所以直接进 organized,
   * 既不像模型写入那样先堆在 raw 里等整理,也默认 `locked`,
   * 免得下次 AI 整理把它改写掉。
   *
   * @param {object} input
   * @param {string} input.text 正文
   * @param {string} [input.category] 分类
   * @param {string} [input.sessionId] 来源会话
   * @param {string} [input.messageId] 来源消息
   * @returns {Promise<{ ok: boolean, id?: string, text?: string, reason?: string, message?: string }>}
   */
  async function rememberAsUser(input) {
    const s = await needStore()
    const result = await s.write({
      text: input.text,
      category: safeCategory(input.category, cfg.categories),
      origin: 'user',
      into: 'organized',
      sessionId: input.sessionId,
      messageId: input.messageId,
      profile: process.env.DSH_PROFILE,
      locked: true,
    })
    if (!result.ok) {
      return {
        ok: false,
        reason: result.reason,
        message: explainReject(result.reason, result.detail),
      }
    }
    // 把分类也带回去:用户可能选了一个不在当前分类表里的分类,结果被归到
    // 兜底了 —— 界面得能看出来,而不是以为存进了他选的那一类。
    return { ok: true, id: result.id, text: result.entry.text, category: result.entry.category }
  }

  /**
   * 调一次模型,拿整理草稿。
   *
   * 三条约定来自宿主 (`llm` 服务契约,也照 dsh-pet / dsh-agent-persona 的用法):
   * - `llm` 用 `ctx.get('llm')` 取,缺了不该让整个插件炸;
   * - 模型路由优先用调用方指定的,否则跟随宿主当前默认(`agentDefaultModel`);
   * - `stream()` 吐的是原始 chunk,拼正文用官方的 `BlockAssembler` 而不是自己累加,
   *   否则 reasoning 块和 text 块会混。
   *
   * 「先出草稿、用户确认后再存」是需求核心,所以这里**只读不写**。
   *
   * @param {{ provider?: string, model?: string, instruction?: string, budgetChars?: number }} options
   * @returns {Promise<{ ok: true, draft: object[], meta: object } | { ok: false, error: string, message: string }>}
   */
  async function generateOrganizeDraft(options = {}) {
    const s = await needStore()
    // 界面上的选项改完会刷新配置;这里再读一次,保证直接改文件或别处改过时
    // 也能按最新的「流水参不参与分批筛选」来生成草稿。
    refreshConfig()

    const llm = (() => {
      try {
        return ctx.get('llm')
      } catch {
        return undefined
      }
    })()
    if (!llm || typeof llm.stream !== 'function') {
      return { ok: false, error: 'no-llm', message: '宿主没有提供 llm 服务,无法调用模型整理' }
    }

    const route = resolveModelRoute(options)
    if (route === undefined) {
      return { ok: false, error: 'no-model', message: '没有可用模型:请先在设置里选一个默认模型' }
    }

    const current = s.listOrganized()
    const raw = s.listRaw()
    if (raw.length === 0) {
      return { ok: false, error: 'nothing-to-organize', message: '没有待整理的流水条目' }
    }

    // ---- 分批:本批只整理选定分类,其余条目原样不动 ----
    //
    // 记忆库大到一次装不进预算时,靠「调大预算」是死路(模型上下文有限)。
    // 分批是唯一能真的把上千条整理完的办法:一次只碰一类,剩下的原样留在
    // 库里。实现上不另开一套通路 —— 没参与本批的条目走 `reapplyUnseen`
    // 那套「没送进模型就原样保留」的机制,和预算截断共用同一条保证。
    const scope = normalizeOrganizeScope(options.scopeCategories, cfg.categories)
    const inScope = (entry) => scope === null || scope.has(safeCategory(entry?.category, cfg.categories))

    // 本批要处理的正式条目。不在本批的一律不进提示词,后面也一律原样保留。
    const currentInScope = current.filter(inScope)
    // 流水写入时也带分类(经过 safeCategory 归一)。分批整理时默认和正式
    // 条目用同一个范围:只把「分类在本批里」的流水送进模型,别的一律留在
    // 待整理区,等整理到它所属的分类时再处理。选项 organizeBatchRawScope
    // 设成 'all' 可以回到 0.3.0 的行为:每批都带上全部流水,不按分类筛。
    const rawScopeMode = cfg.organizeBatchRawScope === 'all' ? 'all' : 'selected'
    const rawScoped = scope === null || rawScopeMode === 'all' ? raw : raw.filter(inScope)
    const takeRaw = options.includeRaw !== false
    const rawForPrompt = takeRaw ? rawScoped : []
    // 被分类范围挡在批外的流水条数(预算截断不算在这里,那个走 droppedRaw)。
    const rawOutOfScope = raw.length - rawScoped.length
    if (currentInScope.length === 0 && rawForPrompt.length === 0) {
      return { ok: false, error: 'nothing-to-organize', message: '这批分类下没有可整理的条目' }
    }

    const budgetChars = Math.max(
      1000,
      Math.min(200000, Number(options.budgetChars !== undefined ? options.budgetChars : cfg.organizeBudgetChars) || ORGANIZE_INPUT_BUDGET),
    )
    const input = buildOrganizeInput({
      organized: currentInScope,
      raw: rawForPrompt,
      instruction: options.instruction,
      budgetChars,
      categories: cfg.categories,
    })

    let text = ''
    let failure
    try {
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        system: buildOrganizePrompt(cfg.categories),
        messages: [{ role: 'user', content: [{ type: 'text', text: input.text }] }],
        // 整理是加工不是创作,温度压低,让「不许编造」那条约束更容易守住。
        temperature: 0.2,
        purpose: 'global-memory-organize',
      })) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') failure = chunk.reason.failure
      }
    } catch (error) {
      return {
        ok: false,
        error: 'call-failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }

    if (failure !== undefined) {
      return { ok: false, error: 'call-failed', message: String(failure?.message ?? '模型调用失败') }
    }
    if (text.trim() === '') {
      return { ok: false, error: 'empty-reply', message: '模型没有返回内容,稍后再试' }
    }

    const parsed = parseOrganizeResult(text, cfg.categories)
    if (!parsed.ok) {
      return {
        ok: false,
        error: 'bad-result',
        message: `模型返回的结果无法解析（${parsed.reason}${parsed.detail ? `: ${parsed.detail}` : ''}）,请重试`,
      }
    }

    // 这次根本没送进模型的正式条目一律原样保留 —— 模型没见过它们,
    // 不能因为草稿里没有就当被删。两种来源合在一起算:
    //   1. 不在本批分类里的(分批整理时的大多数)
    //   2. 在本批但被预算截断掉的
    const seenOrganized = new Set(input.includedOrganizedKeys)
    const unseen = current.filter((entry) => !seenOrganized.has(organizeEntryKey(entry)))
    const unseenKept = reapplyUnseen(parsed.entries, unseen, cfg.categories)

    // 用户亲手锁定的条目也一律补回来 —— 整理了也不能动它们。
    const locked = reapplyLocked(unseenKept.entries, current, cfg.categories)
    const draft = sortByCategory(locked.entries, cfg.categories)

    // 分批时把「本批之外还有多少条没碰」如实报出来,别让人以为整理完了全库。
    const outOfScope = current.length - currentInScope.length

    return {
      ok: true,
      draft,
      meta: {
        // 草稿只是预览,真正落盘走 /organize/apply
        diff: diffOrganize(draft, current, cfg.categories),
        restoredLocked: locked.restored,
        // 未送进模型而被自动保下来的条数;前端保存时要把这两个 key 列表带回来
        restoredUnseen: unseenKept.restored,
        includedOrganizedKeys: input.includedOrganizedKeys,
        includedRawKeys: input.includedRawKeys,
        droppedOrganized: input.droppedOrganized,
        organizedCount: current.length,
        includedRaw: input.includedRaw,
        droppedRaw: input.droppedRaw,
        rawCount: raw.length,
        budgetChars,
        // 分批信息:本批整理哪些分类、批外还有多少条没碰、这批带不带流水
        scopeCategories: scope === null ? null : [...scope],
        outOfScope,
        batchRaw: takeRaw,
        // 分批时流水按什么范围筛:selected = 只跟勾选分类;all = 旧行为全部流水。
        // 不分批时没有「批内分类」可言,给 null。
        batchRawScope: scope === null ? null : rawScopeMode,
        // 因为分类不在本批而原样留在待整理区的流水条数
        rawOutOfScope,
        // 这次整理用户附带的补充要求(没有就是空串),草稿预览里回显用
        instruction: typeof options.instruction === 'string' ? options.instruction.trim().slice(0, ORGANIZE_INSTRUCTION_MAX) : '',
        provider: route.provider,
        model: route.model,
        source: route.source,
      },
    }
  }

  /**
   * 归一化「这批整理哪些分类」。
   *
   * - 不传 / 传空数组 / 传非数组 → `null`,意思是「不分批,整库都整理」(旧行为)。
   * - 传了合法分类名 → 返回这些分类的 Set,只有它们参与本批。
   *
   * 为什么空数组当「不分批」而不是「什么都不整理」:前端默认就是不分批,
   * 一个空数组更可能是「没选」而不是「选了个空集」。真要做空集,
   * 调用方应该干脆不要调这个接口。
   *
   * @param {unknown} value 调用方给的值
   * @param {Array<{ name: string, label: string }>} categories 当前分类表
   * @returns {Set<string>|null} 本批分类集合;null = 不分批
   */
  function normalizeOrganizeScope(value, categories) {
    if (!Array.isArray(value) || value.length === 0) return null
    const out = new Set()
    for (const item of value) {
      if (typeof item !== 'string') continue
      out.add(safeCategory(item, categories))
    }
    return out.size === 0 ? null : out
  }

  /**
   * 决定这次用哪个模型。
   *
   * 优先级:调用方指定 > 插件配置里的 organizeProvider/organizeModel > 宿主当前默认。
   * 跟 dsh-agent-persona 的 pickModel 一致,用户不至于在三个地方猜。
   *
   * @param {{ provider?: string, model?: string }} options
   * @returns {{ provider: string, model: string, source: string } | undefined}
   */
  function resolveModelRoute(options) {
    if (
      typeof options?.provider === 'string' &&
      options.provider !== '' &&
      typeof options?.model === 'string' &&
      options.model !== ''
    ) {
      return { provider: options.provider, model: options.model, source: 'call' }
    }
    if (typeof cfg.organizeModel === 'string' && cfg.organizeModel !== '') {
      const provider =
        typeof cfg.organizeProvider === 'string' && cfg.organizeProvider !== ''
          ? cfg.organizeProvider
          : (() => {
              try {
                return ctx.get('agentDefaultModel')?.currentSelection?.()?.provider
              } catch {
                return undefined
              }
            })()
      if (typeof provider === 'string' && provider !== '') {
        return { provider, model: cfg.organizeModel, source: 'config' }
      }
    }
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') {
        return { provider: selection.provider, model: selection.model, source: 'host-default' }
      }
    } catch {
      /* 这个部署没挂 agentDefaultModel,落回 undefined */
    }
    return undefined
  }

  // 界面层只在 Web GUI 里有意义。**不能**写成 `ctx.get('webServer')` 然后 if 一下 ——
  // 插件加载顺序不保证 webServer 先就绪,开机时可能还取不到,结果整个界面层
  // 被静默跳过,用户看到的就是接口 404(禁用再启用才能好,因为那时它已经在了)。
  //
  // 正确做法是用 `ctx.inject(['webServer'], cb)` 起一个子插件:宿主会等到
  // webServer 可用才调它。没有 webServer 的环境(纯终端/QQ)里这个子插件
  // 永远不启动,也不报错,记忆工具照常可用。
  ctx.inject(['webServer'], (ctx) => {
    const webServer = ctx.webServer
    if (!webServer) {
      logger.info?.(`[${name}] 没有 webServer(不是 Web GUI),界面接口跳过`)
      return
    }
    ctx.effect(
      () =>
        route(webServer, '/remember', async (body) => {
          const messageId = typeof body?.messageId === 'string' ? body.messageId : ''
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
          // 正文可以显式传(用户在编辑框里改过的),否则按 messageId 去会话里找
          let raw = typeof body?.text === 'string' ? body.text : ''
          if (raw === '') {
            // 两个 id 都没给,这是调用方的错,不是「消息找不到」
            if (sessionId === '' || messageId === '') {
              return { status: 400, body: { ok: false, error: 'missing-id' } }
            }
            raw = await messageTextFor(sessionId, messageId)
          }
          if (raw === '') {
            return { status: 404, body: { ok: false, error: 'message-not-found' } }
          }
          const prepared = prepareRememberText(raw)
          if (prepared.text === '') {
            return { status: 400, body: { ok: false, error: 'empty-after-condense' } }
          }
          const saved = await rememberAsUser({
            text: prepared.text,
            category: body?.category,
            sessionId,
            messageId,
          })
          return { status: saved.ok ? 200 : 409, body: { ...saved, truncated: prepared.truncated } }
        }),
      `${name}: route/remember`,
    )

    ctx.effect(
      () =>
        route(webServer, '/list', async (body) => {
          const s = await needStore()
          const scope = body?.scope === 'raw' ? 'raw' : body?.scope === 'archive' ? 'archive' : 'organized'
          const rows =
            scope === 'raw'
              ? s.listRaw()
              : scope === 'archive'
                ? [...s.archive.entries()].map(([, v]) => v)
                : s.listOrganized()
          return { body: { ok: true, scope, rows, stats: s.stats(), generations: s.listGenerations() } }
        }),
      `${name}: route/list`,
    )

    ctx.effect(
      () =>
        route(webServer, '/update', async (body) => {
          const s = await needStore()
          const id = typeof body?.id === 'string' ? body.id : ''
          if (id === '') return { status: 400, body: { ok: false, error: 'missing-id' } }
          const patch = {}
          if (typeof body?.text === 'string') patch.text = body.text
          if (typeof body?.category === 'string') patch.category = safeCategory(body.category, cfg.categories)
          // 锁定/解锁。注意要显式判断「传了这个字段」而不是看真假值 ——
          // 解锁就是传 locked:false,按真假值判断会让解锁永远生效不了。
          if (typeof body?.locked === 'boolean') patch.locked = body.locked
          // 条目级的「不首轮注入」开关。同样要显式判断传没传,
          // 因为关掉就是传 noInject:false。
          if (typeof body?.noInject === 'boolean') patch.noInject = body.noInject
          if (Object.keys(patch).length === 0) return { status: 400, body: { ok: false, error: 'empty-patch' } }
          const r = await s.updateEntry(id, patch)
          if (r.ok) return { body: r }
          // 失败时给一句人能读的话。客户端拼提示语读的是 message/error,
          // 只回 reason 的话它拿不到可读信息,界面上就只剩「HTTP 404」——
          // 用户看不出是「找不到」还是「这条正文不合规」。
          const message =
            r.reason === 'not-found'
              ? '找不到这条记忆,可能已经被删掉了。'
              : r.reason === 'missing-id'
                ? '没带条目 id。'
                : explainReject(r.reason, r.detail)
          const status = r.reason === 'not-found' || r.reason === 'missing-id' ? 404 : 409
          return { status, body: { ...r, error: r.reason, message } }
        }),
      `${name}: route/update`,
    )

    ctx.effect(
      () =>
        route(webServer, '/archive', async (body) => {
          const s = await needStore()
          const id = typeof body?.id === 'string' ? body.id : ''
          if (id === '') return { status: 400, body: { ok: false, error: 'missing-id' } }
          const r = await s.archiveEntry(id)
          return { status: r.ok ? 200 : 404, body: r }
        }),
      `${name}: route/archive`,
    )

    // --- 彻底删除:不可恢复,界面必须先二次确认 ---
    // 服务端不替界面做确认(它没法知道用户点了没),但要求调用方显式带上
    // confirm:true —— 这样误发一个 {id} 的请求不会直接把记忆删掉。
    ctx.effect(
      () =>
        route(webServer, '/delete', async (body) => {
          if (body?.confirm !== true) {
            return { status: 400, body: { ok: false, error: 'confirm-required' } }
          }
          const s = await needStore()
          const id = typeof body?.id === 'string' ? body.id : ''
          if (id === '') return { status: 400, body: { ok: false, error: 'missing-id' } }
          const r = await s.deleteEntry(id)
          return { status: r.ok ? 200 : 404, body: r }
        }),
      `${name}: route/delete`,
    )

    // --- 手动晋升:把一条待整理流水直接移进正式条目 ---
    // 给「模型调不动」的时候用。不需要 AI,用户自己判断就够了。
    ctx.effect(
      () =>
        route(webServer, '/promote', async (body) => {
          const s = await needStore()
          const id = typeof body?.id === 'string' ? body.id : ''
          if (id === '') return { status: 400, body: { ok: false, error: 'missing-id' } }
          const patch = {}
          if (typeof body?.text === 'string') patch.text = body.text
          if (typeof body?.category === 'string') patch.category = safeCategory(body.category, cfg.categories)
          const r = await s.promoteRaw(id, patch)
          if (r.ok) return { body: { ...r, stats: s.stats() } }
          // not-found 是 404,其余是「这条内容不行」,用 409 让界面能分开说
          const status = r.reason === 'not-found' || r.reason === 'missing-id' ? 404 : 409
          return { status, body: r }
        }),
      `${name}: route/promote`,
    )

    // --- AI 整理:第一步只生成草稿,绝不落盘 ---

    ctx.effect(
      () =>
        route(webServer, '/organize/draft', async (body) => {
          const out = await generateOrganizeDraft({
            provider: typeof body?.provider === 'string' ? body.provider : undefined,
            model: typeof body?.model === 'string' ? body.model : undefined,
            instruction: typeof body?.instruction === 'string' ? body.instruction : undefined,
            budgetChars: typeof body?.budgetChars === 'number' ? body.budgetChars : undefined,
            // 分批:只整理这几类。不传 = 整库(旧行为)。
            scopeCategories: Array.isArray(body?.scopeCategories) ? body.scopeCategories : undefined,
            // 要不要带流水。默认带;分批时带哪些由配置 organizeBatchRawScope 决定
            // (默认只带勾选分类里的流水,'all' 则带全部流水)。
            includeRaw: body?.includeRaw !== false,
          })
          if (!out.ok) {
            // nothing-to-organize 是「没什么可整理」,不是错误,用 200 让界面说人话
            const status = out.error === 'nothing-to-organize' ? 200 : 502
            return { status, body: out }
          }
          return { body: out }
        }),
      `${name}: route/organize-draft`,
    )

    // --- AI 整理:第二步,用户核对/编辑后确认保存 ---

    ctx.effect(
      () =>
        route(webServer, '/organize/apply', async (body) => {
          const s = await needStore()
          const entries = Array.isArray(body?.entries) ? body.entries : null
          if (entries === null) return { status: 400, body: { ok: false, error: 'missing-entries' } }

          // 用户在编辑框里可能改了正文/分类,这里再过一遍闸:
          // 逐条规范化 + 查密钥,任何一条不合法就整体拒绝(和 replaceOrganized 的语义一致)。
          const current = s.listOrganized()
          const cleaned = sortByCategory(
            entries.map((e) => ({
              text: typeof e?.text === 'string' ? e.text : '',
              category: safeCategory(e?.category, cfg.categories),
            })),
            cfg.categories,
          )

          // 同上:草稿生成时没送进模型的正式条目,保存时再补一次。
          // 前端把当时的「已送达 key」带回来;没带(旧前端/直接调接口)就不做这层。
          // 两层都做是故意的:draft 里已补过,但用户可能对着草稿删改过,
          // 或者这份草稿放了很久才点保存,以保存这一刻的正式条目为准。
          //
          // 分批时还有第三个来源:`scopeCategories`。批外的条目本来就不该
          // 被这次保存碰到,所以即使前端漏传了 key,也按分类兜住它们 ——
          // 少一层保护就等于「整理 A 类顺手删光 B 类」,那是灾难。
          let forLock = cleaned
          let restoredUnseen = 0
          const preserve = new Set()
          if (Array.isArray(body?.includedOrganizedKeys)) {
            const seen = new Set(body.includedOrganizedKeys)
            for (const entry of current) if (!seen.has(organizeEntryKey(entry))) preserve.add(organizeEntryKey(entry))
          }
          const applyScope = normalizeOrganizeScope(body?.scopeCategories, cfg.categories)
          if (applyScope !== null) {
            for (const entry of current) {
              if (!applyScope.has(safeCategory(entry?.category, cfg.categories))) preserve.add(organizeEntryKey(entry))
            }
          }
          if (preserve.size > 0) {
            const unseen = current.filter((entry) => preserve.has(organizeEntryKey(entry)))
            const unseenKept = reapplyUnseen(cleaned, unseen, cfg.categories)
            forLock = unseenKept.entries
            restoredUnseen = unseenKept.restored
          }
          const locked = reapplyLocked(forLock, current, cfg.categories)

          const result = await s.replaceOrganized(locked.entries, {
            by: 'user',
            origin: 'organize',
            keepGenerations: 5,
          })
          if (!result.ok) {
            return { status: 400, body: { ok: false, error: result.reason, detail: result.detail } }
          }

          // 整理成功之后按用户设定处置 raw 流水。放在 replaceOrganized 成功之后:
          // 整理都没成,流水当然要原样留着,不然素材白丢了。
          //
          // 这里用 refreshConfig() 而不是启动时的 cfg:用户可能刚在设置页改过
          // 「整理后待整理条目去哪」,不重读就会按旧值走。
          refreshConfig()
          // 只处置这次送进模型的流水:被预算挡在提示词外的那些留在 raw,
          // 下次再整理;否则它们会无声无息地被归档/删除,从没被整理过。
          //
          // 默认分批整理时流水也按分类筛,所以批外分类的流水绝不能因为
          // 没带 key 列表就被顺手处置掉。这里按和 draft 相同的范围兜一层:
          // 即使前端只给了 scopeCategories,也只动本批分类里的流水。
          const rawScopeMode = cfg.organizeBatchRawScope === 'all' ? 'all' : 'selected'
          const rawAllowed = (row) =>
            applyScope === null || rawScopeMode === 'all' || applyScope.has(safeCategory(row?.category, cfg.categories))
          let rawKeys
          if (Array.isArray(body?.includedRawKeys)) {
            // 带了 key 列表也按分类范围过一遍:批外流水即便出现在列表里也不处置。
            const wanted = new Set(body.includedRawKeys)
            rawKeys = s
              .listRaw()
              .filter((row) => wanted.has(organizeEntryKey(row)) && rawAllowed(row))
              .map(organizeEntryKey)
          } else if (applyScope !== null && rawScopeMode !== 'all') {
            // 没带 key 列表时,新默认下只能处置本批分类里的流水。
            rawKeys = s.listRaw().filter(rawAllowed).map(organizeEntryKey)
          }
          const disposed = await s.disposeRawAfterOrganize(cfg.organizedRawDisposition, {
            includedKeys: rawKeys,
          })

          return {
            body: {
              ok: true,
              written: result.written,
              generationId: result.generationId,
              restoredLocked: locked.restored,
              restoredUnseen,
              rawDisposition: disposed,
              stats: s.stats(),
            },
          }
        }),
      `${name}: route/organize-apply`,
    )

    // --- 选项界面:读配置 / 改配置 ---
    //
    // 走宿主的 settings 服务而不是自己写文件:那是官方写配置的路径,
    // 会正常触发 cordis 的重新加载,配置和 patch 文件也保持一致。
    //
    // 哪些能改、哪些只给路径,是刻意分开的:
    // - 能改的:行为偏好(自动记忆、整理后 raw 去向、注入预算、提示开关)。
    // - 只给路径:安全项 allowLanAccess。记忆库是隐私,界面里点一下就能
    //   对局域网敞开,太容易误触。想开就去改文件,那一步本身就是确认。

    /** 界面里能改的字段及其校验。 */
    const EDITABLE = {
      autoMemory: (v) => v === true,
      hintEnabled: (v) => v === true,
      allowNewCategories: (v) => v === true,
      completePromptInject: (v) => v === true,
      injectBudgetChars: (v) => Math.max(200, Math.min(20000, Math.floor(Number(v) || 0) || 4000)),
      maxWritesPerTurn: (v) => Math.max(1, Math.min(20, Math.floor(Number(v) || 0) || DEFAULT_MAX_WRITES_PER_TURN)),
      organizedRawDisposition: (v) => (v === 'keep' || v === 'delete' ? v : 'archive'),
      organizeBatchRawScope: (v) => (v === 'all' ? 'all' : 'selected'),
      organizeModel: (v) => (typeof v === 'string' ? v.trim().slice(0, 200) : ''),
      organizeProvider: (v) => (typeof v === 'string' ? v.trim().slice(0, 200) : ''),
      organizeBudgetChars: (v) =>
        Math.max(1000, Math.min(200000, Math.floor(Number(v) || 0) || ORGANIZE_INPUT_BUDGET)),
      // 分类表:归一化之后再存,别把脏数据写进配置文件。
      // 传空数组表示「回到内置表」,存成 [] 让配置里保持干净。
      categories: (v) => (Array.isArray(v) && v.length > 0 ? normalizeCategoryList(v) : []),
      // 自动召回
      autoRecall: (v) => v === true,
      recallMaxResults: (v) => Math.max(1, Math.min(10, Math.floor(Number(v) || 0) || RECALL_DEFAULT_MAX)),
      recallMinScore: (v) => {
        const n = Number(v)
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : RECALL_DEFAULT_MIN_SCORE
      },
      recallMinPromptChars: (v) =>
        Math.max(0, Math.min(200, Math.floor(Number(v) || 0) || RECALL_DEFAULT_MIN_QUERY_CHARS)),
      // 整类不注入的分类名。归一化之后再存,别把脏名字写进配置。
      // 空数组表示「所有分类都注入」,存成 [] 让配置里保持干净。
      noInjectCategories: (v) => {
        const list = v instanceof Set ? [...v] : Array.isArray(v) ? v : []
        const out = []
        const seen = new Set()
        for (const item of list) {
          const name = sanitizeCategoryName(item)
          if (name === null || seen.has(name)) continue
          seen.add(name)
          out.push(name)
        }
        return out
      },
      recallIgnoredEntries: (v) => v !== false,
      // Embedding 语义检索。API Key 单独允许写入但从不回传;留空字符串 = 清除
      // 配置里的 key(之后若设了环境变量则回落到环境变量)。
      embeddingEnabled: (v) => v === true,
      embeddingBaseUrl: (v) => (typeof v === 'string' ? v.trim().slice(0, 500) : ''),
      embeddingModel: (v) => (typeof v === 'string' ? v.trim().slice(0, 200) : ''),
      // 只允许改凭据引用名;API Key 本身绝不走 settings/write(不进配置文件),
      // 由 /embedding/key 写进 DSH 凭据库。
      embeddingApiKeyRef: (v) => normalizeCredentialRefName(v) || EMBEDDING_ENV_KEY,
      embeddingMinScore: (v) => {
        const n = Number(v)
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : EMBEDDING_DEFAULT_MIN_SCORE
      },
      embeddingDedupeMinScore: (v) => {
        const n = Number(v)
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : EMBEDDING_DEFAULT_DEDUPE_SCORE
      },
      embeddingTimeoutMs: (v) => {
        const n = Number(v)
        return Number.isFinite(n) && n > 0 ? Math.max(1000, Math.min(60000, Math.floor(n))) : EMBEDDING_TIMEOUT_MS
      },
      embeddingBatchSize: (v) => {
        const n = Number(v)
        return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(64, Math.floor(n))) : EMBEDDING_BATCH_SIZE
      },
    }

    /**
     * 读一次本命名空间的配置快照和 revision。
     *
     * revision 必须跟着配置一起给前端,而且**每次写完都要重读** —— 宿主的
     * mutate 是乐观锁:传了 expectedRevision 就必须和当前一致,否则报
     * `changed since it was read`。前端如果一直拿打开页面时那个旧 revision,
     * 保存一次之后第二次保存必然失败。
     *
     * @returns {{ revision: number|undefined }} 当前 revision
     */
    const readRevision = () => {
      const settings = ctx.get('settings')
      try {
        const rows = settings?.describe?.({ redactSecrets: true })
        const mine = Array.isArray(rows) ? rows.find((row) => String(row?.ns) === name) : undefined
        return { revision: typeof mine?.revision === 'number' ? mine.revision : undefined }
      } catch {
        // describe 失败不该让读写整条路断掉:传 undefined 表示「不校验版本」
        return { revision: undefined }
      }
    }

    /** 当前可改项的快照,给界面回填用。 */
    const editableSnapshot = () => ({
      autoMemory: cfg.autoMemory,
      hintEnabled: cfg.hintEnabled,
      allowNewCategories: cfg.allowNewCategories,
      completePromptInject: cfg.completePromptInject,
      injectBudgetChars: cfg.injectBudgetChars,
      maxWritesPerTurn: cfg.maxWritesPerTurn,
      organizedRawDisposition: cfg.organizedRawDisposition,
      organizeBatchRawScope: cfg.organizeBatchRawScope,
      organizeModel: cfg.organizeModel,
      organizeProvider: cfg.organizeProvider,
      organizeBudgetChars: cfg.organizeBudgetChars,
      autoRecall: cfg.autoRecall,
      recallMaxResults: cfg.recallMaxResults,
      recallMinScore: cfg.recallMinScore,
      recallMinPromptChars: cfg.recallMinPromptChars,
      recallIgnoredEntries: cfg.recallIgnoredEntries,
      // Set 转数组给 JSON 用
      noInjectCategories: [...cfg.noInjectCategories],
      // Embedding 语义检索(不含 API Key:key 只报状态,值永远不出宿主)。
      embeddingEnabled: cfg.embeddingEnabled,
      embeddingBaseUrl: cfg.embeddingBaseUrl,
      embeddingModel: cfg.embeddingModel,
      embeddingApiKeyRef: cfg.embeddingApiKeyRef,
      embeddingMinScore: cfg.embeddingMinScore,
      embeddingDedupeMinScore: cfg.embeddingDedupeMinScore,
      embeddingTimeoutMs: cfg.embeddingTimeoutMs,
      embeddingBatchSize: cfg.embeddingBatchSize,
    })

    ctx.effect(
      () =>
        route(webServer, '/settings/read', async () => {
          // 先重读一次,保证界面显示的是文件里真正生效的值,
          // 而不是插件启动那一刻的快照。
          refreshConfig()
          // 旧版明文 Key 先迁到凭据库再回报状态;凭据(含环境变量)每次重新解析
          await migrateLegacyEmbeddingKey()
          await embedder.refreshSettings()
          return {
            body: {
              ok: true,
              ns: name,
              // 可改项
              editable: editableSnapshot(),
              // Embedding API Key 的状态(是否已配置、来源是配置还是环境变量),
              // 不包含 key 本身 —— role('secret') 的字段不进任何回传。
              ...embeddingStatus(),
              revision: readRevision().revision,
              // 分类表单独给:它是个数组,和标量开关混在一起前端不好处理
              categories: cfg.categories,
              // 只读项:界面只展示,不给改
              locked: {
                allowLanAccess: cfg.allowLanAccess,
                configFile: 'cordis.patch.yml',
                configKey: 'allowLanAccess',
              },
              // 哪些项要等下个会话才生效。注入是首轮冻结的,所以只有注入相关。
              nextSessionOnly: ['injectBudgetChars'],
            },
          }
        }),
      `${name}: route/settings-read`,
    )

    ctx.effect(
      () =>
        route(webServer, '/settings/write', async (body) => {
          const settings = ctx.get('settings')
          if (settings === undefined || settings === null || typeof settings.mutate !== 'function') {
            return { status: 503, body: { ok: false, error: 'settings-unavailable' } }
          }

          const patch = body && typeof body.patch === 'object' && body.patch !== null ? body.patch : {}
          /** @type {Array<{ op: string, path: string[], value: unknown }>} */
          const ops = []
          for (const [key, raw] of Object.entries(patch)) {
            const coerce = EDITABLE[key]
            // 不在白名单里的字段一律忽略 —— 别让前端顺手把 allowLanAccess 改了
            if (coerce === undefined) continue
            ops.push({ op: 'set', path: [key], value: coerce(raw) })
          }
          if (ops.length === 0) return { status: 400, body: { ok: false, error: 'nothing-to-write' } }

          try {
            await settings.mutate(name, ops, typeof body?.revision === 'number' ? body.revision : undefined)
          } catch (error) {
            // 版本冲突(别人同时改了配置)要能认出来,别糊成一句「保存失败」。
            // 顺手把最新 revision 带回去,前端可以据此重新读一次再重试。
            const message = error instanceof Error ? error.message : String(error)
            return {
              status: 409,
              body: { ok: false, error: 'write-failed', message, revision: readRevision().revision },
            }
          }

          // 改完立刻让运行时看到新值,不然界面显示已保存、行为却没变。
          const refreshed = refreshConfig()
          limiter.setMax(cfg.maxWritesPerTurn)
          await migrateLegacyEmbeddingKey()
          await embedder.refreshSettings()

          return {
            body: {
              ok: true,
              refreshed,
              editable: editableSnapshot(),
              ...embeddingStatus(),
              // 分类表也可能被改过,跟着回传,前端好更新分组
              categories: cfg.categories,
              // 写完必须回传新 revision:下一次保存要用它,否则乐观锁必冲突
              revision: readRevision().revision,
            },
          }
        }),
      `${name}: route/settings-write`,
    )

    // --- 模型目录:给「AI 整理用哪个模型」做下拉选择 ---
    //
    // 让用户手打 `provider/model` 是件很糟糕的事:模型 id 又长又难记,
    // 打错了要等到整理时才报错。这里枚举宿主真实可用的 provider 和模型,
    // 前端做成两级下拉。
    //
    // 跟整理时的解析顺序对齐:留空 = 跟随会话默认,所以顺带把默认选出来
    // 给界面显示。

    ctx.effect(
      () =>
        route(webServer, '/settings/models', async () => {
          const llm = ctx.get('llm')
          if (llm === undefined || llm === null) {
            return { body: { ok: true, providers: [], defaultSelection: null, unavailable: 'no-llm' } }
          }

          /** @type {Array<{id: string, name: string, models: Array<{id: string, name: string}>}>} */
          const providers = []
          let listProviders = []
          try {
            listProviders = typeof llm.listProviders === 'function' ? llm.listProviders() : []
          } catch {
            listProviders = []
          }
          for (const p of Array.isArray(listProviders) ? listProviders : []) {
            const id = String((p && p.id) || '').trim()
            if (id === '') continue
            /** @type {Array<{id: string, name: string}>} */
            let models = []
            try {
              const list = typeof llm.listModels === 'function' ? await llm.listModels(id) : []
              models = (Array.isArray(list) ? list : [])
                .map((m) => ({
                  id: String((m && m.id) || '').trim(),
                  name: String((m && m.name) || (m && m.id) || '').trim(),
                }))
                .filter((m) => m.id !== '')
            } catch {
              // 单个 provider 拉不到目录就跳过,别让它拖垮整个列表
            }
            if (models.length > 0) {
              providers.push({ id, name: String((p && p.name) || id).trim() || id, models })
            }
          }

          // 整理时的默认选择,和 resolveOrganizeModel 的兜底逻辑一致
          let defaultSelection = null
          try {
            const sel = ctx.get('agentDefaultModel')?.currentSelection?.()
            if (sel && sel.provider && sel.model) {
              defaultSelection = { provider: String(sel.provider), model: String(sel.model) }
            }
          } catch {
            defaultSelection = null
          }

          return { body: { ok: true, providers, defaultSelection } }
        }),
      `${name}: route/settings-models`,
    )

    // --- Embedding API Key 的保存/清除 ---
    //
    // Key 绝不写进 cordis.patch.yml:配置里只保存引用名(embeddingApiKeyRef),
    // 真实密钥交给 DSH 的 credentials 服务落进受保护的 $DSH_HOME/.credentials.yaml
    // (或由同名环境变量提供)。响应只回状态,不回传 key。
    ctx.effect(
      () =>
        route(webServer, '/embedding/key', async (body) => {
          refreshConfig()
          const action = typeof body?.action === 'string' ? body.action : ''
          if (action !== 'set' && action !== 'clear') {
            return { status: 400, body: { ok: false, error: 'bad-action' } }
          }
          const credentials = getCredentials()
          if (!credentials || typeof credentials.set !== 'function' || typeof credentials.unset !== 'function') {
            const ref = normalizeCredentialRefName(cfg.embeddingApiKeyRef) || EMBEDDING_ENV_KEY
            return {
              status: 503,
              body: {
                ok: false,
                error: 'credentials-unavailable',
                message: `当前 DSH 没有挂载凭据服务,无法保存 API Key;请改用环境变量 ${ref} 提供`,
              },
            }
          }
          const ref = normalizeCredentialRefName(cfg.embeddingApiKeyRef) || EMBEDDING_ENV_KEY
          try {
            if (action === 'set') {
              const value = typeof body?.value === 'string' ? body.value.trim().slice(0, 500) : ''
              if (value === '') return { status: 400, body: { ok: false, error: 'empty-key' } }
              await credentials.set(ref, value)
            } else {
              await credentials.unset(ref)
            }
          } catch (error) {
            return {
              status: 500,
              body: {
                ok: false,
                error: 'credential-write-failed',
                message: error instanceof Error ? error.message : String(error),
              },
            }
          }
          await embedder.refreshSettings()
          return { body: { ok: true, ...embeddingStatus() } }
        }),
      `${name}: route/embedding-key`,
    )

    // --- Embedding 连接测试:给选项页的「测试连接」按钮用 ---
    //
    // 实际发一次最小请求,回维度/延迟/Key 来源,方便填完地址和模型后当场确认。
    // 先 refreshConfig(),保证刚在界面保存的值立刻生效、不用重启。
    ctx.effect(
      () =>
        route(webServer, '/embedding/test', async () => {
          refreshConfig()
          await migrateLegacyEmbeddingKey()
          await embedder.refreshSettings()
          const result = await embedder.test()
          return { body: { ...result, ...embeddingStatus() } }
        }),
      `${name}: route/embedding-test`,
    )

    // --- 回滚到某一代整理结果 ---

    ctx.effect(
      () =>
        route(webServer, '/organize/rollback', async (body) => {
          const s = await needStore()
          const generationId = typeof body?.generationId === 'string' ? body.generationId : ''
          if (generationId === '') return { status: 400, body: { ok: false, error: 'missing-generation' } }
          const r = await s.rollbackTo(generationId)
          return { status: r.ok ? 200 : 404, body: { ...r, stats: r.ok ? s.stats() : undefined } }
        }),
      `${name}: route/organize-rollback`,
    )

    // --- 旧记忆导入:先预览,确认后才落盘 ---

    ctx.effect(
      () =>
        route(webServer, '/import/preview', async (body) => {
          let raw = ''
          const path = typeof body?.path === 'string' ? body.path.trim() : ''
          const text = typeof body?.text === 'string' ? body.text : ''

          if (path !== '') {
            // 用户明确给了路径才读盘。不猜、不扫描目录 ——
            // 每个插件存数据的文件名都不一样,扫出来一堆无关文件反而更糟。
            const info = await readLegacyFile(path)
            if (!info.ok) return { status: 400, body: { ok: false, error: info.error, message: info.message } }
            raw = info.text
          } else if (text !== '') {
            raw = text
          } else {
            return { status: 400, body: { ok: false, error: 'missing-input' } }
          }

          const parsed = parseLegacyMemory(raw, {
            categories: cfg.categories,
            allowNewCategories: cfg.allowNewCategories,
          })
          if (parsed.entries.length === 0) {
            return {
              status: 200,
              body: { ok: false, error: parsed.reason || 'nothing-parsed', format: parsed.format },
            }
          }
          return {
            body: {
              ok: true,
              format: parsed.format,
              dropped: parsed.dropped,
              entries: parsed.entries,
              existing: (await needStore()).stats(),
            },
          }
        }),
      `${name}: route/import-preview`,
    )

    ctx.effect(
      () =>
        route(webServer, '/import/apply', async (body) => {
          const s = await needStore()
          const entries = Array.isArray(body?.entries) ? body.entries : null
          if (entries === null) return { status: 400, body: { ok: false, error: 'missing-entries' } }
          if (entries.length === 0) return { status: 400, body: { ok: false, error: 'empty-entries' } }

          // 用户在预览里可能改过正文/分类,这里照样过写闸(规范化 + 密钥 + 去重)。
          // 单条被拒不影响其余 —— 导入是自家存量数据,不该因为一条重复就全丢。
          //
          // 带 locked / noInject 的条目(自家导出的备份)要回正式层 organized,
          // 否则 raw 不认这两个标记,还原就丢了一半。没带标记的旧格式照旧进 raw
          // 待整理区,行为不变。两层各写一批、各过写闸、各计数;单条被拒不连累别人。
          const marked = []
          const plain = []
          for (const e of entries) {
            const locked = e?.locked === true
            const noInject = e?.noInject === true
            // 开着 allowNewCategories 时,表外但形状合法的分类原样保留,
            // 和 store.cat 的写入校验一致;否则表外归 other。
            const fresh = cfg.allowNewCategories ? sanitizeCategoryName(e?.category) : null
            const entry = {
              text: typeof e?.text === 'string' ? e.text : '',
              category: fresh !== null ? fresh : safeCategory(e?.category, cfg.categories),
            }
            if (locked || noInject) {
              if (locked) entry.locked = true
              if (noInject) entry.noInject = true
              marked.push(entry)
            } else {
              plain.push(entry)
            }
          }

          const reasons = {}
          const ids = []
          let restored = 0
          let pending = 0
          const writeGroup = async (list, into) => {
            if (list.length === 0) return
            const r = await s.writeMany(list, { into, origin: 'import' })
            if (into === 'organized') restored += r.written
            else pending += r.written
            for (const key of Object.keys(r.reasons)) {
              reasons[key] = (reasons[key] || 0) + r.reasons[key]
            }
            for (const id of r.ids) ids.push(id)
          }
          await writeGroup(marked, 'organized')
          await writeGroup(plain, 'raw')

          const written = restored + pending
          return {
            body: {
              ok: written > 0,
              written,
              rejected: entries.length - written,
              reasons,
              ids,
              restored,
              pending,
              stats: s.stats(),
            },
          }
        }),
      `${name}: route/import-apply`,
    )

    // --- 导出:把记忆落成一份能再导回来的 JSON ---
    //
    // 格式:`{ entries: [{ text, category, locked?, noInject? }] }` —— 和 /import/preview 对齐。
    // 两个标记只在为真时出现,默认条目还是 `{ text, category }`;
    // 这样导出的文件直接粘回导入框就能还原。导出和导入各写一套格式的话,
    // 用户备份出来的东西过半年自己都读不回去了。
    ctx.effect(
      () =>
        route(webServer, '/export', async (body) => {
          const s = await needStore()
          const scope = body?.scope === 'all' ? 'all' : body?.scope === 'raw' ? 'raw' : 'organized'
          // 归档默认不带:它是「删了但又想留一手」的东西,不是正式记忆。
          // 想连归档一起备份时显式要。
          const withArchive = body?.includeArchive === true

          /** @type {Array<{ text: string, category: string }>} */
          const entries = []
          const seen = new Set()
          const push = (rows) => {
            for (const row of rows) {
              const text = typeof row?.text === 'string' ? row.text.trim() : ''
              if (text === '' || seen.has(text)) continue
              seen.add(text)
              /** @type {{ text: string, category: string, locked?: boolean, noInject?: boolean }} */
              const entry = { text, category: s.cat(row.category) }
              // 条目标记只在为真时写出:默认条目仍是 `{ text, category }`,
              // 带标记的导出再导回来能原样回到正式层。
              if (row?.locked === true) entry.locked = true
              if (row?.noInject === true) entry.noInject = true
              entries.push(entry)
            }
          }

          // 同一正文在多个来源出现时只留先出现的那条(顺序:正式 → 待整理 → 归档)。
          // 带标记的正式条目排在最前,所以它的标记不会被后面的同名副本盖掉。

          if (scope === 'all') {
            push(s.listOrganized())
            push(s.listRaw())
          } else if (scope === 'raw') {
            push(s.listRaw())
          } else {
            push(s.listOrganized())
          }
          if (withArchive) push(s.listArchive())

          // 导出的 payload 里带上时间和条数,方便人肉确认这份备份是什么时候的;
          // 导入时这些字段会被忽略(它只认 entries),不影响回灌。
          return {
            body: {
              ok: true,
              exportedAt: new Date().toISOString(),
              scope,
              includeArchive: withArchive,
              count: entries.length,
              // 直接给文本,界面拿去下载,不用再序列化一遍
              text: JSON.stringify({ entries }, null, 2),
            },
          }
        }),
      `${name}: route/export`,
    )

    logger.info?.(`[${name}] 界面接口已挂在 ${API_BASE}`)
  })

  // ---------- 系统提示注入(首轮,按 session 冻结) ----------

  /**
   * 每个 session 首轮真正注入进去的条目 id 集合。
   *
   * 自动召回要用它:**已经注入过的不要再召一遍**。首轮注入受预算限制,
   * 只装得下前若干条,剩下的本来就不在上下文里 —— 那些才是召回该补的。
   * 不做这个排除的话,每轮都会把系统提示里已经写着的东西再塞一次,又贵
   * 又容易让模型以为重复出现的是两件不同的事。
   * @type {Map<string, Set<string>>}
   */
  const frozenInjectedIds = new Map()

  /** 已经投递过首轮记忆消息的会话(每个会话只投一次)。 @type {Set<string>} */
  const firstTurnDelivered = new Set()

  /**
   * 注入三处(首轮注入、增量提示、自动召回)共用的分类表与展示名。
   *
   * 不再写死内置 `CATEGORY_LABELS` —— 用户自定义的分类要拿表里的展示名,
   * 分桶也按这份表走,否则自定义分类全被归一成 `other`。
   *
   * 开着 `allowNewCategories` 时,库里可能已经有表外的合法分类名(AI 自己
   * 长出来的);这些名字也并进表里,展示名退回名字本身,保住各自的桶。
   * 没开时表外旧名照旧归 `other`,和 store 的写入校验保持一致。
   *
   * @param {Array<object>} [rows] 这批要渲染的条目
   * @returns {{ categories: Array<{ name: string, label: string }>, labels: Record<string, string> }}
   */
  function injectionTaxonomy(rows = []) {
    const categories = normalizeCategoryList(cfg.categories)
    /** @type {Record<string, string>} */
    const labels = {}
    for (const item of categories) labels[item.name] = item.label
    if (cfg.allowNewCategories) {
      for (const row of Array.isArray(rows) ? rows : []) {
        const found = sanitizeCategoryName(row?.category)
        if (found === null || Object.prototype.hasOwnProperty.call(labels, found)) continue
        labels[found] = CATEGORY_LABELS[found] || found
        categories.push({ name: found, label: labels[found] })
      }
    }
    return { categories, labels }
  }

  /**
   * 这个 Agent 能不能碰到 memory_search 工具。
   *
   * 预设可以给工具根注册表配白名单(聊天模式的 native 根只放行
   * web_search / web_fetch),这时模型看不到也调不动记忆工具,注入文案里
   * 就不能再让它去查 memory_search。PTC 预设的根只直接列出 run_code,
   * 但记忆工具仍在程序绑定里可用,按 getRegistration 判断。拿不到工具
   * 服务(极简测试桩、旧宿主)时按「可见」处理,保持旧文案不变。
   *
   * @param {any} agent agent 作用域
   * @returns {boolean}
   */
  function memorySearchVisible(agent) {
    try {
      const tools = ctx.tools
      if (!tools || typeof tools.getAll !== 'function') return true
      const entries = tools.getAll(agent)
      if (Array.isArray(entries) && entries.some((d) => d && d.name === 'memory_search')) return true
      const onlyRunCode = Array.isArray(entries) && entries.some((d) => d && d.name === 'run_code')
      if (onlyRunCode && typeof tools.getRegistration === 'function') {
        return tools.getRegistration('memory_search', agent) !== undefined
      }
      return false
    } catch {
      return true
    }
  }

  /** 首轮记忆正文前的说明;模型没有 memory_search 时不教它去调一个不存在的工具。 */
  function memoryPreamble(withTool) {
    return withTool
      ? '以下是跨会话积累的长期记忆。与当前对话冲突时以当前对话为准;\n需要更多细节或原文时用 memory_search 查。'
      : '以下是跨会话积累的长期记忆。与当前对话冲突时以当前对话为准。'
  }

  /**
   * 首轮注入正文。同一个会话算一次就不变 —— 这是前缀缓存能命中的前提。
   * @param {string|undefined} sessionId 会话 id
   * @param {boolean} [memorySearch] 这个会话里 memory_search 是否可用(决定省略提示的措辞)
   * @returns {string} 注入文本(空串 = 不注入)
   */
  function frozenBlockFor(sessionId, memorySearch = true) {
    const key = sessionId ?? ''
    const hit = frozenInject.get(key)
    if (hit !== undefined) return hit
    if (store === null) return ''
    const rows = store.listOrganized()
    if (rows.length === 0) {
      frozenInject.set(key, '')
      frozenInjectedIds.set(key, new Set())
      return ''
    }
    const taxonomy = injectionTaxonomy(rows)
    const rendered = renderMemoryBlock(rows, {
      budgetChars: cfg.injectBudgetChars,
      categories: taxonomy.categories,
      labels: taxonomy.labels,
      excludedCategories: cfg.noInjectCategories,
      memorySearch,
    })
    // 已注入集合直接由渲染结果给出。**不要在这里另写一套裁剪逻辑**:
    // 之前那么干过,渲染那边一加跳过条件(条目标记、分类排除)就会和这里
    // 错位,召回跟着漏补或重复补。
    frozenInjectedIds.set(key, new Set(rendered.includedIds))
    frozenInject.set(key, rendered.text)
    return rendered.text
  }

  /**
   * 往系统提示里加一段。
   *
   * 为什么用 `system-prompt/assemble` 而不是 `ctx.systemPrompt.section()`:
   * 后者的回调只拿得到 `{ scope, signal }`,**看不到 session**,没法按会话冻结;
   * 这里入参 `context` 里有 `agent.session`。
   *
   * 两个必须照抄的细节:
   * - 段必须带 `order`:宿主的 section schema 要求 `order: z.number()`,
   *   缺了 undefined 过不了落盘前的 JSON 校验,整轮对话直接失败。
   * - 段必须 `interpolate: false`:默认会对正文做 `{{变量}}` 插值,
   *   记忆是用户数据,出现畸形 `{{` 会抛错;就算不抛也不该被当模板。
   */
  const MEMORY_SECTION_ORDER = 10300

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const assembled = await next()
    try {
      const sessionId = sessionIdOf(context?.agent?.session)
      const complete = Array.isArray(assembled?.sections) && assembled.sections.some((s) => s && s.complete === true)
      if (complete) {
        // 完整系统提示词预设(聊天模式、极简模式):宿主会把系统提示恢复成只剩
        // complete 段,监听器追加的段一律被丢掉。登记下来,改走 pre-step 消息兜底。
        completeFallbackSessions.set(sessionId ?? '', true)
        return assembled
      }
      completeFallbackSessions.delete(sessionId ?? '')
      const visible = memorySearchVisible(context?.agent)
      const text = frozenBlockFor(sessionId, visible)
      if (text === '') return assembled
      return {
        ...assembled,
        sections: [
          ...assembled.sections,
          {
            name: `${name}/long-term-memory`,
            order: MEMORY_SECTION_ORDER,
            text: memoryPreamble(visible) + '\n\n' + text,
            interpolate: false,
          },
        ],
      }
    } catch (error) {
      logger.error?.(`[${name}] 注入记忆失败,本轮不带记忆: ${error instanceof Error ? error.message : String(error)}`)
      return assembled
    }
  })

  // ---------- 中途增量提示 ----------

  /**
   * 每个会话的注入水位:这个会话「已经知道」到哪个时间点为止。
   *
   * 关键点:**水位按会话存,不按回合存**。按回合存会让每个回合都从 0 起算,
   * 于是每回合都把全部记忆重报一遍 —— 那等于把系统提示里的东西又说一次,
   * 又贵又蠢。首次设水位时取「本会话已注入内容对应的最大时间」,
   * 这样首轮注入过的东西不会被立刻重报。
   *
   * 水位存在内存里(`dsh-time-context` 用 sessionProjections 落盘):
   * 插件重载会重报一次,只多一行提示,代价可接受,换来实现简单。
   * @type {Map<string, number>}
   */
  const hintWatermark = new Map()

  /**
   * 会话首次出现时的水位:本会话已注入快照对应的最大时间。
   * 快照是「老库全量」,所以直接取库里最新的时间戳 —— 它已经被告知过了。
   * @returns {number} 水位
   */
  function initialWatermark() {
    if (store === null) return 0
    return store.listOrganized().reduce((max, row) => Math.max(max, Number(row.updatedAt || row.createdAt || 0)), 0)
  }

  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal }, next) => {
      const decision = await next()
      if (decision?.kind === 'reject' || signal?.aborted) return decision
      try {
        if (!cfg.hintEnabled || store === null || step !== 1) return decision

        const hintKey = sessionIdOf(agent?.session) ?? 'unknown'
        if (!hintWatermark.has(hintKey)) hintWatermark.set(hintKey, initialWatermark())
        const watermark = hintWatermark.get(hintKey) || 0

        const fresh = store
          .listOrganized()
          .filter((row) => Number(row.updatedAt || row.createdAt || 0) > watermark)
        if (fresh.length === 0) return decision

        const taxonomy = injectionTaxonomy(fresh)
        const text = renderHint(fresh, { ...taxonomy, maxChars: MAX_HINT_CHARS, memorySearch: memorySearchVisible(agent) })
        if (text === '') return decision

        hintWatermark.set(
          hintKey,
          fresh.reduce((max, row) => Math.max(max, Number(row.updatedAt || row.createdAt || 0)), watermark),
        )

        const message = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: HINT_KIND, form: HINT_FORM },
        })
        // 必须 spread:要保住 startsRequestSeries 等既有字段
        return { ...decision, messages: [...(decision.messages ?? []), message] }
      } catch (error) {
        logger.error?.(`[${name}] 增量提示失败,跳过: ${error instanceof Error ? error.message : String(error)}`)
        return decision
      }
    },
    { prepend: true },
  )

  // ---------- 自动召回(每轮按话题补相关条目) ----------

  /**
   * 每轮第一次进入前,按用户这轮说的话去库里捞相关条目补进上下文。
   *
   * 为什么在 `agent/pre-step` 而不是系统提示里:系统提示里的记忆块是按
   * 会话冻结的(为了前缀缓存),每轮往里加东西等于每轮都让缓存失效。补成
   * 一条消息则不影响前缀 —— 前缀只到系统提示为止,消息追加在后面。
   *
   * 为什么只看 `step === 1`:一轮里模型可能连调好几次工具,每次都会走
   * pre-step。只在第一步召回,后面的步骤上下文里已经带着这条消息了。
   *
   * 为什么排除首轮已注入的条目:那些本来就在系统提示里,再补一遍纯属浪费,
   * 还会让模型以为同一件事出现了两次。
   */
  ctx.on(
    'agent/pre-step',
    async ({ agent, step, messages, signal }, next) => {
      const decision = await next()
      if (decision?.kind === 'reject' || signal?.aborted) return decision
      try {
        if (!cfg.autoRecall || store === null || step !== 1) return decision

        const sessionKey = sessionIdOf(agent?.session) ?? ''
        // 首轮注入集合要在这里确保算过:如果本轮恰好是会话第一步,
        // frozenBlockFor 已经被 system-prompt/assemble 调过了,但没被调过
        // (比如那个钩子没挂上)也不能因此把全库都当成「没注入过」。
        const memorySearch = memorySearchVisible(agent)
        if (!frozenInjectedIds.has(sessionKey)) frozenBlockFor(sessionKey, memorySearch)
        const already = frozenInjectedIds.get(sessionKey) || new Set()

        const query = userTextOf(messages)
        if (query.length < cfg.recallMinPromptChars) return decision

        // 候选池:排掉首轮已注入的,再按 recallIgnoredEntries 决定要不要
        // 排掉「标了不首轮注入」的条目。
        //
        // 注意这两个排除是**不同**的:
        // - 首轮已注入 → 一定排掉,再补一遍就是重复喂。
        // - 标了不注入 → 由配置决定。默认允许召回,因为不注入只是为了省
        //   首轮上下文,不是「永远别给模型看」。
        const allowIgnored = cfg.recallIgnoredEntries
        const pool = store
          .listOrganized()
          .filter((row) => !already.has(row.id))
          .filter((row) => allowIgnored || row.noInject !== true)
        if (pool.length === 0) return decision

        // 相关性判断:embedding 开启且可用时走向量(替代词法);向量请求失败/
        // 超时/配置不全时退回词法。向量成功但没够阈值的条目时不再跑词法 ——
        // 「向量替代词法」只在不可用时兜底,不是两边取并集。
        let picked
        if (embedder.isActive()) {
          try {
            picked = await embedder.recall(query, pool, {
              max: cfg.recallMaxResults,
              maxChars: RECALL_DEFAULT_MAX_CHARS,
              minScore: cfg.embeddingMinScore,
              signal,
            })
          } catch {
            // EmbeddingIndex 已记过错误日志;退回词法
            picked = selectRecall(query, pool, {
              max: cfg.recallMaxResults,
              minScore: cfg.recallMinScore,
              maxChars: RECALL_DEFAULT_MAX_CHARS,
              index: buildIndex(pool),
            })
          }
        } else {
          picked = selectRecall(query, pool, {
            max: cfg.recallMaxResults,
            minScore: cfg.recallMinScore,
            maxChars: RECALL_DEFAULT_MAX_CHARS,
            index: buildIndex(pool),
          })
        }
        // 等待 embedding 请求期间本轮可能已被取消,别往已取消的回合里塞消息。
        if (signal?.aborted) return decision
        if (picked.rows.length === 0) return decision

        const text = renderRecallBlock(picked.rows, {
          labels: injectionTaxonomy(picked.rows).labels,
          memorySearch,
        })
        if (text === '') return decision

        logger.info?.(`[${name}] 自动召回 ${picked.rows.length} 条(候选 ${picked.considered} 条)`)
        const message = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: RECALL_KIND, form: HINT_FORM },
        })
        // 必须 spread:要保住 startsRequestSeries 等既有字段
        return { ...decision, messages: [...(decision.messages ?? []), message] }
      } catch (error) {
        logger.error?.(`[${name}] 自动召回失败,跳过: ${error instanceof Error ? error.message : String(error)}`)
        return decision
      }
    },
    { prepend: true },
  )

  /**
   * 回收旧回合的写入计数。
   *
   * **不能用 `ctx.on('turn/end')`**:那是会话日志的记录类型,由 agent-loop 的
   * `session.append("turn/end", …)` 写盘,Cordis 并不派发同名事件 ——
   * 挂上去永远不触发,计数会随会话数一直涨。改成在每步开始前清掉非当前回合的计数。
   */
  ctx.on('agent/pre-step', async ({ turn }, next) => {
    try {
      const keep = `#${turn}`
      for (const key of limiter.counts.keys()) {
        if (!key.endsWith(keep)) limiter.counts.delete(key)
      }
    } catch {
      /* 清理失败不影响主流程 */
    }
    return next()
  })

  // ---------- 完整系统提示词预设的首轮记忆消息兜底 ----------

  /**
   * 聊天模式、极简模式这类预设的人设带 `complete: true`,宿主会把系统提示
   * 恢复成只剩人设那一句,监听器追加的系统段全被丢掉 —— 记忆进不了模型视野。
   * 这里在会话第一步把同一份按会话冻结的记忆块,作为一条带来源标记的上下文
   * 消息投进历史(和自动召回、中途提示同一条路;消息不受 complete 影响)。
   *
   * - 只投一次:`firstTurnDelivered` 按会话记着,后续步骤/回合不再投。
   * - 首轮投过的条目照样记进 `frozenInjectedIds`,自动召回不会重复补。
   * - `completePromptInject` 关掉时完全不投。
   * - 只在 assemble 确认本会话存在 complete 段(`completeFallbackSessions`)时投;
   *   标准模式等照旧走系统提示段,不会多一条消息。
   */
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    if (decision?.kind === 'reject' || signal?.aborted) return decision
    try {
      if (!cfg.completePromptInject || store === null || step !== 1) return decision
      const sessionKey = sessionIdOf(agent?.session) ?? ''
      if (completeFallbackSessions.get(sessionKey) !== true) return decision
      if (firstTurnDelivered.has(sessionKey)) return decision
      // 先记成已投:即使这次没内容(库空)也不每步重试;之后新增走 hint/recall。
      firstTurnDelivered.add(sessionKey)

      const visible = memorySearchVisible(agent)
      const text = frozenBlockFor(sessionKey, visible)
      if (text === '') return decision

      const message = createUserMessage({
        content: [{ type: 'text', text: memoryPreamble(visible) + '\n\n' + text }],
        source: { kind: FIRST_TURN_KIND, form: HINT_FORM },
      })
      // 必须 spread:要保住 startsRequestSeries 等既有字段
      return { ...decision, messages: [...(decision.messages ?? []), message] }
    } catch (error) {
      logger.error?.(`[${name}] 首轮记忆消息投递失败,跳过: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  // 插件卸载:清缓存
  ctx.effect(() => () => {
    frozenInject.clear()
    frozenInjectedIds.clear()
    completeFallbackSessions.clear()
    firstTurnDelivered.clear()
    hintWatermark.clear()
    limiter.clear()
  }, `${name}: caches`)
}

/** 诊断/测试用的只读导出。 */
export const internals = { DOMAIN_NAME, HINT_KIND, HINT_FORM, RECALL_KIND, FIRST_TURN_KIND, sessionIdOf, userTextOf }
