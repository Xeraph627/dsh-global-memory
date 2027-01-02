/**
 * 存储层:三张表 + 一个全局槽。
 *
 * 为什么用 storageDomain 而不是自己读写 JSON:
 * `$DSH_HOME/storages` 是所有 profile 共用的根(`dshHomePath('storages')`,
 * 见 @deepseek-ai/dsh-base 的 cordis.patch.yml),所以这里的记忆天然跨 profile。
 * 老插件把记忆正文塞进 profile 的 cordis.patch.yml,换个 profile 就没了——
 * 那个坑我们不踩第二次。
 *
 * 布局选 `per-record`:一条记忆一个文档。记忆是「大、稀疏、可单独丢弃」的数据,
 * 正好是 per-record 的适用场景;而且坏一条不会连坐整库
 * (配合 `invalidRecords: 'backup-and-skip'`)。
 *
 * 已知限制(诚实写在这,不藏):
 * storage-json 没有跨进程写锁("最后完成者胜"),Domain 也没有 reload()。
 * 两个 profile 同时开着改记忆,后写的会覆盖先写的,且两边在重开前看不到对方的新写入。
 * 缓解手段:raw 只追加(唯一 id)、organized 只在用户明确保存时整表替换、
 * 以及设置页显示真实存储路径让用户知道自己在一个库上。
 *
 * @module @xeraph627/dsh-global-memory/src/domain
 */

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

/** 域名单。它同时是后端 unit 名,改了等于换库,别改。 */
export const DOMAIN_NAME = 'global_memory'

/** raw 表:模型写进来的原始流水,只追加。 */
export const RAW_TABLE = 'raw'
/** organized 表:AI 整理 + 用户确认后的正式条目。 */
export const ORGANIZED_TABLE = 'organized'
/** archive 表:被归档的条目,不注入、不参与整理,但可查可恢复。 */
export const ARCHIVE_TABLE = 'archive'
/**
 * embeddings 表:向量缓存。
 *
 * 只是派生缓存(key = 端点+模型+正文的 sha256),丢了会自动重算。单独成表
 * 而不是塞进条目记录,是因为它不参与导入导出、也不该被整理表替换顺手删掉。
 */
export const EMBEDDING_TABLE = 'embeddings'

/**
 * 声明领域。**zod 从外面传进来**:这个模块不直接 import 宿主包,
 * 单测里能塞个极简替身,也不必让测试环境装 zod。
 *
 * 版本号改动等于数据格式变更,必须同时给 compatibleVersions 或写迁移。
 *
 * @param {{ z: any }} deps zod 实现(`import { z } from 'zod'`)
 * @returns {object} 可直接交给 `ctx.storageDomain.open()` 的声明
 */
export function buildDomainSpec({ z }) {
  const entry = z.object({
    /** 条目 id,同时也是表 key;冗余一份在记录里,序列化后也能独立用 */
    id: z.string(),
    /** 正文。已规范化:去首尾空白、折叠空行、≤ MAX_TEXT_CHARS */
    text: z.string(),
    /** 分类,白名单内的字符串(不在这里限制取值,迁移时更宽松) */
    category: z.string(),
    /** 写入时间(毫秒) */
    createdAt: z.number(),
    /** 最后修改时间(毫秒) */
    updatedAt: z.number(),
    /** 来源会话 id,便于回溯「这条是哪次聊出来的」 */
    sourceSessionId: z.string().optional(),
    /** 来源 profile 名,只做展示与诊断,不参与任何逻辑分支 */
    sourceProfile: z.string().optional(),
    /** 来源消息 id,点「记住」时记录 */
    sourceMessageId: z.string().optional(),
    /** 写入方式:agent(工具写入) / user(用户点按钮) / organize(AI 整理产出) */
    origin: z.string(),
    /** true = AI 整理不得覆盖或删除这条 */
    locked: z.boolean().optional(),
    /**
     * true = 不参与首轮注入。
     *
     * 只影响「会话开头自动带上」这一件事,不影响检索:memory_search 照样查得到,
     * 自动召回要不要带上它由 `recallIgnoredEntries` 决定。用来把不太常用的
     * 记忆从每轮都要付的上下文成本里摘出去。
     *
     * 存在条目自己身上(而不是配置里),因为这是「这一条」的属性;分类级的
     * 开关才放配置 —— 那种是「这一整类」的策略。
     */
    noInject: z.boolean().optional(),
  })

  const embedding = z.object({
    /** 缓存键:端点 + 模型 + 正文的 sha256,同时也是表 key */
    id: z.string(),
    /** 生成这个向量的模型名,方便诊断 */
    model: z.string(),
    /** 向量维度 */
    dim: z.number(),
    /** 向量本身(入库前压过精度) */
    vector: z.array(z.number()),
    /** 写入/更新时间(毫秒) */
    updatedAt: z.number(),
  })

  return defineDomain({
    name: DOMAIN_NAME,
    // 新增的 embeddings 表是可选派生缓存:旧库打开时当成空表,旧版插件
    // 打开新库也会忽略未声明的表目录,所以不改现有表结构、不升版本。
    version: 1,
    layout: 'per-record',
    // 记忆是派生数据:坏一条不该让整库打不开 —— 挪到旁边、记日志、跳过。
    invalidRecords: 'backup-and-skip',
    global: {
      schema: z.object({
        /** 上次 AI 整理的时间,0 = 从没整理过 */
        lastOrganizedAt: z.number().default(0),
        /** 最近几代整理结果,供回滚 */
        organizationGenerations: z
          .array(
            z.object({
              id: z.string(),
              createdAt: z.number(),
              /** 那一代的完整条目快照,回滚时整表恢复 */
              entries: z.array(entry),
              /** 谁触发的:user / auto */
              by: z.string().optional(),
            }),
          )
          .default([]),
      }),
      initial: { lastOrganizedAt: 0, organizationGenerations: [] },
    },
    tables: {
      [RAW_TABLE]: domainTable(entry),
      [ORGANIZED_TABLE]: domainTable(entry),
      [ARCHIVE_TABLE]: domainTable(entry),
      [EMBEDDING_TABLE]: domainTable(embedding),
    },
  })
}
