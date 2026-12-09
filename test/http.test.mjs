import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareRememberText, safeCategory, textOfMessage } from '../src/http.js'

/** 造一条会话表面事件 */
function assistantEvent(id, texts) {
  return {
    type: 'assistant/message',
    seq: 1,
    time: 1,
    data: {
      turn: 1,
      step: 1,
      message: {
        id,
        role: 'assistant',
        content: texts.map((text) => ({ type: 'text', text })),
      },
      stream: [],
    },
  }
}

test('textOfMessage 按 messageId 精确取正文', () => {
  const events = [assistantEvent('m1', ['第一条']), assistantEvent('m2', ['第二条', '续'])]
  assert.equal(textOfMessage(events, 'm1'), '第一条')
  assert.equal(textOfMessage(events, 'm2'), '第二条\n\n续')
  // 找不到就给空串,让上层报 404 而不是记错东西
  assert.equal(textOfMessage(events, 'nope'), '')
})

test('textOfMessage 忽略非 assistant 事件', () => {
  const events = [
    { type: 'user/message', seq: 1, time: 1, data: { id: 'm1', role: 'user', content: [{ type: 'text', text: '用户的话' }] } },
    assistantEvent('m1', ['助手的话']),
  ]
  assert.equal(textOfMessage(events, 'm1'), '助手的话')
})

test('textOfMessage 脏输入不炸', () => {
  assert.equal(textOfMessage(null, 'm1'), '')
  assert.equal(textOfMessage([], ''), '')
  assert.equal(textOfMessage([null, { type: 'assistant/message' }], 'm1'), '')
  assert.equal(textOfMessage([{ type: 'assistant/message', data: {} }], 'm1'), '')
})

test('safeCategory 兜住任意输入', () => {
  assert.equal(safeCategory('rule'), 'rule')
  assert.equal(safeCategory(' RULE '), 'rule')
  assert.equal(safeCategory('hack'), 'other')
  assert.equal(safeCategory(123), 'other')
  assert.equal(safeCategory(null), 'other')
})

test('prepareRememberText 裁掉代码块', () => {
  const out = prepareRememberText('结论:这样改。\n\n```js\nx()\n```')
  assert.ok(out.text.includes('结论'), out.text)
  assert.ok(!out.text.includes('x()'))
})
