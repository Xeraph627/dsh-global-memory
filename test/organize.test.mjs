import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildOrganizeInput,
  buildOrganizePrompt,
  parseOrganizeResult,
  extractJsonArray,
  diffOrganize,
  reapplyLocked,
  sortByCategory,
  ORGANIZE_MAX_ENTRIES,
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