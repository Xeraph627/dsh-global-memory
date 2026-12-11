/**
 * DSH 长期记忆插件 —— Web 客户端 bundle。
 *
 * 两件东西:
 *   1. 每条回复下方多一个「记住」按钮(conversation.chat.assistant-actions 插槽)
 *   2. 设置里多一页「Agent 记忆」(settings.section 插槽)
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

    /** 接口前缀,必须和宿主 index.js 里的 API_BASE 一致。 */
    const API_BASE = '/dsh-global-memory-api'

    /** 分类白名单,跟宿主 src/pure.js 的 CATEGORIES 一致。 */
    const CATEGORIES = ['user', 'project', 'rule', 'fact', 'meme', 'other']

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
      '.gm-badge{font-size:11px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}',
      '.gm-badge.locked{color:var(--dsw-alias-brand-primary)}',
      '.gm-err{margin:6px 0 0;color:var(--dsw-alias-label-error, #d9534f);font-size:12px}',
      '.gm-sep{height:1px;background:var(--dsw-alias-border-l1);margin:2px 0}',
      '.gm-org{display:flex;flex-direction:column;gap:8px}',
      '.gm-orgtitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.gm-hint{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
    ]

    /** 注入一次样式表,带标记避免重复。 */
    const ensureCss = () => {
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-plugin-css="dsh-global-memory"]')) return
      const el = document.createElement('style')
      el.setAttribute('data-plugin-css', 'dsh-global-memory')
      el.textContent = CSS.join('\n')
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

        'panel.title': 'Agent 记忆',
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

        'cat.user': '关于主人',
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
        'org.diff': '新增 {added} · 移除 {removed} · 保留 {kept}',
        'org.locked': '另有 {n} 条锁定条目已自动保留',
        'org.dropped': '因过长省略了 {n} 条旧流水',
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
      },
      en: {
        'action.remember': 'Remember',
        'action.remembering': 'Saving…',
        'action.remembered': 'Remembered',
        'action.exists': 'Already saved',
        'action.failed': 'Failed',
        'action.title': 'Save this reply to long-term memory',

        'panel.title': 'Agent memory',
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
        'org.diff': '+{added} · −{removed} · {kept} kept',
        'org.locked': '{n} locked entries kept automatically',
        'org.dropped': '{n} old pending entries skipped (too long)',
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
      const [category, setCategory] = React.useState(
        CATEGORIES.includes(row.category) ? row.category : 'other',
      )
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState('')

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

      const when = Number(row.updatedAt || row.createdAt || 0)
      const timeText = when ? new Date(when).toLocaleString() : ''
      const originText = row.origin === 'user' ? t('panel.fromUser') : t('panel.fromAgent')

      return React.createElement(
        'div',
        { className: 'gm-card' },
        React.createElement(
          'div',
          { className: 'gm-meta' },
          React.createElement('span', { className: 'gm-badge' }, t('cat.' + category)),
          timeText ? React.createElement('span', null, timeText) : null,
          React.createElement('span', null, originText),
          row.locked ? React.createElement('span', { className: 'gm-badge locked' }, t('panel.locked')) : null,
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
                  CATEGORIES.map((c) =>
                    React.createElement('option', { key: c, value: c }, t('cat.' + c)),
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
                      setCategory(CATEGORIES.includes(row.category) ? row.category : 'other')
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
    const OrganizeBlock = ({ t, onApplied }) => {
      const [phase, setPhase] = React.useState('idle')
      const [entries, setEntries] = React.useState([])
      const [meta, setMeta] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const generate = async () => {
        if (busy) return
        setBusy(true)
        setErr('')
        try {
          const out = await api('/organize/draft', {})
          if (out && out.ok) {
            setEntries(Array.isArray(out.draft) ? out.draft : [])
            setMeta(out.meta || null)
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

      const drop = (index) => {
        setEntries((prev) => prev.filter((_, i) => i !== index))
      }

      const apply = async () => {
        if (busy) return
        setBusy(true)
        setErr('')
        try {
          const out = await api('/organize/apply', { entries })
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

      if (phase === 'review') {
        if (meta) {
          const bits = []
          if (meta.diff) {
            bits.push(t('org.diff', { added: meta.diff.added, removed: meta.diff.removed, kept: meta.diff.kept }))
          }
          if (meta.restoredLocked > 0) bits.push(t('org.locked', { n: meta.restoredLocked }))
          if (meta.droppedRaw > 0) bits.push(t('org.dropped', { n: meta.droppedRaw }))
          if (bits.length > 0) {
            children.push(React.createElement('div', { className: 'gm-hint', key: 'meta' }, bits.join(' · ')))
          }
        }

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
                React.createElement(
                  'select',
                  {
                    value: entry.category,
                    onChange: (e) => patch(index, { category: e.target.value }),
                  },
                  CATEGORIES.map((c) =>
                    React.createElement('option', { key: c, value: c }, t('cat.' + c)),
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
            setNote(
              rejected > 0
                ? t('imp.doneRejected', { n: written, m: rejected })
                : t('imp.done', { n: written }),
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
                React.createElement(
                  'select',
                  {
                    value: entry.category,
                    onChange: (e) => patch(index, { category: e.target.value }),
                  },
                  CATEGORIES.map((c) =>
                    React.createElement('option', { key: c, value: c }, t('cat.' + c)),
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

    /** 设置页主体。 */
    const MemoryPanel = ({ t }) => {
      const [tab, setTab] = React.useState('organized')
      const [rows, setRows] = React.useState([])
      const [loading, setLoading] = React.useState(true)
      const [err, setErr] = React.useState('')
      const [draft, setDraft] = React.useState('')
      const [busy, setBusy] = React.useState(false)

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
            setRows(Array.isArray(out && out.rows) ? out.rows : [])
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
        loading
          ? React.createElement('div', { className: 'gm-empty' }, t('panel.loading'))
          : rows.length === 0
            ? React.createElement('div', { className: 'gm-empty' }, emptyText)
            : rows.map((row) =>
                React.createElement(MemoryCard, {
                  key: row.id,
                  row,
                  t,
                  readOnly: tab === 'archive',
                  onChanged: () => load(tab),
                }),
              ),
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
        React.createElement(OrganizeBlock, { t, onApplied: () => load('organized') }),
        React.createElement('div', { className: 'gm-sep' }),
        React.createElement(RollbackBlock, { t, onRolledBack: () => load('organized') }),
        React.createElement('div', { className: 'gm-sep' }),
        React.createElement(ImportBlock, { t, onImported: () => load('raw') }),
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

        // 2) 「Agent 记忆」设置页。order 24 夹在 agent-persona(22)和 memes(25)之间。
        //    label 传 thunk:宿主每次投影都重读,切语言自动跟随,不必重新注册。
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'agent-memory', order: 24, label: () => t('panel.title'), locale: NS },
            () => React.createElement(MemoryPanel, { t }),
          ),
        )
      },
    }
  }
})() })
