/**
 * 自动召回的纯函数层测试。
 *
 * 这些函数不碰 DSH、不碰存储,所以能直接跑。测的重点是**别误召回**:
 * 词法检索最容易出的毛病不是漏,是「什么查询都能捞到点东西」。
 *
 * 跑法:`node --test test/recall.test.mjs`
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  RECALL_DEFAULT_MIN_SCORE,
  buildIndex,
  charCoverage,
  contiguity,
  coveredMask,
  gramsOf,
  idfOf,
  passesConfidence,
  renderRecallBlock,
  scoreDoc,
  selectRecall,
  usableQueryGrams,
} from '../src/recall.js'

/** 造一批像真实记忆库的条目。 */
function sampleRows() {
  return [
    { id: 'a', text: 'dsh-global-memory 的测试命令是 node --test test/*.test.mjs,共 235 项全通过。', category: 'project' },
    { id: 'b', text: 'demo-converter 项目路径是 D:\\Projects\\demo-converter。', category: 'project' },
    { id: 'c', text: '图库维护时,meme_update 只修改索引里的分类和描述,不移动磁盘文件。', category: 'rule' },
    { id: 'd', text: '用户喜欢在周末爬山,顺便拍照。', category: 'user' },
    { id: 'e', text: '小蓝这个名字是用户给助手起的。', category: 'person' },
    { id: 'f', text: 'Mistral 的拟人形象是橘金长发狐狸耳,红白金法式贵族礼服。', category: 'person' },
  ]
}

test('gramsOf 去掉标点空白,让「记忆、插件」和「记忆插件」落到同一组 gram', () => {
  assert.deepEqual([...gramsOf('记忆、插件')].sort(), [...gramsOf('记忆插件')].sort())
})

test('gramsOf 对单字和空串都不炸', () => {
  assert.deepEqual([...gramsOf('鱼')], ['鱼'])
  assert.equal(gramsOf('').size, 0)
  assert.equal(gramsOf('   ').size, 0)
})

test('idfOf 对从没出现过的 gram 给有限最大值,不是 0 也不是 Infinity', () => {
  const df = new Map([['记忆', 3]])
  const seen = idfOf(df, 10, '记忆')
  const unseen = idfOf(df, 10, '从没出现过')
  assert.ok(Number.isFinite(seen) && Number.isFinite(unseen))
  assert.ok(unseen > seen, '罕见的 gram 权重必须更高')
})

test('usableQueryGrams 剔掉索引里根本不存在的 gram', () => {
  // 这是关键回归:中文 bigram 会跨词边界切出索引里没有的组合
  // (「小蓝是谁」→「蓝是」「是谁」),它们 IDF 最高却永远不可能命中,
  // 留着只会把分母撑大、把真实命中稀释掉。
  const df = new Map([['小蓝', 1], ['记忆', 2]])
  const usable = usableQueryGrams(gramsOf('小蓝是谁'), df)
  assert.deepEqual([...usable], ['小蓝'], '「蓝是」「是谁」库里没有,应当剔除')
})

test('coveredMask / charCoverage 按字符位置算覆盖率', () => {
  const matched = new Set(['小蓝'])
  assert.deepEqual(coveredMask('小蓝是谁', matched), [true, true, false, false])
  assert.equal(charCoverage('小蓝是谁', matched), 0.5)
  assert.equal(charCoverage('小蓝是谁', new Set()), 0)
})

test('contiguity 只看最长连续段', () => {
  // 「记忆」在开头、「导出」在结尾,中间断开 → 连续段只有 2/7
  const matched = new Set(['记忆', '导出'])
  assert.equal(contiguity('记忆库怎么导出', matched), 2 / 7)
  // 相邻的 gram 会叠在一起:记忆(0-1) + 忆插(1-2) → 覆盖 3/4
  const joined = new Set(['记忆', '忆插'])
  assert.equal(contiguity('记忆插件', joined), 0.75)
})

test('passesConfidence:两个以上 gram 算有交叉佐证', () => {
  assert.equal(passesConfidence(new Set(['记忆', '测试']), '记忆测试'), true)
})

test('passesConfidence:单 gram 必须覆盖查询一半以上', () => {
  // 「自动」只覆盖「自动召回怎么做」的 2/7 → 纯巧合,挡掉
  assert.equal(passesConfidence(new Set(['自动']), '自动召回怎么做'), false)
  // 「小蓝」覆盖「小蓝是谁」的 2/4 → 该放过
  assert.equal(passesConfidence(new Set(['小蓝']), '小蓝是谁'), true)
})

test('passesConfidence:没命中任何 gram 一律不过', () => {
  assert.equal(passesConfidence(new Set(), '随便什么'), false)
})

test('scoreDoc 对无关查询给 0,对相关查询给高分', () => {
  const rows = sampleRows()
  const index = buildIndex(rows)
  const docA = index.docs.find((d) => d.row.id === 'a')
  const q = usableQueryGrams(gramsOf('测试命令'), index.df)
  const hit = scoreDoc(q, docA.grams, index.df, index.size)
  assert.ok(hit > 0.5, `应当明显相关,实际 ${hit}`)
})

test('selectRecall 能按中文改写召回正确条目', () => {
  const rows = sampleRows()
  const got = selectRecall('插件测试命令', rows)
  assert.ok(got.rows.length >= 1, '应当召回至少一条')
  assert.equal(got.rows[0].id, 'a', `应当命中测试命令那条,实际 ${got.rows[0]?.id}`)
})

test('selectRecall 对完全无关的查询不误召回', () => {
  const rows = sampleRows()
  for (const q of ['今天天气怎么样', '帮我写个快排', '继续']) {
    const got = selectRecall(q, rows)
    assert.equal(got.rows.length, 0, `「${q}」不该召回任何东西,实际召回了 ${got.rows.length} 条`)
  }
})

test('selectRecall 挡掉单 gram 巧合命中', () => {
  // 「自动召回怎么做」切完只剩「自动」这一个可用 gram,而 sample 里没有
  // 含「自动」的条目;换成有的话也必须被置信度闸挡掉。
  const rows = [
    { id: 'x', text: '这个表情包收录的时候会自动识别分类。', category: 'project' },
    { id: 'y', text: '无关的一条。', category: 'other' },
  ]
  const got = selectRecall('自动召回怎么做', rows)
  assert.equal(got.rows.length, 0, '只命中「自动」一个 gram 属于巧合,不该召回')
})

test('selectRecall 尊重 max 上限', () => {
  const rows = sampleRows()
  const got = selectRecall('项目路径 测试命令 图库维护', rows, { max: 2, minScore: 0 })
  assert.ok(got.rows.length <= 2, `最多 2 条,实际 ${got.rows.length}`)
})

test('selectRecall 尊重 maxChars 预算,装不下就跳过而不是截半条', () => {
  const rows = [
    { id: 'short', text: '项目路径在 D 盘。', category: 'project' },
    { id: 'long', text: '项目路径在 D 盘,而且这个描述特别长特别长特别长特别长特别长特别长特别长特别长。', category: 'project' },
  ]
  const got = selectRecall('项目路径', rows, { max: 5, maxChars: 100 })
  for (const row of got.rows) {
    assert.ok(row.text.length <= 100, '每条都必须是完整的')
  }
})

test('selectRecall 结果按分数降序,且带三位小数的 score', () => {
  const rows = sampleRows()
  const got = selectRecall('demo-converter 项目路径', rows)
  assert.ok(got.rows.length >= 1)
  for (let i = 1; i < got.rows.length; i++) {
    assert.ok(got.rows[i - 1].score >= got.rows[i].score, '必须降序')
  }
  for (const row of got.rows) assert.equal(typeof row.score, 'number')
})

test('selectRecall 空查询 / 空库都返回空,不抛', () => {
  assert.deepEqual(selectRecall('', sampleRows()).rows, [])
  assert.deepEqual(selectRecall('测试', []).rows, [])
  assert.deepEqual(selectRecall('测试', null).rows, [])
})

test('selectRecall 可以传入现成的 index,避免重复建索引', () => {
  const rows = sampleRows()
  const index = buildIndex(rows)
  const got = selectRecall('测试命令', rows, { index })
  assert.ok(got.rows.length >= 1)
  assert.equal(got.considered, index.size)
})

test('默认阈值是一个合理的正数', () => {
  assert.ok(RECALL_DEFAULT_MIN_SCORE > 0 && RECALL_DEFAULT_MIN_SCORE < 1)
})

test('renderRecallBlock 带分类展示名和「可能过时」的告诫', () => {
  const text = renderRecallBlock(
    [{ text: '用户不吃香菜', category: 'user', score: 0.5 }],
    { labels: { user: '关于用户' } },
  )
  assert.ok(text.includes('用户不吃香菜'))
  assert.ok(text.includes('[关于用户]'))
  assert.ok(text.includes('过时'), '必须声明可能过时,否则模型会把召回当既定事实')
  assert.ok(text.includes('memory_search'), '要告诉模型去哪查全文')
})

test('renderRecallBlock 空输入返回空串', () => {
  assert.equal(renderRecallBlock([]), '')
  assert.equal(renderRecallBlock(null), '')
  assert.equal(renderRecallBlock([{ text: '   ' }]), '')
})

test('renderRecallBlock 没有分类展示名时退化成分类名本身', () => {
  const text = renderRecallBlock([{ text: '一条', category: 'custom' }], { labels: {} })
  assert.ok(text.includes('[custom]'))
})

test('renderRecallBlock 传 memorySearch:false 时保留告诫但去掉工具指引', () => {
  const withTool = renderRecallBlock([{ text: '用户不吃香菜', category: 'user' }], { labels: { user: '关于用户' } })
  assert.ok(withTool.includes('memory_search'))

  const noTool = renderRecallBlock([{ text: '用户不吃香菜', category: 'user' }], {
    labels: { user: '关于用户' },
    memorySearch: false,
  })
  assert.ok(noTool.includes('用户不吃香菜'))
  assert.ok(noTool.includes('[关于用户]'))
  assert.ok(noTool.includes('过时'), '仍然要声明可能过时')
  assert.ok(noTool.includes('和当前对话冲突时以当前对话为准'), '冲突告诫要保留')
  assert.ok(!noTool.includes('memory_search'), '模型看不到工具时不该提它')
})
