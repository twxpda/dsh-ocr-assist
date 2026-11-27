/**
 * Paste-time OCR card.
 *
 * Intercepts an image pasted into the composer, sends the bytes to the Host,
 * and shows one decision in the composer dock: read it as text, or send the
 * original picture. Either way the next step is the normal message — no second
 * paste, no separate workflow.
 */
window.__ModuleLoader__.load({
  id: '@local/ocr-assist',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    let state = { pending: false, item: null, error: null }
    const subscribers = new Set()
    let bypass = false

    const publish = () => { for (const fn of subscribers) fn(state) }
    const set = (patch) => { state = { ...state, ...patch }; publish() }

    async function post(route, body) {
      const response = await fetch('/ocr-assist' + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      if (!text) {
        throw new Error(`接口无响应（HTTP ${response.status}），插件可能未加载或需要重启 DSH`)
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error(`接口返回的不是 JSON（HTTP ${response.status}）：${text.slice(0, 120)}`)
      }
      if (!response.ok && parsed.ok !== false) parsed.ok = false
      return parsed
    }

    function editor() {
      return document.querySelector('[data-composer-card] [contenteditable="true"]')
    }

    function dispatchPaste(target, fill) {
      const data = new DataTransfer()
      fill(data)
      bypass = true
      try {
        target.dispatchEvent(new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }))
      } finally {
        setTimeout(() => { bypass = false }, 0)
      }
    }

    /** Browsers put the page URL of a copied image in text/html or text/uri-list. */
    function sourceUrlOf(clipboard) {
      try {
        const html = clipboard.getData('text/html') ?? ''
        const fromHtml = /<img[^>]+src=["']([^"']+)["']/i.exec(html)?.[1]
        if (fromHtml) return fromHtml
        const uri = (clipboard.getData('text/uri-list') ?? '').split('\n')[0].trim()
        if (/^https?:\/\//i.test(uri)) return uri
        const plain = (clipboard.getData('text/plain') ?? '').trim()
        if (/^https?:\/\/\S+$/i.test(plain)) return plain
      } catch {
        // clipboard formats differ per browser; absence is normal
      }
      return ''
    }

    async function onPaste(event) {
      if (bypass) return
      const target = event.target
      if (!(target instanceof Element) || target.closest('[data-composer-card]') === null) return
      const clipboard = event.clipboardData
      if (!clipboard) return
      const file = [...clipboard.files].find((f) => f.type.startsWith('image/'))
      if (!file) return

      event.preventDefault()
      event.stopPropagation()
      set({ pending: true, item: null, error: null })

      try {
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
          reader.onerror = () => reject(reader.error ?? new Error('read failed'))
          reader.readAsDataURL(file)
        })
        const result = await post('/intake', { type: file.type, data: base64 })
        if (!result.ok) throw new Error(result.error ?? 'intake failed')
        set({ pending: false, item: { file, path: result.path, probe: result.probe, source: result.source, sourceUrl: sourceUrlOf(clipboard) } })
      } catch (error) {
        set({ pending: false, error: String(error?.message ?? error) })
      }
    }

    async function readAsText() {
      const item = state.item
      if (!item) return
      set({ pending: true, error: null })
      try {
        const result = await post('/read', { path: item.path })
        if (!result.ok) throw new Error(result.error ?? 'ocr failed')
        const target = editor()
        if (!target) throw new Error('composer not found')
        const body = item.sourceUrl ? `来源：${item.sourceUrl}\n\n${result.text}` : result.text
        dispatchPaste(target, (data) => data.setData('text/plain', body))
        if (item.source === 'clipboard') await post('/discard', { path: item.path })
        set({ pending: false, item: null })
      } catch (error) {
        set({ pending: false, error: String(error?.message ?? error) })
      }
    }

    async function sendOriginal() {
      const item = state.item
      if (!item) return
      const target = editor()
      if (!target) { set({ error: 'composer not found' }); return }
      dispatchPaste(target, (data) => data.items.add(item.file))
      if (item.source === 'clipboard') await post('/discard', { path: item.path })
      set({ item: null, pending: false, error: null })
    }

    async function dismiss() {
      const item = state.item
      if (item?.source === 'clipboard') await post('/discard', { path: item.path })
      set({ item: null, pending: false, error: null })
    }

    const wrap = {
      margin: '0 auto 8px',
      maxWidth: 720,
      padding: '10px 12px',
      borderRadius: 10,
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-specific-menu, #fff)',
      color: 'var(--dsw-alias-text-primary, #111)',
      fontSize: 13,
      lineHeight: 1.5,
      display: 'flex',
      gap: 10,
      alignItems: 'center',
      flexWrap: 'wrap',
    }
    const button = {
      padding: '4px 10px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'transparent',
      color: 'inherit',
      fontSize: 13,
      cursor: 'pointer',
    }
    const primary = { ...button, borderColor: 'var(--dsw-alias-brand-primary, #247bbf)', color: 'var(--dsw-alias-brand-primary, #247bbf)' }

    function Card() {
      const [snapshot, setSnapshot] = React.useState(state)
      React.useEffect(() => {
        const fn = (value) => setSnapshot(value)
        subscribers.add(fn)
        fn(state)
        return () => { subscribers.delete(fn) }
      }, [])

      if (snapshot.pending && !snapshot.item) {
        return h('div', { style: wrap }, h('span', null, '正在本地识别图片…'))
      }
      if (snapshot.error) {
        return h('div', { style: wrap },
          h('span', { style: { color: 'var(--dsw-alias-text-danger, #c0392b)' } }, 'OCR 失败：' + snapshot.error),
          h('button', { style: button, onClick: () => set({ error: null, item: null }) }, '关闭'))
      }
      const item = snapshot.item
      if (!item) return null
      const probe = item.probe ?? {}
      const heavy = probe.verdict === 'text-heavy'
      const where = item.sourceUrl ? '来源链接已记录' : (item.source === 'file' ? '原文件' : '临时副本')
      const summary = heavy
        ? `图片文字为主（${probe.chars ?? 0} 字 / 覆盖率 ${((probe.coverage ?? 0) * 100).toFixed(1)}%），识别成文字可省词元`
        : `图片文字较少（${probe.chars ?? 0} 字），识别的收益有限`

      return h('div', { style: wrap },
        h('span', { style: { flex: '1 1 260px' } }, summary + ` · ${where}`),
        h('button', { style: primary, disabled: snapshot.pending, onClick: readAsText }, '识别成文字'),
        h('button', { style: button, disabled: snapshot.pending, onClick: sendOriginal }, '发送原图'),
        h('button', { style: button, disabled: snapshot.pending, onClick: dismiss }, '取消'))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'ocr-assist-card',
          order: 20,
        }, Card))

        ctx.effect(() => {
          document.addEventListener('paste', onPaste, true)
          return () => document.removeEventListener('paste', onPaste, true)
        })
      },
    }
  },
})
