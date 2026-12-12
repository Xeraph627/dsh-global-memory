/**
 * 客户端 ↔ 宿主的 HTTP 接口层。
 *
 * 为什么走 HTTP 而不是 Typert `@Remote`:本插件只有**几个**自己的操作
 * (记住 / 列出 / 改 / 归档),用不着为它们生成一整套 remote 契约和
 * 类型产物。`dsh-meme` 同样的做法已经在本机跑通,照抄那条路最省事。
 *
 * 安全底线:只接受本机回环请求,除非用户在设置里显式放开。
 * 记忆库是用户隐私,不该被局域网里的邻居读写。
 *
 * @module @xeraph627/dsh-global-memory/http
 */

import { condenseForMemory, extractTextFromBlocks, normalizeCategory } from './pure.js'

/**
 * 拒绝非本机请求。
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @param {boolean} allowLan 是否放开局域网
 * @returns {boolean} true = 已拒绝(调用方直接返回)
 */
export function denyNonLoopback(req, res, allowLan) {
  if (allowLan) return false
  const raw = String(req?.socket?.remoteAddress || '')
  const local =
    raw === '' || raw === '::1' || raw === '127.0.0.1' || raw.startsWith('127.') || raw.startsWith('::ffff:127.')
  if (local) return false
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ ok: false, error: 'forbidden' }))
  return true
}

/**
 * 回一个 JSON。
 * @param {import('node:http').ServerResponse} res 响应
 * @param {number} status 状态码
 * @param {unknown} body 正文
 * @returns {void}
 */
export function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * 读请求体并解析 JSON,带大小上限。
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {number} [limit] 字节上限
 * @returns {Promise<any>} 解析结果;超限或非法 JSON 抛错
 */
export async function readJsonBody(req, limit = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('invalid json')
  }
}

/**
 * 从会话表面里按 messageId 找那条助手消息的正文。
 *
 * `assistant-actions` 插槽只把 `messageId` 传给按钮,正文拿不到 ——
 * 所以由宿主读会话表面,按 id 匹配 `assistant/message` 事件。
 *
 * @param {Array<any>} surfaceEvents `sessionQuery.readSurface()` 的 events
 * @param {string} messageId 目标消息 id
 * @returns {string} 正文(空串 = 没找到)
 */
export function textOfMessage(surfaceEvents, messageId) {
  if (!Array.isArray(surfaceEvents) || !messageId) return ''
  for (const event of surfaceEvents) {
    if (!event || event.type !== 'assistant/message') continue
    const message = event.data?.message
    if (!message) continue
    if (String(message.id ?? '') !== String(messageId)) continue
    return extractTextFromBlocks(message.content)
  }
  return ''
}

/**
 * 校验一个分类,不合法就落回 other。客户端可能传任何东西进来。
 * @param {unknown} value 输入
 * @param {Array<{ name: string, label: string }>|string[]} [allowed] 当前分类表
 * @returns {string} 合法分类
 */
export function safeCategory(value, allowed) {
  return normalizeCategory(value, allowed)
}

/**
 * 把「记住」的原始正文裁成适合存的长度。
 * @param {string} raw 原始正文
 * @returns {{ text: string, truncated: boolean }} 结果
 */
export function prepareRememberText(raw) {
  return condenseForMemory(raw, { maxChars: 400 })
}
