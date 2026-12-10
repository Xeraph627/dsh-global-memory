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
