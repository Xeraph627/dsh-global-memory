import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_TEXT_CHARS,
  condenseForMemory,
  extractTextFromBlocks,
  normalizeCategory,
  normalizeCategoryList,
  sanitizeCategoryName,
  normalizeText,
  scanSecrets,
  normalizeForCompare,
  similarity,
  findDuplicate,
  makeEntryId,
  bucketByCategory,
  renderMemoryBlock,
  renderHint,
} from '../src/pure.js'

test('normalizeCategory 只认白名单', () => {
  assert.equal(normalizeCategory('user'), 'user')
  assert.equal(normalizeCategory('  PROJECT '), 'project')
  assert.equal(normalizeCategory('nonsense'), 'other')
  assert.equal(normalizeCategory(undefined), 'other')
  assert.equal(normalizeCategory(42), 'other')
})

test('normalizeCategory 能按自定义分类表校验', () => {
  const custom = [{ name: 'persona', label: '人设' }, { name: 'other', label: '其它' }]
  assert.equal(normalizeCategory('persona', custom), 'persona', '自定义分类要认')
  assert.equal(normalizeCategory('user', custom), 'other', '内置但不在自定义表里的要归兜底')
  // 也支持纯字符串数组
  assert.equal(normalizeCategory('a', ['a', 'other']), 'a')
})

test('normalizeCategoryList:归一化配置里的分类表', () => {
  // 纯字符串
  assert.deepEqual(normalizeCategoryList(['a', 'b']), [
    { name: 'a', label: 'a' },
    { name: 'b', label: 'b' },
    { name: 'other', label: '其它' },
  ], '兜底分类要自动补上')

  // { name, label } 形态
  const withLabel = normalizeCategoryList([{ name: 'persona', label: '人设' }])
  assert.deepEqual(withLabel[0], { name: 'persona', label: '人设' })

  // 空输入回落到内置表
  const fallback = normalizeCategoryList([])
  assert.ok(fallback.length >= 6, '空配置要用内置表')
  assert.ok(fallback.some((c) => c.name === 'user'))

  // 脏数据:非法名字、重复、非字符串
  const messy = normalizeCategoryList(['A', 'a', '中文', 42, null, { name: '' }, 'ok-name'])
  const names = messy.map((c) => c.name)
  assert.equal(names.filter((n) => n === 'a').length, 1, '重复要去掉(大小写归一后算重复)')
  assert.ok(names.includes('ok-name'), '合法名字要留下')
  assert.ok(!names.includes('中文'), '非 ASCII 名字要拒掉')
})

test('normalizeCategoryList 给内置分类配中文展示名', () => {
  const list = normalizeCategoryList(null)
  const user = list.find((c) => c.name === 'user')
  assert.equal(user.label, '关于用户', 'user 的展示名是「关于用户」,不是「关于主人」')
})

test('normalizeText 折叠空行并拒空', () => {
  assert.deepEqual(normalizeText('  你好 \n\n\n\n 世界  '), { ok: true, text: '你好 \n\n 世界' })
  assert.equal(normalizeText('').ok, false)
  assert.equal(normalizeText('   ').ok, false)
  assert.equal(normalizeText(null).ok, false)
  assert.equal(normalizeText('x'.repeat(MAX_TEXT_CHARS)).ok, true)
  const long = normalizeText('x'.repeat(MAX_TEXT_CHARS + 1))
  assert.equal(long.ok, false)
  assert.equal(long.reason, 'too-long')
})

test('scanSecrets 拦常见凭证', () => {
  assert.equal(scanSecrets('普通的一句话,没有密码').safe, true)
  assert.equal(scanSecrets('').safe, true)

  const cases = [
    'sk-abcdefghijklmnopqrstuvwx',
    'ghp_abcdefghijklmnopqrstuvwxyz01',
    'github_pat_abcdefghijklmnopqrstuv',
    'AKIAIOSFODNN7EXAMPLE',
    'xoxb-1234567890-abcdefghij',
    'AIzaSyA1234567890abcdefghijklmnopqrstuv',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefg',
    '-----BEGIN RSA PRIVATE KEY-----',
    'password=hunter2hunter2',
    'api_key: abcdef12345678',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
  ]
  for (const sample of cases) {
    const r = scanSecrets(`这是笔记: ${sample}`)
    assert.equal(r.safe, false, `应该拦下: ${sample}`)
    assert.ok(r.hits.length > 0)
  }
})

test('normalizeForCompare 去掉标点空白', () => {
  assert.equal(normalizeForCompare('你好，世界！'), '你好世界')
  assert.equal(normalizeForCompare(' A b  C '), 'abc')
  assert.equal(normalizeForCompare(null), '')
})

test('similarity 对改写给出可用的分数', () => {
  assert.equal(similarity('主人喜欢大白饭', '主人喜欢大白饭'), 1)
  // 只差标点/空白:归一化后完全相同
  assert.equal(similarity('主人喜欢吃大白饭', '主人喜欢吃大白饭。'), 1)
  assert.equal(similarity('仓库在 D:\\Projects\\demo', '仓库在D:\\Projects\\demo'), 1)
  // bigram 比较粗:同前缀的句子也会拿到中等分,所以阈值必须高(0.9),
  // 只用来拦「同一条事实写两遍」,不做语义判断。
  const rewrite = similarity('主人喜欢大白饭', '主人爱吃大白饭')
  assert.ok(rewrite >= 0.4 && rewrite < 0.9, `改写应低于去重阈值: ${rewrite}`)
  assert.ok(similarity('主人喜欢大白饭', '今天天气不错') < 0.2)
  assert.equal(similarity('', ''), 1)
  assert.equal(similarity('a', ''), 0)
})

test('findDuplicate 命中重复条目', () => {
  const existing = [
    { id: 'a', text: '主人喜欢吃大白饭' },
    { id: 'b', text: '项目路径在 D:\\Projects\\demo' },
  ]
  const dup = findDuplicate('主人喜欢吃大白饭', existing)
  assert.equal(dup.duplicate, true)
  assert.equal(dup.match.id, 'a')

  const fresh = findDuplicate('插件需要支持跨 profile', existing)
  assert.equal(fresh.duplicate, false)
})

test('makeEntryId 可排序且带随机后缀', () => {
  const id = makeEntryId(Date.UTC(2026, 11, 8, 15, 6, 47), () => 0.5)
  assert.match(id, /^20261208T150647-[0-9a-f]{6}$/)
  const a = makeEntryId(1000, () => 0.1)
  const b = makeEntryId(2000, () => 0.2)
  assert.ok(a < b)
})

test('bucketByCategory 按白名单顺序分桶并丢空桶', () => {
  const rows = [
    { category: 'project', text: 'p1' },
    { category: 'user', text: 'u1' },
    { category: 'nonsense', text: 'o1' },
    { category: 'user', text: 'u2' },
  ]
  const buckets = bucketByCategory(rows)
  assert.deepEqual([...buckets.keys()], ['user', 'project', 'other'])
  assert.deepEqual(buckets.get('user').map((r) => r.text), ['u1', 'u2'])
})

test('renderMemoryBlock 空输入返回空串', () => {
  const r = renderMemoryBlock([])
  assert.equal(r.text, '')
  assert.equal(r.included, 0)
  assert.equal(r.omitted, 0)
  assert.equal(r.truncated, false)
})

test('renderMemoryBlock 按分类分组并支持预算截断', () => {
  const rows = [
    { category: 'user', text: '喜欢大白饭' },
    { category: 'project', text: '仓库在 D:\\Projects\\demo' },
    { category: 'rule', text: '别叫胖' },
  ]
  const full = renderMemoryBlock(rows, { budgetChars: 4000 })
  assert.equal(full.included, 3)
  assert.equal(full.omitted, 0)
  assert.ok(full.text.includes('【关于用户】'))
  assert.ok(full.text.includes('- 喜欢大白饭'))
  assert.ok(full.text.includes('【长期规则】'))

  // 预算很小:必须有截断,且明确告知省略条数
  const tight = renderMemoryBlock(rows, { budgetChars: 200 })
  assert.ok(tight.text.length <= 400, `预算内不该爆: ${tight.text.length}`)
  if (tight.omitted > 0) {
    assert.ok(tight.truncated)
    assert.ok(tight.text.includes('memory_search'))
  }
})

test('renderMemoryBlock 跳过标了 noInject 的条目', () => {
  const rows = [
    { id: 'a', category: 'user', text: '要注入的一条' },
    { id: 'b', category: 'user', text: '不注入的一条', noInject: true },
  ]
  const r = renderMemoryBlock(rows, { budgetChars: 4000 })
  assert.equal(r.included, 1)
  assert.ok(r.text.includes('要注入的一条'))
  assert.ok(!r.text.includes('不注入的一条'), '标了 noInject 的不该出现在注入正文里')
  assert.deepEqual(r.includedIds, ['a'])
})

test('renderMemoryBlock 跳过的条目不计入 omitted', () => {
  // 关键语义:omitted 表示「想注入但预算不够」,不是「用户主动关掉的」。
  // 混在一起会让「还有 N 条没放进来」变成误导 —— 用户会去找那 N 条。
  const rows = [
    { id: 'a', category: 'user', text: '注入的' },
    { id: 'b', category: 'user', text: '主动关掉的', noInject: true },
  ]
  const r = renderMemoryBlock(rows, { budgetChars: 4000 })
  assert.equal(r.omitted, 0, '主动关掉的不算省略')
  assert.equal(r.skipped, 1)
  assert.equal(r.truncated, false)
  assert.ok(!r.text.includes('memory_search'), '没有省略就不该出现那句提示')
})

test('renderMemoryBlock 整类排除:连分类标题都不出现', () => {
  const rows = [
    { id: 'a', category: 'user', text: '用户的事' },
    { id: 'b', category: 'meme', text: '一个梗' },
  ]
  const r = renderMemoryBlock(rows, { budgetChars: 4000, excludedCategories: ['meme'] })
  assert.ok(r.text.includes('用户的事'))
  assert.ok(!r.text.includes('一个梗'))
  assert.ok(!r.text.includes('【梗与名场面】'), '整类排除时标题也不该留个空壳')
  assert.equal(r.skipped, 1)
  assert.equal(r.omitted, 0)
})

test('renderMemoryBlock 排除分类接受 Set', () => {
  const rows = [{ id: 'a', category: 'meme', text: '一个梗' }]
  const r = renderMemoryBlock(rows, { excludedCategories: new Set(['meme']) })
  assert.equal(r.text, '')
  assert.equal(r.included, 0)
})

test('renderMemoryBlock 排除和预算叠加时计数正确', () => {
  const rows = [
    { id: 'a', category: 'user', text: '一条' },
    { id: 'b', category: 'user', text: '二条', noInject: true },
    { id: 'c', category: 'meme', text: '三条' },
    { id: 'd', category: 'rule', text: '四条' },
  ]
  const r = renderMemoryBlock(rows, { budgetChars: 4000, excludedCategories: ['meme'] })
  assert.equal(r.included, 2, '只注入 a 和 d')
  assert.equal(r.skipped, 2, 'b(条目标记)+ c(整类排除)')
  assert.equal(r.omitted, 0)
  assert.deepEqual(r.includedIds.sort(), ['a', 'd'])
})

test('renderMemoryBlock includedIds 与实际注入正文一致', () => {
  // 自动召回靠这个集合排除「已经注入过的」。它一旦和正文对不上,
  // 就会重复补或者漏补。
  const rows = [
    { id: 'a', category: 'user', text: '甲' },
    { id: 'b', category: 'user', text: '乙', noInject: true },
    { id: 'c', category: 'project', text: '丙' },
  ]
  const r = renderMemoryBlock(rows, { budgetChars: 4000 })
  assert.deepEqual(r.includedIds, ['a', 'c'])
  for (const id of r.includedIds) {
    const row = rows.find((x) => x.id === id)
    assert.ok(r.text.includes(row.text), `${id} 的正文必须在注入文本里`)
  }
})

test('renderMemoryBlock 没有 id 的条目不影响计数', () => {
  const rows = [{ category: 'user', text: '没 id 的' }]
  const r = renderMemoryBlock(rows, { budgetChars: 4000 })
  assert.equal(r.included, 1)
  assert.deepEqual(r.includedIds, [])
})

test('renderHint 只报条数与分类', () => {
  assert.equal(renderHint([]), '')
  const hint = renderHint([
    { category: 'user' },
    { category: 'user' },
    { category: 'project' },
  ])
  assert.ok(hint.includes('3 条'))
  assert.ok(hint.includes('关于用户 ×2'))
  assert.ok(hint.includes('项目与环境 ×1'))
  assert.ok(hint.length <= 200, `提示要短: ${hint.length}`)
})

test('renderHint 超长时硬截断', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ category: ['user', 'project', 'rule', 'fact', 'meme', 'other'][i % 6] }))
  const hint = renderHint(many, { maxChars: 80 })
  assert.ok(hint.length <= 80)
})

// ---------- 自定义分类表的展示名与归属桶(0.3.2) ----------

test('bucketByCategory 按传入的分类表分桶:自定义分类有自己的桶,不再掉进 other', () => {
  const rows = [
    { category: 'food', text: '爱吃大白饭' },
    { category: 'user', text: '表外旧分类' },
    { category: 'food', text: '不吃苦瓜' },
  ]
  const buckets = bucketByCategory(rows, [{ name: 'food', label: '吃的' }, { name: 'other', label: '其它' }])
  assert.deepEqual([...buckets.keys()], ['food', 'other'], '桶顺序跟着分类表')
  assert.deepEqual(buckets.get('food').map((r) => r.text), ['爱吃大白饭', '不吃苦瓜'])
  assert.deepEqual(buckets.get('other').map((r) => r.text), ['表外旧分类'])
  // 字符串数组也认,显示名退回分类名本身
  const str = bucketByCategory([{ category: 'food', text: 'x' }], ['food'])
  assert.equal(str.get('food').length, 1)
  // 表里没写 other 也要自动兜底
  const noOther = bucketByCategory([{ category: 'nope', text: 'y' }], ['food'])
  assert.deepEqual(noOther.get('other').map((r) => r.text), ['y'])
})

test('renderMemoryBlock 传 categories 时自定义分类用配置的展示名分组', () => {
  const rows = [
    { id: 'a', category: 'food', text: '主人爱吃大白饭' },
    { id: 'b', category: 'user', text: '旧分类表留下的一条' },
  ]
  const categories = [{ name: 'food', label: '吃的' }, { name: 'other', label: '其它' }]
  const r = renderMemoryBlock(rows, { budgetChars: 4000, categories })
  assert.ok(r.text.includes('【吃的】\n- 主人爱吃大白饭'), r.text)
  assert.ok(r.text.includes('【其它】\n- 旧分类表留下的一条'), '表外分类归 other,标题用分类表里的展示名')
  assert.ok(!r.text.includes('【其它】\n- 主人爱吃大白饭'), '自定义分类不能掉进 other')
  assert.equal(r.included, 2)
  // 不传 categories 仍旧走内置表
  const legacy = renderMemoryBlock(rows, { budgetChars: 4000 })
  assert.ok(legacy.text.includes('【其它】\n- 主人爱吃大白饭'), '没传分类表时维持旧行为')
})

test('renderMemoryBlock 传 categories 时预算截断、排除、noInject 规则不变', () => {
  const categories = [{ name: 'food', label: '吃的' }, { name: 'meme', label: '梗' }]
  const rows = [
    { id: 'a', category: 'food', text: '保留的' },
    { id: 'b', category: 'food', text: '关掉的', noInject: true },
    { id: 'c', category: 'meme', text: '整类排除的' },
  ]
  const r = renderMemoryBlock(rows, { budgetChars: 4000, categories, excludedCategories: ['meme'] })
  assert.equal(r.included, 1)
  assert.equal(r.skipped, 2)
  assert.equal(r.omitted, 0)
  assert.deepEqual(r.includedIds, ['a'])
  assert.ok(!r.text.includes('整类排除的'))
  assert.ok(!r.text.includes('关掉的'))
  const tight = renderMemoryBlock([{ id: 'a', category: 'food', text: '很长的正文'.repeat(60) }], { budgetChars: 200, categories })
  assert.equal(tight.truncated, true)
  assert.ok(tight.text.length <= 400)
})

test('renderHint 传 categories 时自定义分类用自己的展示名,不传维持内置表', () => {
  const rows = [
    { category: 'food' },
    { category: 'food' },
    { category: 'project' },
  ]
  const custom = renderHint(rows, { categories: [{ name: 'food', label: '吃的' }, { name: 'project', label: '项目' }] })
  assert.ok(custom.includes('3 条'))
  assert.ok(custom.includes('吃的 ×2'), custom)
  assert.ok(custom.includes('项目 ×1'), custom)
  assert.ok(!custom.includes('其它'), '自定义分类不该被算进 other')
  const legacy = renderHint(rows)
  assert.ok(legacy.includes('关于用户 ×1') === false)
  assert.ok(legacy.includes('其它 ×2'), '不传分类表:表外分类仍旧落 other')
})

test('extractTextFromBlocks 只取 text 块', () => {
  assert.equal(extractTextFromBlocks('直接字符串'), '直接字符串')
  assert.equal(
    extractTextFromBlocks([
      { type: 'reasoning', text: '内心戏不该进记忆' },
      { type: 'text', text: '第一段' },
      { type: 'tool-call', id: 'c1', name: 'x', arguments: '{}' },
      { type: 'text', text: '第二段' },
    ]),
    '第一段\n\n第二段',
  )
  // 边界:非数组、空数组、脏数据都不炸
  assert.equal(extractTextFromBlocks(null), '')
  assert.equal(extractTextFromBlocks([]), '')
  assert.equal(extractTextFromBlocks([null, 42, { type: 'text' }]), '')
})

test('condenseForMemory 丢掉代码块和表格', () => {
  const reply = [
    '结论:改用 pre-step 插消息。',
    '',
    '```js',
    'const x = 1',
    '```',
    '',
    '| 方案 | 结果 |',
    '| --- | --- |',
    '| A | 不行 |',
    '',
    '行内 `code` 保留内容。',
  ].join('\n')
  const out = condenseForMemory(reply, { maxChars: 400 })
  assert.ok(out.text.includes('结论'), out.text)
  assert.ok(!out.text.includes('const x'), '代码块该被丢掉')
  assert.ok(!out.text.includes('| A |'), '表格该被丢掉')
  assert.ok(out.text.includes('code'), '行内代码保留内容')
  assert.equal(out.truncated, false)
})

test('condenseForMemory 按句子边界截断', () => {
  const long = '第一句话。'.repeat(60)
  const out = condenseForMemory(long, { maxChars: 100 })
  assert.equal(out.truncated, true)
  assert.ok(out.text.length <= 101, `实际 ${out.text.length}`)
  assert.ok(out.text.endsWith('…'))
  // 应该断在句号后,而不是把句子劈成两半
  assert.ok(out.text.slice(0, -1).endsWith('。'), out.text.slice(-10))
})

test('condenseForMemory 全是代码时返回空,让调用方拒写', () => {
  const onlyCode = '```py\nprint(1)\n```'
  assert.equal(condenseForMemory(onlyCode).text, '')
})

// ---------- 模型看不到 memory_search 时的文案(0.4.0,聊天模式等工具白名单预设) ----------

test('renderMemoryBlock 传 memorySearch:false 时省略提示不再提 memory_search', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    id: 'long-' + i,
    category: 'user',
    text: '这是一条很长的记忆内容需要占满预算'.repeat(3) + i,
  }))
  const withTool = renderMemoryBlock(rows, { budgetChars: 200 })
  assert.ok(withTool.omitted > 0, '前提:预算装不下全部')
  assert.ok(withTool.text.includes('memory_search'), '默认仍带工具指引')

  const noTool = renderMemoryBlock(rows, { budgetChars: 200, memorySearch: false })
  assert.equal(noTool.omitted, withTool.omitted, '省略条数不受文案影响')
  assert.ok(!noTool.text.includes('memory_search'), '不可见时不该提这个工具')
  assert.ok(noTool.text.includes('条记忆没放进来'), '省略提示本身要保留')
  assert.ok(noTool.text.includes('这是一条很长的记忆内容'), '正文照常注入')
})

test('renderHint 传 memorySearch:false 时保留告诫但去掉工具指引', () => {
  const rows = [{ category: 'user' }, { category: 'project' }]
  const withTool = renderHint(rows)
  assert.ok(withTool.includes('memory_search'), '默认仍带工具指引')
  assert.ok(withTool.includes('以当前对话为准'))

  const noTool = renderHint(rows, { memorySearch: false })
  assert.ok(!noTool.includes('memory_search'))
  assert.ok(noTool.includes('2 条'), '条数还在')
  assert.ok(noTool.includes('关于用户 ×1'), '分类统计还在')
  assert.ok(noTool.includes('和当前对话冲突时以当前对话为准'), '冲突告诫要保留')
})
