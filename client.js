/**
 * DSH 长期记忆插件 —— Web 客户端 bundle。
 *
 * 四件东西:
 *   1. 每条回复下方多一个「记住」按钮(conversation.chat.assistant-actions 插槽)
 *   2. 设置里多一页「全局记忆」(settings.section 插槽)
 *   3. 侧边栏入口 + 主面板页(sidebar.panellist / main 插槽)
 *   4. 插件页「设置」标签页里的配置与导入导出(plugins.bundle.config 插槽)
 *
 * 三个必须照抄的宿主约束(踩过,别再试):
 *   - 整个文件包一层 IIFE。宿主把多个插件的源码拼进同一个 <script>,
 *     顶层 const 会进全局词法作用域,重名直接 SyntaxError。
 *   - 注册 id 只能写在 `load({ id, factory })` 的实参位置上。藏进 IIFE 返回值里
 *     静态扫描读不到,插件更新时会被拒绝(issue #69)。所以 IIFE 只负责算
 *     APP_BASE 并把 factory 交出去,id 留在外面的字面量里。
 *   - 注册 id 必须等于 load 的 entry id,否则 ModuleLoader 报
 *     “loaded without registering <name>”。
 */
window.__ModuleLoader__.load({ id: '@xeraph627/dsh-global-memory', factory: (() => {
  /**
   * 子路径部署前缀(issue #64):DSH 挂在反代子路径(如 fnOS 的 app/<id>/)下时,
   * 插件自己的 HTTP 路由也必须带同一前缀;否则请求落到反代的 SPA 兜底上,
   * 拿回 index.html,前端 r.json() 直接炸在 "Unexpected token '<'"。
   *
   * 前缀从加载本 bundle 的 <script src> 反推:模块地址形如
   * `<前缀>/plugins/@xeraph627/dsh-global-memory/client.js?rev=...`(带 scope 的
   * 包名在 URL 里占两段),根路径部署时前缀是空串。
   * 只在脚本执行时算一次 —— 工厂函数是延迟执行的,那时 script 元素已经被 loader 摘掉了。
   */
  const detectAppBase = (doc, href) => {
    const strip = (p) => String(p || '').replace(/\/+$/, '')
    const fromPath = (p) => {
      const m = /^(.*?)\/plugins\//.exec(String(p || ''))
      return m ? strip(m[1]) : null
    }
    if (!doc) return ''
    try {
      const src = doc.currentScript && doc.currentScript.src
      if (src) {
        const base = fromPath(new URL(src, doc.baseURI || href).pathname)
        if (base !== null) return base
      }
    } catch (e) { /* 非浏览器 / 非脚本方式加载 */ }
    try {
      for (const el of doc.querySelectorAll('script[src]')) {
        const base = fromPath(new URL(el.src, doc.baseURI || href).pathname)
        if (base !== null) return base
      }
    } catch (e) { /* 极简 DOM 没有完整查询能力 */ }
    try {
      const path = new URL(doc.baseURI).pathname
      if (path.endsWith('/')) return strip(path)
    } catch (e) { /* document.baseURI */ }
    return ''
  }
  const APP_BASE = detectAppBase(
    typeof document === 'undefined' ? null : document,
    typeof location === 'undefined' ? '' : location.href,
  )

  /** 站内根绝对路径补应用前缀;外部 URL、协议相对、blob:/data: 原样返回。 */
  const absAppPath = (u) => {
    const s = String(u == null ? '' : u)
    if (!s || s[0] !== '/' || s[1] === '/') return s
    if (!APP_BASE || s === APP_BASE || s.indexOf(APP_BASE + '/') === 0) return s
    return APP_BASE + s
  }

  return (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const NS = 'global-memory'
    /** 包名。插件页的配置槽按包名认领,和 load 的 id、宿主行模块名一致。 */
    const PACKAGE_NAME = '@xeraph627/dsh-global-memory'

    /** 接口前缀,必须和宿主 index.js 里的 API_BASE 一致。 */
    const API_BASE = '/dsh-global-memory-api'

    /**
     * 内置分类表,跟宿主 src/pure.js 的 CATEGORIES 一致。
     *
     * **这是首屏兜底,不是权威值。** 分类可以在设置页改,真正的表从
     * `/settings/read` 的 `categories` 拿。在拿到之前先用这份,免得
     * 界面空一拍。
     */
    const FALLBACK_CATEGORIES = ['user', 'project', 'rule', 'fact', 'meme', 'other']

    /** 兜底分类名。任何认不出的分类都落到这里。 */
    const FALLBACK_CATEGORY = 'other'

    /**
     * 把宿主给的分类表规整成 `[{ name, label }]`。
     *
     * 客户端也要做一遍,因为界面不能假设宿主永远给对的形状 —— 配置里
     * 写错一个字段,不该让整页分组崩掉。
     *
     * @param {unknown} input 宿主给的分类表
     * @returns {Array<{ name: string, label: string }>} 分类表
     */
    const normalizeCategories = (input) => {
      const out = []
      const seen = new Set()
      if (Array.isArray(input)) {
        for (const item of input) {
          const name = typeof item === 'string' ? item : item && item.name
          if (typeof name !== 'string') continue
          const key = name.trim().toLowerCase()
          if (key === '' || seen.has(key)) continue
          seen.add(key)
          const label = typeof item === 'object' && item !== null && typeof item.label === 'string' ? item.label.trim() : ''
          out.push({ name: key, label: label || key })
        }
      }
      if (out.length === 0) {
        return FALLBACK_CATEGORIES.map((name) => ({ name, label: name }))
      }
      if (!seen.has(FALLBACK_CATEGORY)) out.push({ name: FALLBACK_CATEGORY, label: FALLBACK_CATEGORY })
      return out
    }

    /**
     * 分类的展示名。
     *
     * 优先用宿主给的 label;但内置分类在客户端有本地化文案(`cat.xxx`),
     * 那个更准 —— 比如英文界面下 label 是中文,而 `cat.user` 是 "About user"。
     * 所以内置分类走文案,自定义分类用 label,最后才退回名字本身。
     *
     * @param {{ name: string, label: string }} category 分类
     * @param {Function} t 文案函数
     * @returns {string} 展示名
     */
    const categoryLabel = (category, t) => {
      const localized = t('cat.' + category.name)
      // t() 查不到时通常原样返回 key,认这个特征
      if (typeof localized === 'string' && localized !== 'cat.' + category.name) return localized
      return category.label || category.name
    }

    /**
     * 当前生效的分类表,模块级共享。
     *
     * 为什么不做成 React state 逐层传:分类表全局只有一份,而用到它的地方
     * 分散在 MemoryCard、MemoryPanel 内部的几个函数和 groupByCategory 里,
     * 逐层往下传会把 props 搞得很难看。它只在 `/settings/read` 之后变一次,
     * 变化时靠下面那个版本号触发重渲染。
     */
    let activeCategories = normalizeCategories(null)

    /** 分类表的版本号。改分类表时自增,让读到它的组件重新渲染。 */
    let categoriesVersion = 0

    /** 订阅分类表变化的监听者(由各个面板注册)。 */
    const categoryListeners = new Set()

    /**
     * 换一份分类表并通知所有面板。
     * @param {unknown} input 宿主给的分类表
     */
    const setActiveCategories = (input) => {
      const next = normalizeCategories(input)
      // 内容没变就别触发重渲染,免得每次打开设置页都闪一下
      const same =
        next.length === activeCategories.length &&
        next.every((c, i) => c.name === activeCategories[i].name && c.label === activeCategories[i].label)
      if (same) return
      activeCategories = next
      categoriesVersion += 1
      for (const fn of categoryListeners) {
        try {
          fn(categoriesVersion)
        } catch {
          // 某个面板的订阅挂了不该影响其他面板
        }
      }
    }

    /**
     * 把分类规整到当前分类表内,并拿到展示名。
     * @param {unknown} value 原始分类
     * @returns {{ name: string, label: string }} 分类
     */
    const resolveCategory = (value) => {
      const key = typeof value === 'string' ? value.trim().toLowerCase() : ''
      const hit = activeCategories.find((c) => c.name === key)
      if (hit) return hit
      const fallback = activeCategories.find((c) => c.name === FALLBACK_CATEGORY)
      return fallback || { name: FALLBACK_CATEGORY, label: FALLBACK_CATEGORY }
    }

    /** 当前分类的名字列表。 */
    const categoryNamesNow = () => activeCategories.map((c) => c.name)

    const CSS = [
      '.gm-action{display:inline-flex;align-items:center;gap:4px;border:none;background:transparent;cursor:pointer;padding:2px 6px;border-radius:6px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);opacity:.75;transition:opacity .15s,background .15s,color .15s}',
      '.gm-action:hover:not(:disabled){opacity:1;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.gm-action:disabled{cursor:default;opacity:.5}',
      '.gm-action[data-state=done]{color:var(--dsw-alias-brand-primary);opacity:1}',
      '.gm-action[data-state=error]{color:var(--dsw-alias-label-error, #d9534f);opacity:1}',

      '.gm-panel{display:flex;flex-direction:column;gap:14px;padding:4px 0;font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.gm-panel .gm-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.gm-panel .gm-tabs{display:flex;gap:4px;align-items:center;border-bottom:1px solid var(--dsw-alias-border-l1);padding-bottom:6px}',
      '.gm-panel .gm-tab{border:none;background:transparent;cursor:pointer;padding:5px 10px;border-radius:6px;font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.gm-panel .gm-tab:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.gm-panel .gm-tab.on{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:600}',
      '.gm-panel .gm-count{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6}',
      '.gm-panel .gm-empty{padding:28px 12px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.8}',
      '.gm-card{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;background:var(--dsw-alias-bg-layer-1)}',
      '.gm-card .gm-meta{display:flex;gap:8px;align-items:center;font-size:11px;color:var(--dsw-alias-label-secondary);flex-wrap:wrap}',
      '.gm-card .gm-text{white-space:pre-wrap;word-break:break-word;line-height:1.65}',
      '.gm-card textarea{width:100%;box-sizing:border-box;min-height:70px;resize:vertical;font:inherit;line-height:1.6;padding:8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.gm-card .gm-input{width:100%;box-sizing:border-box;font:inherit;line-height:1.6;padding:8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.gm-card select{font:inherit;padding:3px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.gm-btn{font:inherit;font-size:12px;padding:4px 10px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.gm-btn:disabled{opacity:.5;cursor:default}',
      '.gm-btn.primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}',
      // 危险操作(删除)用红色描边。不填满底色:删除按钮不该比「保存」更抓眼。
      '.gm-btn.danger{border-color:var(--dsw-alias-label-error, #d9534f);color:var(--dsw-alias-label-error, #d9534f)}',
      '.gm-btn.danger:hover:not(:disabled){background:var(--dsw-alias-label-error, #d9534f);color:#fff;opacity:1}',
      '.gm-badge{font-size:11px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}',
      '.gm-badge.locked{color:var(--dsw-alias-brand-primary)}',
      // 整理草稿的变化标记。左边一道色条 + 一个小标签,一眼能扫出哪几条被动过。
      // 用色条而不是整块底色:正文要读,背景太花反而看不清字。
      '.gm-tag{font-size:11px;padding:1px 6px;border-radius:999px;border:1px solid currentColor;line-height:1.6}',
      '.gm-tag.added{color:var(--dsw-alias-brand-primary)}',
      '.gm-tag.rewritten{color:#c98a00}',
      '.gm-tag.kept{color:var(--dsw-alias-label-secondary)}',
      '.gm-tag.removed{color:var(--dsw-alias-label-error, #d9534f)}',
      '.gm-legend{display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.gm-change-added{border-left:3px solid var(--dsw-alias-brand-primary)}',
      '.gm-change-rewritten{border-left:3px solid #c98a00}',
      '.gm-change-kept{border-left:3px solid transparent;opacity:.72}',
      '.gm-change-removed{border-left:3px solid var(--dsw-alias-label-error, #d9534f);opacity:.85}',
      '.gm-was{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary);word-break:break-word}',
      '.gm-err{margin:6px 0 0;color:var(--dsw-alias-label-error, #d9534f);font-size:12px}',
      '.gm-sep{height:1px;background:var(--dsw-alias-border-l1);margin:2px 0}',
      '.gm-org{display:flex;flex-direction:column;gap:8px}',
      '.gm-orgtitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.gm-hint{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.gm-searchrow{gap:6px;flex-wrap:nowrap}',
      '.gm-search{flex:1 1 auto;min-width:0;font:inherit;font-size:12px;padding:4px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.gm-viewtoggle{display:flex;gap:4px;flex:none}',
      '.gm-group{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden}',
      '.gm-grouphead{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;font:inherit;font-size:12px;padding:7px 10px;border:none;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left}',
      '.gm-grouphead:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.gm-grouphead.on{background:var(--dsw-alias-bg-layer-2);font-weight:600}',
      '.gm-caret{width:12px;flex:none;color:var(--dsw-alias-label-secondary)}',
      '.gm-grouptitle{flex:none}',
      '.gm-groupbody{display:flex;flex-direction:column;gap:8px;padding:8px}',
      // 主面板页:单层滚动。内边距留够,内容居中限宽 —— 记忆正文是长句,
      // 一行拉满整屏反而难读。
      '.gm-page{height:100%;min-height:0;overflow-y:auto;box-sizing:border-box;padding:20px 28px 32px}',
      '.gm-pagehead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;padding-bottom:4px;max-width:1080px;margin:0 auto;width:100%;box-sizing:border-box}',
      '.gm-pagetitle{font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.gm-page .gm-panel{max-width:1080px;margin:0 auto;box-sizing:border-box}',
      // 面板页里空间够,搜索框可以放宽;设置页那种窄容器才需要挤
      '.gm-page .gm-search{flex:1 1 320px}',
      // 选项界面
      '.gm-opt{display:flex;flex-direction:column;gap:10px}',
      // 插件页「设置」标签页里的配置区:复用面板的排版,再按组画成卡片
      '.gm-cfg{display:flex;flex-direction:column;gap:14px}',
      '.gm-cfghead{display:flex;flex-direction:column;gap:4px}',
      '.gm-cfgtitle{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.gm-optgroup{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.gm-optgrouphead{display:flex;flex-direction:column;gap:2px}',
      '.gm-optgrouptitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.gm-optgroupbody{display:flex;flex-direction:column;gap:10px}',
      '.gm-orgblock{display:flex;flex-direction:column;gap:8px}',
      '.gm-orginstruction{width:100%;box-sizing:border-box;min-height:54px;resize:vertical;font:inherit;font-size:12px;line-height:1.6;padding:8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.gm-optitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.gm-optrow{display:flex;gap:8px;align-items:flex-start;font-size:12px;line-height:1.6}',
      '.gm-optrow input[type=checkbox]{margin-top:3px;flex:none}',
      '.gm-optrowTop{flex-direction:column;gap:4px}',
      '.gm-opttext{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.gm-optlabel{display:flex;gap:6px;align-items:center;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.gm-num{width:110px;font:inherit;font-size:12px;padding:3px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.gm-optinput{max-width:320px}',
      '.gm-keyrow{display:flex;gap:6px;align-items:center;flex-wrap:wrap;max-width:100%}',
      '.gm-keyrow .gm-optinput{flex:0 1 320px;min-width:160px}',
      '.gm-choices{display:flex;flex-direction:column;gap:4px}',
      '.gm-choice{display:flex;gap:6px;align-items:center;font-size:12px;cursor:pointer;padding:2px 0}',
      '.gm-choice.on{color:var(--dsw-alias-brand-primary);font-weight:600}',
      '.gm-warn{margin-top:2px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-error, #d9534f)}',
      '.gm-ok{margin-top:2px;font-size:12px;color:var(--dsw-alias-brand-primary)}',
      '.gm-locked{margin-top:4px;display:flex;flex-direction:column;gap:4px;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l1);border-radius:8px}',
      // 「整类不注入」的勾选块:窄屏时自动换行,别把设置页撑爆
      '.gm-catpick{display:flex;flex-wrap:wrap;gap:6px 14px;justify-content:flex-end;max-width:60%}',
      '.gm-catpickItem{display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;white-space:nowrap}',
      '.gm-codepath{font-family:ui-monospace,Consolas,monospace;font-size:11px;padding:2px 6px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);align-self:flex-start}',
      // 开关行:文字在左,拨杆在右,和 DSH 本体的设置页一个排法
      '.gm-optrowSwitch{flex-direction:row;align-items:flex-start;justify-content:space-between;gap:16px}',
      '.gm-optrowSwitch .gm-opttext{flex:1 1 auto}',
      // 拨杆。原生 checkbox 在这个宽度里又小又弱,换成这个更像本体风格
      '.gm-switch{position:relative;width:38px;height:22px;border-radius:999px;flex:none;margin-top:1px;cursor:pointer;outline:none;vertical-align:middle;display:inline-block;background:color-mix(in srgb,var(--dsw-alias-border-l1) 82%,var(--dsw-alias-label-secondary));box-shadow:inset 0 1px 2px rgba(0,0,0,.14);transition:background .2s ease,box-shadow .2s ease}',
      '.gm-switch::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:999px;background:var(--dsw-alias-label-primary-foreground);box-shadow:0 1px 3px rgba(0,0,0,.22);transition:transform .24s cubic-bezier(.34,1.56,.64,1),width .16s ease}',
      '.gm-switch:active::after{width:20px}',
      '.gm-switch.on{background:var(--dsw-alias-brand-primary)}',
      '.gm-switch.on::after{transform:translateX(16px)}',
      '.gm-switch.on:active::after{width:20px;transform:translateX(12px)}',
      '.gm-switch:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}',
      '.gm-switch[aria-disabled="true"]{opacity:.5;cursor:default}',
      // 模型选择器
      '.gm-optblock{display:flex;flex-direction:column;gap:6px}',
      '.gm-select{font:inherit;font-size:12px;padding:4px 8px;border-radius:6px;max-width:320px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      // 分类表编辑器:每行「名字 + 显示名 + 删」
      // 宽度都用 flex 分配,不写死像素 —— 设置弹窗窄的时候(尤其英文
      // 文案更长),写死 120px + 200px 会把 × 按钮挤出容器外。
      '.gm-catlist{display:flex;flex-direction:column;gap:4px}',
      '.gm-catrow{display:flex;gap:6px;align-items:center;min-width:0}',
      '.gm-catname{flex:0 1 96px;min-width:60px;font-family:ui-monospace,Consolas,monospace;font-size:11px}',
      '.gm-catlabel{flex:1 1 auto;min-width:0}',
      '.gm-catrow>.gm-btn{flex:none}',
    ]

    /**
     * 注入一次样式表,带标记避免重复。
     *
     * 热重载(停用再启用插件)时旧 <style> 还在 DOM 里:如果它还是旧内容就
     * 就地更新,否则新加的规则永远进不了页面。内容一样则原样不动。
     */
    const ensureCss = () => {
      if (typeof document === 'undefined') return
      const text = CSS.join('\n')
      const existing = document.querySelector('style[data-plugin-css="dsh-global-memory"]')
      if (existing) {
        if (existing.textContent !== text) existing.textContent = text
        return
      }
      const el = document.createElement('style')
      el.setAttribute('data-plugin-css', 'dsh-global-memory')
      el.textContent = text
      document.head.appendChild(el)
    }

    /** 发一个接口请求。失败抛带 payload 的 Error,方便上层区分「重复」和「真错」。 */
    const api = async (path, body) => {
      const init = body === undefined
        ? { method: 'GET' }
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
      const res = await fetch(absAppPath(API_BASE + path), init)
      let data = null
      try {
        data = await res.json()
      } catch (e) {
        // 反代兜底返回 HTML 时 res.json() 会抛;给出能定位的错
        throw new Error(`接口 ${path} 返回了非 JSON(HTTP ${res.status})`)
      }
      if (!res.ok || (data && data.ok === false)) {
        const msg = (data && (data.message || data.error)) || `HTTP ${res.status}`
        const err = new Error(msg)
        err.payload = data
        throw err
      }
      return data
    }

    /** 内建文案。locale 服务要求中英双语基线一次注册。 */
    const DICT = {
      zh: {
        'action.remember': '记住',
        'action.remembering': '记…',
        'action.remembered': '已记住',
        'action.exists': '已记过',
        'action.failed': '没记住',
        'action.title': '把这条回复收进长期记忆',

        'panel.title': '全局记忆',
        'panel.subtitle': '模型能查、你也能查。只有「正式条目」会进系统提示;待整理区等你确认。',
        'panel.tab.organized': '正式条目',
        'panel.tab.raw': '待整理',
        'panel.tab.archive': '归档',
        'panel.empty.organized': '还没有正式条目。在回复下面点「记住」,或者在下面手动加一条。',
        'panel.empty.raw': '没有待整理的流水。模型主动记下的内容会先堆在这里。',
        'panel.empty.archive': '归档区是空的。',
        'panel.refresh': '刷新',
        'panel.add': '加一条',
        'panel.addPlaceholder': '写一条要长期记住的事,一句完整的话',
        'panel.save': '保存',
        'panel.cancel': '取消',
        'panel.edit': '编辑',
        'panel.lock': '锁定',
        'panel.promote': '移入正式条目',
        'panel.promoteHint': '直接变成正式条目并锁住,以后 AI 整理不会改动它。不需要模型。',
        'panel.errPromote': '移入失败:{msg}',
        'panel.unlock': '解锁',
        'panel.lockHint': '锁住之后 AI 整理不会改动这条',
        'panel.unlockHint': '解锁之后这条归 AI 整理管,下次整理可能改写甚至删掉它',
        'panel.noInject': '不首轮注入',
        'panel.allowInject': '恢复注入',
        'panel.noInjectHint': '标上之后,新会话开头不会把这条放进系统提示,省上下文。memory_search 照样查得到',
        'panel.allowInjectHint': '恢复之后,新会话开头会重新把这条带进系统提示',
        'panel.noInjectBadge': '不注入',
        'panel.delete': '删除',
        'panel.confirmDelete': '彻底删除这条记忆?不可恢复。\n\n{text}',
        'panel.errDelete': '删除失败:{msg}',
        'panel.archive': '归档',
        'panel.loading': '读取中…',
        'panel.errLoad': '读取失败: {msg}',
        'panel.errSave': '保存失败: {msg}',
        'panel.locked': '已锁定',
        'panel.fromAgent': '模型记的',
        'panel.fromUser': '你记的',
        'panel.truncated': '已裁掉代码块后保存',
        'panel.storePath': '存储位置:$DSH_HOME/storages/global_memory/,所有 profile 共用。',
        'panel.cat': '分类',

        'cat.user': '关于用户',
        'cat.project': '项目与环境',
        'cat.rule': '规则',
        'cat.fact': '事实',
        'cat.meme': '梗与名场面',
        'cat.other': '其它',

        'org.title': 'AI 整理',
        'org.desc': '让模型把待整理条目和现有记忆合并成一份清单。生成后先给你过目,你改完再保存 —— 不会直接覆盖。',
        'org.generate': '生成整理草稿',
        'org.generating': '生成中…',
        'org.reviewCount': '待确认 {n} 条',
        'org.diff': '新增 {added} · 改写 {rewritten} · 移除 {removed} · 保留 {kept}',
        'org.tagAdded': '新增',
        'org.tagRewritten': '改写',
        'org.tagRewrittenCategory': '改写 + 换分类',
        'org.tagKept': '不变',
        'org.tagCategoryChanged': '换分类',
        'org.tagRemoved': '将被删除',
        'org.was': '原来是:{text}',
        'org.removedTitle': '模型删掉了 {n} 条',
        'org.removedHint': '这些条目不在上面的草稿里。想留下就点「保留」。',
        'org.keepRemoved': '保留',
        'org.locked': '另有 {n} 条锁定条目已自动保留',
        'org.unseen': '另有 {n} 条没送进模型的条目已自动原样保留',
        'org.truncated': '本次超出输入预算（{budget} 字）：有 {organized} 条正式条目、{raw} 条流水没送进模型。没送进的正式条目已原样保留、不会被删，没送进的流水会留在待整理区；想一次整理更多，可在「选项」里调大整理输入预算。',
        'org.instructionLabel': '整理要求（可选）',
        'org.instructionPlaceholder': '例如：精简记忆；合并相关度高的条目',
        'org.instructionHint': '随这次整理一起发给模型，只影响这一次生成，不会保存。',
        'org.instructionEcho': '本次整理要求：{text}',
        'org.showUnchanged': '显示未改动（{n}）',
        'org.hideUnchanged': '隐藏未改动（{n}）',
        'org.hiddenNote': '已隐藏 {n} 条未改动条目，只显示有变化的。',
        'org.noChangeHidden': '这次整理没有改动任何条目，草稿与现状一致。',
        'org.batchLabel': '分批整理',
        'org.batchAll': '不勾 = 整库一起整理',
        'org.batchPicked': '已选 {n} 类，只整理这些',
        'org.batchHint': '默认只整理勾选的分类——正式条目和流水都按分类筛。没勾的原样保留，不会被删也不会被改。库很大、一次装不下时，分几次把各分类整理干净。',
        'org.batchHintLegacy': '没勾的分类里，正式条目原样保留；但当前选项让全部流水都参与每一批，不按分类筛。想只整理勾选分类的流水，可在「选项」里改。',
        'org.batchScope': '这批只整理 {cats}；其余 {n} 条原样没动。',
        'org.batchScopeRaw': '另有 {n} 条不属于这些分类的流水也原样没动，留在待整理区。',
        'org.batchScopeAllRaw': '当前选项：全部流水都参与每一批，不按分类筛。',
        'org.drop': '删掉这条',
        'org.apply': '确认并保存',
        'org.applying': '保存中…',
        'org.cancel': '放弃草稿',
        'org.done': '已保存 {n} 条,可在上方核对。',
        'org.doneLocked': '其中 {n} 条是你锁定的,已原样保留。',
        'org.again': '再整理一次',
        'org.nothing': '没有待整理的流水条目 —— 模型写入的记忆会先堆在那里。',
        'org.errDraft': '生成草稿失败:{msg}',
        'org.errApply': '保存失败:{msg}',

        'roll.title': '回退',
        'roll.desc': '每次确认整理都会留一代快照,最多 5 代。回退只影响正式条目,流水不动。',
        'roll.none': '还没有可回退的快照。',
        'roll.do': '回退到这一代',
        'roll.confirm': '确定回退?当前正式条目会被这一代覆盖。',
        'roll.done': '已回退,恢复 {n} 条。',
        'roll.err': '回退失败:{msg}',

        'exp.title': '导出记忆',
        'exp.desc': '存成一份 JSON 文件。格式和下面的导入对齐,以后想搬回来直接粘进导入框就行。',
        'exp.scopeOrganized': '只导正式条目',
        'exp.scopeAll': '正式条目 + 待整理',
        'exp.scopeRaw': '只导待整理',
        'exp.includeArchive': '连归档一起',
        'exp.button': '导出',
        'exp.working': '导出中…',
        'exp.done': '已导出 {n} 条。',
        'exp.empty': '这个范围里没有条目,没东西可导。',
        'exp.err': '导出失败:{msg}',
        'imp.title': '导入旧记忆',
        'imp.desc': '从别的记忆插件搬过来。给一个文件路径,或者直接把内容粘进来 —— 会自动识别 JSON 或按行切分。导入的条目先进待整理区,确认无误后再用上面的 AI 整理合并。',
        'imp.pathLabel': '文件路径',
        'imp.pathPlaceholder': '例如 C:\\Users\\你\\.dsh\\old-memory.json',
        'imp.textLabel': '或者直接粘贴',
        'imp.textPlaceholder': '一行一条,或空行分段,或者粘一整个 JSON',
        'imp.preview': '读一下看看',
        'imp.reading': '读取中…',
        'imp.found': '识别到 {n} 条({format}格式)。检查一下,不想要的可以删掉。',
        'imp.foundDropped': '识别到 {n} 条,另有 {m} 条超出上限未导入。',
        'imp.apply': '导入这 {n} 条',
        'imp.applying': '导入中…',
        'imp.cancel': '放弃',
        'imp.done': '已导入 {n} 条到待整理区。',
        'imp.doneRejected': '已导入 {n} 条,{m} 条被跳过(重复或过长)。',
        'imp.doneRestored': '已导入 {n} 条,其中 {r} 条带着原来的标记回到正式区。',
        'imp.doneRestoredRejected': '已导入 {n} 条(其中 {r} 条回到正式区),{m} 条被跳过(重复或过长)。',
        'imp.doneBoth': '已导入 {n} 条:{r} 条回到正式区,{p} 条进待整理区。',
        'imp.doneBothRejected': '已导入 {n} 条({r} 条回到正式区,{p} 条进待整理区),{m} 条被跳过(重复或过长)。',
        'imp.again': '再导一批',
        'imp.errPreview': '读取失败:{msg}',
        'imp.errApply': '导入失败:{msg}',
        'imp.emptyInput': '先给个文件路径,或者粘点内容进来。',
        'imp.nothing': '没能从里面认出记忆条目。试试一行一条,或者检查一下 JSON 结构。',
        'imp.fileNotFound': '找不到这个文件。',
        'imp.fileForbidden': '没有权限读这个文件。',
        'imp.isDirectory': '这是一个目录,请指定具体文件。',
        'imp.fileEmpty': '文件是空的。',
        'imp.fileTooLarge': '文件太大了(超过 8MB)。',
        'imp.readFailed': '读取失败:{msg}',
        'imp.format.json': 'JSON',
        'imp.format.text': '纯文本',

        'view.compact': '紧凑',
        'view.full': '展开',
        'view.compactTitle': '紧凑视图:同分类折叠,点分类展开',
        'view.fullTitle': '展开视图:所有条目平铺',
        'search.placeholder': '搜记忆正文…',
        'search.clear': '清除',
        'search.hits': '命中 {n} 条',
        'search.none': '没有匹配的记忆。',
        'group.count': '{n} 条',
        'group.lockedCount': '{n} 条锁定',
        'panel.empty.filtered': '这一层还没有条目。',

        'opt.title': '选项',
        'opt.desc': '这些开关只影响本插件的行为,改完立即生效(标注了「下个会话」的除外)。',
        'cfg.title': '配置',
        'cfg.desc': '改完立即生效,标注了「下个会话」的除外。查看和管理记忆条目请到左侧栏的「全局记忆」。',
        'cfg.backupTitle': '导入与导出',
        'cfg.backupDesc': '把记忆导出成 JSON 备份,或者从别的记忆插件导入。',
        'opt.group.write': '记录',
        'opt.group.writeDesc': '决定谁可以写入记忆,以及模型一回合最多写几条。',
        'opt.group.inject': '首轮注入',
        'opt.group.injectDesc': '新会话开头把正式记忆带进系统提示,受字数预算限制。',
        'opt.group.recall': '自动召回',
        'opt.group.recallDesc': '每轮开始时按你这句话检索,把相关的正式条目补进上下文。',
        'opt.group.organize': '整理与分类',
        'opt.group.organizeDesc': 'AI 整理用哪个模型、整理后流水去哪,以及记忆分类表。',
        'opt.autoMemory': '让模型自己判断该记什么',
        'opt.autoMemoryHint': '开着时模型可以主动调用记忆工具写入「待整理」。关着时只有你点「记住」才会写入。',
        'opt.hintEnabled': '中途写入时提醒模型',
        'opt.hintEnabledHint': '会话进行中新记忆产生时,下一步之前补一条只报条数的短提示。关掉则完全静默。',
        'opt.autoRecall': '按话题自动补相关记忆',
        'opt.autoRecallHint':
          '每轮对话开始时,按你这轮说的话去记忆库里检索,把相关的正式条目补进上下文。首轮已经注入过的不会重复补。关着时模型得自己想到去查。',
        'opt.recallMaxResults': '自动召回最多补几条',
        'opt.recallMaxResultsHint': '2-3 条强相关的胜过 5 条勉强沾边的。',
        'opt.recallMinScore': '自动召回的相似度阈值',
        'opt.recallMinScoreHint': '0 到 1。低于它的条目不注入。默认 0.25 是按真实记忆库标定的,调低会多召回但可能夹带无关内容。',
        'opt.recallMinPromptChars': '短于多少字不召回',
        'opt.recallMinPromptCharsHint': '「继续」「好」这类消息检索出来没有意义,跳过能省一次检索。',
        'opt.recallIgnoredEntries': '标了「不注入」的条目也允许召回',
        'opt.recallIgnoredEntriesHint':
          '开着时,那些不首轮注入的条目在话题命中时仍会被补进上下文。关掉则它们只能靠 memory_search 主动查。',
        'opt.group.embedding': '语义检索（Embedding）',
        'opt.group.embeddingDesc': '接入第三方 Embedding 服务,用向量判断记忆是否相关。关着时沿用原来的词法检索。',
        'opt.embeddingEnabled': '启用 Embedding 语义检索',
        'opt.embeddingEnabledHint':
          '开启后,自动召回、memory_search 兜底层和写入/晋升去重改用向量相似度;请求出错或超时会自动退回词法检索。注意:开启后记忆库正文(补算向量时可能是整库条目)与本轮提问都会发往下面配置的服务,属于隐私外发。',
        'opt.embeddingNotReady': '已开启但还没配好（缺少服务地址或模型）,当前仍按词法检索。',
        'opt.embeddingBaseUrl': '服务地址（OpenAI 兼容）',
        'opt.embeddingBaseUrlHint': '例如 https://api.openai.com/v1 、https://api.siliconflow.cn/v1 或本地 http://127.0.0.1:11434/v1;会自动拼接 /embeddings。',
        'opt.embeddingModel': 'Embedding 模型',
        'opt.embeddingModelHint': '例如 text-embedding-3-small、BAAI/bge-m3。',
        'opt.embeddingApiKey': 'API Key',
        'opt.embeddingApiKeyHint': '界面不回显。保存后存进 DSH 凭据库,不会写进 cordis.patch.yml;没有保存时读取同名环境变量 {env};本地服务无需鉴权时可以都留空。',
        'opt.embeddingKeyStored': '当前状态:已配置（保存在 DSH 凭据库）',
        'opt.embeddingKeyEnv': '当前状态:已配置（来自环境变量 {env}）',
        'opt.embeddingKeyDotenv': '当前状态:已配置（来自 .env）',
        'opt.embeddingKeyNone': '当前状态:未配置',
        'opt.embeddingKeyPlaceholder': '输入新的 API Key',
        'opt.embeddingKeySave': '保存 Key',
        'opt.embeddingKeyClear': '清除 Key',
        'opt.embeddingKeyFailed': '保存 Key 失败:{msg}',
        'opt.embeddingKeyCleared': '已从凭据库清除 Key',
        'opt.embeddingMinScore': '语义召回的相似度阈值',
        'opt.embeddingMinScoreHint': '0 到 1（余弦相似度）。不同模型的分数分布不同,建议先测试连接再按实际效果微调;默认 0.45。',
        'opt.embeddingDedupeMinScore': '语义去重阈值',
        'opt.embeddingDedupeMinScoreHint': '0 到 1。写入/晋升时与已有条目的余弦相似度达到它才判为重复;太高抓不住改写,太低会误拦,默认 0.92。',
        'opt.embeddingTimeoutMs': '单次请求超时（毫秒）',
        'opt.embeddingTimeoutMsHint':
          '1000 到 60000,默认 10000;自动召回取查询向量时最多等 4 秒。请求失败后冷却 60 秒,期间直接用词法检索。',
        'opt.embeddingBatchSize': '每批条数',
        'opt.embeddingBatchSizeHint':
          '1 到 64,默认 16。整批被服务端拒绝（400/413/422）时会自动对半拆开重试;仍失败或超时就退回词法检索。',
        'opt.embeddingTest': '测试连接',
        'opt.embeddingTesting': '测试中…',
        'opt.embeddingTestOk': '连接成功:{model} · {dim} 维 · {ms}ms',
        'opt.embeddingTestFail': '连接失败:{msg}',
        'opt.embeddingLastError': '最近一次请求出错（{time}）:{msg};期间自动退回词法检索。',
        'opt.embeddingCooling': '当前处于失败冷却期:暂时直接用词法检索,稍后会自动重试。',
        'opt.noInjectCategories': '整类不首轮注入',
        'opt.noInjectCategoriesHint':
          '勾上的分类不会在会话开头进系统提示,省上下文。只影响自动注入,这些条目照样能被检索到。',
        'opt.injectBudgetChars': '注入系统的记忆字数上限',
        'opt.injectBudgetCharsHint': '超出部分按分类整块裁掉。调大会多占上下文。',
        'opt.completePromptInject': '聊天模式这类完整提示词预设里也注入记忆',
        'opt.completePromptInjectHint': '聊天模式、极简模式只保留自己的整段系统提示词,系统提示段塞不进去;开着时改在会话第一步把首轮记忆作为一条上下文消息放进去。关掉后这类预设不注入记忆。',
        'opt.maxWritesPerTurn': '每回合最多写入条数',
        'opt.maxWritesPerTurnHint': '防止模型一次刷太多。',
        'opt.categories': '记忆分类',
        'opt.categoriesHint': '改完已有条目不会自动迁移 —— 不在新表里的分类会显示成「其它」,可以在上面逐条改。留空 = 用内置的六个分类。',
        'opt.categoriesReset': '恢复内置分类',
        'opt.categoriesAdd': '加一个分类',
        'opt.categoriesName': '名字(小写英文)',
        'opt.categoriesLabel': '显示名',
        'opt.categoriesRemove': '删除',
        'opt.categoriesNeedOne': '至少要留一个分类。',
        'opt.categoriesBadName': '分类名只能用小写字母开头,后面接小写字母、数字、- 或 _。',
        'opt.allowNewCategories': '允许 AI 新添分类名',
        'opt.allowNewCategoriesHint': '开着时模型可以用表里没有的分类名,更灵活;但分类可能慢慢碎片化 —— 同一个意思被写成好几个名字。',
        'opt.rawDisposition': '整理后「待整理」条目去哪',
        'opt.rawDispositionHint': 'AI 整理成功后,那些已被整理进正式条目的流水怎么处理。',
        'opt.raw.archive': '收进归档(可找回)',
        'opt.raw.keep': '原样保留',
        'opt.raw.delete': '直接删除(不可恢复)',
        'opt.raw.deleteWarn': '删除不可恢复。归档能找回,除非你确定不要了,否则别选这个。',
        'opt.batchRawScope': '分批整理时流水怎么算',
        'opt.batchRawScopeHint': '默认只整理勾选分类里的流水，和正式条目同一个范围。想回到旧版「每一批都带上全部流水」，选「全部流水」。',
        'opt.batchRaw.selected': '只整理勾选分类的流水（默认）',
        'opt.batchRaw.all': '全部流水都参与每一批（旧行为）',
        'opt.organizeModel': 'AI 整理用哪个模型',
        'opt.organizeModelHint': '留空 = 跟随你当前会话的默认模型。',
        'opt.organizeBudgetChars': 'AI 整理输入预算（字）',
        'opt.organizeBudgetCharsHint': '一次整理送进模型的记忆正文上限。正式条目优先全量带上,剩下的给待整理流水;超出预算、没送进模型的条目会原样保留,不会被删。',
        'opt.organizeProvider': 'Provider',
        'opt.organizeProviderHint': '一般只需填模型名。留空 = 跟随宿主默认。',
        'opt.modelFollow': '跟随当前默认',
        'opt.modelFollowHint': '跟随当前默认模型:{model}',
        'opt.modelUnavailable': '宿主没有提供模型目录,只能手动填写。',
        'opt.modelNoModels': '没有可用的模型目录。',
        'opt.modelManual': '手动填写',
        'opt.lockedTitle': '只能在配置文件里改',
        'opt.lockedDesc': '安全相关项不放在界面里,免得手滑把记忆库对局域网敞开。要改请编辑文件:',
        'opt.nextSession': '下个会话生效',
        'opt.save': '保存',
        'opt.saving': '保存中…',
        'opt.saved': '已保存',
        'opt.reload': '重新读取',
        'opt.errLoad': '读取选项失败:{msg}',
        'opt.errSave': '保存失败:{msg}',
        'opt.unavailable': '宿主没有提供设置服务,这项暂时改不了。',
      },
      en: {
        'action.remember': 'Remember',
        'action.remembering': 'Saving…',
        'action.remembered': 'Remembered',
        'action.exists': 'Already saved',
        'action.failed': 'Failed',
        'action.title': 'Save this reply to long-term memory',

        'panel.title': 'Global Memory',
        'panel.subtitle': 'Searchable by the model and by you. Only organized entries are injected.',
        'panel.tab.organized': 'Organized',
        'panel.tab.raw': 'Pending',
        'panel.tab.archive': 'Archive',
        'panel.empty.organized': 'No organized entries yet. Click Remember under a reply, or add one below.',
        'panel.empty.raw': 'No pending entries. What the model writes lands here first.',
        'panel.empty.archive': 'Archive is empty.',
        'panel.refresh': 'Refresh',
        'panel.add': 'Add',
        'panel.addPlaceholder': 'One complete sentence worth keeping',
        'panel.save': 'Save',
        'panel.cancel': 'Cancel',
        'panel.edit': 'Edit',
        'panel.archive': 'Archive',
        'panel.lock': 'Lock',
        'panel.promote': 'Move to organized',
        'panel.promoteHint': 'Becomes an organized entry and gets locked, so AI organize will not touch it. No model needed.',
        'panel.errPromote': 'Move failed: {msg}',
        'panel.unlock': 'Unlock',
        'panel.lockHint': 'Locked entries are never touched by AI organize',
        'panel.unlockHint': 'Once unlocked, AI organize may rewrite or drop this entry',
        'panel.noInject': 'Skip first-turn',
        'panel.allowInject': 'Include again',
        'panel.noInjectHint':
          'Marks this entry to stay out of the system prompt on new sessions, saving context. memory_search still finds it.',
        'panel.allowInjectHint': 'Puts this entry back into the system prompt on new sessions',
        'panel.noInjectBadge': 'Not injected',
        'panel.delete': 'Delete',
        'panel.confirmDelete': 'Permanently delete this memory? This cannot be undone.\n\n{text}',
        'panel.errDelete': 'Delete failed: {msg}',
        'panel.loading': 'Loading…',
        'panel.errLoad': 'Load failed: {msg}',
        'panel.errSave': 'Save failed: {msg}',
        'panel.locked': 'Locked',
        'panel.fromAgent': 'by model',
        'panel.fromUser': 'by you',
        'panel.truncated': 'Code blocks were stripped',
        'panel.storePath': 'Stored at $DSH_HOME/storages/global_memory/, shared across profiles.',
        'panel.cat': 'Category',

        'cat.user': 'About user',
        'cat.project': 'Project',
        'cat.rule': 'Rules',
        'cat.fact': 'Facts',
        'cat.meme': 'Memes',
        'cat.other': 'Other',

        'org.title': 'AI organize',
        'org.desc': 'Let the model merge pending entries with what is already organized. You review and edit the draft before anything is saved — nothing is overwritten directly.',
        'org.generate': 'Generate draft',
        'org.generating': 'Generating…',
        'org.reviewCount': '{n} to review',
        'org.diff': '+{added} · ~{rewritten} · −{removed} · {kept} kept',
        'org.tagAdded': 'New',
        'org.tagRewritten': 'Rewritten',
        'org.tagRewrittenCategory': 'Rewritten + recategorized',
        'org.tagKept': 'Unchanged',
        'org.tagCategoryChanged': 'Recategorized',
        'org.tagRemoved': 'Will be removed',
        'org.was': 'was: {text}',
        'org.removedTitle': 'The model removed {n} entries',
        'org.removedHint': 'These are not in the draft above. Keep them if you want them.',
        'org.keepRemoved': 'Keep',
        'org.locked': '{n} locked entries kept automatically',
        'org.unseen': '{n} entries not sent to the model were kept as-is',
        'org.truncated': 'Over the input budget ({budget} chars): {organized} organized entries and {raw} pending entries were not sent to the model. Those entries were kept untouched — none were deleted; skipped pending entries stay in the pending tab. Raise the organize input budget in Options to fit more in one run.',
        'org.instructionLabel': 'Instructions (optional)',
        'org.instructionPlaceholder': 'e.g. condense memories; merge closely related entries',
        'org.instructionHint': 'Sent to the model with this organize run only; not saved.',
        'org.instructionEcho': 'Instructions used: {text}',
        'org.showUnchanged': 'Show unchanged ({n})',
        'org.hideUnchanged': 'Hide unchanged ({n})',
        'org.hiddenNote': '{n} unchanged entries are hidden; only changed ones are shown.',
        'org.noChangeHidden': 'This organize run changed nothing — the draft matches what you have.',
        'org.batchLabel': 'Organize in batches',
        'org.batchAll': 'Nothing selected = whole library',
        'org.batchPicked': '{n} categories selected — only these are organized',
        'org.batchHint': 'By default only the checked categories are organized — both organized entries and pending entries are filtered by category. Unchecked ones stay exactly as they are: nothing is deleted or rewritten. Use this when the library is too big for one run.',
        'org.batchHintLegacy': 'Organized entries in unchecked categories stay untouched, but your current option sends every pending entry into each batch regardless of category. Change it in Options to filter pending entries by the checked categories.',
        'org.batchScope': 'This batch only covers {cats}; the other {n} entries were left untouched.',
        'org.batchScopeRaw': '{n} pending entries outside these categories were also left untouched and stay pending.',
        'org.batchScopeAllRaw': 'Current option: every pending entry joins each batch, regardless of category.',
        'org.drop': 'Remove',
        'org.apply': 'Save draft',
        'org.applying': 'Saving…',
        'org.cancel': 'Discard',
        'org.done': 'Saved {n} entries — review them above.',
        'org.doneLocked': ' {n} of them were yours and kept as-is.',
        'org.again': 'Organize again',
        'org.nothing': 'Nothing pending — memories the model writes land there first.',
        'org.errDraft': 'Draft failed: {msg}',
        'org.errApply': 'Save failed: {msg}',

        'roll.title': 'Roll back',
        'roll.desc': 'Each confirmed organize keeps a snapshot, up to 5. Rolling back only affects organized entries; pending stays as is.',
        'roll.none': 'No snapshots to roll back to yet.',
        'roll.do': 'Roll back to this',
        'roll.confirm': 'Roll back? Current organized entries will be replaced by this snapshot.',
        'roll.done': 'Rolled back — {n} entries restored.',
        'roll.err': 'Rollback failed: {msg}',

        'exp.title': 'Export memories',
        'exp.desc': 'Save to a JSON file. The format matches the importer below, so you can paste it back later.',
        'exp.scopeOrganized': 'Organized only',
        'exp.scopeAll': 'Organized + pending',
        'exp.scopeRaw': 'Pending only',
        'exp.includeArchive': 'Include archive',
        'exp.button': 'Export',
        'exp.working': 'Exporting…',
        'exp.done': 'Exported {n} entries.',
        'exp.empty': 'Nothing to export in this scope.',
        'exp.err': 'Export failed: {msg}',
        'imp.title': 'Import old memory',
        'imp.desc': 'Bring memories over from another plugin. Give a file path, or paste the content — JSON is detected automatically, plain text is split by line. Imported entries go to pending first; use AI organize above to merge them once they look right.',
        'imp.pathLabel': 'File path',
        'imp.pathPlaceholder': 'e.g. C:\\Users\\you\\.dsh\\old-memory.json',
        'imp.textLabel': 'Or paste directly',
        'imp.textPlaceholder': 'One per line, blocks separated by blank lines, or a whole JSON blob',
        'imp.preview': 'Read it',
        'imp.reading': 'Reading…',
        'imp.found': 'Found {n} entries ({format}). Check them; remove anything you do not want.',
        'imp.foundDropped': 'Found {n} entries; {m} more exceeded the limit and were skipped.',
        'imp.apply': 'Import these {n}',
        'imp.applying': 'Importing…',
        'imp.cancel': 'Discard',
        'imp.done': 'Imported {n} entries into pending.',
        'imp.doneRejected': 'Imported {n}; {m} skipped (duplicate or too long).',
        'imp.doneRestored': 'Imported {n} entries; {r} restored to organized with their marks.',
        'imp.doneRestoredRejected': 'Imported {n} ({r} restored to organized); {m} skipped (duplicate or too long).',
        'imp.doneBoth': 'Imported {n}: {r} restored to organized, {p} went to pending.',
        'imp.doneBothRejected': 'Imported {n} ({r} restored to organized, {p} went to pending); {m} skipped (duplicate or too long).',
        'imp.again': 'Import another batch',
        'imp.errPreview': 'Read failed: {msg}',
        'imp.errApply': 'Import failed: {msg}',
        'imp.emptyInput': 'Give a file path or paste something first.',
        'imp.nothing': 'Could not find memory entries in there. Try one per line, or check the JSON shape.',
        'imp.fileNotFound': 'File not found.',
        'imp.fileForbidden': 'No permission to read that file.',
        'imp.isDirectory': 'That is a directory — point at a file.',
        'imp.fileEmpty': 'The file is empty.',
        'imp.fileTooLarge': 'File is too large (over 8MB).',
        'imp.readFailed': 'Read failed: {msg}',
        'imp.format.json': 'JSON',
        'imp.format.text': 'plain text',

        'view.compact': 'Compact',
        'view.full': 'Full',
        'view.compactTitle': 'Compact view: grouped by category, click a group to expand',
        'view.fullTitle': 'Full view: every entry listed',
        'search.placeholder': 'Search memory text…',
        'search.clear': 'Clear',
        'search.hits': '{n} matches',
        'search.none': 'No matching memories.',
        'group.count': '{n}',
        'group.lockedCount': '{n} locked',
        'panel.empty.filtered': 'No entries in this layer yet.',

        'opt.title': 'Options',
        'opt.desc': 'These only affect this plugin. Changes apply immediately unless marked "next session".',
        'cfg.title': 'Configuration',
        'cfg.desc': 'Changes apply immediately unless marked "next session". To browse and manage entries, open Global Memory from the sidebar.',
        'cfg.backupTitle': 'Import & export',
        'cfg.backupDesc': 'Export memories as a JSON backup, or import them from another memory plugin.',
        'opt.group.write': 'Recording',
        'opt.group.writeDesc': 'Who may write memories, and how many the model can write in one turn.',
        'opt.group.inject': 'First-turn injection',
        'opt.group.injectDesc': 'Brings organized memories into the system prompt at the start of a session, within the character budget.',
        'opt.group.recall': 'Auto recall',
        'opt.group.recallDesc': 'Searches the library with what you just said each turn and adds related organized entries to the context.',
        'opt.group.organize': 'Organizing & categories',
        'opt.group.organizeDesc': 'Which model runs AI organize, where pending entries go afterwards, and the category table.',
        'opt.autoMemory': 'Let the model decide what to remember',
        'opt.autoMemoryHint': 'When on, the model may call the memory tools on its own. When off, only your "Remember" click writes anything.',
        'opt.hintEnabled': 'Nudge the model after mid-session writes',
        'opt.hintEnabledHint': 'Adds a short count-only hint before the next step. Off means completely silent.',
        'opt.autoRecall': 'Pull in related memories by topic',
        'opt.autoRecallHint':
          'Before each turn, searches the memory library with what you just said and injects the matching entries. Entries already in the first-turn injection are skipped. Off means the model has to think of searching on its own.',
        'opt.recallMaxResults': 'Max entries per recall',
        'opt.recallMaxResultsHint': 'Two or three strong matches beat five weak ones.',
        'opt.recallMinScore': 'Recall similarity threshold',
        'opt.recallMinScoreHint':
          '0 to 1. Entries below it are not injected. The default 0.25 is calibrated against a real library; lower means more recall but more noise.',
        'opt.recallMinPromptChars': 'Skip recall under this length',
        'opt.recallMinPromptCharsHint': 'Short messages like "ok" or "go on" produce meaningless searches.',
        'opt.recallIgnoredEntries': 'Let "not injected" entries be recalled',
        'opt.recallIgnoredEntriesHint':
          'When on, entries marked to skip first-turn injection can still be pulled in when the topic matches. When off, only memory_search can reach them.',
        'opt.group.embedding': 'Semantic retrieval (embedding)',
        'opt.group.embeddingDesc': 'Connect a third-party embedding service to judge relevance by vector similarity. When off, the existing lexical retrieval stays in use.',
        'opt.embeddingEnabled': 'Enable embedding-based retrieval',
        'opt.embeddingEnabledHint':
          'When on, auto recall, the memory_search fallback layer, and write/promote dedupe use vector similarity; failures or timeouts fall back to lexical retrieval automatically. Note: with this on, memory text (possibly the whole library when computing vectors) and this turn\'s prompt are sent to the service configured below — that is an outbound privacy cost.',
        'opt.embeddingNotReady': 'Enabled but incomplete (missing endpoint or model); lexical retrieval is still in use.',
        'opt.embeddingBaseUrl': 'Service endpoint (OpenAI-compatible)',
        'opt.embeddingBaseUrlHint': 'e.g. https://api.openai.com/v1, https://api.siliconflow.cn/v1, or local http://127.0.0.1:11434/v1. /embeddings is appended automatically.',
        'opt.embeddingModel': 'Embedding model',
        'opt.embeddingModelHint': 'e.g. text-embedding-3-small or BAAI/bge-m3.',
        'opt.embeddingApiKey': 'API key',
        'opt.embeddingApiKeyHint': 'Never shown back in the UI. Saved keys go into the DSH credential store, never into cordis.patch.yml; when none is saved the environment variable {env} is used. Local services without auth can leave it empty.',
        'opt.embeddingKeyStored': 'Status: configured (stored in the DSH credential store)',
        'opt.embeddingKeyEnv': 'Status: configured (from env {env})',
        'opt.embeddingKeyDotenv': 'Status: configured (from .env)',
        'opt.embeddingKeyNone': 'Status: not configured',
        'opt.embeddingKeyPlaceholder': 'Enter a new API key',
        'opt.embeddingKeySave': 'Save key',
        'opt.embeddingKeyClear': 'Clear key',
        'opt.embeddingKeyFailed': 'Could not save key: {msg}',
        'opt.embeddingKeyCleared': 'Key removed from the credential store',
        'opt.embeddingMinScore': 'Semantic recall threshold',
        'opt.embeddingMinScoreHint': '0 to 1 (cosine similarity). Distributions differ by model; test the connection first, then tune against real hits. Default 0.45.',
        'opt.embeddingDedupeMinScore': 'Semantic dedupe threshold',
        'opt.embeddingDedupeMinScoreHint': '0 to 1. A write/promote counts as duplicate once cosine similarity reaches it; too high misses paraphrases, too low blocks new memories. Default 0.92.',
        'opt.embeddingTimeoutMs': 'Request timeout (ms)',
        'opt.embeddingTimeoutMsHint':
          '1000 to 60000, default 10000. Auto recall caps the query embedding at 4s. After a failure the service cools down for 60s and lexical retrieval is used.',
        'opt.embeddingBatchSize': 'Entries per batch',
        'opt.embeddingBatchSizeHint':
          '1 to 64, default 16. Batches rejected by the server (400/413/422) are split in half automatically; persistent failures or timeouts fall back to lexical retrieval.',
        'opt.embeddingTest': 'Test connection',
        'opt.embeddingTesting': 'Testing…',
        'opt.embeddingTestOk': 'Connected: {model} · {dim} dims · {ms}ms',
        'opt.embeddingTestFail': 'Connection failed: {msg}',
        'opt.embeddingLastError': 'Last request failed ({time}): {msg}; lexical retrieval is used in the meantime.',
        'opt.embeddingCooling': 'Cooling down after a failure: lexical retrieval is used for now and retried automatically.',
        'opt.noInjectCategories': 'Categories skipped on first turn',
        'opt.noInjectCategoriesHint':
          'Checked categories stay out of the system prompt on new sessions, saving context. Only affects automatic injection; they remain searchable.',
        'opt.injectBudgetChars': 'Memory characters injected into the system prompt',
        'opt.injectBudgetCharsHint': 'Overflow is trimmed by whole category. Larger values cost more context.',
        'opt.completePromptInject': 'Inject memories in complete-prompt presets such as Chat',
        'opt.completePromptInjectHint': 'Chat and Minimal keep their own whole system prompt, so a system section cannot be added; when on, the first-turn memories are delivered as one context message on the first step instead. When off, those presets get no memory injection.',
        'opt.maxWritesPerTurn': 'Max writes per turn',
        'opt.maxWritesPerTurnHint': 'Keeps the model from flooding the store in one turn.',
        'opt.rawDisposition': 'Where organized raw entries go',
        'opt.rawDispositionHint': 'After a successful AI organize, what happens to the raw entries that were folded into organized memory.',
        'opt.raw.archive': 'Move to archive (recoverable)',
        'opt.raw.keep': 'Keep as is',
        'opt.raw.delete': 'Delete (not recoverable)',
        'opt.raw.deleteWarn': 'Deletion is permanent. Archive can be recovered; do not pick this unless you are sure.',
        'opt.batchRawScope': 'Pending entries in a batched organize',
        'opt.batchRawScopeHint': 'By default a batch only takes pending entries whose category is checked, the same scope as organized entries. Pick "all pending" to restore the old behavior where every batch received every pending entry.',
        'opt.batchRaw.selected': 'Only checked categories (default)',
        'opt.batchRaw.all': 'All pending entries in every batch (old behavior)',
        'opt.categories': 'Memory categories',
        'opt.categoriesHint': 'Existing entries are not migrated when you change this: a category missing from the new list shows as "Other", and you can fix each entry above. Empty = the six built-in categories.',
        'opt.categoriesReset': 'Restore built-in categories',
        'opt.categoriesAdd': 'Add a category',
        'opt.categoriesName': 'Name (lowercase)',
        'opt.categoriesLabel': 'Display name',
        'opt.categoriesRemove': 'Remove',
        'opt.categoriesNeedOne': 'Keep at least one category.',
        'opt.categoriesBadName': 'A category name starts with a lowercase letter, then lowercase letters, digits, - or _.',
        'opt.allowNewCategories': 'Let the model add new category names',
        'opt.allowNewCategoriesHint': 'When on, the model may use names outside the list. More flexible, but categories can fragment over time: one meaning written several ways.',
        'opt.modelFollow': 'Follow current default',
        'opt.modelFollowHint': 'Follows your current default model: {model}',
        'opt.modelUnavailable': 'The host exposes no model catalog, so this must be typed by hand.',
        'opt.modelNoModels': 'No model catalog available.',
        'opt.modelManual': 'Type it by hand',
        'opt.organizeModel': 'Model used for AI organize',
        'opt.organizeModelHint': 'Empty = follow your current session default.',
        'opt.organizeBudgetChars': 'AI organize input budget (chars)',
        'opt.organizeBudgetCharsHint': 'Upper limit on memory text sent to the model in one organize run. Organized entries are included in full first, then pending entries get the rest; anything over budget is kept untouched and never deleted.',
        'opt.organizeProvider': 'Provider',
        'opt.organizeProviderHint': 'Usually only the model name is needed. Empty = host default.',
        'opt.lockedTitle': 'Configurable in the config file only',
        'opt.lockedDesc': 'Security-related settings stay out of this UI so a stray click cannot expose the memory store to the LAN. To change, edit:',
        'opt.nextSession': 'next session',
        'opt.save': 'Save',
        'opt.saving': 'Saving…',
        'opt.saved': 'Saved',
        'opt.reload': 'Reload',
        'opt.errLoad': 'Could not read options: {msg}',
        'opt.errSave': 'Save failed: {msg}',
        'opt.unavailable': 'The host exposes no settings service, so this cannot be changed right now.',
      },
    }

    /**
     * 取一次 t。`locale.bind()` 返回的函数是**稳定引用**、且在调用时读当前语言,
     * 并原生支持 `{name}` 插值 —— 所以不需要自己包一层,也不会把语言锁死。
     */
    const makeT = (locale) => locale.bind(NS)

    /**
     * 「记住」按钮。
     *
     * 只上报 messageId 和 sessionId —— 正文由宿主按 id 去会话表面里取。
     * 这样客户端不必理解会话数据结构,也不会因为消息被压缩/替换而记错内容。
     */
    const RememberAction = ({ messageId, sessionId, t, enabled }) => {
      const [state, setState] = React.useState('idle')
      const [title, setTitle] = React.useState(t('action.title'))

      const click = React.useCallback(async () => {
        if (state === 'saving' || state === 'done' || state === 'exists') return
        setState('saving')
        try {
          const out = await api('/remember', { messageId, sessionId })
          setState('done')
          setTitle(out && out.truncated ? t('panel.truncated') : t('action.title'))
        } catch (error) {
          const payload = error && error.payload
          // 已经记过:不是错,别引导用户重试
          if (payload && payload.reason === 'duplicate') {
            setState('exists')
            setTitle((payload && payload.message) || t('action.exists'))
            return
          }
          setState('error')
          setTitle((error && error.message) || t('action.failed'))
        }
      }, [messageId, sessionId, state, t])

      const label =
        state === 'saving'
          ? t('action.remembering')
          : state === 'done'
            ? t('action.remembered')
            : state === 'exists'
              ? t('action.exists')
              : state === 'error'
                ? t('action.failed')
                : t('action.remember')

      return React.createElement(
        'button',
        {
          type: 'button',
          className: 'gm-action',
          'data-state': state,
          disabled:
            enabled === false ||
            !messageId ||
            state === 'saving' ||
            state === 'done' ||
            state === 'exists',
          title,
          onClick: click,
        },
        label,
      )
    }

    /** 一条记忆的卡片:展示 / 就地编辑 / 归档。 */
    const MemoryCard = ({ row, t, onChanged, readOnly }) => {
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(String(row.text ?? ''))
      const [category, setCategory] = React.useState(resolveCategory(row.category).name)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState('')

      // 分类表是异步来的:卡片先挂载时可能还没有自定义分类,`person` 会被
      // 当成表外的归到 other,然后就一直显示错的。表一到就重新对齐一次。
      React.useEffect(() => {
        setCategory(resolveCategory(row.category).name)
      }, [categoriesVersion, row.category])

      /**
       * 锁定 / 解锁。
       *
       * 锁住 = AI 整理不许改动这条(reapplyLocked 会把它补回来)。
       * 解锁之后就归 AI 管了,下次整理可能改写甚至删掉它 —— 这是解锁的
       * 真实代价,界面上得说清楚,不能让人以为只是个收藏标记。
       */
      const toggleLock = async () => {
        setBusy(true)
        setErr('')
        try {
          await api('/update', { id: row.id, locked: row.locked !== true })
          onChanged?.()
        } catch (error) {
          setErr(t('panel.errSave', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      /**
       * 切换「不首轮注入」。
       *
       * 和锁定是两件事,别混:锁定 = AI 整理不许改动内容;这个 = 会话开头
       * 不把这条塞进系统提示。标了之后 memory_search 照样查得到,自动召回
       * 要不要带上它由设置里的开关决定。
       */
      const toggleNoInject = async () => {
        setBusy(true)
        setErr('')
        try {
          await api('/update', { id: row.id, noInject: row.noInject !== true })
          onChanged?.()
        } catch (error) {
          setErr(t('panel.errSave', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      /**
       * 彻底删除。二次确认后才发请求,并且把正文摘要放进确认框 ——
       * 只说「确定删除?」的话,用户根本不知道自己删的是哪条。
       */
      const remove = async () => {
        const preview = String(row.text ?? '').trim().slice(0, 60)
        // 二次确认。正文摘要要放进去 —— 只说「确定删除?」的话,
        // 用户根本不知道自己删的是哪一条。
        if (typeof globalThis.confirm === 'function' && !globalThis.confirm(t('panel.confirmDelete', { text: preview }))) {
          return
        }
        setBusy(true)
        setErr('')
        try {
          await api('/delete', { id: row.id, confirm: true })
          onChanged?.()
        } catch (error) {
          setErr(t('panel.errDelete', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      const save = async () => {
        setBusy(true)
        setErr('')
        try {
          await api('/update', { id: row.id, text: draft, category })
          setEditing(false)
          onChanged?.()
        } catch (error) {
          setErr(t('panel.errSave', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      const archive = async () => {
        setBusy(true)
        setErr('')
        try {
          await api('/archive', { id: row.id })
          onChanged?.()
        } catch (error) {
          setErr(t('panel.errSave', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      /**
       * 把这条待整理流水直接移进正式条目。
       *
       * 不需要模型 —— 模型调不动的时候,这是唯一的手动整理通路。
       * 移进去的条目会带 locked,以后 AI 整理不会改动它。
       */
      const promote = async () => {
        setBusy(true)
        setErr('')
        try {
          await api('/promote', { id: row.id })
          onChanged?.()
        } catch (error) {
          setErr(t('panel.errPromote', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      const when = Number(row.updatedAt || row.createdAt || 0)
      const timeText = when ? new Date(when).toLocaleString() : ''
      const originText = row.origin === 'user' ? t('panel.fromUser') : t('panel.fromAgent')

      return React.createElement(
        'div',
        { className: 'gm-card' },
        React.createElement(
          'div',
          { className: 'gm-meta' },
          React.createElement('span', { className: 'gm-badge' }, categoryLabel(resolveCategory(category), t)),
          timeText ? React.createElement('span', null, timeText) : null,
          React.createElement('span', null, originText),
          row.locked ? React.createElement('span', { className: 'gm-badge locked' }, t('panel.locked')) : null,
          // 「不首轮注入」给个可见标记。没标记的话,用户在列表里看不出
          // 哪些条目没进系统提示,只能逐条点开确认。
          row.noInject ? React.createElement('span', { className: 'gm-badge' }, t('panel.noInjectBadge')) : null,
        ),
        editing
          ? React.createElement(
              React.Fragment,
              null,
              React.createElement('textarea', {
                value: draft,
                onChange: (e) => setDraft(e.target.value),
              }),
              React.createElement(
                'div',
                { className: 'gm-row' },
                React.createElement(
                  'select',
                  { value: category, onChange: (e) => setCategory(e.target.value) },
                  activeCategories.map((c) =>
                    React.createElement('option', { key: c.name, value: c.name }, categoryLabel(c, t)),
                  ),
                ),
                React.createElement(
                  'button',
                  { className: 'gm-btn primary', disabled: busy || draft.trim() === '', onClick: save },
                  t('panel.save'),
                ),
                React.createElement(
                  'button',
                  {
                    className: 'gm-btn',
                    disabled: busy,
                    onClick: () => {
                      setEditing(false)
                      setDraft(String(row.text ?? ''))
                      setCategory(resolveCategory(row.category).name)
                      setErr('')
                    },
                  },
                  t('panel.cancel'),
                ),
              ),
            )
          : React.createElement('div', { className: 'gm-text' }, String(row.text ?? '')),
        !editing && !readOnly
          ? React.createElement(
              'div',
              { className: 'gm-row' },
              React.createElement(
                'button',
                { className: 'gm-btn', disabled: busy, onClick: () => setEditing(true) },
                t('panel.edit'),
              ),
              React.createElement(
                'button',
                { className: 'gm-btn', disabled: busy, onClick: archive },
                t('panel.archive'),
              ),
              // 锁定/解锁。锁住的条目 AI 整理不会改动它,所以这个开关的
              // 意义是「这条我认了,别动」,不是收藏。
              //
              // 待整理区不给这个按钮:那里的条目还不是记忆,只是待加工的素材,
              // 整理本来就只读它、不改写它 —— 锁在这里没有对应的语义,
              // 摆出来只会让人以为锁了就能保住一条流水。想要「保住」就直接
              // 移入正式条目,那才是这一步该做的动作。
              row.__pending === true
                ? null
                : React.createElement(
                    'button',
                    {
                      className: 'gm-btn',
                      disabled: busy,
                      title: row.locked ? t('panel.unlockHint') : t('panel.lockHint'),
                      onClick: toggleLock,
                    },
                    row.locked ? t('panel.unlock') : t('panel.lock'),
                  ),
              // 「不首轮注入」。和锁定分开摆:一个管内容能不能被 AI 改,
              // 一个管会话开头要不要把它塞进系统提示。
              //
              // 待整理区同样不给:raw 本来就**永远不注入**,这个开关在那儿
              // 是恒真的废话,点了也不会改变任何东西。
              row.__pending === true
                ? null
                : React.createElement(
                    'button',
                    {
                      className: row.noInject ? 'gm-btn primary' : 'gm-btn',
                      disabled: busy,
                      title: row.noInject ? t('panel.allowInjectHint') : t('panel.noInjectHint'),
                      onClick: toggleNoInject,
                    },
                    row.noInject ? t('panel.allowInject') : t('panel.noInject'),
                  ),
            )
          : null,
        // 「移入正式条目」只在待整理区出现。它是手动整理的唯一通路 ——
        // 模型调不动的时候,用户也能自己把一条流水提上去。
        // 放成 primary 是因为在这张卡上它是最该被点的动作。
        !editing && row.__pending === true
          ? React.createElement(
              'div',
              { className: 'gm-row' },
              React.createElement(
                'button',
                {
                  className: 'gm-btn primary',
                  disabled: busy,
                  title: t('panel.promoteHint'),
                  onClick: promote,
                },
                t('panel.promote'),
              ),
            )
          : null,
        // 删除按钮只在归档页出现:正常条目该走「归档」(可找回),删除是
        // 归档之后的清理动作。两个入口并存只会让人手滑。
        // 注意这里是 `row.__archived` 而不是 `!readOnly` —— 归档页的卡片
        // 整个是 readOnly 的(不能编辑/再归档),删除是唯一该保留的操作。
        !editing && row.__archived === true
          ? React.createElement(
              'div',
              { className: 'gm-row' },
              React.createElement(
                'button',
                { className: 'gm-btn danger', disabled: busy, onClick: remove },
                t('panel.delete'),
              ),
            )
          : null,
        err ? React.createElement('div', { className: 'gm-err' }, err) : null,
      )
    }

    /**
     * AI 整理区块:生成草稿 → 用户逐条核对/编辑 → 确认保存。
     *
     * 关键约束(需求原话):「模型生成整理结果后,应该先让用户检查,
     * 确认无误后再保存替换,如有误,用户可编辑整理结果后保存替换。」
     * 所以这里**绝不**把模型结果直接落盘,`phase` 只有三态:
     * idle(还没开始) / review(草稿待确认) / done(已保存)。
     */
    const OrganizeBlock = ({ t, onApplied, rawAll = false }) => {
      const [phase, setPhase] = React.useState('idle')
      const [entries, setEntries] = React.useState([])
      const [meta, setMeta] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      // 分批整理:勾选的分类。空 = 不分批(整库)。
      // 记忆库大到一次装不进预算时,这是唯一能真整理完的办法 ——
      // 一次只碰一类,其余原样留在库里。
      const [batchCategories, setBatchCategories] = React.useState([])
      // 可选的整理要求(如「精简记忆」「合并相关度高的条目」),随这次生成发给模型。
      const [instruction, setInstruction] = React.useState('')
      // 草稿预览里是否显示未改动的条目。默认隐藏,只聚焦「改了哪些」。
      const [showUnchanged, setShowUnchanged] = React.useState(false)

      const toggleBatch = (name) => {
        setBatchCategories((prev) => (prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]))
      }

      const generate = async () => {
        if (busy) return
        setBusy(true)
        setErr('')
        try {
          // 勾了分类就只整理这几类;一个都没勾就整库整理(旧行为)。
          // 流水带不带、带哪些由服务端按配置决定:默认只带勾选分类里的
          // 流水,选项设成「全部流水」时才是旧行为(每批都带全部流水)。
          const payload = {}
          if (batchCategories.length > 0) {
            payload.scopeCategories = batchCategories
            payload.includeRaw = true
          }
          if (instruction.trim() !== '') payload.instruction = instruction
          const out = await api('/organize/draft', payload)
          if (out && out.ok) {
            const draft = Array.isArray(out.draft) ? out.draft : []
            // 把逐条变化标记合并进草稿:宿主按草稿顺序给了 entries,
            // 顺序和 draft 一致,按下标贴上去就行。贴上去之后用户删条目、
            // 改条目都不影响别的条目身上的标记 —— 比在渲染时按下标去
            // meta.diff.entries 里查要稳,因为 drop 会让下标错位。
            const marks = out.meta && Array.isArray(out.meta.diff && out.meta.diff.entries) ? out.meta.diff.entries : []
            setEntries(
              draft.map((e, i) => (marks[i] ? { ...e, change: marks[i].change, matchedText: marks[i].matchedText, categoryChanged: marks[i].categoryChanged } : e)),
            )
            setMeta(out.meta || null)
            setShowUnchanged(false)
            setPhase('review')
          } else {
            setErr(t('org.errDraft', { msg: (out && out.message) || '' }))
          }
        } catch (error) {
          // `api()` 在 payload.ok === false 时直接抛,错误码在 payload 里。
          // nothing-to-organize 不是错误,是一句提示:「没什么可整理」。
          const payload = error && error.payload
          if (payload && payload.error === 'nothing-to-organize') {
            setErr(t('org.nothing'))
          } else {
            setErr(t('org.errDraft', { msg: (error && error.message) || '' }))
          }
        } finally {
          setBusy(false)
        }
      }

      const patch = (index, next) => {
        setEntries((prev) => prev.map((e, i) => (i === index ? { ...e, ...next } : e)))
      }

      /**
       * 把一条「被删掉的」条目按原文加回草稿,并标成保留。
       *
       * 标记成 kept 而不是 added:它对现状来说本来就是原样保留,标成新增
       * 会让摘要里的数字变得莫名其妙。同时从「被删」列表里划掉,免得用户
       * 点了之后还看到它挂在下面。
       */
      const keepRemoved = (row) => {
        // revealed:用户刚亲手加回来的条目,即使算「未改动」也要看得见。
        setEntries((prev) => [...prev, { text: row.text, category: row.category, change: 'kept', revealed: true }])
        setMeta((prev) => {
          if (!prev || !prev.diff || !Array.isArray(prev.diff.removedEntries)) return prev
          return {
            ...prev,
            diff: {
              ...prev.diff,
              removedEntries: prev.diff.removedEntries.filter((r) => r.text !== row.text),
              removed: Math.max(0, (prev.diff.removed || 0) - 1),
              kept: (prev.diff.kept || 0) + 1,
            },
          }
        })
      }

      const drop = (index) => {
        setEntries((prev) => prev.filter((_, i) => i !== index))
      }

      const apply = async () => {
        if (busy) return
        setBusy(true)
        setErr('')
        try {
          // 把生成草稿时「哪些条目真的送进了模型」的 key 列表一起带回去:
          // 没送进去的正式条目模型没见过,保存时服务端会按原文补回来,
          // 没送进去的流水也不会被归档/删除。旧 meta 没这两个字段时就不带。
          const payload = { entries }
          if (meta && Array.isArray(meta.includedOrganizedKeys)) payload.includedOrganizedKeys = meta.includedOrganizedKeys
          if (meta && Array.isArray(meta.includedRawKeys)) payload.includedRawKeys = meta.includedRawKeys
          // 分批时把本批分类一起带回去:服务端据此兜住批外条目,
          // 即使上面那两个 key 列表丢了也不会把别的类删光。
          if (meta && Array.isArray(meta.scopeCategories)) payload.scopeCategories = meta.scopeCategories
          const out = await api('/organize/apply', payload)
          if (out && out.ok) {
            setPhase('done')
            setEntries([])
            setMeta({ written: out.written, restoredLocked: out.restoredLocked })
            if (typeof onApplied === 'function') onApplied()
          } else {
            setErr(t('org.errApply', { msg: (out && out.message) || '' }))
          }
        } catch (error) {
          setErr(t('org.errApply', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      const reset = () => {
        setPhase('idle')
        setEntries([])
        setMeta(null)
        setShowUnchanged(false)
        setErr('')
      }

      const children = []

      children.push(
        React.createElement(
          'div',
          { className: 'gm-row', key: 'head' },
          React.createElement('div', { className: 'gm-orgtitle' }, t('org.title')),
          phase === 'idle'
            ? React.createElement(
                'button',
                { className: 'gm-btn primary', disabled: busy, onClick: generate },
                busy ? t('org.generating') : t('org.generate'),
              )
            : null,
          phase === 'review'
            ? React.createElement('span', { className: 'gm-count' }, t('org.reviewCount', { n: entries.length }))
            : null,
        ),
      )

      children.push(React.createElement('div', { className: 'gm-hint', key: 'desc' }, t('org.desc')))

      // 分批选择器:只在还没生成草稿时出现。生成之后再改分类没有意义 ——
      // 草稿已经按当时的选择产出了,改勾选只会让人以为草稿跟着变。
      if (phase === 'idle') {
        children.push(
          React.createElement(
            'div',
            { className: 'gm-optblock', key: 'batch' },
            React.createElement(
              'div',
              { className: 'gm-row' },
              React.createElement('span', { className: 'gm-optlabel' }, t('org.batchLabel')),
              React.createElement(
                'span',
                { className: 'gm-hint' },
                batchCategories.length === 0 ? t('org.batchAll') : t('org.batchPicked', { n: batchCategories.length }),
              ),
            ),
            React.createElement(
              'div',
              { className: 'gm-choices' },
              activeCategories.map((c) =>
                React.createElement(
                  'label',
                  { className: 'gm-choice' + (batchCategories.includes(c.name) ? ' on' : ''), key: c.name },
                  React.createElement('input', {
                    type: 'checkbox',
                    // 标记一下:选项块里也有一组分类复选框(整类不注入),
                    // 不加标记的话测试和调试都分不清点的是哪一组。
                    'data-batch': c.name,
                    checked: batchCategories.includes(c.name),
                    disabled: busy,
                    onChange: () => toggleBatch(c.name),
                  }),
                  React.createElement('span', null, categoryLabel(c, t)),
                ),
              ),
            ),
            batchCategories.length > 0
              ? React.createElement('div', { className: 'gm-hint' }, rawAll ? t('org.batchHintLegacy') : t('org.batchHint'))
              : null,
          ),
        )

        // 整理要求:可选,随这次生成发给模型,不影响配置也不落盘。
        children.push(
          React.createElement(
            'div',
            { className: 'gm-optblock', key: 'instruction' },
            React.createElement(
              'label',
              { className: 'gm-optlabel', htmlFor: 'gm-org-instruction' },
              t('org.instructionLabel'),
            ),
            React.createElement('textarea', {
              id: 'gm-org-instruction',
              name: 'gm-org-instruction',
              className: 'gm-orginstruction',
              value: instruction,
              rows: 2,
              maxLength: 2000,
              placeholder: t('org.instructionPlaceholder'),
              disabled: busy,
              onChange: (e) => setInstruction(e.target.value),
            }),
            React.createElement('div', { className: 'gm-hint' }, t('org.instructionHint')),
          ),
        )
      }

      if (phase === 'review') {
        if (meta) {
          const bits = []
          if (meta.diff) {
            // 数字摘要保留,但把「改写」也算进去 —— 只说新增/移除/保留的话,
            // 模型润色过的那几条在摘要里是隐形的。
            bits.push(
              t('org.diff', {
                added: meta.diff.added,
                rewritten: meta.diff.rewritten || 0,
                removed: meta.diff.removed,
                kept: meta.diff.kept,
              }),
            )
          }
          if (meta.restoredLocked > 0) bits.push(t('org.locked', { n: meta.restoredLocked }))
          if (meta.restoredUnseen > 0) bits.push(t('org.unseen', { n: meta.restoredUnseen }))
          if (bits.length > 0) {
            children.push(React.createElement('div', { className: 'gm-hint', key: 'meta' }, bits.join(' · ')))
          }
          // 分批时明说「这批只管这些分类,其余没碰」—— 不然整理完一看
          // 库里还有一堆旧条目,会以为是整理失败。
          if (Array.isArray(meta.scopeCategories) && meta.scopeCategories.length > 0) {
            children.push(
              React.createElement(
                'div',
                { className: 'gm-hint', key: 'batchScope' },
                t('org.batchScope', {
                  cats: meta.scopeCategories.map((n) => categoryLabel(resolveCategory(n), t)).join('、'),
                  n: meta.outOfScope || 0,
                }),
              ),
            )
            if ((meta.rawOutOfScope || 0) > 0) {
              children.push(
                React.createElement(
                  'div',
                  { className: 'gm-hint', key: 'batchScopeRaw' },
                  t('org.batchScopeRaw', { n: meta.rawOutOfScope }),
                ),
              )
            }
            if (meta.batchRawScope === 'all' && meta.batchRaw !== false) {
              children.push(
                React.createElement('div', { className: 'gm-hint', key: 'batchScopeAllRaw' }, t('org.batchScopeAllRaw')),
              )
            }
          }
          // 预算不够、有东西没送进模型时必须让用户看见。模型只能整理它看到的;
          // 悄悄少给一截,用户就会以为这份草稿是「全量整理」的结果。
          if ((meta.droppedOrganized || 0) > 0 || (meta.droppedRaw || 0) > 0) {
            children.push(
              React.createElement(
                'div',
                { className: 'gm-warn', key: 'truncated' },
                t('org.truncated', {
                  organized: meta.droppedOrganized || 0,
                  raw: meta.droppedRaw || 0,
                  budget: meta.budgetChars || '',
                }),
              ),
            )
          }
          // 回显这次带给模型的整理要求,让人知道草稿是按什么口径产出的。
          if (typeof meta.instruction === 'string' && meta.instruction.trim() !== '') {
            children.push(
              React.createElement('div', { className: 'gm-hint', key: 'instructionEcho' }, t('org.instructionEcho', { text: meta.instruction.trim() })),
            )
          }
        }

        // 默认隐藏「未改动」的条目:整理结果常常只动了少数几条,平铺出来
        // 看不出重点。只算真正一字不差且分类没变的;新增、改写、换分类都留着。
        const isUnchanged = (entry) => (entry.change || 'added') === 'kept' && entry.categoryChanged !== true && entry.revealed !== true
        const unchangedCount = entries.filter(isUnchanged).length
        const visibleIndexes = []
        entries.forEach((entry, index) => {
          if (showUnchanged || !isUnchanged(entry)) visibleIndexes.push(index)
        })
        if (unchangedCount > 0) {
          children.push(
            React.createElement(
              'div',
              { className: 'gm-row', key: 'unchangedToggle' },
              React.createElement(
                'button',
                {
                  className: 'gm-btn',
                  'data-toggle-unchanged': '',
                  onClick: () => setShowUnchanged((prev) => !prev),
                },
                showUnchanged
                  ? t('org.hideUnchanged', { n: unchangedCount })
                  : t('org.showUnchanged', { n: unchangedCount }),
              ),
              !showUnchanged
                ? React.createElement('span', { className: 'gm-hint' }, t('org.hiddenNote', { n: unchangedCount }))
                : null,
            ),
          )
        }
        if (!showUnchanged && visibleIndexes.length === 0 && entries.length > 0) {
          children.push(
            React.createElement('div', { className: 'gm-hint', key: 'noChange' }, t('org.noChangeHidden')),
          )
        }

        // 图例:让人知道这几种底色/标签是什么意思
        children.push(
          React.createElement(
            'div',
            { className: 'gm-legend', key: 'legend' },
            React.createElement('span', { className: 'gm-tag added' }, t('org.tagAdded')),
            React.createElement('span', { className: 'gm-tag rewritten' }, t('org.tagRewritten')),
            React.createElement('span', { className: 'gm-tag kept' }, t('org.tagKept')),
            React.createElement('span', { className: 'gm-tag removed' }, t('org.tagRemoved')),
          ),
        )

        visibleIndexes.forEach((index) => {
          const entry = entries[index]
          const change = entry.change || 'added'
          const tagText =
            change === 'kept'
              ? entry.categoryChanged
                ? t('org.tagCategoryChanged')
                : t('org.tagKept')
              : change === 'rewritten'
                ? entry.categoryChanged
                  ? t('org.tagRewrittenCategory')
                  : t('org.tagRewritten')
                : t('org.tagAdded')

          children.push(
            React.createElement(
              'div',
              { className: 'gm-card gm-change-' + change, key: 'e' + index },
              React.createElement(
                'div',
                { className: 'gm-meta' },
                React.createElement('span', { className: 'gm-tag ' + change }, tagText),
                // 改写过的把原文放出来:不给出「原来是什么」,用户没法判断
                // 这个改写是不是把意思改坏了,只能凭记忆。
                change === 'rewritten' && entry.matchedText
                  ? React.createElement('span', { className: 'gm-was' }, t('org.was', { text: entry.matchedText }))
                  : null,
              ),
              React.createElement('textarea', {
                value: entry.text,
                onChange: (e) => patch(index, { text: e.target.value }),
              }),
              React.createElement(
                'div',
                { className: 'gm-row' },
                React.createElement(
                  'select',
                  {
                    value: entry.category,
                    onChange: (e) => patch(index, { category: e.target.value }),
                  },
                  activeCategories.map((c) =>
                    React.createElement('option', { key: c.name, value: c.name }, categoryLabel(c, t)),
                  ),
                ),
                React.createElement(
                  'button',
                  { className: 'gm-btn', style: { marginLeft: 'auto' }, onClick: () => drop(index) },
                  t('org.drop'),
                ),
              ),
            ),
          )
        })

        // 被删掉的条目单独列出来。它们在草稿里根本不存在,用户光看草稿
        // 是看不见「模型把我这条删了」的 —— 这是最该被注意到的一类变化。
        const removedList = meta && meta.diff && Array.isArray(meta.diff.removedEntries) ? meta.diff.removedEntries : []
        if (removedList.length > 0) {
          children.push(
            React.createElement('div', { className: 'gm-orgtitle', key: 'removedTitle' }, t('org.removedTitle', { n: removedList.length })),
          )
          removedList.forEach((row, i) => {
            children.push(
              React.createElement(
                'div',
                { className: 'gm-card gm-change-removed', key: 'r' + i },
                React.createElement(
                  'div',
                  { className: 'gm-meta' },
                  React.createElement('span', { className: 'gm-tag removed' }, t('org.tagRemoved')),
                  React.createElement('span', { className: 'gm-badge' }, categoryLabel(resolveCategory(row.category), t)),
                ),
                React.createElement('div', { className: 'gm-text' }, row.text),
                React.createElement(
                  'div',
                  { className: 'gm-row' },
                  // 「留着」= 把它按原文加回草稿并锁住,这样保存时不会被删
                  React.createElement(
                    'button',
                    { className: 'gm-btn', onClick: () => keepRemoved(row) },
                    t('org.keepRemoved'),
                  ),
                ),
              ),
            )
          })
        }

        children.push(
          React.createElement(
            'div',
            { className: 'gm-row', key: 'actions' },
            React.createElement(
              'button',
              { className: 'gm-btn primary', disabled: busy || entries.length === 0, onClick: apply },
              busy ? t('org.applying') : t('org.apply'),
            ),
            React.createElement('button', { className: 'gm-btn', disabled: busy, onClick: reset }, t('org.cancel')),
          ),
        )
      }

      if (phase === 'done') {
        children.push(
          React.createElement(
            'div',
            { className: 'gm-hint', key: 'done' },
            t('org.done', { n: (meta && meta.written) || 0 }) + (meta && meta.restoredLocked > 0 ? t('org.doneLocked', { n: meta.restoredLocked }) : ''),
          ),
        )
        children.push(
          React.createElement(
            'div',
            { className: 'gm-row', key: 'again' },
            React.createElement('button', { className: 'gm-btn', onClick: reset }, t('org.again')),
          ),
        )
      }

      if (err) children.push(React.createElement('div', { className: 'gm-err', key: 'err' }, err))

      return React.createElement('div', { className: 'gm-org' }, ...children)
    }

    /**
     * 回退区块:列出最近的整理快照,点一下就回到那一代。
     *
     * 快照列表来自 `/list` 返回的 `stats.generations`(只有元信息,不带正文),
     * 这样不用为它单开一个接口。回退前要二次确认 —— 它会覆盖当前正式条目,
     * 是不可逆操作里最容易被误点的那一类。
     */
    const RollbackBlock = ({ t, onRolledBack }) => {
      const [gens, setGens] = React.useState([])
      const [busy, setBusy] = React.useState('')
      const [err, setErr] = React.useState('')
      const [done, setDone] = React.useState('')

      const load = React.useCallback(async () => {
        try {
          const out = await api('/list?scope=organized')
          const list = out && Array.isArray(out.generations) ? out.generations : []
          setGens(list)
        } catch {
          setGens([])
        }
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      const roll = async (id) => {
        if (busy !== '') return
        setErr('')
        setDone('')
        setBusy(id)
        try {
          const out = await api('/organize/rollback', { generationId: id })
          const n = out && out.stats ? out.stats.organizedCount : 0
          setDone(t('roll.done', { n }))
          await load()
          if (typeof onRolledBack === 'function') onRolledBack()
        } catch (error) {
          setErr(t('roll.err', { msg: (error && error.message) || '' }))
        } finally {
          setBusy('')
        }
      }

      const children = [
        React.createElement('div', { className: 'gm-orgtitle', key: 'title' }, t('roll.title')),
        React.createElement('div', { className: 'gm-hint', key: 'desc' }, t('roll.desc')),
      ]

      if (gens.length === 0) {
        children.push(React.createElement('div', { className: 'gm-hint', key: 'none' }, t('roll.none')))
      } else {
        for (const gen of gens) {
          const when = gen.createdAt ? new Date(gen.createdAt).toLocaleString() : ''
          const count = Number(gen.count) || 0
          children.push(
            React.createElement(
              'div',
              { className: 'gm-row', key: gen.id },
              React.createElement('span', { className: 'gm-count' }, `${when} · ${count}`),
              React.createElement(
                'button',
                {
                  className: 'gm-btn',
                  style: { marginLeft: 'auto' },
                  disabled: busy !== '',
                  onClick: () => {
                    if (typeof globalThis.confirm === 'function' && !globalThis.confirm(t('roll.confirm'))) return
                    roll(gen.id)
                  },
                },
                busy === gen.id ? t('org.applying') : t('roll.do'),
              ),
            ),
          )
        }
      }

      if (done) children.push(React.createElement('div', { className: 'gm-hint', key: 'done' }, done))
      if (err) children.push(React.createElement('div', { className: 'gm-err', key: 'err' }, err))

      return React.createElement('div', { className: 'gm-org' }, ...children)
    }

    /**
     * 旧记忆导入区块:文件路径或粘贴文本 → 预览 → 确认导入。
     *
     * 两段式是刻意的:用户手上的旧数据格式不可控,直接吞进去很可能
     * 解析成一堆垃圾条目。先给看,看完不满意可以取消,都是本地状态,
     * 没点「导入」之前一条都不会落盘。
     *
     * 导入固定进 raw 待整理区 —— 旧记忆往往零散重复,直接进正式层会
     * 污染注入内容;先进流水,想用再走一次 AI 整理。
     */
    /**
     * 导出区块:把记忆存成一份 JSON 文件。
     *
     * 格式和导入对齐,导出来的文件能直接粘回导入框 —— 备份的意义就是
     * 「以后还能用」,导出一套格式、导入另一套格式等于没备份。
     */
    const ExportBlock = ({ t }) => {
      const [scope, setScope] = React.useState('organized')
      const [includeArchive, setIncludeArchive] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState('')
      const [note, setNote] = React.useState('')

      const run = async () => {
        setBusy(true)
        setErr('')
        setNote('')
        try {
          const out = await api('/export', { scope, includeArchive })
          if (!out || out.ok !== true) {
            setErr(t('exp.err', { msg: (out && out.error) || '' }))
            return
          }
          if (out.count === 0) {
            setNote(t('exp.empty'))
            return
          }
          // 文件名带日期,免得连导几次分不清哪个是新的
          const stamp = new Date().toISOString().slice(0, 10)
          download(`${'dsh-memory-' + stamp}.json`, out.text)
          setNote(t('exp.done', { n: out.count }))
        } catch (error) {
          setErr(t('exp.err', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      return React.createElement(
        'div',
        { className: 'gm-orgblock' },
        React.createElement('div', { className: 'gm-orgtitle' }, t('exp.title')),
        React.createElement('div', { className: 'gm-hint' }, t('exp.desc')),
        React.createElement(
          'div',
          { className: 'gm-row' },
          React.createElement(
            'select',
            { value: scope, onChange: (e) => setScope(e.target.value), disabled: busy },
            React.createElement('option', { value: 'organized' }, t('exp.scopeOrganized')),
            React.createElement('option', { value: 'all' }, t('exp.scopeAll')),
            React.createElement('option', { value: 'raw' }, t('exp.scopeRaw')),
          ),
          React.createElement(
            'label',
            { className: 'gm-row', style: { gap: '4px', fontSize: '12px' } },
            React.createElement('input', {
              type: 'checkbox',
              checked: includeArchive,
              disabled: busy,
              onChange: (e) => setIncludeArchive(e.target.checked),
            }),
            t('exp.includeArchive'),
          ),
          React.createElement(
            'button',
            { className: 'gm-btn primary', disabled: busy, onClick: run },
            busy ? t('exp.working') : t('exp.button'),
          ),
        ),
        err ? React.createElement('div', { className: 'gm-err' }, err) : null,
        note ? React.createElement('div', { className: 'gm-ok' }, note) : null,
      )
    }

    /**
     * 触发一次文件下载。
     *
     * 纯前端只能走 Blob + 临时 a[download]:没有后端写盘权限,也不该有 ——
     * 浏览器让用户自己选存哪儿更安全。
     *
     * @param {string} filename 文件名
     * @param {string} text 文件内容
     */
    const download = (filename, text) => {
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      // 立刻回收会让部分浏览器来不及开始下载,给一点余量
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }

    const ImportBlock = ({ t, onImported }) => {
      const [phase, setPhase] = React.useState('idle')
      const [path, setPath] = React.useState('')
      const [text, setText] = React.useState('')
      const [entries, setEntries] = React.useState([])
      const [meta, setMeta] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [note, setNote] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      /** 把宿主给的错误码翻成一句人话。 */
      const explain = (code, fallback) => {
        const map = {
          'file-not-found': 'imp.fileNotFound',
          'file-forbidden': 'imp.fileForbidden',
          'is-directory': 'imp.isDirectory',
          'file-empty': 'imp.fileEmpty',
          'file-too-large': 'imp.fileTooLarge',
          'nothing-parsed': 'imp.nothing',
          'empty-input': 'imp.emptyInput',
          'missing-input': 'imp.emptyInput',
        }
        const key = map[code]
        return key ? t(key) : fallback
      }

      const preview = async () => {
        if (busy) return
        if (path.trim() === '' && text.trim() === '') {
          setErr(t('imp.emptyInput'))
          return
        }
        setBusy(true)
        setErr('')
        setNote('')
        try {
          const out = await api('/import/preview', { path: path.trim(), text })
          if (out && out.ok) {
            setEntries(Array.isArray(out.entries) ? out.entries : [])
            setMeta({ format: out.format, dropped: out.dropped || 0 })
            setPhase('review')
          } else {
            setErr(explain(out && out.error, t('imp.nothing')))
          }
        } catch (error) {
          const payload = (error && error.payload) || {}
          const msg = payload.message || (error && error.message) || ''
          setErr(explain(payload.error, t('imp.errPreview', { msg })))
        } finally {
          setBusy(false)
        }
      }

      const apply = async () => {
        if (busy || entries.length === 0) return
        setBusy(true)
        setErr('')
        try {
          const out = await api('/import/apply', { entries })
          if (out && out.ok) {
            const written = out.written || 0
            const rejected = out.rejected || 0
            // restored:带标记还原回正式区的条数;pending:照旧进待整理区的条数。
            const restored = out.restored || 0
            const pending = out.pending || 0
            let key = 'imp.done'
            if (restored > 0 || pending > 0) {
              if (restored > 0 && pending > 0) key = 'imp.doneBoth'
              else if (restored > 0) key = 'imp.doneRestored'
            }
            setNote(
              rejected > 0
                ? t(key + 'Rejected', { n: written, r: restored, p: pending, m: rejected })
                : t(key, { n: written, r: restored, p: pending }),
            )
            setPhase('done')
            setEntries([])
            setPath('')
            setText('')
            if (typeof onImported === 'function') onImported()
          } else {
            setErr(t('imp.errApply', { msg: (out && out.message) || '' }))
          }
        } catch (error) {
          setErr(t('imp.errApply', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      const reset = () => {
        setPhase('idle')
        setEntries([])
        setMeta(null)
        setErr('')
        setNote('')
      }

      const drop = (index) => {
        setEntries((prev) => prev.filter((_, i) => i !== index))
      }

      const patch = (index, next) => {
        setEntries((prev) => prev.map((e, i) => (i === index ? { ...e, ...next } : e)))
      }

      const children = [
        React.createElement('div', { className: 'gm-orgtitle', key: 'title' }, t('imp.title')),
        React.createElement('div', { className: 'gm-hint', key: 'desc' }, t('imp.desc')),
      ]

      if (phase === 'idle' || phase === 'done') {
        if (phase === 'done' && note !== '') {
          children.push(React.createElement('div', { className: 'gm-hint', key: 'note' }, note))
        }
        children.push(
          React.createElement(
            'div',
            { className: 'gm-card', key: 'input' },
            React.createElement('div', { className: 'gm-count' }, t('imp.pathLabel')),
            React.createElement('input', {
              className: 'gm-input',
              type: 'text',
              // 稳定的标识:选项界面里也有 text 输入框,测试和脚本要靠它认出这个
              name: 'gm-import-path',
              value: path,
              placeholder: t('imp.pathPlaceholder'),
              onChange: (e) => setPath(e.target.value),
            }),
            React.createElement('div', { className: 'gm-count', key: 'tl' }, t('imp.textLabel')),
            React.createElement('textarea', {
              value: text,
              placeholder: t('imp.textPlaceholder'),
              onChange: (e) => setText(e.target.value),
            }),
            React.createElement(
              'div',
              { className: 'gm-row' },
              React.createElement(
                'button',
                { className: 'gm-btn primary', disabled: busy, onClick: preview },
                busy ? t('imp.reading') : t('imp.preview'),
              ),
              phase === 'done'
                ? React.createElement('button', { className: 'gm-btn', onClick: reset }, t('imp.again'))
                : null,
            ),
          ),
        )
      }

      if (phase === 'review') {
        const formatLabel =
          meta && meta.format === 'json' ? t('imp.format.json') : t('imp.format.text')
        children.push(
          React.createElement(
            'div',
            { className: 'gm-hint', key: 'found' },
            meta && meta.dropped > 0
              ? t('imp.foundDropped', { n: entries.length, m: meta.dropped })
              : t('imp.found', { n: entries.length, format: formatLabel }),
          ),
        )

        entries.forEach((entry, index) => {
          children.push(
            React.createElement(
              'div',
              { className: 'gm-card', key: 'e' + index },
              React.createElement('textarea', {
                value: entry.text,
                onChange: (e) => patch(index, { text: e.target.value }),
              }),
              React.createElement(
                'div',
                { className: 'gm-row' },
                // 备份里带来的条目标记:让用户在确认导入前就能看到哪几条会回正式区
                entry.locked === true
                  ? React.createElement('span', { className: 'gm-badge locked' }, t('panel.locked'))
                  : null,
                entry.noInject === true
                  ? React.createElement('span', { className: 'gm-badge' }, t('panel.noInjectBadge'))
                  : null,
                React.createElement(
                  'select',
                  {
                    value: entry.category,
                    onChange: (e) => patch(index, { category: e.target.value }),
                  },
                  activeCategories.map((c) =>
                    React.createElement('option', { key: c.name, value: c.name }, categoryLabel(c, t)),
                  ),
                ),
                React.createElement(
                  'button',
                  { className: 'gm-btn', style: { marginLeft: 'auto' }, onClick: () => drop(index) },
                  t('org.drop'),
                ),
              ),
            ),
          )
        })

        children.push(
          React.createElement(
            'div',
            { className: 'gm-row', key: 'actions' },
            React.createElement(
              'button',
              { className: 'gm-btn primary', disabled: busy || entries.length === 0, onClick: apply },
              busy ? t('imp.applying') : t('imp.apply', { n: entries.length }),
            ),
            React.createElement('button', { className: 'gm-btn', disabled: busy, onClick: reset }, t('imp.cancel')),
          ),
        )
      }

      if (err) children.push(React.createElement('div', { className: 'gm-err', key: 'err' }, err))

      return React.createElement('div', { className: 'gm-org' }, ...children)
    }

    /**
     * 侧边栏入口的 id。同时是 `main` 槽的 key —— 宿主点侧边栏时用它调
     * `layout.selectPanel(id)`,再按同一个 key 从 `main` 槽取主面板。
     *
     * 用带前缀的字符串而不是裸包名:侧边栏是个共享命名空间,别人的插件
     * 也可能想叫 "memory"。
     */
    const MEMORY_PANEL_ID = 'global-memory'

    /**
     * 在侧边栏「全局面板」里的排序。宿主自带的是 Plugins(0)和 Schedule(10),
     * task-board 用 20,我们排在它后面,免得挤到官方入口前面。
     */
    const MEMORY_PANEL_ORDER = 30

    /**
     * 侧边栏那一行的图标。**只画图形** —— 按钮、标签、tooltip、高亮和折叠态
     * 全部由外壳拥有,我们插手的部分只有这个 glyph。
     *
     * @param {{ size?: number, active?: boolean }} props 外壳给的尺寸与选中态
     * @returns {object} 图标
     */
    const MemoryPanelIcon = ({ size, active }) => {
      const edge = Number(size) || 16
      return React.createElement(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: edge,
          height: edge,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 1.6 : 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          // 皮肤(skins)靠这个属性认领自家那一行,外壳本身不打标记
          'data-dsh-panel-entry': MEMORY_PANEL_ID,
        },
        // 一本书/档案的轮廓:一条书脊 + 三道记忆行
        React.createElement('path', { d: 'M3.5 2.5h7a2 2 0 0 1 2 2v9h-7a2 2 0 0 1-2-2z' }),
        React.createElement('path', { d: 'M3.5 2.5v11' }),
        React.createElement('path', { d: 'M6 5.5h4M6 8h4M6 10.5h2.5' }),
      )
    }

    /**
     * 侧边栏「全局记忆」的主面板页。
     *
     * 和设置页里那块用的是同一个 `MemoryPanel`,区别只在外层容器:
     * 这里占满中间整列,记忆多的时候比悬浮设置弹窗舒服得多。
     *
     * 容器是**单层自己滚动**的(`overflow-y:auto` 直接挂在这个 div 上)。
     * 别改成「外层 height:100% + 内层 flex:1 滚动区」:主面板的父容器是
     * `flex:1;min-height:0` 的 flex 盒,百分比高度在里面算不出确定值,
     * 内层滚动区会塌成 0 高度,于是整页既滚不动又显示不全。
     *
     * 标题只在这儿出现一次 —— `MemoryPanel` 自己那行是说明文字,不是标题。
     *
     * @param {{ t: Function }} props 文案
     * @returns {object} 面板页
     */
    const MemoryPage = ({ t }) =>
      React.createElement(
        'div',
        { className: 'gm-page', 'data-dsh-global-memory-view': '', 'data-dsh-plugin': 'global-memory' },
        React.createElement(
          'div',
          { className: 'gm-pagehead' },
          React.createElement('span', { className: 'gm-pagetitle' }, t('panel.title')),
        ),
        React.createElement(MemoryPanel, { t }),
      )

    /**
     * 选项界面:把插件的行为开关交到用户手里。
     *
     * 两处刻意的设计:
     * 1. **只有白名单字段能改。** 前端把 patch 发上去,后端按 EDITABLE 过滤,
     *    不在名单里的键直接丢掉。这样即使有人改前端也动不了 allowLanAccess。
     * 2. **安全项只显示不给改。** allowLanAccess 在这儿只露个名字和文件路径,
     *    想开得去改文件 —— 那一步本身就是一次确认。
     *
     * 保存是「改完立刻提交」而不是整页 Save:每个开关独立生效,用户不用
     * 担心改了 A 忘了保存、顺手把 B 也带进去。
     *
     * @param {{ t: Function }} props 文案
     * @returns {object} 选项块
     */
    const OptionsBlock = ({ t, onEditable, showHeading = true }) => {
      const [state, setState] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState('')
      /** 宿主可用的 provider / 模型目录,给「整理用哪个模型」做下拉 */
      const [catalog, setCatalog] = React.useState(null)
      /** Embedding API Key 是只写字段:输入框只放本地草稿,不保存也从不由服务端回传 */
      const [keyDraft, setKeyDraft] = React.useState('')
      const [testing, setTesting] = React.useState(false)
      const [testResult, setTestResult] = React.useState(null)
      /**
       * 写入按队列串行执行:相邻输入框很快 Tab 过去时,两次失焦保存都会排队
       * 依次发出,不会因为「上一次还在飞」被静默丢掉。
       */
      const queueRef = React.useRef(Promise.resolve())
      const pendingRef = React.useRef(0)
      /** 最新 revision 同步放在 ref 里:排队的下一次写入要用上一个响应的新 revision */
      const revisionRef = React.useRef(undefined)
      /** 同步标记测试进行中,连点不会起多个请求 */
      const testingRef = React.useRef(false)

      const load = React.useCallback(async () => {
        setErr('')
        try {
          const out = await api('/settings/read')
          if (out && out.ok) {
            if (typeof out.revision === 'number') revisionRef.current = out.revision
            setState(out)
            if (typeof onEditable === 'function') onEditable(out.editable || {})
            // 顺手把分类表同步过来 —— 这是客户端唯一拿得到分类表的入口,
            // 主面板靠订阅它来换分组。
            if (out.categories !== undefined) setActiveCategories(out.categories)
          } else setErr(t('opt.errLoad', { msg: (out && out.error) || '' }))
        } catch (error) {
          setErr(t('opt.errLoad', { msg: (error && error.message) || '' }))
        }
      }, [t])

      React.useEffect(() => {
        load()
      }, [load])

      // 模型目录单独拉:拉不到就退回手动输入,不能让整块选项跟着挂掉
      React.useEffect(() => {
        let alive = true
        api('/settings/models')
          .then((out) => {
            if (!alive) return
            if (out && out.ok) {
              setCatalog({
                providers: Array.isArray(out.providers) ? out.providers : [],
                defaultSelection: out.defaultSelection || null,
                unavailable: out.unavailable || '',
              })
            } else {
              setCatalog({ providers: [], defaultSelection: null, unavailable: 'error' })
            }
          })
          .catch(() => {
            if (alive) setCatalog({ providers: [], defaultSelection: null, unavailable: 'error' })
          })
        return () => {
          alive = false
        }
      }, [])

      /**
       * 提交改动。可以一次改多个字段 —— 多个字段必须合成一次 mutate,
       * 否则每次写入都会 bump revision,第二次就撞乐观锁了。
       *
       * 写入不丢弃、按调用顺序排队:每个任务用最新的 revision,响应里只
       * 回填本次 patch 涉及到的字段,不会把用户在另一个输入框里还没保存
       * 的草稿冲掉。
       *
       * @param {object} patch 要改的字段
       * @returns {Promise<boolean>} 这次写入是否成功
       */
      const writePatch = (patch) => {
        pendingRef.current += 1
        setBusy(true)
        const run = async () => {
          setErr('')
          setNote('')
          try {
            const out = await api('/settings/write', { patch, revision: revisionRef.current })
            if (out && out.ok) {
              if (typeof out.revision === 'number') revisionRef.current = out.revision
              setState((prev) => {
                if (prev === null) return prev
                const nextEditable = { ...(prev.editable || {}) }
                if (out.editable && typeof out.editable === 'object') {
                  for (const k of Object.keys(patch)) {
                    if (Object.prototype.hasOwnProperty.call(out.editable, k)) nextEditable[k] = out.editable[k]
                  }
                }
                return {
                  ...prev,
                  editable: nextEditable,
                  // 换上新 revision,下次保存才不会撞乐观锁
                  revision: typeof out.revision === 'number' ? out.revision : prev.revision,
                  // 分类表可能刚被改过,跟着回填
                  categories: Array.isArray(out.categories) ? out.categories : prev.categories,
                  // Embedding 状态(Key 是否存在、是否已就绪、最近错误、是否冷却)每次写完由服务端重算
                  ...(out.embeddingKey ? { embeddingKey: out.embeddingKey } : {}),
                  ...(typeof out.embeddingReady === 'boolean' ? { embeddingReady: out.embeddingReady } : {}),
                  ...(typeof out.embeddingReason === 'string' ? { embeddingReason: out.embeddingReason } : {}),
                  ...(out.embeddingLastError !== undefined ? { embeddingLastError: out.embeddingLastError } : {}),
                  ...(typeof out.embeddingCoolingDown === 'boolean'
                    ? { embeddingCoolingDown: out.embeddingCoolingDown }
                    : {}),
                }
              })
              // 分类表变了要让主面板跟着换分组
              if (Array.isArray(out.categories)) setActiveCategories(out.categories)
              if (typeof onEditable === 'function') onEditable(out.editable || {})
              setNote(t('opt.saved'))
              setTestResult(null)
              return true
            }
            // 冲突时后端会带回最新 revision:先接住它,再提示用户重试
            if (out && typeof out.revision === 'number') {
              revisionRef.current = out.revision
              setState((prev) => (prev === null ? prev : { ...prev, revision: out.revision }))
            }
            setErr(t('opt.errSave', { msg: (out && (out.message || out.error)) || '' }))
            return false
          } catch (error) {
            // api() 把 payload 挂在 err.payload 上,冲突时也能拿到新 revision
            const payload = error && error.payload
            if (payload && typeof payload.revision === 'number') {
              revisionRef.current = payload.revision
              setState((prev) => (prev === null ? prev : { ...prev, revision: payload.revision }))
            }
            setErr(t('opt.errSave', { msg: (error && error.message) || '' }))
            return false
          }
        }
        const task = queueRef.current.then(run, run).finally(() => {
          pendingRef.current -= 1
          if (pendingRef.current === 0) setBusy(false)
        })
        queueRef.current = task.then(
          () => undefined,
          () => undefined,
        )
        return task
      }

      /**
       * 提交一个字段的改动。
       * @param {string} key 字段名
       * @param {unknown} value 新值
       */
      const write = (key, value) => writePatch({ [key]: value })

      /** 把服务端返回的 embedding 状态合并进本地 state(不含 key 值) */
      const applyEmbeddingStatus = (out) => {
        if (!out) return
        setState((prev) => {
          if (prev === null) return prev
          return {
            ...prev,
            ...(out.embeddingKey ? { embeddingKey: out.embeddingKey } : {}),
            ...(typeof out.embeddingReady === 'boolean' ? { embeddingReady: out.embeddingReady } : {}),
            ...(typeof out.embeddingReason === 'string' ? { embeddingReason: out.embeddingReason } : {}),
            ...(out.embeddingLastError !== undefined ? { embeddingLastError: out.embeddingLastError } : {}),
            ...(typeof out.embeddingCoolingDown === 'boolean'
              ? { embeddingCoolingDown: out.embeddingCoolingDown }
              : {}),
          }
        })
      }

      if (state === null) {
        return React.createElement(
          'div',
          { className: 'gm-opt' },
          React.createElement('div', { className: 'gm-optitle' }, t('opt.title')),
          err
            ? React.createElement('div', { className: 'gm-err' }, err)
            : React.createElement('div', { className: 'gm-hint' }, t('panel.loading')),
        )
      }

      const ed = state.editable || {}
      const locked = state.locked || {}
      const nextOnly = Array.isArray(state.nextSessionOnly) ? state.nextSessionOnly : []

      /**
       * 一行「开关」。
       *
       * 用 span 画开关而不是原生 checkbox:原生的那个小方框在这个宽度里
       * 显得又小又弱,和 DSH 本体的设置页也不统一。这里保持无障碍语义
       * (role/aria-checked/tabIndex + 键盘响应),只是换成拨杆外观。
       */
      const toggle = (key, label, hint) => {
        const on = ed[key] === true
        const flip = () => {
          if (!busy) write(key, !on)
        }
        return React.createElement(
          'div',
          { className: 'gm-optrow gm-optrowSwitch', key },
          React.createElement(
            'span',
            { className: 'gm-opttext' },
            React.createElement('span', { className: 'gm-optlabel' }, label),
            hint ? React.createElement('span', { className: 'gm-hint' }, hint) : null,
          ),
          React.createElement('span', {
            className: 'gm-switch' + (on ? ' on' : ''),
            role: 'switch',
            tabIndex: 0,
            'aria-checked': on ? 'true' : 'false',
            'aria-disabled': busy ? 'true' : undefined,
            'data-key': key,
            onClick: flip,
            onKeyDown: (e) => {
              if (!e || (e.key !== 'Enter' && e.key !== ' ')) return
              if (typeof e.preventDefault === 'function') e.preventDefault()
              flip()
            },
          }),
        )
      }

      /** 一行数字输入。失焦才提交,避免边打字边发请求。 */
      const number = (key, label, hint, min, max, step) => {
        const tagged = nextOnly.includes(key)
        return React.createElement(
          'div',
          { className: 'gm-optrow gm-optrowTop', key },
          React.createElement(
            'span',
            { className: 'gm-opttext' },
            React.createElement(
              'span',
              { className: 'gm-optlabel' },
              label,
              tagged ? React.createElement('span', { className: 'gm-badge' }, t('opt.nextSession')) : null,
            ),
            hint ? React.createElement('span', { className: 'gm-hint' }, hint) : null,
          ),
          React.createElement('input', {
            className: 'gm-num',
            type: 'number',
            'data-key': key,
            min,
            max,
            // 阈值这类字段要小数:默认 step=1 时浏览器会把 0.25 判为非法。
            step: step === undefined ? undefined : step,
            value: String(ed[key] === undefined ? '' : ed[key]),
            // 不因为别的字段正在保存就禁用它:失焦提交是异步的,禁用会打断
            // 用户继续在相邻输入框里输入;写入本身由队列串行处理。
            onChange: (e) => {
              const raw = e.target.value
              setState((prev) =>
                prev === null ? prev : { ...prev, editable: { ...prev.editable, [key]: raw === '' ? '' : Number(raw) } },
              )
            },
            onBlur: (e) => {
              const raw = String(e.target.value).trim()
              // 清空不是 0:空值直接回读,别让 Number('') === 0 把阈值存成「全部召回」
              if (raw === '') {
                load()
                return
              }
              const n = Number(raw)
              if (!Number.isFinite(n) || n < min || n > max) {
                // 越界就回读一次,别把脏值留在界面上
                load()
                return
              }
              write(key, n)
            },
          }),
        )
      }

      /** 一行文本输入。同样失焦提交。 */
      const text = (key, label, hint) =>
        React.createElement(
          'div',
          { className: 'gm-optrow gm-optrowTop', key },
          React.createElement(
            'span',
            { className: 'gm-opttext' },
            React.createElement('span', { className: 'gm-optlabel' }, label),
            hint ? React.createElement('span', { className: 'gm-hint' }, hint) : null,
          ),
          React.createElement('input', {
            className: 'gm-input gm-optinput',
            type: 'text',
            'data-key': key,
            value: String(ed[key] === undefined ? '' : ed[key]),
            placeholder: '—',
            onChange: (e) => {
              const raw = e.target.value
              setState((prev) =>
                prev === null ? prev : { ...prev, editable: { ...prev.editable, [key]: raw } },
              )
            },
            onBlur: (e) => write(key, e.target.value),
          }),
        )

      /**
       * 「AI 整理用哪个模型」:一个下拉搞定。
       *
       * 手打 `provider/model` 很难受 —— 模型 id 又长又难记,打错了要等到
       * 真去整理时才报错。这里直接枚举宿主可用的 provider 和模型。
       *
       * **为什么是一个下拉而不是「跟随默认」单选 + 两个下拉**:单选是选上
       * 就不能取消的,一旦勾了「跟随默认」,后面的下拉又被隐藏,用户就再也
       * 选不回具体模型了 —— 这块功能等于废掉。把「跟随默认」做成列表里的
       * 第一项,选进选出都只是换一个 option,不存在走不回去的状态。
       *
       * 目录拉不到时退回手动输入,不能让这块功能直接消失。
       */
      const modelPicker = () => {
        const provider = String(ed.organizeProvider || '')
        const model = String(ed.organizeModel || '')
        const following = provider === '' && model === ''

        const providers = catalog && Array.isArray(catalog.providers) ? catalog.providers : []
        const noCatalog = catalog !== null && providers.length === 0
        // 目录不可用:退回手动填,至少还能用
        const manual = noCatalog || Boolean(catalog && catalog.unavailable)

        const defaultLabel =
          catalog && catalog.defaultSelection
            ? String(catalog.defaultSelection.provider) + ' / ' + String(catalog.defaultSelection.model)
            : ''

        // 扁平化成「选项序号 → 选择」的映射。用序号当 option value 而不是
        // 拼 `provider/model`,因为 model id 自己就可能带斜杠。
        const choices = []
        for (const p of providers) {
          for (const m of p.models || []) {
            choices.push({ provider: String(p.id), model: String(m.id), label: String(m.name || m.id), group: String(p.name || p.id) })
          }
        }
        const currentIndex = choices.findIndex((c) => c.provider === provider && c.model === model)
        // -1 = 跟随默认(或配置里的组合已不在目录里)
        const selectValue = currentIndex >= 0 ? String(currentIndex) : ''

        if (manual) {
          return React.createElement(
            'div',
            { className: 'gm-optblock' },
            React.createElement('div', { className: 'gm-optlabel' }, t('opt.organizeModel')),
            React.createElement('div', { className: 'gm-hint' }, t('opt.modelUnavailable')),
            text('organizeProvider', t('opt.organizeProvider'), t('opt.organizeProviderHint')),
            text('organizeModel', t('opt.organizeModel'), t('opt.organizeModelHint')),
          )
        }

        // 按 provider 分组画 optgroup
        const groups = []
        const seen = new Map()
        for (let i = 0; i < choices.length; i++) {
          const c = choices[i]
          if (!seen.has(c.group)) {
            seen.set(c.group, { label: c.group, items: [] })
            groups.push(seen.get(c.group))
          }
          seen.get(c.group).items.push({ value: String(i), label: c.label, key: String(i) })
        }

        return React.createElement(
          'div',
          { className: 'gm-optblock' },
          React.createElement('div', { className: 'gm-optlabel' }, t('opt.organizeModel')),
          React.createElement(
            'div',
            { className: 'gm-hint' },
            following && defaultLabel
              ? t('opt.modelFollowHint', { model: defaultLabel })
              : t('opt.organizeModelHint'),
          ),
          React.createElement(
            'select',
            {
              className: 'gm-select',
              'data-key': 'organizeModel',
              value: selectValue,
              disabled: busy,
              onChange: (e) => {
                if (busy) return
                const raw = String(e.target.value)
                if (raw === '') {
                  // 选「跟随默认」= 两个字段一起清空,一次写完
                  writePatch({ organizeProvider: '', organizeModel: '' })
                  return
                }
                const picked = choices[Number(raw)]
                if (!picked) return
                writePatch({ organizeProvider: picked.provider, organizeModel: picked.model })
              },
            },
            React.createElement(
              'option',
              { value: '' },
              defaultLabel ? t('opt.modelFollowHint', { model: defaultLabel }) : t('opt.modelFollow'),
            ),
            groups.map((g) =>
              React.createElement(
                'optgroup',
                { label: g.label, key: g.label },
                g.items.map((it) => React.createElement('option', { value: it.value, key: it.key }, it.label)),
              ),
            ),
          ),
        )
      }

      // 整理后 raw 去向:三选一单选。默认归档。
      const disposition = ed.organizedRawDisposition
      const choices = ['archive', 'keep', 'delete']
      const dispositionBlock = React.createElement(
        'div',
        { className: 'gm-optrow gm-optrowTop' },
        React.createElement(
          'span',
          { className: 'gm-opttext' },
          React.createElement('span', { className: 'gm-optlabel' }, t('opt.rawDisposition')),
          React.createElement('span', { className: 'gm-hint' }, t('opt.rawDispositionHint')),
        ),
        React.createElement(
          'div',
          { className: 'gm-choices' },
          choices.map((c) =>
            React.createElement(
              'label',
              { className: 'gm-choice' + (disposition === c ? ' on' : ''), key: c },
              React.createElement('input', {
                type: 'radio',
                name: 'gm-raw-disposition',
                checked: disposition === c,
                disabled: busy,
                onChange: () => write('organizedRawDisposition', c),
              }),
              React.createElement('span', null, t('opt.raw.' + c)),
            ),
          ),
          disposition === 'delete'
            ? React.createElement('div', { className: 'gm-warn' }, t('opt.raw.deleteWarn'))
            : null,
        ),
      )

      // 分批整理时流水按什么范围参与:两选一单选。默认只整理勾选分类的流水。
      const batchRaw = ed.organizeBatchRawScope === 'all' ? 'all' : 'selected'
      const batchRawBlock = React.createElement(
        'div',
        { className: 'gm-optrow gm-optrowTop' },
        React.createElement(
          'span',
          { className: 'gm-opttext' },
          React.createElement('span', { className: 'gm-optlabel' }, t('opt.batchRawScope')),
          React.createElement('span', { className: 'gm-hint' }, t('opt.batchRawScopeHint')),
        ),
        React.createElement(
          'div',
          { className: 'gm-choices' },
          ['selected', 'all'].map((mode) =>
            React.createElement(
              'label',
              { className: 'gm-choice' + (batchRaw === mode ? ' on' : ''), key: mode },
              React.createElement('input', {
                type: 'radio',
                name: 'gm-batch-raw-scope',
                'data-batch-raw': mode,
                checked: batchRaw === mode,
                disabled: busy,
                onChange: () => write('organizeBatchRawScope', mode),
              }),
              React.createElement('span', null, t('opt.batchRaw.' + mode)),
            ),
          ),
        ),
      )

      /**
       * 保存 Embedding API Key。Key 不进配置文件:走 /embedding/key 写进
       * DSH 凭据库(host 侧调 credentials 服务),响应只回状态不回传 key。
       */
      const saveKey = async () => {
        const value = keyDraft.trim()
        if (value === '') return
        setKeyDraft('')
        setErr('')
        setNote('')
        try {
          const out = await api('/embedding/key', { action: 'set', value })
          applyEmbeddingStatus(out)
          setNote(t('opt.saved'))
          setTestResult(null)
        } catch (error) {
          setKeyDraft((prev) => prev || value)
          const payload = error && error.payload
          const msg = (payload && (payload.message || payload.error)) || (error && error.message) || ''
          setErr(t('opt.embeddingKeyFailed', { msg }))
        }
      }

      /** 从凭据库清除 Key(环境变量兜底仍然生效) */
      const clearKey = async () => {
        setErr('')
        setNote('')
        try {
          const out = await api('/embedding/key', { action: 'clear' })
          applyEmbeddingStatus(out)
          setNote(t('opt.embeddingKeyCleared'))
          setTestResult(null)
        } catch (error) {
          const payload = error && error.payload
          const msg = (payload && (payload.message || payload.error)) || (error && error.message) || ''
          setErr(t('opt.embeddingKeyFailed', { msg }))
        }
      }

      /** 测试 Embedding 连接:实际发一次最小请求,回显模型/维度/延迟或错误。 */
      const runEmbeddingTest = async () => {
        if (testingRef.current) return
        testingRef.current = true
        setTesting(true)
        setTestResult(null)
        try {
          // 输入框失焦触发的保存都在队列里:等队列清空再测,保证测的是最新配置
          await queueRef.current
          const out = await api('/embedding/test', {})
          applyEmbeddingStatus(out)
          setTestResult({
            ok: true,
            text: t('opt.embeddingTestOk', {
              model: (out && out.model) || '',
              dim: (out && out.dim) || 0,
              ms: (out && out.latencyMs) || 0,
            }),
          })
        } catch (error) {
          // 测试失败时 payload 里可能带最新状态;先更新再显示原因
          if (error && error.payload) applyEmbeddingStatus(error.payload)
          setTestResult({
            ok: false,
            text: t('opt.embeddingTestFail', { msg: (error && error.message) || '' }),
          })
        } finally {
          testingRef.current = false
          setTesting(false)
        }
      }

      /** 把时间戳格式化成 HH:MM:SS,给「最近一次请求出错」显示用 */
      const fmtTime = (at) => {
        const d = new Date(typeof at === 'number' && Number.isFinite(at) ? at : Date.now())
        const p = (n) => String(n).padStart(2, '0')
        return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
      }

      const embeddingFields = () => {
        const ek = state.embeddingKey || {}
        const refName = ek.ref || ek.envVar || 'DSH_GLOBAL_MEMORY_EMBEDDING_API_KEY'
        const lastErr = state.embeddingLastError
        const source = typeof ek.source === 'string' ? ek.source : ''
        const keyStatus =
          ek.configured === true && source !== ''
            ? source === 'env'
              ? t('opt.embeddingKeyEnv', { env: refName })
              : source === 'project-env' || source === 'user-env'
                ? t('opt.embeddingKeyDotenv')
                : t('opt.embeddingKeyStored')
            : t('opt.embeddingKeyNone')
        return [
          ed.embeddingEnabled === true && state.embeddingReady === false
            ? React.createElement(
                'div',
                { className: 'gm-warn' },
                t('opt.embeddingNotReady') + (state.embeddingReason ? `（${state.embeddingReason}）` : ''),
              )
            : null,
          ed.embeddingEnabled === true && state.embeddingCoolingDown === true
            ? React.createElement('div', { className: 'gm-warn' }, t('opt.embeddingCooling'))
            : null,
          ed.embeddingEnabled === true && lastErr && typeof lastErr.message === 'string'
            ? React.createElement(
                'div',
                { className: 'gm-warn' },
                t('opt.embeddingLastError', { time: fmtTime(lastErr.at), msg: lastErr.message }),
              )
            : null,
          text('embeddingBaseUrl', t('opt.embeddingBaseUrl'), t('opt.embeddingBaseUrlHint')),
          text('embeddingModel', t('opt.embeddingModel'), t('opt.embeddingModelHint')),
          React.createElement(
            'div',
            { className: 'gm-optrow gm-optrowTop', key: 'embeddingApiKey' },
            React.createElement(
              'span',
              { className: 'gm-opttext' },
              React.createElement('span', { className: 'gm-optlabel' }, t('opt.embeddingApiKey')),
              React.createElement(
                'span',
                { className: 'gm-hint' },
                t('opt.embeddingApiKeyHint', { env: refName }),
              ),
              React.createElement('span', { className: 'gm-hint' }, keyStatus),
            ),
            React.createElement(
              'div',
              { className: 'gm-keyrow' },
              React.createElement('input', {
                className: 'gm-input gm-optinput',
                type: 'password',
                'data-key': 'embeddingApiKey',
                autoComplete: 'off',
                value: keyDraft,
                placeholder: t('opt.embeddingKeyPlaceholder'),
                onChange: (e) => setKeyDraft(String(e.target.value || '')),
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'gm-btn',
                  'data-action': 'embedding-key-save',
                  disabled: keyDraft.trim() === '',
                  onClick: saveKey,
                },
                t('opt.embeddingKeySave'),
              ),
              ek.source === 'file'
                ? React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'gm-btn',
                      'data-action': 'embedding-key-clear',
                      onClick: clearKey,
                    },
                    t('opt.embeddingKeyClear'),
                  )
                : null,
            ),
          ),
          number('embeddingMinScore', t('opt.embeddingMinScore'), t('opt.embeddingMinScoreHint'), 0, 1, 0.01),
          number(
            'embeddingDedupeMinScore',
            t('opt.embeddingDedupeMinScore'),
            t('opt.embeddingDedupeMinScoreHint'),
            0,
            1,
            0.01,
          ),
          number(
            'embeddingTimeoutMs',
            t('opt.embeddingTimeoutMs'),
            t('opt.embeddingTimeoutMsHint'),
            1000,
            60000,
            500,
          ),
          number(
            'embeddingBatchSize',
            t('opt.embeddingBatchSize'),
            t('opt.embeddingBatchSizeHint'),
            1,
            64,
            1,
          ),
          React.createElement(
            'div',
            { className: 'gm-keyrow' },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'gm-btn',
                'data-action': 'embedding-test',
                disabled: testing,
                onClick: runEmbeddingTest,
              },
              testing ? t('opt.embeddingTesting') : t('opt.embeddingTest'),
            ),
            testResult
              ? React.createElement(
                  'span',
                  { className: testResult.ok ? 'gm-hint' : 'gm-warn' },
                  testResult.text,
                )
              : null,
          ),
        ]
      }

      /** 一组配置:标题 + 一句说明 + 若干行。 */
      const group = (key, title, desc, children) =>
        React.createElement(
          'div',
          { className: 'gm-optgroup', key },
          React.createElement(
            'div',
            { className: 'gm-optgrouphead' },
            React.createElement('div', { className: 'gm-optgrouptitle' }, title),
            React.createElement('div', { className: 'gm-hint' }, desc),
          ),
          React.createElement('div', { className: 'gm-optgroupbody' }, ...children.flat(Infinity).filter(Boolean)),
        )

      return React.createElement(
        'div',
        { className: 'gm-opt' },
        showHeading
          ? React.createElement(
              React.Fragment,
              null,
              React.createElement('div', { className: 'gm-optitle' }, t('opt.title')),
              React.createElement('div', { className: 'gm-hint' }, t('opt.desc')),
            )
          : null,

        group('write', t('opt.group.write'), t('opt.group.writeDesc'), [
          toggle('autoMemory', t('opt.autoMemory'), t('opt.autoMemoryHint')),
          toggle('hintEnabled', t('opt.hintEnabled'), t('opt.hintEnabledHint')),
          number('maxWritesPerTurn', t('opt.maxWritesPerTurn'), t('opt.maxWritesPerTurnHint'), 1, 20),
        ]),

        group('inject', t('opt.group.inject'), t('opt.group.injectDesc'), [
          number('injectBudgetChars', t('opt.injectBudgetChars'), t('opt.injectBudgetCharsHint'), 200, 20000),
          toggle('completePromptInject', t('opt.completePromptInject'), t('opt.completePromptInjectHint')),
          React.createElement(NoInjectCategoriesEditor, {
            t,
            rows: state.categories || normalizeCategories(null),
            selected: ed.noInjectCategories || [],
            busy,
            onSave: (next) => writePatch({ noInjectCategories: next }),
          }),
        ]),

        group('recall', t('opt.group.recall'), t('opt.group.recallDesc'), [
          toggle('autoRecall', t('opt.autoRecall'), t('opt.autoRecallHint')),
          // 召回的三个旋钮只在开关打开时才有意义,关着时藏起来省得干扰视线。
          ed.autoRecall === true
            ? number('recallMaxResults', t('opt.recallMaxResults'), t('opt.recallMaxResultsHint'), 1, 10)
            : null,
          ed.autoRecall === true
            ? number('recallMinScore', t('opt.recallMinScore'), t('opt.recallMinScoreHint'), 0, 1, 0.05)
            : null,
          ed.autoRecall === true
            ? number('recallMinPromptChars', t('opt.recallMinPromptChars'), t('opt.recallMinPromptCharsHint'), 0, 200)
            : null,
          toggle('recallIgnoredEntries', t('opt.recallIgnoredEntries'), t('opt.recallIgnoredEntriesHint')),
        ]),

        group('embedding', t('opt.group.embedding'), t('opt.group.embeddingDesc'), [
          toggle('embeddingEnabled', t('opt.embeddingEnabled'), t('opt.embeddingEnabledHint')),
          ed.embeddingEnabled === true ? embeddingFields() : null,
        ]),

        group('organize', t('opt.group.organize'), t('opt.group.organizeDesc'), [
          modelPicker(),
          number('organizeBudgetChars', t('opt.organizeBudgetChars'), t('opt.organizeBudgetCharsHint'), 1000, 200000),
          dispositionBlock,
          batchRawBlock,
          React.createElement(CategoriesEditor, {
            t,
            rows: state.categories || normalizeCategories(null),
            busy,
            onSave: (next) => writePatch({ categories: next }),
          }),
          toggle('allowNewCategories', t('opt.allowNewCategories'), t('opt.allowNewCategoriesHint')),
        ]),

        err ? React.createElement('div', { className: 'gm-err' }, err) : null,
        note ? React.createElement('div', { className: 'gm-ok' }, note) : null,

        React.createElement(
          'div',
          { className: 'gm-locked' },
          React.createElement('div', { className: 'gm-optlabel' }, t('opt.lockedTitle')),
          React.createElement('div', { className: 'gm-hint' }, t('opt.lockedDesc')),
          React.createElement(
            'code',
            { className: 'gm-codepath' },
            String(locked.configFile || 'cordis.patch.yml') + ' → ' + String(locked.configKey || 'allowLanAccess'),
          ),
          React.createElement(
            'div',
            { className: 'gm-hint' },
            String(locked.configKey || 'allowLanAccess') + ' = ' + String(locked.allowLanAccess === true),
          ),
        ),
      )
    }

    /**
     * 插件页「设置」标签页里的配置区(plugins.bundle.config)。
     *
     * 只放真正的配置项和导入导出;浏览、编辑、AI 整理、回退这些管理动作
     * 仍在左侧栏的「全局记忆」整页里。两边共用同一套接口和组件,状态天然一致。
     */
    const PluginConfigSection = ({ t }) => {
      const text = t
      return React.createElement(
        'div',
        { className: 'gm-cfg', 'data-dsh-global-memory-config': '' },
        React.createElement(
          'div',
          { className: 'gm-cfghead' },
          React.createElement('div', { className: 'gm-cfgtitle' }, text('cfg.title')),
          React.createElement('div', { className: 'gm-hint' }, text('cfg.desc')),
        ),
        React.createElement(OptionsBlock, { t: text, showHeading: false }),
        React.createElement(
          'div',
          { className: 'gm-optgroup' },
          React.createElement(
            'div',
            { className: 'gm-optgrouphead' },
            React.createElement('div', { className: 'gm-optgrouptitle' }, text('cfg.backupTitle')),
            React.createElement('div', { className: 'gm-hint' }, text('cfg.backupDesc')),
          ),
          React.createElement('div', { className: 'gm-optgroupbody' }, React.createElement(ImportBlock, { t: text }), React.createElement(ExportBlock, { t: text })),
        ),
      )
    }

    /**
     * 分类表编辑器。
     *
     * 分类表是个数组,和上面那些标量开关不一样,不能「改一下就提交」——
     * 用户得能一次改几行再存。所以这里用本地草稿,点保存才写。
     *
     * 校验在客户端也做一遍:名字形状不对当场提示,不用等后端 400。
     *
     * @param {{ t: Function, rows: Array<{name: string, label: string}>, onSave: Function, busy: boolean }} props
     * @returns {object} 编辑器
     */
    /**
     * 「整类不首轮注入」的多选块。
     *
     * 每个分类一个复选框,勾上 = 这一整类不进系统提示。点一下立刻保存 ——
     * 就一个布尔值,再配个保存按钮反而多一步。
     *
     * 默认全不勾(所有分类都注入)。存的是「例外」而不是「白名单」:
     * 新加的分类默认注入,不会因为忘了配置而静默消失。
     */
    const NoInjectCategoriesEditor = ({ t, rows, selected, onSave, busy }) => {
      const chosen = new Set(Array.isArray(selected) ? selected : [])
      return React.createElement(
        'div',
        { className: 'gm-optrow gm-optrowTop' },
        React.createElement(
          'span',
          { className: 'gm-opttext' },
          React.createElement('span', { className: 'gm-optlabel' }, t('opt.noInjectCategories')),
          React.createElement('span', { className: 'gm-hint' }, t('opt.noInjectCategoriesHint')),
        ),
        React.createElement(
          'div',
          { className: 'gm-catpick' },
          rows.map((row) => {
            const on = chosen.has(row.name)
            return React.createElement(
              'label',
              { className: 'gm-catpickItem', key: row.name },
              React.createElement('input', {
                type: 'checkbox',
                checked: on,
                disabled: busy,
                onChange: () => {
                  const next = new Set(chosen)
                  if (on) next.delete(row.name)
                  else next.add(row.name)
                  // 按分类表顺序输出,存进配置里的数组才稳定
                  onSave(rows.map((r) => r.name).filter((n) => next.has(n)))
                },
              }),
              categoryLabel(row, t),
            )
          }),
        ),
      )
    }

    const CategoriesEditor = ({ t, rows, onSave, busy }) => {
      const [draft, setDraft] = React.useState(rows)
      const [err, setErr] = React.useState('')
      // 外部值变了(比如保存成功后宿主回填),跟着刷新草稿
      const signature = rows.map((r) => r.name + ':' + r.label).join('|')
      const lastSig = React.useRef(signature)
      React.useEffect(() => {
        if (lastSig.current !== signature) {
          lastSig.current = signature
          setDraft(rows)
        }
      }, [signature])

      /** 分类名合法形状,和宿主 CATEGORY_NAME_PATTERN 一致。 */
      const validName = (name) => /^[a-z][a-z0-9_-]{0,31}$/.test(name)

      const save = () => {
        setErr('')
        for (const row of draft) {
          if (!validName(row.name)) {
            setErr(t('opt.categoriesBadName'))
            return
          }
        }
        const names = draft.map((r) => r.name)
        if (new Set(names).size !== names.length) {
          setErr(t('opt.categoriesBadName'))
          return
        }
        if (draft.length === 0) {
          setErr(t('opt.categoriesNeedOne'))
          return
        }
        onSave(draft)
      }

      return React.createElement(
        'div',
        { className: 'gm-optblock' },
        React.createElement('div', { className: 'gm-optlabel' }, t('opt.categories')),
        React.createElement('div', { className: 'gm-hint' }, t('opt.categoriesHint')),

        React.createElement(
          'div',
          { className: 'gm-catlist' },
          draft.map((row, index) =>
            React.createElement(
              'div',
              { className: 'gm-catrow', key: index },
              React.createElement('input', {
                className: 'gm-input gm-catname',
                type: 'text',
                value: row.name,
                disabled: busy,
                placeholder: t('opt.categoriesName'),
                onChange: (e) => {
                  const next = draft.slice()
                  next[index] = { ...next[index], name: e.target.value.trim().toLowerCase() }
                  setDraft(next)
                },
              }),
              React.createElement('input', {
                className: 'gm-input gm-catlabel',
                type: 'text',
                value: row.label,
                disabled: busy,
                placeholder: t('opt.categoriesLabel'),
                onChange: (e) => {
                  const next = draft.slice()
                  next[index] = { ...next[index], label: e.target.value }
                  setDraft(next)
                },
              }),
              React.createElement(
                'button',
                {
                  className: 'gm-btn',
                  disabled: busy,
                  title: t('opt.categoriesRemove'),
                  onClick: () => setDraft(draft.filter((_, i) => i !== index)),
                },
                '×',
              ),
            ),
          ),
        ),

        React.createElement(
          'div',
          { className: 'gm-row' },
          React.createElement(
            'button',
            {
              className: 'gm-btn',
              disabled: busy,
              onClick: () => setDraft([...draft, { name: '', label: '' }]),
            },
            t('opt.categoriesAdd'),
          ),
          React.createElement(
            'button',
            {
              className: 'gm-btn',
              disabled: busy,
              onClick: () => setDraft(normalizeCategories(null)),
            },
            t('opt.categoriesReset'),
          ),
          React.createElement(
            'button',
            { className: 'gm-btn primary', disabled: busy, onClick: save },
            busy ? t('opt.saving') : t('opt.save'),
          ),
        ),

        err ? React.createElement('div', { className: 'gm-err' }, err) : null,
      )
    }

    /**
     * 按分类分桶,给紧凑视图用。
     *
     * 顺序跟**当前分类表**一致(而不是按条数排),这样分类的位置是稳定的 ——
     * 用户记住「规则在第 3 组」之后不会因为条数变化就找不到。
     * 空分类不出现,免得一堆空壳占地方。
     *
     * 表外的分类(比如改了分类表之后留下的旧数据)统一并到兜底组,
     * 不能直接丢掉 —— 那会让条目在界面上凭空消失。
     *
     * @param {Array<object>} rows 条目
     * @returns {Array<{ category: string, rows: Array<object>, locked: number }>} 分组
     */
    const groupByCategory = (rows) => {
      const buckets = new Map()
      for (const row of rows) {
        const key = resolveCategory(row.category).name
        if (!buckets.has(key)) buckets.set(key, [])
        buckets.get(key).push(row)
      }
      const out = []
      for (const c of activeCategories) {
        const bucket = buckets.get(c.name)
        if (bucket === undefined || bucket.length === 0) continue
        out.push({
          category: c.name,
          rows: bucket,
          locked: bucket.filter((r) => r.locked === true).length,
        })
      }
      return out
    }

    /** 设置页主体。 */
    const MemoryPanel = ({ t }) => {
      const [tab, setTab] = React.useState('organized')
      const [rows, setRows] = React.useState([])
      const [loading, setLoading] = React.useState(true)
      const [err, setErr] = React.useState('')
      const [draft, setDraft] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      // 记忆条数一多,平铺就滚不完,所以默认紧凑(按分类折叠)
      const [view, setView] = React.useState('compact')
      const [query, setQuery] = React.useState('')
      // 哪些分类是展开的。默认全收起 —— 紧凑视图的意义就是先看到全貌。
      const [expanded, setExpanded] = React.useState({})
      // 分类表的版本号。宿主改了分类表就让这个变,触发重新分组。
      const [, bumpCategories] = React.useState(categoriesVersion)
      // 选项里的「分批时全部流水都参与」是否开着。整理区块要靠它把分批
      // 提示写准:默认只整理勾选分类的流水,旧行为则是每批带上全部流水。
      const [organizeRawAll, setOrganizeRawAll] = React.useState(false)

      // 订阅分类表变化:设置页改完分类,主面板要跟着换分组,不然用户
      // 得手动刷新页面才能看到新分类。
      React.useEffect(() => {
        const fn = (v) => bumpCategories(v)
        categoryListeners.add(fn)
        return () => {
          categoryListeners.delete(fn)
        }
      }, [])

      // 自己也要拉一次分类表:用户可能直接进「全局记忆」而不经过选项界面,
      // 那就永远拿不到宿主的分类表,只能一直用内置兜底。
      React.useEffect(() => {
        let alive = true
        api('/settings/read')
          .then((out) => {
            if (alive && out && out.ok && out.categories !== undefined) setActiveCategories(out.categories)
          })
          .catch(() => {
            // 拉不到就继续用兜底表,不影响记忆本身的读写
          })
        return () => {
          alive = false
        }
      }, [])

      // 版本号:每次刷新递增,用来丢弃乱序返回的旧结果
      const seq = React.useRef(0)

      const load = React.useCallback(
        async (scope) => {
          const mine = ++seq.current
          setLoading(true)
          setErr('')
          try {
            const out = await api('/list?scope=' + encodeURIComponent(scope))
            if (mine !== seq.current) return
            const list = Array.isArray(out && out.rows) ? out.rows : []
            // 给条目打个「现在在哪一层」的标记,卡片不用自己知道当前 tab:
            // - __archived:删除按钮只该在归档页出现
            // - __pending:只有待整理区才有「移入正式条目」
            setRows(
              scope === 'archive'
                ? list.map((r) => ({ ...r, __archived: true }))
                : scope === 'raw'
                  ? list.map((r) => ({ ...r, __pending: true }))
                  : list,
            )
          } catch (error) {
            if (mine !== seq.current) return
            setErr(t('panel.errLoad', { msg: (error && error.message) || '' }))
            setRows([])
          } finally {
            if (mine === seq.current) setLoading(false)
          }
        },
        [t],
      )

      React.useEffect(() => {
        load(tab)
      }, [tab, load])

      const add = async () => {
        const text = draft.trim()
        if (text === '' || busy) return
        setBusy(true)
        setErr('')
        try {
          await api('/remember', { text })
          setDraft('')
          await load(tab)
        } catch (error) {
          setErr(t('panel.errSave', { msg: (error && error.message) || '' }))
        } finally {
          setBusy(false)
        }
      }

      const emptyText =
        tab === 'raw'
          ? t('panel.empty.raw')
          : tab === 'archive'
            ? t('panel.empty.archive')
            : t('panel.empty.organized')

      // ---- 搜索与分组 ----
      // 搜索是纯客户端的:条目本来就已经全拉下来了,再去后端查一遍没有意义,
      // 而且会让「边打字边筛」变成一串请求。子串匹配,大小写不敏感,空格分词全命中。
      const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
      const filtered =
        terms.length === 0
          ? rows
          : rows.filter((row) => {
              const hay = String(row.text || '').toLowerCase()
              return terms.every((term) => hay.includes(term))
            })

      // 紧凑视图按分类分桶。搜索时一律平铺 —— 搜索的目的就是快速定位,
      // 再套一层折叠反而要多点一下。
      const searching = terms.length > 0
      const grouped = searching || view === 'full' ? null : groupByCategory(filtered)

      /** 渲染一条条目。 */
      const cardOf = (row) =>
        React.createElement(MemoryCard, {
          key: row.id,
          row,
          t,
          readOnly: tab === 'archive',
          onChanged: () => load(tab),
        })

      const listNodes = []
      if (loading) {
        listNodes.push(React.createElement('div', { className: 'gm-empty', key: 'loading' }, t('panel.loading')))
      } else if (rows.length === 0) {
        listNodes.push(React.createElement('div', { className: 'gm-empty', key: 'empty' }, emptyText))
      } else if (filtered.length === 0) {
        listNodes.push(React.createElement('div', { className: 'gm-empty', key: 'noHit' }, t('search.none')))
      } else if (grouped === null) {
        for (const row of filtered) listNodes.push(cardOf(row))
      } else {
        for (const group of grouped) {
          const open = expanded[group.category] === true
          listNodes.push(
            React.createElement(
              'div',
              { className: 'gm-group', key: 'g-' + group.category },
              React.createElement(
                'button',
                {
                  className: 'gm-grouphead' + (open ? ' on' : ''),
                  onClick: () =>
                    setExpanded((prev) => ({ ...prev, [group.category]: !open })),
                  'aria-expanded': open,
                },
                React.createElement('span', { className: 'gm-caret' }, open ? '▾' : '▸'),
                React.createElement('span', { className: 'gm-grouptitle' }, categoryLabel(resolveCategory(group.category), t)),
                React.createElement('span', { className: 'gm-badge' }, t('group.count', { n: group.rows.length })),
                group.locked > 0
                  ? React.createElement('span', { className: 'gm-badge locked' }, t('group.lockedCount', { n: group.locked }))
                  : null,
              ),
              open ? React.createElement('div', { className: 'gm-groupbody' }, group.rows.map(cardOf)) : null,
            ),
          )
        }
      }

      return React.createElement(
        'div',
        { className: 'gm-panel' },
        React.createElement('div', { className: 'gm-count' }, t('panel.subtitle')),
        React.createElement(
          'div',
          { className: 'gm-tabs' },
          ['organized', 'raw', 'archive'].map((key) =>
            React.createElement(
              'button',
              { key, className: 'gm-tab' + (tab === key ? ' on' : ''), onClick: () => setTab(key) },
              t('panel.tab.' + key),
            ),
          ),
          React.createElement(
            'button',
            {
              className: 'gm-btn',
              style: { marginLeft: 'auto' },
              disabled: loading,
              onClick: () => load(tab),
            },
            t('panel.refresh'),
          ),
        ),
        // 搜索框 + 视图切换
        React.createElement(
          'div',
          { className: 'gm-row gm-searchrow' },
          React.createElement('input', {
            className: 'gm-search',
            type: 'search',
            value: query,
            placeholder: t('search.placeholder'),
            onChange: (e) => setQuery(e.target.value),
          }),
          query !== ''
            ? React.createElement(
                'button',
                { className: 'gm-btn', onClick: () => setQuery('') },
                t('search.clear'),
              )
            : null,
          React.createElement(
            'div',
            { className: 'gm-viewtoggle' },
            React.createElement(
              'button',
              {
                className: 'gm-btn' + (view === 'compact' ? ' primary' : ''),
                title: t('view.compactTitle'),
                onClick: () => setView('compact'),
              },
              t('view.compact'),
            ),
            React.createElement(
              'button',
              {
                className: 'gm-btn' + (view === 'full' ? ' primary' : ''),
                title: t('view.fullTitle'),
                onClick: () => setView('full'),
              },
              t('view.full'),
            ),
          ),
        ),
        searching && !loading
          ? React.createElement('div', { className: 'gm-count' }, t('search.hits', { n: filtered.length }))
          : null,
        ...listNodes,
        tab === 'organized'
          ? React.createElement(
              'div',
              { className: 'gm-card' },
              React.createElement('textarea', {
                value: draft,
                placeholder: t('panel.addPlaceholder'),
                onChange: (e) => setDraft(e.target.value),
              }),
              React.createElement(
                'div',
                { className: 'gm-row' },
                React.createElement(
                  'button',
                  { className: 'gm-btn primary', disabled: busy || draft.trim() === '', onClick: add },
                  t('panel.add'),
                ),
              ),
            )
          : null,
        err ? React.createElement('div', { className: 'gm-err' }, err) : null,
        React.createElement('div', { className: 'gm-sep' }),
        React.createElement(OptionsBlock, {
          t,
          onEditable: (editable) => setOrganizeRawAll(Boolean(editable) && editable.organizeBatchRawScope === 'all'),
        }),
        React.createElement('div', { className: 'gm-sep' }),
        React.createElement(OrganizeBlock, { t, rawAll: organizeRawAll, onApplied: () => load('organized') }),
        React.createElement('div', { className: 'gm-sep' }),
        React.createElement(RollbackBlock, { t, onRolledBack: () => load('organized') }),
        React.createElement('div', { className: 'gm-sep' }),
        React.createElement(ImportBlock, { t, onImported: () => load('raw') }),
        React.createElement('div', { className: 'gm-sep' }),
        React.createElement(ExportBlock, { t }),
        React.createElement('div', { className: 'gm-sep' }),
        React.createElement('div', { className: 'gm-count' }, t('panel.storePath')),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ensureCss()

        // 中英双语基线一次注册。`locale.register(ns, dicts)` 是宿主认的两参形式。
        ctx.effect(() => ctx.locale.register(NS, DICT), `${NS}: dictionaries`)
        const t = makeT(ctx.locale)

        // 1) 「记住」按钮。order 20 排在官方反馈按钮(10)右边。
        ctx.slots.inject('conversation.chat.assistant-actions', () =>
          ctx.slots.register(
            { name: 'conversation.chat.assistant-actions', id: 'global-memory', order: 20, locale: NS },
            (props) =>
              React.createElement(RememberAction, {
                messageId: props && props.messageId,
                sessionId: (props && (props.sessionId || (props.session && props.session.id))) || '',
                t,
                enabled: true,
              }),
          ),
        )

        // 2) 「全局记忆」设置页。order 24 夹在 agent-persona(22)和 memes(25)之间。
        //    label 传 thunk:宿主每次投影都重读,切语言自动跟随,不必重新注册。
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'agent-memory', order: 24, label: () => t('panel.title'), locale: NS },
            () => React.createElement(MemoryPanel, { t }),
          ),
        )

        // 3) 侧边栏入口 + 主面板页。
        //
        //    两个座位都由宿主自己的 sidebar / layout 插件声明,而这个包在运行时
        //    并不依赖它们,所以两处都走 `slots.inject(seat, cb)`:宿主声明了才
        //    注册,没有就让这个入口直接不存在,不会拖垮整个插件。
        //
        //    分工要说清楚:外壳拥有那一行的按钮、标签、高亮和折叠态,我们只负责
        //    画图标(`sidebar.panellist` 的组件收到 {size, active});主面板按
        //    `main` 槽的 key 分发,点侧边栏时宿主调 layout.selectPanel(id)。
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: MEMORY_PANEL_ID, order: MEMORY_PANEL_ORDER, label: () => t('panel.title'), locale: NS },
            MemoryPanelIcon,
          ),
        )

        ctx.slots.inject('main', () =>
          ctx.slots.register(
            { name: 'main', key: MEMORY_PANEL_ID },
            () => React.createElement(MemoryPage, { t }),
          ),
        )

        // 4) 插件页「设置」标签页里的配置区。key 是包名:宿主按这个 key 把
        //    组件挂到对应插件的页面里,位置在组件行列表上方。
        //    旧版 DSH 没有这个槽时 inject 只是不回调,不会影响其他入口。
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            { name: 'plugins.bundle.config', key: PACKAGE_NAME },
            () => React.createElement(PluginConfigSection, { t }),
          ),
        )
      },
    }
  }
})() })
