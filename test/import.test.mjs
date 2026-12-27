import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  parseLegacyMemory,
  IMPORT_MAX_ENTRIES,
  IMPORT_MAX_ENTRY_CHARS,
} from '../src/import.js'

test('纯文本按空行分段', () => {
  const r = parseLegacyMemory('第一条记忆。\n\n第二条记忆。\n\n第三条。')
  assert.equal(r.entries.length, 3)
  assert.equal(r.entries[0].text, '第一条记忆。')
  assert.equal(r.format, 'text')
})

test('纯文本只有一段但有多行时退化成按行切', () => {
  const r = parseLegacyMemory('用户喜欢大白饭\n项目在 D 盘\n测试命令是 npm test')
  assert.equal(r.entries.length, 3)
  assert.equal(r.entries[1].text, '项目在 D 盘')
})

test('去掉常见列表前缀', () => {
  const r = parseLegacyMemory('- 用户喜欢大白饭\n- 项目在 D 盘\n1. 第三条\n2、第四条')
  assert.deepEqual(
    r.entries.map((e) => e.text),
    ['用户喜欢大白饭', '项目在 D 盘', '第三条', '第四条'],
  )
})

test('JSON 数组按 text 字段抠', () => {
  const r = parseLegacyMemory('[{"text":"A","category":"user"},{"text":"B","category":"project"}]')
  assert.equal(r.entries.length, 2)
  assert.equal(r.entries[0].text, 'A')
  assert.equal(r.entries[0].category, 'user')
  assert.equal(r.entries[1].category, 'project')
})

test('JSON 里用 content / memory 这类字段名也能抠出来', () => {
  const a = parseLegacyMemory('[{"content":"用 content 存的"}]')
  assert.equal(a.entries[0].text, '用 content 存的')

  const b = parseLegacyMemory('[{"memory":"用 memory 存的"}]')
  assert.equal(b.entries[0].text, '用 memory 存的')
})

test('JSON 包装对象里的 memories 数组能展开', () => {
  const r = parseLegacyMemory('{"memories":[{"text":"被包起来的第一条"},{"text":"第二条"}]}')
  assert.equal(r.entries.length, 2)
  assert.equal(r.entries[0].text, '被包起来的第一条')
})

test('纯键值对象按分类展开', () => {
  const r = parseLegacyMemory('{"user":["喜欢大白饭","不吃香菜"],"project":["项目在 D 盘"]}')
  assert.equal(r.entries.length, 3)
  assert.equal(r.entries[0].category, 'user')
  assert.equal(r.entries[2].category, 'project')
})

test('空 JSON 退回按文本切,而不是什么都不给', () => {
  const r = parseLegacyMemory('{}')
  // `{}` 没有任何可抠的东西,但它是 JSON 形态,退化成文本切也只有一行 "{}"
  // 关键是:不能崩,也不能假装解析成功
  assert.ok(Array.isArray(r.entries))
})

test('批内完全相同的正文只留一条', () => {
  const r = parseLegacyMemory('重复的一条\n\n重复的一条\n\n不一样的')
  assert.equal(r.entries.length, 2)
  assert.equal(r.entries[0].text, '重复的一条')
  assert.equal(r.entries[1].text, '不一样的')
})

test('超长正文被截断而不是丢弃', () => {
  const long = 'あ'.repeat(IMPORT_MAX_ENTRY_CHARS + 500)
  const r = parseLegacyMemory(long)
  assert.equal(r.entries.length, 1)
  assert.equal(r.entries[0].text.length, IMPORT_MAX_ENTRY_CHARS)
})

test('超过条数上限的部分被丢弃并报数', () => {
  const many = Array.from({ length: IMPORT_MAX_ENTRIES + 10 }, (_, i) => `第 ${i} 条`).join('\n\n')
  const r = parseLegacyMemory(many)
  assert.equal(r.entries.length, IMPORT_MAX_ENTRIES)
  assert.equal(r.dropped, 10)
})

test('空输入给出明确原因', () => {
  const r = parseLegacyMemory('   ')
  assert.equal(r.entries.length, 0)
  assert.equal(r.reason, 'empty-input')
})

test('解不出东西时给 nothing-parsed', () => {
  // 只有列表符号,没有正文
  const r = parseLegacyMemory('- \n- \n-')
  assert.equal(r.entries.length, 0)
  assert.equal(r.reason, 'nothing-parsed')
})

test('坏 JSON 不抛错,退回按文本切', () => {
  const r = parseLegacyMemory('[{"text":"没闭合"')
  assert.ok(Array.isArray(r.entries))
  // 它会被当成纯文本,按行切成一条
  assert.equal(r.entries.length, 1)
  assert.equal(r.format, 'text')
})

test('分类名不在白名单时落回 other', () => {
  const r = parseLegacyMemory('[{"text":"A","category":"随便乱写的分类"}]')
  assert.equal(r.entries[0].category, 'other')
})

test('嵌套对象数组也能递归抠出来', () => {
  const r = parseLegacyMemory('{"data":{"items":[{"text":"深处的条目"}]}}')
  assert.equal(r.entries.length, 1)
  assert.equal(r.entries[0].text, '深处的条目')
})

test('非字符串输入不崩', () => {
  assert.equal(parseLegacyMemory(null).reason, 'empty-input')
  assert.equal(parseLegacyMemory(undefined).reason, 'empty-input')
  assert.equal(parseLegacyMemory(123).reason, 'empty-input')
})

// ---------- 导出的条目标记随备份回来(0.3.2) ----------

test('单条 JSON 的 locked / noInject 为严格 true 时原样保留', () => {
  const r = parseLegacyMemory(JSON.stringify({
    entries: [
      { text: '锁过的', category: 'user', locked: true },
      { text: '不首轮注入的', category: 'fact', noInject: true },
      { text: '两个都有', category: 'rule', locked: true, noInject: true },
    ],
  }))
  assert.deepEqual(r.entries, [
    { text: '锁过的', category: 'user', locked: true },
    { text: '不首轮注入的', category: 'fact', noInject: true },
    { text: '两个都有', category: 'rule', locked: true, noInject: true },
  ])
})

test('没有标记的条目输出形状不变,不凭空加字段', () => {
  const r = parseLegacyMemory(JSON.stringify({
    entries: [
      { text: '普通一条', category: 'user' },
      { text: '显式 false 的', category: 'fact', locked: false, noInject: false },
      { text: '脏值的不算', category: 'user', locked: 'true', noInject: 1 },
      { text: '别的字符串不算', category: 'fact', noInject: 'yes' },
    ],
  }))
  for (const e of r.entries) {
    assert.deepEqual(Object.keys(e).sort(), ['category', 'text'], `${e.text} 不该多出字段`)
    assert.equal(e.locked, undefined)
    assert.equal(e.noInject, undefined)
  }
  // 旧数组格式(不含标记)也照旧
  const arr = parseLegacyMemory('[{"text":"A","category":"user","locked":true,"noInject":true}]')
  assert.deepEqual(arr.entries, [{ text: 'A', category: 'user', locked: true, noInject: true }])
})

test('纯文本/字符串数组不带标记(标记只从 JSON 对象的字段来)', () => {
  const text = parseLegacyMemory('locked: true 只是一句普通的话')
  assert.equal(text.entries.length, 1)
  assert.equal(text.entries[0].locked, undefined)
  const strs = parseLegacyMemory('["第一条","第二条"]')
  assert.equal(strs.entries.length, 2)
  for (const e of strs.entries) {
    assert.deepEqual(Object.keys(e).sort(), ['category', 'text'])
  }
})

test('导入解析按传入的分类表校验:自定义分类不再是 other', () => {
  const raw = JSON.stringify({
    entries: [
      { text: '吃的记忆', category: 'food', locked: true },
      { text: '表外旧分类', category: 'user' },
    ],
  })
  const custom = [{ name: 'food', label: '吃的' }, { name: 'other', label: '其它' }]
  const r = parseLegacyMemory(raw, { categories: custom })
  assert.deepEqual(r.entries, [
    { text: '吃的记忆', category: 'food', locked: true },
    { text: '表外旧分类', category: 'other' },
  ])
  // 不传 options 时仍旧全按内置表校验
  const legacy = parseLegacyMemory(raw)
  assert.equal(legacy.entries[0].category, 'other')
  assert.equal(legacy.entries[0].locked, true, '分类不认得,标记也照样保住')
})

test('allowNewCategories 开着时表外但形状合法的分类名保留', () => {
  const raw = JSON.stringify({
    entries: [
      { text: '新长出来的分类', category: ' Travel ', noInject: true },
      { text: '不合法的名字', category: '垃圾 分类!!' },
    ],
  })
  const custom = [{ name: 'food', label: '吃的' }]
  const r = parseLegacyMemory(raw, { categories: custom, allowNewCategories: true })
  assert.equal(r.entries[0].category, 'travel', '大小写/空白归整后保留')
  assert.equal(r.entries[0].noInject, true)
  assert.equal(r.entries[1].category, 'other', '不合法的仍旧落 other')
  // 关着时表外一律归 other
  const closed = parseLegacyMemory(raw, { categories: custom })
  assert.equal(closed.entries[0].category, 'other')
  // 纯键值表用自定义表名做分类时也按同一套规则
  const kv = parseLegacyMemory('{"food":"吃的一条","user":"表外的一条"}', { categories: custom })
  assert.equal(kv.entries.find((e) => e.text === '吃的一条').category, 'food')
  assert.equal(kv.entries.find((e) => e.text === '表外的一条').category, 'other')
})

test('嵌套在包装对象里的带标记条目也保留标记', () => {
  const r = parseLegacyMemory(JSON.stringify({
    data: { items: [{ text: '深处的条目', category: 'fact', locked: true }] },
  }))
  assert.equal(r.entries.length, 1)
  assert.equal(r.entries[0].locked, true)
  assert.equal(r.entries[0].noInject, undefined)
})
