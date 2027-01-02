/**
 * 内存版 Domain 替身。只为单测——不落盘、不做 zod 校验,
 * 但把 KvTable 的语义(快照读、put/delete/deleteMany)和
 * global.get/set 都按真实现的样子做出来。
 */

/** @returns {any} 一个符合 KvTable 形状的内存表 */
export function makeTable() {
  /** @type {Map<string, any>} */
  const map = new Map()
  return {
    get(key) {
      return map.get(key)
    },
    *entries() {
      for (const pair of [...map.entries()]) yield pair
    },
    *keys() {
      for (const k of [...map.keys()]) yield k
    },
    get size() {
      return map.size
    },
    async put(key, value) {
      map.set(key, value)
    },
    async delete(key) {
      return map.delete(key)
    },
    async deleteMany(keys) {
      let n = 0
      for (const k of keys) if (map.delete(k)) n++
      return n
    },
    async update(key, fn) {
      if (!map.has(key)) throw new Error('missing-key')
      const next = fn(map.get(key))
      map.set(key, next)
      return next
    },
    /** 测试用:直接看内容 */
    _dump() {
      return [...map.entries()]
    },
  }
}

/**
 * @param {{ tables?: string[], globalInitial?: any, now?: () => number }} [options]
 * @returns {any} 假 Domain
 */
export function makeDomain(options = {}) {
  const names = options.tables || ['raw', 'organized', 'archive', 'embeddings']
  /** @type {Map<string, any>} */
  const tables = new Map()
  for (const n of names) tables.set(n, makeTable())
  let globalValue = options.globalInitial ?? { lastOrganizedAt: 0, organizationGenerations: [] }
  return {
    name: 'global_memory',
    table(name) {
      const t = tables.get(name)
      if (!t) throw new Error(`table not declared: ${name}`)
      return t
    },
    global: {
      get: () => globalValue,
      async set(v) {
        globalValue = v
      },
    },
    async close() {},
    _tables: tables,
  }
}
