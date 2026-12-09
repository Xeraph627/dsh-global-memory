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
 * @module dsh-global-memory
 */

import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  CATEGORIES,
  CATEGORY_LABELS,
  DEFAULT_MAX_WRITES_PER_TURN,
  MAX_HINT_CHARS,
  renderHint,
  renderMemoryBlock,
} from './src/pure.js'
import { ARCHIVE_TABLE, DOMAIN_NAME, ORGANIZED_TABLE, RAW_TABLE, buildDomainSpec } from './src/domain.js'
import { denyNonLoopback, prepareRememberText, readJsonBody, safeCategory, sendJson, textOfMessage } from './src/http.js'
import { MemoryStore, REJECT, WriteLimiter } from './src/store.js'

/** Cordis 插件名,同时是 source.kind 与日志标签。 */
export const name = 'global-memory'

/**
 * 依赖的服务。`storageDomain` 缺了插件不激活(不抛错),
 * 这样在没装存储栈的 profile 里也不会炸。
 *
 * `webServer` / `sessionQuery` **故意不放进 inject**:它们只在 Web GUI 里存在,
 * 缺了也不该让整套记忆工具失效。实现里用 `ctx.get()` 取,取不到就跳过界面相关部分。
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
 * 插件配置。只放开关和阈值 —— 正文永远不进这里。
 *
 * 注意这是 **schemastery**(宿主的插件 Config 用这套),不是 zod。
 * `.default()` 的字段在用户不写配置时也会出现在 config 里。
 */
export const Config = z.object({
  autoMemory: z
    .boolean()
    .default(false)
    .description('允许模型自己判断哪些内容值得记并主动调用 memory_write。关闭时只有你点「记住」才会写入。'),
  injectBudgetChars: z
    .number()
    .default(4000)
    .description('首轮注入系统提示的记忆正文字符上限。超出部分按分类整块裁掉,并注明省略条数。'),
  maxWritesPerTurn: z
    .number()
    .default(DEFAULT_MAX_WRITES_PER_TURN)
    .description('每个回合模型最多主动写入的记忆条数。'),
  hintEnabled: z
    .boolean()
    .default(false)
    .description('会话中途有新记忆时,在下一步之前补一条提示。关闭时中途写入完全静默。'),
  allowLanAccess: z
    .boolean()
    .default(false)
    .description('允许局域网内的设备调用记忆库接口。默认只认本机回环地址 —— 记忆是隐私数据,别随手放开。'),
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
 * 插件主体。
 * @param {any} ctx 插件上下文
 * @param {any} config 已校验的配置
 */
export function apply(ctx, config) {
  const cfg = {
    autoMemory: config?.autoMemory === true,
    injectBudgetChars: Math.max(200, Number(config?.injectBudgetChars) || 4000),
    maxWritesPerTurn: Math.max(1, Number(config?.maxWritesPerTurn) || DEFAULT_MAX_WRITES_PER_TURN),
    hintEnabled: config?.hintEnabled === true,
    allowLanAccess: config?.allowLanAccess === true,
  }
  const logger = ctx.logger ?? console

  /** @type {MemoryStore|null} */
  let store = null
  /** 打开失败的原因:工具要报出可读的错,而不是静默失效 */
  let storeError = ''
  const limiter = new WriteLimiter(cfg.maxWritesPerTurn)

  /**
   * 每个 session 的注入快照:`sessionId -> text`。
   * 首轮算一次就冻结,同一会话内字节不变 → 请求前缀稳定,前缀缓存不废。
   * @type {Map<string, string>}
   */
  const frozenInject = new Map()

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
        tables: { raw: RAW_TABLE, organized: ORGANIZED_TABLE, archive: ARCHIVE_TABLE },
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
          description: `分类,可选:${CATEGORIES.join(' / ')}。不填按 other 处理。`,
          enum: CATEGORIES,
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
          description: `只看某个分类:${CATEGORIES.join(' / ')}。可选。`,
          enum: CATEGORIES,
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
          const found = s.search(args)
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
      category: safeCategory(input.category),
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
    return { ok: true, id: result.id, text: result.entry.text }
  }

  // 只有 Web GUI 里才有 webServer。没有就整个界面层跳过,工具照常可用。
  const webServer = ctx.get('webServer')
  if (webServer) {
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
          return { body: { ok: true, scope, rows, stats: s.stats() } }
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
          if (typeof body?.category === 'string') patch.category = safeCategory(body.category)
          const r = await s.updateEntry(id, patch)
          return { status: r.ok ? 200 : 404, body: r }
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

    logger.info?.(`[${name}] 界面接口已挂在 ${API_BASE}`)
  } else {
    logger.info?.(`[${name}] 没有 webServer(不是 Web GUI),界面接口跳过`)
  }

  // ---------- 系统提示注入(首轮,按 session 冻结) ----------

  /**
   * 首轮注入正文。同一个会话算一次就不变 —— 这是前缀缓存能命中的前提。
   * @param {string|undefined} sessionId 会话 id
   * @returns {string} 注入文本(空串 = 不注入)
   */
  function frozenBlockFor(sessionId) {
    const key = sessionId ?? ''
    const hit = frozenInject.get(key)
    if (hit !== undefined) return hit
    if (store === null) return ''
    const rows = store.listOrganized()
    const text =
      rows.length === 0
        ? ''
        : renderMemoryBlock(rows, { budgetChars: cfg.injectBudgetChars, labels: CATEGORY_LABELS }).text
    frozenInject.set(key, text)
    return text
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
      const text = frozenBlockFor(sessionIdOf(context?.agent?.session))
      if (text === '') return assembled
      return {
        ...assembled,
        sections: [
          ...assembled.sections,
          {
            name: `${name}/long-term-memory`,
            order: MEMORY_SECTION_ORDER,
            text:
              '以下是跨会话积累的长期记忆。与当前对话冲突时以当前对话为准;\n' +
              '需要更多细节或原文时用 memory_search 查。\n\n' +
              text,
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

        const text = renderHint(fresh, { labels: CATEGORY_LABELS, maxChars: MAX_HINT_CHARS })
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

  // 插件卸载:清缓存
  ctx.effect(() => () => {
    frozenInject.clear()
    hintWatermark.clear()
    limiter.clear()
  }, `${name}: caches`)
}

/** 诊断/测试用的只读导出。 */
export const internals = { DOMAIN_NAME, HINT_KIND, HINT_FORM, sessionIdOf }
