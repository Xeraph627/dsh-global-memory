import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeDomain } from './helpers.mjs'
import { MemoryStore, WriteLimiter, REJECT } from '../src/store.js'
import { organizeEntryKey } from '../src/organize.js'

const TABLES = { raw: 'raw', organized: 'organized', archive: 'archive' }

/** @param {() => number} [now] */
function makeStore(now = () => 1_700_000_000_000) {
  const domain = makeDomain()
  return { store: new MemoryStore({ domain, tables: TABLES, now }), domain }
}

/**
 * 造一个带自定义分类表的 store。
 * @param {Array<{ name: string, label: string }>} categories 分类表
 * @param {{ allowNew?: boolean, now?: () => number }} [opts]
 */
function makeStoreWithCategories(categories, opts = {}) {
  const domain = makeDomain()
  const store = new MemoryStore({
    domain,
    tables: TABLES,
    now: opts.now || (() => 1_700_000_000_000),
    categories: () => categories,
    allowNewCategories: () => opts.allowNew === true,
  })
  return { store, domain }
}

test('write 默认进 raw,字段齐全', async () => {
  const { store } = makeStore()
  const r = await store.write({ text: '主人喜欢吃大白饭', category: 'user', sessionId: 's1', profile: 'web' })
  assert.equal(r.ok, true)
  assert.match(r.id, /^\d{8}T\d{6}-[0-9a-f]{6}$/)
  assert.equal(r.entry.category, 'user')
  assert.equal(r.entry.origin, 'agent')
  assert.equal(r.entry.sourceSessionId, 's1')
  assert.equal(r.entry.sourceProfile, 'web')
  assert.equal(store.raw.size, 1)
  assert.equal(store.organized.size, 0)
})

test('write into=organized 直接进正式条目', async () => {
  const { store } = makeStore()
  const r = await store.write({ text: '别叫胖', category: 'rule', into: 'organized', origin: 'user' })
  assert.equal(r.ok, true)
  assert.equal(store.organized.size, 1)
  assert.equal(store.raw.size, 0)
})

test('write 拒空、拒超长、拒密钥', async () => {
  const { store } = makeStore()
  assert.equal((await store.write({ text: '   ' })).reason, REJECT.EMPTY)
  assert.equal((await store.write({ text: null })).reason, REJECT.EMPTY)
  const long = await store.write({ text: 'x'.repeat(5000) })
  assert.equal(long.reason, REJECT.TOO_LONG)
  const secret = await store.write({ text: '我的 key 是 sk-abcdefghijklmnopqrstuvwx' })
  assert.equal(secret.reason, REJECT.SECRET)
  assert.ok(secret.detail.hits.length > 0)
  assert.equal(store.raw.size, 0)
})

test('write 去重:同一条写两遍只留一份', async () => {
  const { store } = makeStore()
  const first = await store.write({ text: '项目路径在 D:\\Projects\\demo' })
  assert.equal(first.ok, true)
  const second = await store.write({ text: '项目路径在 D:\\Projects\\demo。' })
  assert.equal(second.ok, false)
  assert.equal(second.reason, REJECT.DUPLICATE)
  assert.equal(second.detail.id, first.id)
  assert.equal(store.raw.size, 1)
})

test('write 去重是分层的:raw 和 organized 各查各的', async () => {
  const { store } = makeStore()
  await store.write({ text: '同一句话' })
  // raw 里有了,但 organized 里没有 → 写 organized 不该被 raw 挡住
  const intoOrg = await store.write({ text: '同一句话', into: 'organized' })
  assert.equal(intoOrg.ok, true)
})

test('search 关键词全命中 + 分类过滤 + 分层排序', async () => {
  const { store } = makeStore()
  await store.write({ text: '主人喜欢吃大白饭', category: 'user' })
  await store.write({ text: '主人不喜欢香菜和苦瓜', category: 'user' })
  await store.write({ text: '仓库在 D:\\Projects\\demo', category: 'project', into: 'organized' })

  const byTerm = store.search({ text: '主人' })
  assert.equal(byTerm.total, 2)

  const andTerms = store.search({ text: '主人 香菜' })
  assert.equal(andTerms.total, 1)
  assert.ok(andTerms.rows[0].text.includes('香菜'))

  const byCat = store.search({ category: 'project' })
  assert.equal(byCat.total, 1)
  assert.equal(byCat.rows[0].layer, 'organized')

  // organized 排在 raw 前面
  const all = store.search({})
  assert.equal(all.total, 3)
  assert.equal(all.rows[0].layer, 'organized')

  const scopeRaw = store.search({ scope: 'raw' })
  assert.equal(scopeRaw.total, 2)

  const limited = store.search({ limit: 1 })
  assert.equal(limited.rows.length, 1)
  assert.equal(limited.total, 3)
})

test('search 换行/大小写不敏感', async () => {
  const { store } = makeStore()
  await store.write({ text: 'Path is D:\\Projects\\demo' })
  assert.equal(store.search({ text: 'path is' }).total, 1)
  assert.equal(store.search({ text: 'PATH' }).total, 1)
})

test('search 中文改写走词法兜底,不再 0 命中', async () => {
  // 关键回归:整词子串匹配在中文上会大面积漏召回 ——
  // 「记忆插件怎么召回」跟「记忆插件的自动召回功能」一个字都不连着。
  const { store } = makeStore()
  await store.write({ text: '记忆插件的自动召回功能,按本轮话题检索相关条目。', category: 'project', into: 'organized' })

  // 整词子串:0 命中(原句里没有这个连续片段)
  const exact = store.search({ text: '记忆插件怎么召回' })
  // 兜底层应当捞出来
  assert.equal(exact.total, 1, '整词没命中时必须退到词法近似,不能回「没找到」')
  assert.ok(exact.rows[0].text.includes('自动召回'))
})

test('search 整词命中优先于兜底(精度更高)', async () => {
  const { store } = makeStore()
  await store.write({ text: 'Easy-Converter 的测试命令是 node --test', category: 'project', into: 'organized' })
  await store.write({ text: '另一个项目也有测试,但不是那个转换工具', category: 'project', into: 'organized' })

  const got = store.search({ text: 'Easy-Converter' })
  assert.equal(got.total, 1, '整词命中时只回整词命中的那条')
  assert.ok(got.rows[0].text.includes('Easy-Converter'))
})

test('search 兜底层也不会对完全无关的查询乱给结果', async () => {
  const { store } = makeStore()
  await store.write({ text: '主人胖胖的,爱吃大白饭。', category: 'user', into: 'organized' })
  assert.equal(store.search({ text: '今天天气怎么样' }).total, 0)
  assert.equal(store.search({ text: '帮我写个快排' }).total, 0)
})

test('search 兜底层结果保留 layer 标记', async () => {
  const { store } = makeStore()
  await store.write({ text: '记忆插件的自动召回功能,按本轮话题检索。', category: 'project', into: 'organized' })
  const got = store.search({ text: '记忆插件怎么召回' })
  assert.equal(got.rows[0].layer, 'organized', '兜底结果也要标出是正式条目还是流水')
})

test('archiveEntry 把 organized 挪进 archive', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '要被归档的', into: 'organized' })
  const a = await store.archiveEntry(w.id)
  assert.equal(a.ok, true)
  assert.equal(store.organized.size, 0)
  assert.equal(store.archive.size, 1)
  assert.equal(store.archive.get(w.id).text, '要被归档的')
})

test('archiveEntry 也能归档 raw,且找不到时老实报', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '流水一条' })
  assert.equal((await store.archiveEntry(w.id)).ok, true)
  assert.equal(store.raw.size, 0)
  assert.equal(store.archive.size, 1)

  assert.equal((await store.archiveEntry('不存在')).reason, 'not-found')
  assert.equal((await store.archiveEntry('')).reason, 'missing-id')
})

test('updateEntry 手改后自动 locked', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '原始文字', category: 'other', into: 'organized' })
  const u = await store.updateEntry(w.id, { text: '改过的文字' })
  assert.equal(u.ok, true)
  assert.equal(u.entry.text, '改过的文字')
  assert.equal(u.entry.locked, true)

  const c = await store.updateEntry(w.id, { category: 'rule' })
  assert.equal(c.entry.category, 'rule')

  assert.equal((await store.updateEntry('nope', { text: 'x' })).reason, 'not-found')
  assert.equal((await store.updateEntry(w.id, { text: '' })).reason, REJECT.EMPTY)
})

test('updateEntry 拒密钥', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '正常', into: 'organized' })
  const u = await store.updateEntry(w.id, { text: 'token: ghp_abcdefghijklmnopqrstuvwxyz01' })
  assert.equal(u.reason, REJECT.SECRET)
})

test('replaceOrganized 整表替换 + 压快照', async () => {
  const { store, domain } = makeStore()
  await store.write({ text: '旧条目 A', into: 'organized' })
  await store.write({ text: '旧条目 B', into: 'organized' })
  assert.equal(store.organized.size, 2)

  const r = await store.replaceOrganized([
    { text: '新条目 1', category: 'user' },
    { text: '新条目 2', category: 'project' },
    { text: '新条目 3', category: 'rule' },
  ])
  assert.equal(r.ok, true)
  assert.equal(r.written, 3)
  assert.equal(store.organized.size, 3)
  assert.deepEqual(store.listOrganized().map((e) => e.text).sort(), ['新条目 1', '新条目 2', '新条目 3'])

  const g = domain.global.get()
  assert.equal(g.organizationGenerations.length, 1)
  assert.equal(g.organizationGenerations[0].entries.length, 2, '快照是替换前的两条')
  assert.ok(g.lastOrganizedAt > 0)
})

test('replaceOrganized 有一条不合法就整体不写', async () => {
  const { store, domain } = makeStore()
  await store.write({ text: '原有一条', into: 'organized' })

  const bad = await store.replaceOrganized([{ text: '好的' }, { text: '   ' }])
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, REJECT.EMPTY)
  assert.equal(store.organized.size, 1, '原数据必须原封不动')
  assert.equal(domain.global.get().organizationGenerations.length, 0)

  const secret = await store.replaceOrganized([{ text: 'sk-abcdefghijklmnopqrstuvwx' }])
  assert.equal(secret.reason, REJECT.SECRET)
  assert.equal(store.organized.size, 1)
})

test('replaceOrganized 只保留最近 N 代', async () => {
  const { store, domain } = makeStore()
  for (let i = 0; i < 8; i++) {
    await store.replaceOrganized([{ text: `第 ${i} 代` }], { keepGenerations: 3 })
  }
  const gens = domain.global.get().organizationGenerations
  assert.equal(gens.length, 3)
})

test('rollbackTo 恢复某一代', async () => {
  const { store } = makeStore()
  await store.write({ text: '第一代内容', into: 'organized' })
  const r1 = await store.replaceOrganized([{ text: '第二代内容' }])
  assert.equal(r1.ok, true)

  const rb = await store.rollbackTo(r1.generationId)
  assert.equal(rb.ok, true)
  assert.equal(rb.restored, 1)
  assert.deepEqual(store.listOrganized().map((e) => e.text), ['第一代内容'])

  assert.equal((await store.rollbackTo('gen-不存在')).reason, 'generation-not-found')
})

test('listGenerations 只给元信息,最新的在前', async () => {
  const { store } = makeStore()
  assert.deepEqual(store.listGenerations(), [])

  await store.write({ text: '旧的一批', into: 'organized' })
  const r1 = await store.replaceOrganized([{ text: '新的一批' }])
  const gens = store.listGenerations()
  assert.equal(gens.length, 1)
  assert.equal(gens[0].id, r1.generationId)
  assert.equal(gens[0].count, 1)
  // 只给元信息,不把正文塞进列表 —— 界面不需要,几百条会白传
  assert.equal(gens[0].entries, undefined)
})

test('writeMany 单条被拒不中断整批', async () => {
  const { store } = makeStore()
  const r = await store.writeMany([
    { text: '正常的一条', category: 'user' },
    { text: '   ', category: 'user' },
    { text: '正常的另一条' },
    { text: '正常的一条', category: 'user' },
  ])
  assert.equal(r.written, 2)
  assert.equal(r.rejected, 2)
  assert.equal(r.reasons.empty, 1)
  assert.equal(r.reasons.duplicate, 1)
  assert.equal(store.listRaw().length, 2)
})

test('writeMany 全部被拒时 ok 为 false', async () => {
  const { store } = makeStore()
  const r = await store.writeMany([{ text: '' }, { text: '  ' }])
  assert.equal(r.ok, false)
  assert.equal(r.written, 0)
  assert.equal(r.rejected, 2)
})

test('writeMany 默认进 raw,不会污染正式条目', async () => {
  const { store } = makeStore()
  await store.writeMany([{ text: '导入的一条' }])
  assert.equal(store.listOrganized().length, 0)
  assert.equal(store.listRaw().length, 1)
})

test('writeMany into organized 透传 locked / noInject,且只认严格的 true', async () => {
  const { store } = makeStore()
  const r = await store.writeMany([
    { text: '带两个标记回正式区', category: 'user', locked: true, noInject: true },
    { text: '只带锁定回正式区', category: 'rule', locked: true },
    { text: '只带不注入回正式区', category: 'fact', noInject: true },
    { text: '脏值不算标记', category: 'user', locked: 'true', noInject: 1 },
  ], { into: 'organized', origin: 'import' })
  assert.equal(r.ok, true)
  assert.equal(r.written, 4)
  const byText = new Map(store.listOrganized().map((e) => [e.text, e]))
  assert.equal(byText.get('带两个标记回正式区').locked, true)
  assert.equal(byText.get('带两个标记回正式区').noInject, true)
  assert.equal(byText.get('带两个标记回正式区').origin, 'import')
  assert.equal(byText.get('只带锁定回正式区').locked, true)
  assert.equal(byText.get('只带锁定回正式区').noInject, undefined)
  assert.equal(byText.get('只带不注入回正式区').noInject, true)
  assert.equal(byText.get('只带不注入回正式区').locked, undefined)
  assert.equal(byText.get('脏值不算标记').locked, undefined)
  assert.equal(byText.get('脏值不算标记').noInject, undefined)
})

test('writeMany into raw 不留 locked / noInject', async () => {
  const { store } = makeStore()
  await store.writeMany([{ text: '流水一条', locked: true, noInject: true }], { into: 'raw' })
  const row = store.listRaw()[0]
  assert.equal(row.locked, undefined, 'raw 不认锁')
  assert.equal(row.noInject, undefined, 'raw 永远不注入,标记不留')
})

test('write into raw 即使传了标记也不留(和 updateEntry 的语义一致)', async () => {
  const { store } = makeStore()
  await store.write({ text: 'raw 的流水', locked: true, noInject: true })
  const row = store.listRaw()[0]
  assert.equal(row.locked, undefined)
  assert.equal(row.noInject, undefined)
})

test('stats 反映三张表', async () => {
  const { store } = makeStore()
  assert.deepEqual(store.stats(), {
    lastOrganizedAt: 0,
    generations: 0,
    organizedCount: 0,
    rawCount: 0,
    archiveCount: 0,
  })
  await store.write({ text: 'a' })
  await store.write({ text: 'b', into: 'organized' })
  const w = await store.write({ text: 'c', into: 'organized' })
  await store.archiveEntry(w.id)
  const s = store.stats()
  assert.equal(s.rawCount, 1)
  assert.equal(s.organizedCount, 1)
  assert.equal(s.archiveCount, 1)
})

test('listOrganized 按时间稳定排序', async () => {
  let t = 1000
  const { store } = makeStore(() => (t += 10))
  await store.write({ text: '1', into: 'organized' })
  await store.write({ text: '2', into: 'organized' })
  await store.write({ text: '3', into: 'organized' })
  assert.deepEqual(store.listOrganized().map((e) => e.text), ['1', '2', '3'])
})

test('WriteLimiter 按回合计配额', () => {
  const lim = new WriteLimiter(2)
  assert.equal(lim.take('s1#1'), true)
  assert.equal(lim.take('s1#1'), true)
  assert.equal(lim.take('s1#1'), false)
  // 另一个回合不受影响
  assert.equal(lim.take('s1#2'), true)
  lim.reset('s1#1')
  assert.equal(lim.take('s1#1'), true)
  lim.clear()
  assert.equal(lim.counts.size, 0)
})

test('WriteLimiter setMax 改上限但不忘掉本回合已用额度', () => {
  const lim = new WriteLimiter(3)
  assert.equal(lim.take('s1#1'), true)
  assert.equal(lim.take('s1#1'), true)
  // 调到 2:本回合已用 2,再拿就该被拒
  lim.setMax(2)
  assert.equal(lim.take('s1#1'), false)
  // 调大回去,额度跟着放开
  lim.setMax(4)
  assert.equal(lim.take('s1#1'), true)
  assert.equal(lim.take('s1#1'), true)
  assert.equal(lim.take('s1#1'), false)
})

test('disposeRawAfterOrganize: archive 把流水收进归档,raw 清空', async () => {
  const { store } = makeStore()
  await store.write({ text: '流水一' })
  await store.write({ text: '流水二' })
  assert.equal(store.raw.size, 2)

  const r = await store.disposeRawAfterOrganize('archive')
  assert.deepEqual(r, { ok: true, disposition: 'archive', moved: 2, kept: 0 })
  assert.equal(store.raw.size, 0, 'raw 要清空')
  assert.equal(store.archive.size, 2, '两条都进了归档')

  // 归档里能认出是整理时收起来的
  const archived = [...store.archive.entries()].map(([, v]) => v)
  assert.ok(archived.every((e) => e.archivedBy === 'organize'), '要打来源标记')
  assert.ok(archived.some((e) => e.text === '流水一'), '正文要原样保留')
})

test('disposeRawAfterOrganize: keep 一条不动', async () => {
  const { store } = makeStore()
  await store.write({ text: '流水一' })
  await store.write({ text: '流水二' })

  const r = await store.disposeRawAfterOrganize('keep')
  assert.deepEqual(r, { ok: true, disposition: 'keep', moved: 0, kept: 2 })
  assert.equal(store.raw.size, 2, 'keep 不该动 raw')
  assert.equal(store.archive.size, 0)
})

test('disposeRawAfterOrganize: delete 真删,不进归档', async () => {
  const { store } = makeStore()
  await store.write({ text: '流水一' })
  await store.write({ text: '流水二' })

  const r = await store.disposeRawAfterOrganize('delete')
  assert.deepEqual(r, { ok: true, disposition: 'delete', moved: 2, kept: 0 })
  assert.equal(store.raw.size, 0, 'raw 要清空')
  assert.equal(store.archive.size, 0, 'delete 不该往归档里塞东西')
})

test('disposeRawAfterOrganize: 认不出的值当 keep,不误删', async () => {
  const { store } = makeStore()
  await store.write({ text: '流水一' })

  // 手滑写错、或者以后加了新值但运行时是旧版 —— 一律当 keep。
  // 宁可留下也不误删:删除是不可恢复的。
  const r = await store.disposeRawAfterOrganize('nonsense')
  assert.equal(r.disposition, 'keep')
  assert.equal(store.raw.size, 1, '认不出的值必须当 keep,不能删')
})

test('disposeRawAfterOrganize: 空 raw 不报错', async () => {
  const { store } = makeStore()
  const r = await store.disposeRawAfterOrganize('archive')
  assert.deepEqual(r, { ok: true, disposition: 'archive', moved: 0, kept: 0 })
})

test('disposeRawAfterOrganize 只动 raw,不碰 organized', async () => {
  const { store } = makeStore()
  await store.write({ text: '流水一' })
  await store.write({ text: '正式一', into: 'organized' })

  await store.disposeRawAfterOrganize('delete')
  assert.equal(store.raw.size, 0)
  assert.equal(store.organized.size, 1, '正式条目不受影响')
  assert.equal(store.listOrganized()[0].text, '正式一')
})

test('disposeRawAfterOrganize: 传了 includedKeys 就只处置送进模型的那几条', async () => {
  // 预算不够时有些流水根本没进提示词。模型没见过它们,就不能把它们
  // 跟着一起归档/删除 —— 必须留在 raw 等下次整理。
  const { store } = makeStore()
  const a = await store.write({ text: '主人喜欢吃大白饭' })
  const b = await store.write({ text: '项目放在 D 盘' })

  const r = await store.disposeRawAfterOrganize('archive', { includedKeys: [organizeEntryKey(a.entry)] })
  assert.deepEqual(r, { ok: true, disposition: 'archive', moved: 1, kept: 1 })
  assert.equal(store.raw.size, 1, '没送进去的要留在 raw')
  assert.equal(store.raw.get(b.id).text, '项目放在 D 盘')
  assert.equal(store.archive.size, 1)
  assert.equal([...store.archive.entries()][0][1].text, '主人喜欢吃大白饭')
})

test('disposeRawAfterOrganize: delete 也只删 includedKeys 里的', async () => {
  const { store } = makeStore()
  const a = await store.write({ text: '主人喜欢吃大白饭' })
  const b = await store.write({ text: '项目放在 D 盘' })

  const r = await store.disposeRawAfterOrganize('delete', { includedKeys: [organizeEntryKey(a.entry)] })
  assert.equal(r.moved, 1)
  assert.equal(store.raw.size, 1)
  assert.equal(store.raw.get(b.id).text, '项目放在 D 盘', '没送进去的不能被真删')
})

test('disposeRawAfterOrganize: includedKeys 为空数组时一条都不动', async () => {
  const { store } = makeStore()
  await store.write({ text: '流水一' })
  const r = await store.disposeRawAfterOrganize('archive', { includedKeys: [] })
  assert.deepEqual(r, { ok: true, disposition: 'archive', moved: 0, kept: 1 })
  assert.equal(store.raw.size, 1)
  assert.equal(store.archive.size, 0)
})

// ---------- 可配置分类 ----------

test('自定义分类表:表内的分类原样存,表外的归兜底', async () => {
  const { store } = makeStoreWithCategories([
    { name: 'persona', label: '人设' },
    { name: 'other', label: '其它' },
  ])
  const a = await store.write({ text: '第一条', category: 'persona' })
  assert.equal(a.ok, true)
  assert.equal(a.entry.category, 'persona', '表内分类要保留')

  const b = await store.write({ text: '第二条', category: 'user' })
  assert.equal(b.ok, true)
  assert.equal(b.entry.category, 'other', '表外的分类要归兜底')
})

test('allowNewCategories 开着时,形状合法的新分类名被接受', async () => {
  const { store } = makeStoreWithCategories(
    [{ name: 'other', label: '其它' }],
    { allowNew: true },
  )
  const r = await store.write({ text: '一条新分类的记忆', category: 'persona' })
  assert.equal(r.ok, true)
  assert.equal(r.entry.category, 'persona', '开着就该接受新名字')
})

test('allowNewCategories 开着也不接受垃圾分类名', async () => {
  // 允许新名字不等于允许任何东西:空白、超长、带特殊符号的名字
  // 会让界面分组和注入一起坏掉,必须挡住。
  const { store } = makeStoreWithCategories([{ name: 'other', label: '其它' }], { allowNew: true })
  const bads = ['', '   ', '中文分类', 'a'.repeat(50), 'has space', 'UPPER-ok']
  for (let i = 0; i < bads.length; i++) {
    const bad = bads[i]
    // 正文加序号:不加的话重复正文会被去重挡掉,测不到分类
    const r = await store.write({ text: `第 ${i} 条正文`, category: bad })
    assert.equal(r.ok, true, `正文本身合法,写还是要成功(${JSON.stringify(bad)})`)
    if (bad === 'UPPER-ok') {
      // 大小写归一后是合法的,应该被接受
      assert.equal(r.entry.category, 'upper-ok')
    } else {
      assert.equal(r.entry.category, 'other', `${JSON.stringify(bad)} 该归兜底`)
    }
  }
})

test('allowNewCategories 关着时,新分类名一律归兜底', async () => {
  const { store } = makeStoreWithCategories([{ name: 'other', label: '其它' }], { allowNew: false })
  const r = await store.write({ text: '一条记忆', category: 'persona' })
  assert.equal(r.entry.category, 'other')
})

test('分类表可以在运行时换,store 立刻用新的', async () => {
  // 这是「界面改完分类,写入立刻按新表校验」的保证。
  let table = [{ name: 'a', label: 'A' }, { name: 'other', label: '其它' }]
  const domain = makeDomain()
  const store = new MemoryStore({ domain, tables: TABLES, categories: () => table })

  assert.equal((await store.write({ text: '第一条', category: 'a' })).entry.category, 'a')
  assert.equal((await store.write({ text: '第二条', category: 'b' })).entry.category, 'other', 'b 还不在表里')

  table = [{ name: 'a', label: 'A' }, { name: 'b', label: 'B' }, { name: 'other', label: '其它' }]
  assert.equal((await store.write({ text: '第三条', category: 'b' })).entry.category, 'b', '换表之后 b 就合法了')
})

test('list 的 category 过滤也按当前分类表归一', async () => {
  const { store } = makeStoreWithCategories([
    { name: 'persona', label: '人设' },
    { name: 'other', label: '其它' },
  ])
  await store.write({ text: '人设一条', category: 'persona' })
  await store.write({ text: '别的一条', category: 'project' }) // 表外 → other

  const hit = store.search({ scope: 'raw', category: 'persona' })
  assert.equal(hit.rows.length, 1)
  assert.equal(hit.rows[0].category, 'persona')

  // 用一个不在表里的分类名查:归到兜底,应该查到那条 other
  const miss = store.search({ scope: 'raw', category: 'project' })
  assert.equal(miss.rows.length, 1)
  assert.equal(miss.rows[0].category, 'other')
})
// ---------- 锁定 / 解锁 / 删除 ----------

test('updateEntry 能锁定和解除锁定', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '一条记忆', category: 'user', into: 'organized' })
  assert.equal(w.entry.locked, undefined, '默认不带 locked')

  const locked = await store.updateEntry(w.id, { locked: true })
  assert.equal(locked.ok, true)
  assert.equal(locked.entry.locked, true)

  // 关键:解锁要真的能解掉。传 false 而不是省略字段。
  const unlocked = await store.updateEntry(w.id, { locked: false })
  assert.equal(unlocked.ok, true)
  assert.equal(unlocked.entry.locked, false)
  assert.equal(store.listOrganized()[0].locked, false, '落盘之后也是解锁状态')
})

test('updateEntry 能开关 noInject,且不顺手锁住条目', async () => {
  // 「这条不注入」是展示策略,不是对内容的确认。顺手加锁会让用户以为
  // 自己动过内容,之后 AI 整理也再碰不了这条。
  const { store } = makeStore()
  const w = await store.write({ text: '一条不太常用的记忆', category: 'user', into: 'organized' })
  assert.equal(w.entry.noInject, undefined, '默认不带 noInject')

  const on = await store.updateEntry(w.id, { noInject: true })
  assert.equal(on.ok, true)
  assert.equal(on.entry.noInject, true)
  assert.equal(on.entry.locked, undefined, '只改 noInject 不该自动加锁')

  // 关掉要真的能关掉:传 false 而不是省略字段
  const off = await store.updateEntry(w.id, { noInject: false })
  assert.equal(off.ok, true)
  assert.equal(off.entry.noInject, undefined, '关掉应当删掉字段而不是留 false')
})

test('updateEntry 改正文仍然自动加锁,不受 noInject 影响', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '原始正文', category: 'user', into: 'organized' })
  const r = await store.updateEntry(w.id, { text: '改过的正文', noInject: true })
  assert.equal(r.ok, true)
  assert.equal(r.entry.text, '改过的正文')
  assert.equal(r.entry.locked, true, '改正文仍然要自动锁定')
  assert.equal(r.entry.noInject, true)
})

test('replaceOrganized 让 noInject 跟着正文走', async () => {
  const { store } = makeStore()
  await store.write({ text: '原样保留的这条', category: 'user', into: 'organized' })
  const target = store.listOrganized()[0]
  await store.updateEntry(target.id, { noInject: true })

  const r = await store.replaceOrganized([
    { text: '原样保留的这条', category: 'user' },
    { text: '全新的一条', category: 'user' },
  ])
  assert.equal(r.ok, true)
  const rows = store.listOrganized()
  const kept = rows.find((x) => x.text === '原样保留的这条')
  const fresh = rows.find((x) => x.text === '全新的一条')
  assert.equal(kept.noInject, true, '正文一字不差 = 还是同一条,标记要跟着走')
  assert.equal(fresh.noInject, undefined, '新条目不该莫名带上标记')
})

test('replaceOrganized 正文被改写时不保留 noInject', async () => {
  const { store } = makeStore()
  await store.write({ text: '原来的说法', category: 'user', into: 'organized' })
  const target = store.listOrganized()[0]
  await store.updateEntry(target.id, { noInject: true })

  await store.replaceOrganized([{ text: '换了个说法的同一条', category: 'user' }])
  const rows = store.listOrganized()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].noInject, undefined, '正文改了就是另一句话,原来的展示策略不一定还适用')
})

test('解锁只改 locked,不会顺手把正文标成用户手改', async () => {
  // updateEntry 的语义:改正文/分类会自动加锁(用户手改过)。但单纯
  // 解锁不该触发那条规则,否则解锁永远解不掉。
  const { store } = makeStore()
  const w = await store.write({ text: '一条记忆', category: 'user', into: 'organized' })
  await store.updateEntry(w.id, { locked: false })
  assert.equal(store.listOrganized()[0].locked, false)
})

test('updateEntry 也能改 raw 待整理流水(回归:以前只认 organized,界面报 404)', async () => {
  // 设置页「待整理」页签的卡片上也有「编辑」和「不首轮注入」。
  // 以前 updateEntry 只查 organized,而流水的 id 在 raw 里 → not-found →
  // 路由 404 → 界面「保存失败: HTTP 404」。这条守着那个坑。
  const { store } = makeStore()
  const w = await store.write({ text: '流水原文', category: 'user' })
  assert.equal(w.ok, true)
  assert.equal(store.raw.size, 1)

  const u = await store.updateEntry(w.id, { text: '流水改过的文字', category: 'fact' })
  assert.equal(u.ok, true)
  assert.equal(u.layer, 'raw', '要报出改的是哪一层')
  assert.equal(u.entry.text, '流水改过的文字')
  assert.equal(u.entry.category, 'fact')

  // 真的落进 raw 表,而不是往 organized 里塞了一条新的
  assert.equal(store.raw.size, 1)
  assert.equal(store.raw.get(w.id).text, '流水改过的文字')
  assert.equal(store.organized.size, 0, '不能顺手在正式层造一条')
})

test('raw 层没有锁,也没有「不首轮注入」:两个标记都清掉', async () => {
  // 整理只读 raw 当素材、不改写它,所以「别让整理动这条」在待整理区
  // 没有对应语义;raw 也永远不注入,「不首轮注入」在那儿是恒真的废话。
  // 两个标记摆在那儿都只会让人误以为有用,所以一律不留。
  const { store } = makeStore()
  const w = await store.write({ text: '流水原文', category: 'user' })

  const edited = await store.updateEntry(w.id, { text: '改过的流水' })
  assert.equal(edited.ok, true)
  assert.equal(edited.entry.locked, undefined, '待整理区改正文不该自动加锁')

  const locked = await store.updateEntry(w.id, { locked: true })
  assert.equal(locked.ok, true)
  assert.equal(locked.entry.locked, undefined, '传 locked 也不该在 raw 上留标记')

  const flagged = await store.updateEntry(w.id, { noInject: true })
  assert.equal(flagged.ok, true)
  assert.equal(flagged.entry.noInject, undefined, 'raw 本来就不注入,这个标记没有意义')

  assert.equal(store.raw.get(w.id).locked, undefined)
  assert.equal(store.raw.get(w.id).noInject, undefined)
})

test('updateEntry 在 raw 上照样过正文闸(空/超长/密钥)', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '流水原文', category: 'user' })
  assert.equal((await store.updateEntry(w.id, { text: '   ' })).reason, REJECT.EMPTY)
  assert.equal((await store.updateEntry(w.id, { text: 'sk-abcdefghijklmnopqrstuvwx' })).reason, REJECT.SECRET)
  assert.equal(store.raw.get(w.id).text, '流水原文', '被拒时原文一个字都不该动')
})

test('updateEntry 在两张表都找不到时才是 not-found', async () => {
  const { store } = makeStore()
  const r = await store.updateEntry('根本不存在', { text: 'x' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'not-found')
})

test('deleteEntry 能删掉 organized 条目', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '要删掉的', category: 'user', into: 'organized' })
  const r = await store.deleteEntry(w.id)
  assert.equal(r.ok, true)
  assert.equal(r.from, 'organized')
  assert.equal(store.listOrganized().length, 0, '真的从表里没了')
})

test('deleteEntry 能删掉归档条目', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '先归档再删', category: 'user', into: 'organized' })
  await store.archiveEntry(w.id)
  assert.equal([...store.archive.entries()].length, 1)

  const r = await store.deleteEntry(w.id)
  assert.equal(r.ok, true)
  assert.equal(r.from, 'archive')
  assert.equal([...store.archive.entries()].length, 0, '归档表也空了')
})

test('deleteEntry 能删掉 raw 流水', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '流水一条', category: 'user' })
  const r = await store.deleteEntry(w.id)
  assert.equal(r.ok, true)
  assert.equal(r.from, 'raw')
  assert.equal(store.listRaw().length, 0)
})

test('deleteEntry 不存在的 id 返回 not-found,不抛', async () => {
  const { store } = makeStore()
  const r = await store.deleteEntry('nope')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'not-found')
  const empty = await store.deleteEntry('')
  assert.equal(empty.reason, 'missing-id')
})

test('删除是彻底的:三张表都不留副本', async () => {
  // 删除的语义就是「我不要了」。偷偷留一份会让用户以为删干净了。
  const { store } = makeStore()
  const w = await store.write({ text: '彻底删掉', category: 'user', into: 'organized' })
  await store.deleteEntry(w.id)
  assert.equal(store.listOrganized().length, 0)
  assert.equal(store.listRaw().length, 0)
  assert.equal([...store.archive.entries()].length, 0)
  assert.equal(store.organized.get(w.id), undefined)
})
// ---------- 手动晋升 ----------

test('promoteRaw 把流水搬进正式条目并锁住', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '值得留下的流水', category: 'fact' })
  assert.equal(store.listRaw().length, 1)

  const r = await store.promoteRaw(w.id)
  assert.equal(r.ok, true)
  assert.equal(r.entry.locked, true, '手动晋升要锁住,AI 整理不许改')
  assert.equal(r.entry.origin, 'user', '来源记成用户确认的')
  assert.equal(store.listRaw().length, 0, '原件要从流水里拿走')
  assert.equal(store.listOrganized().length, 1)
  assert.equal(store.listOrganized()[0].text, '值得留下的流水')
})

test('promoteRaw 可以顺带改正文和分类', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '原来的写法', category: 'fact' })
  const r = await store.promoteRaw(w.id, { text: '改好的写法', category: 'rule' })
  assert.equal(r.ok, true)
  assert.equal(r.entry.text, '改好的写法')
  assert.equal(r.entry.category, 'rule')
})

test('promoteRaw 正式层已有同一条时拒掉,不搬', async () => {
  const { store } = makeStore()
  await store.write({ text: '重复的内容', category: 'fact', into: 'organized' })
  const w = await store.write({ text: '重复的内容', category: 'fact' })
  const r = await store.promoteRaw(w.id)
  assert.equal(r.ok, false)
  assert.equal(r.reason, REJECT.DUPLICATE)
  assert.equal(store.listRaw().length, 1, '被拒时流水要留着,不能搬没了')
})

test('promoteRaw 空正文和密钥都挡住', async () => {
  const { store } = makeStore()
  const w = await store.write({ text: '一条正常的', category: 'fact' })
  const empty = await store.promoteRaw(w.id, { text: '   ' })
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, REJECT.EMPTY)

  const secret = await store.promoteRaw(w.id, { text: 'key 是 sk-abcdefghijklmnopqrstuvwxyz012345' })
  assert.equal(secret.ok, false)
  assert.equal(secret.reason, REJECT.SECRET)
  assert.equal(store.listRaw().length, 1, '被拒时什么都不该动')
})

test('promoteRaw 找不到 id 时返回 not-found', async () => {
  const { store } = makeStore()
  assert.equal((await store.promoteRaw('nope')).reason, 'not-found')
  assert.equal((await store.promoteRaw('')).reason, 'missing-id')
})

test('promoteRaw 不会碰别的流水', async () => {
  const { store } = makeStore()
  const a = await store.write({ text: '要搬的', category: 'fact' })
  await store.write({ text: '不搬的', category: 'fact' })
  await store.promoteRaw(a.id)
  assert.equal(store.listRaw().length, 1)
  assert.equal(store.listRaw()[0].text, '不搬的')
})
