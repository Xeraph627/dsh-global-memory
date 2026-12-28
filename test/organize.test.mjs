import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildOrganizeInput,
  buildOrganizePrompt,
  parseOrganizeResult,
  extractJsonArray,
  diffOrganize,
  organizeEntryKey,
  reapplyLocked,
  reapplyUnseen,
  sortByCategory,
  ORGANIZE_MAX_ENTRIES,
  ORGANIZE_INSTRUCTION_MAX,
} from '../src/organize.js'

test('extractJsonArray 剥掉代码围栏和前言', () => {
  assert.equal(extractJsonArray('好的,结果如下:\n```json\n[{"text":"A"}]\n```\n以上。'), '[{"text":"A"}]')
  assert.equal(extractJsonArray('[{"text":"A"}]'), '[{"text":"A"}]')
  assert.equal(extractJsonArray('完全没有 JSON'), '')
  assert.equal(extractJsonArray(''), '')
})

test('parseOrganizeResult 解析正常结果并规范化分类', () => {
  const r = parseOrganizeResult('[{"category":"user","text":"用户喜欢大白饭"},{"category":"怪分类","text":"项目在 D 盘"}]')
  assert.equal(r.ok, true)
  assert.equal(r.entries.length, 2)
  assert.equal(r.entries[0].category, 'user')
  assert.equal(r.entries[1].category, 'other')
})

test('parseOrganizeResult 对半坏的结果整体拒绝', () => {
  // 坏 JSON
  assert.equal(parseOrganizeResult('[{"text":"A"},').ok, false)
  // 根本不是数组形态 —— 提取不出 JSON 片段
  assert.equal(parseOrganizeResult('{"text":"A"}').reason, 'no-json')
  // 有合法条目夹着一条空正文 —— 必须整体拒绝,不能悄悄跳过
  const mixed = parseOrganizeResult('[{"text":"好的"},{"text":"   "}]')
  assert.equal(mixed.ok, false)
  assert.equal(mixed.reason, 'empty-text')
})

test('parseOrganizeResult 拦下密钥和超长正文', () => {
  const secret = parseOrganizeResult('[{"text":"key 是 sk-abcdefghijklmnopqrstuvwxyz012345"}]')
  assert.equal(secret.ok, false)
  assert.equal(secret.reason, 'secret')

  const long = 'x'.repeat(2001)
  assert.equal(parseOrganizeResult(`[{"text":"${long}"}]`).reason, 'too-long')
})

test('parseOrganizeResult 批内字面重复静默去重', () => {
  const r = parseOrganizeResult('[{"text":"同一条"},{"text":"同一条"},{"text":"另一条"}]')
  assert.equal(r.ok, true)
  assert.equal(r.entries.length, 2)
})

test('parseOrganizeResult 条数超上限时拒绝', () => {
  const many = Array.from({ length: ORGANIZE_MAX_ENTRIES + 1 }, (_, i) => ({ text: `条目 ${i}` }))
  assert.equal(parseOrganizeResult(JSON.stringify(many)).reason, 'too-many')
})

test('buildOrganizeInput 两组都在,且带上预算说明', () => {
  const r = buildOrganizeInput({
    organized: [{ text: '用户喜欢大白饭', category: 'user', locked: true }],
    raw: [{ text: '用户今天说不吃香菜', category: 'user' }],
  })
  assert.match(r.text, /【已有】/)
  assert.match(r.text, /【流水】/)
  assert.match(r.text, /已锁定/)
  assert.match(r.text, /不吃香菜/)
  assert.equal(r.includedRaw, 1)
})

test('buildOrganizeInput 空的流水也能用', () => {
  const r = buildOrganizeInput({ organized: [{ text: 'A' }], raw: [] })
  assert.match(r.text, /没有新的流水条目/)
  assert.equal(r.includedRaw, 0)
})

test('buildOrganizeInput 超预算时丢最旧的,保留最新的', () => {
  const raw = Array.from({ length: 50 }, (_, i) => ({ text: `第${i}条`.padEnd(200, '咸') }))
  const r = buildOrganizeInput({ organized: [], raw, budgetChars: 3000 })
  assert.ok(r.droppedRaw > 0, '应该丢弃了一些旧条目')
  // 最后一条必须在,第一条不该在
  assert.match(r.text, /第49条/)
  assert.doesNotMatch(r.text, /第0条/)
  assert.ok(r.includedRawKeys.length < 50, '要报出真正送进模型的 key')
  assert.equal(r.droppedRaw, 50 - r.includedRaw, 'dropped 与 included 要对得上')
})

test('回归:正式条目优先吃预算,不再被 40% 硬上限挡在模型外面', () => {
  // 真实场景:51 条正式记忆约 7800 字,默认预算 12000。旧实现只给 organized
  // 4800 字(40%),22 条最旧的直接被砍,模型照着残缺清单输出就把它们「删」了。
  const organized = Array.from({ length: 40 }, (_, i) => ({
    id: `org-${i}`,
    text: `第${i}条正式记忆`.padEnd(190, '鲸'),
    category: 'fact',
  }))
  const raw = Array.from({ length: 10 }, (_, i) => ({ id: `raw-${i}`, text: `第${i}条流水`.padEnd(190, '鱼') }))

  const r = buildOrganizeInput({ organized, raw, budgetChars: 12000 })

  assert.equal(r.droppedOrganized, 0, '全部正式条目都该进得去')
  assert.equal(r.includedOrganizedKeys.length, 40)
  for (const e of organized) assert.ok(r.includedOrganizedKeys.includes(organizeEntryKey(e)), `缺了 ${e.id}`)
  assert.equal(r.totalOrganized, 40)
  // 剩下的预算要继续给流水,而不是闲置
  assert.ok(r.includedRaw > 0, '正式条目吃饱后,剩余预算要给流水')
  assert.equal(r.droppedRaw, 10 - r.includedRaw)
})

test('正式条目自己就超预算时才截断,并如实报出漏了多少', () => {
  const organized = Array.from({ length: 40 }, (_, i) => ({
    id: `org-${i}`,
    text: `第${i}条正式记忆`.padEnd(190, '鲸'),
    category: 'fact',
  }))
  const r = buildOrganizeInput({ organized, raw: [{ id: 'r1', text: '一条流水', category: 'fact' }], budgetChars: 3000 })
  assert.ok(r.droppedOrganized > 0)
  assert.ok(r.includedOrganizedKeys.length > 0)
  assert.equal(r.droppedOrganized, 40 - r.includedOrganizedKeys.length)
  assert.match(r.text, /省略了 \d+ 条最旧的/)
  // 预算被正式条目吃光后,流水一条都带不上,且要明说
  assert.equal(r.includedRaw, 0)
  assert.equal(r.droppedRaw, 1)
  assert.match(r.text, /预算用尽/)
})

test('没有 id 的合成条目用正文当 key', () => {
  assert.equal(organizeEntryKey({ text: ' 甲乙丙 ' }), 'text:甲乙丙')
  assert.equal(organizeEntryKey({ id: 'abc', text: '甲乙丙' }), 'id:abc')
})

test('reapplyUnseen 把没送进模型的条目原样补回草稿', () => {
  // 模型只看到了甲,所以它的输出里没有「没送进模型的乙」。乙不能被当成删除。
  const unseen = [
    { id: 'o1', text: '没送进模型的乙', category: 'rule' },
    { id: 'o2', text: '带自定义分类的丙', category: 'persona' },
  ]
  const r = reapplyUnseen([{ text: '模型整合后的甲', category: 'fact' }], unseen, [
    { name: 'persona', label: '人设' },
    { name: 'fact', label: '事实' },
    { name: 'rule', label: '规则' },
    { name: 'other', label: '其它' },
  ])
  assert.equal(r.restored, 2)
  assert.equal(r.entries.length, 3)
  assert.ok(r.entries.some((e) => e.text === '没送进模型的乙' && e.category === 'rule'))
  assert.ok(r.entries.some((e) => e.text === '带自定义分类的丙' && e.category === 'persona'))
})

test('reapplyUnseen 不重复添加草稿里已有的同一条', () => {
  const r = reapplyUnseen([{ text: '同一句', category: 'fact' }], [{ id: 'o1', text: '同一句', category: 'fact' }])
  assert.equal(r.restored, 0)
  assert.equal(r.entries.length, 1)
})

test('reapplyUnseen 之后 diff 不会把没送进模型的条目算成删除', () => {
  const current = [
    { id: 'o1', text: '看见的甲', category: 'fact' },
    { id: 'o2', text: '没送进模型的乙', category: 'fact' },
  ]
  // 模型只输出它看见的甲
  const kept = reapplyUnseen([{ text: '看见的甲', category: 'fact' }], [current[1]])
  const d = diffOrganize(kept.entries, current)
  assert.equal(d.removed, 0)
  assert.equal(d.removedEntries.length, 0)
  assert.equal(d.kept, 2)
})

test('diffOrganize 分得清新增/保留/移除', () => {
  const d = diffOrganize(
    [{ text: '甲' }, { text: '乙' }, { text: '丙' }],
    [{ text: '甲' }, { text: '乙' }, { text: '丁' }],
  )
  assert.equal(d.added, 1)   // 丙
  assert.equal(d.kept, 2)    // 甲、乙
  assert.equal(d.removed, 1) // 丁
  assert.equal(d.byCategory.all, undefined)
})

test('diffOrganize 单独统计被删掉的锁定条目', () => {
  const d = diffOrganize([{ text: '甲' }], [{ text: '甲' }, { text: '乙', locked: true }])
  assert.equal(d.removed, 0)
  assert.equal(d.lockedKept, 1)
})

test('reapplyLocked 把模型漏掉的锁定条目补回来', () => {
  const r = reapplyLocked(
    [{ text: '模型整合后的甲' }],
    [{ text: '用户亲手锁的', category: 'rule', locked: true }, { text: '普通的', category: 'fact' }],
  )
  assert.equal(r.restored, 1)
  assert.equal(r.entries.length, 2)
  assert.ok(r.entries.some((e) => e.text === '用户亲手锁的' && e.category === 'rule'))
  // 没锁的不该被补回来
  assert.ok(!r.entries.some((e) => e.text === '普通的'))
})

test('reapplyLocked 已经存在的锁定条目不重复添加', () => {
  const r = reapplyLocked([{ text: '同一句' }], [{ text: '同一句', locked: true }])
  assert.equal(r.restored, 0)
  assert.equal(r.entries.length, 1)
})

test('sortByCategory 按固定分类顺序分组', () => {
  const out = sortByCategory([
    { text: '事实一', category: 'fact' },
    { text: '用户一', category: 'user' },
    { text: '规则一', category: 'rule' },
  ])
  assert.deepEqual(out.map((e) => e.category), ['user', 'rule', 'fact'])
})

test('sortByCategory 丢掉空正文条目', () => {
  const out = sortByCategory([{ text: '好的' }, { text: '  ' }, { text: '' }])
  assert.equal(out.length, 1)
})

// ---------- 可配置分类 ----------

test('buildOrganizePrompt 把自定义分类写进提示词', () => {
  const prompt = buildOrganizePrompt([
    { name: 'persona', label: '人设' },
    { name: 'other', label: '其它' },
  ])
  assert.ok(prompt.includes('persona(人设)'), '自定义分类要出现在提示词里')
  assert.ok(prompt.includes('other'), '兜底分类也要在')
  assert.ok(!prompt.includes('user(关于用户本人)'), '不该再列内置分类')
})

test('buildOrganizePrompt 不传分类表时用内置的', () => {
  const prompt = buildOrganizePrompt()
  assert.ok(prompt.includes('user'), '没配置就用内置表')
  assert.ok(prompt.includes('meme'))
})

test('parseOrganizeResult 按传入的分类表校验', () => {
  const custom = [{ name: 'persona', label: '人设' }, { name: 'other', label: '其它' }]
  const out = parseOrganizeResult(
    JSON.stringify([{ category: 'persona', text: '一条人设' }, { category: 'user', text: '一条用户信息' }]),
    custom,
  )
  assert.equal(out.ok, true)
  assert.equal(out.entries[0].category, 'persona', '表内分类保留')
  assert.equal(out.entries[1].category, 'other', '表外分类归兜底')
})

test('sortByCategory 按自定义分类表的顺序排', () => {
  const custom = [
    { name: 'persona', label: '人设' },
    { name: 'project', label: '项目' },
    { name: 'other', label: '其它' },
  ]
  const sorted = sortByCategory(
    [{ category: 'project', text: 'b' }, { category: 'persona', text: 'a' }],
    custom,
  )
  assert.deepEqual(sorted.map((e) => e.text), ['a', 'b'], '按表里 persona 在前的顺序')
})

test('reapplyLocked 补回来的锁定条目也按自定义表归一', () => {
  const custom = [{ name: 'persona', label: '人设' }, { name: 'other', label: '其它' }]
  const out = reapplyLocked([], [{ text: '锁住的', category: 'persona', locked: true }], custom)
  assert.equal(out.entries[0].category, 'persona')
})
// ---------- 逐条变化标注 ----------

test('diffOrganize 逐条标出新增/改写/不变', () => {
  const current = [
    { id: '1', text: '用户喜欢吃大白饭', category: 'user' },
    { id: '2', text: '项目在 D 盘', category: 'project' },
  ]
  const draft = [
    { text: '用户喜欢吃大白饭', category: 'user' },        // 一字不差
    { text: '项目在 D 盘,不要动它', category: 'project' },  // 改写过(包含原文)
    { text: '模型新加的一条', category: 'fact' },           // 新增
  ]
  const d = diffOrganize(draft, current)

  assert.equal(d.kept, 1)
  assert.equal(d.rewritten, 1)
  assert.equal(d.added, 1)
  assert.equal(d.entries.length, 3)
  assert.equal(d.entries[0].change, 'kept')
  assert.equal(d.entries[1].change, 'rewritten')
  assert.equal(d.entries[1].matchedText, '项目在 D 盘', '改写要给出原文')
  assert.ok(d.entries[1].score > 0.5, '要带相似度')
  assert.equal(d.entries[2].change, 'added')
})

test('diffOrganize 单独列出被删掉的条目', () => {
  const current = [
    { id: '1', text: '留下的', category: 'user' },
    { id: '2', text: '要被删掉的', category: 'fact' },
  ]
  const draft = [{ text: '留下的', category: 'user' }]
  const d = diffOrganize(draft, current)

  assert.equal(d.removed, 1)
  assert.equal(d.removedEntries.length, 1)
  assert.equal(d.removedEntries[0].text, '要被删掉的')
  assert.equal(d.removedEntries[0].category, 'fact')
})

test('diffOrganize 锁定条目被删时不算进 removedEntries', () => {
  // 锁定条目会被 reapplyLocked 补回草稿,不该出现在「将被删除」里吓人。
  const current = [
    { id: '1', text: '锁住的', category: 'user', locked: true },
    { id: '2', text: '没锁的', category: 'fact' },
  ]
  const d = diffOrganize([], current)
  assert.equal(d.lockedKept, 1, '只有那条标了 locked 的算')
  assert.equal(d.removed, 1, '没锁的那条算被删')
  assert.equal(d.removedEntries.length, 1)
  assert.equal(d.removedEntries[0].text, '没锁的')
})

test('diffOrganize 认得出只换了分类', () => {
  const current = [{ id: '1', text: '同一条内容', category: 'user' }]
  const draft = [{ text: '同一条内容', category: 'rule' }]
  const d = diffOrganize(draft, current)
  assert.equal(d.entries[0].change, 'kept', '正文没变就是 kept')
  assert.equal(d.entries[0].categoryChanged, true, '但要标出分类变了')
})

test('diffOrganize 一条旧条目只被一条草稿认领', () => {
  // 模型把一条拆成两条时,不该两条都算「改写自同一条」。
  const current = [{ id: '1', text: '用户喜欢吃大白饭', category: 'user' }]
  const draft = [
    { text: '用户喜欢吃大白饭', category: 'user' },
    { text: '用户喜欢吃大白饭配咸菜', category: 'user' },
  ]
  const d = diffOrganize(draft, current)
  assert.equal(d.kept, 1, '第一条一字不差')
  assert.equal(d.added + d.rewritten, 1, '第二条要么算新增要么算改写,不能重复认领')
})

test('diffOrganize 空输入不炸', () => {
  const d = diffOrganize([], [])
  assert.equal(d.added, 0)
  assert.equal(d.kept, 0)
  assert.equal(d.rewritten, 0)
  assert.equal(d.removed, 0)
  assert.deepEqual(d.entries, [])
  assert.deepEqual(d.removedEntries, [])
})

test('diffOrganize 认得出「加字」和「删字」式改写', () => {
  // 短句改几个字,相似度会掉到 0.4 上下,只按阈值判会全当成新增。
  // 包含关系兜底就是为了这种情况。
  const current = [{ id: '1', text: '用户喜欢吃大白饭', category: 'user' }]
  const d1 = diffOrganize([{ text: '用户喜欢吃大白饭,每天三顿', category: 'user' }], current)
  assert.equal(d1.rewritten, 1, '加字要认出来')

  const d2 = diffOrganize([{ text: '喜欢吃大白饭', category: 'user' }], current)
  assert.equal(d2.rewritten, 1, '删字也要认出来')
})

test('diffOrganize 不把两条无关的短记忆误判成改写', () => {
  const current = [{ id: '1', text: '用户喜欢吃大白饭', category: 'user' }]
  const d = diffOrganize([{ text: '项目在 D 盘', category: 'project' }], current)
  assert.equal(d.rewritten, 0, '完全无关的两条不能算改写')
  assert.equal(d.added, 1)
  assert.equal(d.removed, 1)
})

test('reapplyLocked 让 noInject 跟着正文走', () => {
  // 模型产出的正文和现有条目一字不差 = 还是同一条,「不首轮注入」的选择
  // 该跟着走。丢了标记会让用户标好的东西在一次整理后无声失效。
  const current = [
    { text: '不太常用的那条', category: 'fact', noInject: true },
    { text: '普通的一条', category: 'fact' },
  ]
  const r = reapplyLocked(
    [
      { text: '不太常用的那条', category: 'fact' },
      { text: '普通的一条', category: 'fact' },
    ],
    current,
  )
  const flagged = r.entries.find((e) => e.text === '不太常用的那条')
  const plain = r.entries.find((e) => e.text === '普通的一条')
  assert.equal(flagged.noInject, true, '正文没变,标记要保留')
  assert.equal(plain.noInject, undefined, '没标的不能莫名带上')
})

test('reapplyLocked 正文被改写时不保留 noInject', () => {
  const current = [{ text: '原来的说法', category: 'fact', noInject: true }]
  const r = reapplyLocked([{ text: '换了个说法的同一条', category: 'fact' }], current)
  assert.equal(r.entries.length, 1)
  assert.equal(r.entries[0].noInject, undefined, '正文改了就是另一句话,原策略不一定还适用')
})

test('reapplyLocked 补回来的锁定条目也带上 noInject', () => {
  const current = [{ text: '锁定且不注入的', category: 'rule', locked: true, noInject: true }]
  const r = reapplyLocked([{ text: '模型写的新条目', category: 'rule' }], current)
  assert.equal(r.restored, 1)
  const restored = r.entries.find((e) => e.text === '锁定且不注入的')
  assert.equal(restored.noInject, true, '补回来的那条要拿到自己的标记')
})

test('sortByCategory 保留 noInject,排序不该改变语义', () => {
  const sorted = sortByCategory([
    { text: '乙', category: 'rule', noInject: true },
    { text: '甲', category: 'user' },
  ])
  assert.deepEqual(sorted.map((e) => e.text), ['甲', '乙'])
  assert.equal(sorted[1].noInject, true)
  assert.equal(sorted[0].noInject, undefined)
})

// ---------- 用户补充的整理要求(0.4.1) ----------

test('buildOrganizeInput 把用户补充要求附在提示词末尾', () => {
  const r = buildOrganizeInput({
    organized: [{ text: '用户喜欢大白饭', category: 'user' }],
    raw: [{ text: '用户说最近想少吃点', category: 'user' }],
    instruction: '  精简记忆,合并相关度高的条目  ',
  })
  assert.match(r.text, /【用户补充要求】\n精简记忆,合并相关度高的条目/)
  assert.ok(r.text.endsWith('现在输出整理后的完整 JSON 数组。'), '补充要求要在最后那条指令之前')
  assert.ok(r.text.indexOf('【用户补充要求】') > r.text.indexOf('【流水】'), '补充要求要放在材料后面')
})

test('buildOrganizeInput 没给要求时不多出【用户补充要求】段', () => {
  const r = buildOrganizeInput({ organized: [{ text: 'A' }], raw: [{ text: 'B' }] })
  assert.ok(!r.text.includes('【用户补充要求】'))
  const blank = buildOrganizeInput({ organized: [{ text: 'A' }], raw: [{ text: 'B' }], instruction: '   \n  ' })
  assert.ok(!blank.text.includes('【用户补充要求】'), '纯空白不算要求')
})

test('buildOrganizeInput 补充要求超长会截断', () => {
  const r = buildOrganizeInput({
    organized: [{ text: 'A' }],
    raw: [{ text: 'B' }],
    instruction: '要'.repeat(ORGANIZE_INSTRUCTION_MAX + 500),
  })
  const m = /【用户补充要求】\n([^\n]*)/.exec(r.text)
  assert.ok(m, '要有补充要求段')
  assert.equal(m[1].length, ORGANIZE_INSTRUCTION_MAX, '截到上限')
})

test('系统提示里告诉模型要优先遵守用户的补充要求', () => {
  const prompt = buildOrganizePrompt()
  assert.ok(prompt.includes('补充要求'), '系统提示要提到补充要求')
  assert.ok(prompt.includes('精简记忆'), '要举用户会写的例子')
})
