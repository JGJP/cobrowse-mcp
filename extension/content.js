// Injected on demand into every frame an agent touches. Exposes page reading and input simulation
// to the background script as globalThis.__cobrowse.
(() => {
  if (globalThis.__cobrowse) return

  // Refs carry a per-document tag so one from a previous page can't silently hit a different element here.
  const letter = () => String.fromCharCode(97 + Math.floor(Math.random() * 26))
  const frameId = browser.runtime.getFrameId(window)
  const prefix = `${frameId ? `f${frameId}` : ''}${letter()}${letter()}`
  const refs = new Map()
  const ids = new WeakMap()
  let counter = 0

  const refOf = el => {
    let n = ids.get(el)
    if (!n) {
      n = ++counter
      ids.set(el, n)
      refs.set(n, new WeakRef(el))
    }
    return prefix + n
  }

  // No timers in here: agents mostly work in background tabs, where Firefox throttles them to a crawl.
  const clean = s => (s ?? '').replace(/\s+/g, ' ').trim()
  const clip = (s, max) => (s.length > max ? `${s.slice(0, max)}…` : s)
  // Firefox lets content scripts see closed shadow roots too.
  const shadowOf = el => el.openOrClosedShadowRoot ?? el.shadowRoot

  function* deepElements(root = document) {
    for (const el of root.querySelectorAll('*')) {
      yield el
      const shadow = shadowOf(el)
      if (shadow) yield* deepElements(shadow)
    }
  }

  function deepQuery(selector) {
    const hit = document.querySelector(selector)
    if (hit) return hit
    for (const el of deepElements()) {
      const found = shadowOf(el)?.querySelector(selector)
      if (found) return found
    }
    return null
  }

  function resolve({ ref, selector }) {
    if (ref) {
      const el = ref.startsWith(prefix) ? refs.get(Number(ref.slice(prefix.length)))?.deref() : null
      if (!el?.isConnected) throw new Error(`Element ${ref} is gone — take a new snapshot.`)
      return el
    }
    if (selector) {
      const el = deepQuery(selector)
      if (!el) throw new Error(`No element matches selector "${selector}".`)
      return el
    }
    throw new Error('Pass a ref (from snapshot or find) or a CSS selector.')
  }

  // Node.contains, but seeing through shadow roots.
  function within(ancestor, node) {
    for (; node; node = node.parentNode ?? node.host) if (node === ancestor) return true
    return false
  }

  function deepActive() {
    let el = document.activeElement
    while (shadowOf(el)?.activeElement) el = shadowOf(el).activeElement
    return el
  }

  function elementAt(x, y) {
    let el = document.elementFromPoint(x, y)
    for (let inner; (inner = shadowOf(el)?.elementFromPoint(x, y)) && inner !== el; ) el = inner
    return el
  }

  // ---------------------------------------------------------------- snapshot

  const SKIP = new Set('SCRIPT STYLE NOSCRIPT TEMPLATE HEAD META LINK BR WBR SOURCE TRACK PARAM'.split(' '))
  const LEAF = new Set('INPUT TEXTAREA SELECT IMG SVG IFRAME FRAME CANVAS VIDEO AUDIO OBJECT EMBED'.split(' '))
  const TAG_ROLES = {
    BUTTON: 'button', TEXTAREA: 'textbox', IMG: 'img', SVG: 'img', NAV: 'navigation', MAIN: 'main',
    FORM: 'form', TABLE: 'table', TR: 'row', TD: 'cell', TH: 'columnheader', UL: 'list', OL: 'list',
    LI: 'listitem', DIALOG: 'dialog', SUMMARY: 'button', IFRAME: 'iframe', FRAME: 'iframe',
    PROGRESS: 'progressbar', ARTICLE: 'article', ASIDE: 'complementary', FOOTER: 'contentinfo',
    HEADER: 'banner', FIELDSET: 'group', DETAILS: 'group', VIDEO: 'video', AUDIO: 'audio',
    CANVAS: 'canvas', OPTION: 'option', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading',
    H5: 'heading', H6: 'heading',
  }
  const INPUT_ROLES = {
    checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox',
    button: 'button', submit: 'button', reset: 'button', image: 'button', file: 'filechooser',
  }
  const INTERACTIVE_ROLES = new Set(
    'button link textbox checkbox radio combobox listbox slider spinbutton searchbox switch tab menuitem menuitemcheckbox menuitemradio option treeitem filechooser'.split(' '),
  )
  // Roles whose text content is their name, so children need not be repeated.
  const NAMED_BY_CONTENT = new Set([...INTERACTIVE_ROLES, 'heading', 'clickable', 'columnheader'])
  const CELLS = new Set(['cell', 'gridcell', 'columnheader', 'rowheader'])
  const TEXT_LIKE = new Set(['text', 'search', 'url', 'tel', 'password', 'email', 'number'])

  const tagOf = el => el.tagName.toUpperCase()

  function roleOf(el) {
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0]
    if (explicit && explicit !== 'presentation' && explicit !== 'none') return explicit
    const tag = tagOf(el)
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : null
    if (tag === 'INPUT') return INPUT_ROLES[el.type] ?? 'textbox'
    if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox'
    if (tag === 'SECTION') return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : null
    return TAG_ROLES[tag] ?? (isEditableRoot(el) ? 'textbox' : null)
  }

  const isEditableRoot = el => el.isContentEditable && !el.parentElement?.isContentEditable

  function isInteractive(el, role, style, parentCursor) {
    const tag = tagOf(el)
    if (tag === 'INPUT') return el.type !== 'hidden'
    if (tag === 'A') return el.hasAttribute('href')
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true
    if (INTERACTIVE_ROLES.has(role) || el.hasAttribute('onclick') || el.getAttribute('draggable') === 'true') return true
    if (el.hasAttribute('tabindex') && el.tabIndex >= 0) return true
    return style.cursor === 'pointer' && parentCursor !== 'pointer'
  }

  // A label's own words, without the text of controls nested inside it.
  const labelText = node =>
    node.nodeType === Node.TEXT_NODE ? node.nodeValue : /^(SELECT|TEXTAREA|INPUT|BUTTON)$/.test(node.tagName) ? '' : [...node.childNodes].map(labelText).join('')

  function labelOf(el) {
    const ids = el.getAttribute('aria-labelledby')
    if (ids) {
      const text = clean(ids.split(/\s+/).map(id => el.getRootNode().getElementById?.(id)?.textContent).join(' '))
      if (text) return text
    }
    const tag = tagOf(el)
    return clean(
      el.getAttribute('aria-label') ||
        (el.labels?.length && [...el.labels].map(labelText).join(' ')) ||
        (tag === 'IMG' && el.alt) ||
        (tag === 'SVG' && el.querySelector('title')?.textContent) ||
        (tag === 'FIELDSET' && el.querySelector('legend')?.textContent) ||
        (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type) && (el.value || el.type)) ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        ((tag === 'IFRAME' || tag === 'FRAME') && el.name) ||
        '',
    )
  }

  const describe = el => {
    const name = labelOf(el) || clean(el.innerText ?? el.textContent)
    return `${roleOf(el) ?? tagOf(el).toLowerCase()}${name ? ` "${clip(name, 60)}"` : ''}`
  }

  function attrsOf(el, role, style) {
    const tag = tagOf(el)
    const attrs = []
    const add = (key, value) => attrs.push(value === undefined ? key : `${key}=${value}`)
    const aria = name => el.getAttribute(`aria-${name}`)

    if (role === 'heading') add('level', aria('level') ?? tag[1])
    if (tag === 'A' && el.hasAttribute('href')) {
      const href = el.href.startsWith(location.origin) ? el.href.slice(location.origin.length) : el.href
      add('href', clip(href, 100))
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (tag === 'INPUT' && !['text', 'checkbox', 'radio'].includes(el.type)) add('type', el.type)
      if (el.type === 'checkbox' || el.type === 'radio') el.checked && add('checked')
      else if (el.type === 'file') el.files.length && add('files', JSON.stringify([...el.files].map(f => f.name).join(', ')))
      else if (el.value) add('value', el.type === 'password' ? '"••••"' : JSON.stringify(clip(el.value, 100)))
      if (el.readOnly) add('readonly')
    }
    if (tag === 'SELECT') add('value', JSON.stringify([...el.selectedOptions].map(o => clean(o.textContent)).join(', ')))
    if (tag === 'OPTION' && el.selected) add('selected')
    if (tag === 'DETAILS' && el.open) add('open')
    if (isEditableRoot(el)) add('editable')
    if (el.getAttribute('draggable') === 'true') add('draggable')
    if (el.disabled || aria('disabled') === 'true') add('disabled')
    if (el.required || aria('required') === 'true') add('required')
    for (const state of ['checked', 'expanded', 'selected', 'pressed', 'current', 'invalid', 'haspopup']) {
      const value = aria(state)
      if (value && value !== 'false') add(state, value === 'true' ? undefined : value)
      else if (value && state === 'expanded') add('collapsed')
    }
    if (el === deepActive() && el !== document.body) add('focused')
    if (
      el !== document.body &&
      /auto|scroll/.test(style.overflowY + style.overflowX) &&
      (el.scrollHeight > el.clientHeight + 10 || el.scrollWidth > el.clientWidth + 10)
    )
      add('scrollable')
    return attrs
  }

  const textOf = nodes => clean(nodes.map(n => n.text ?? ([n.name, textOf(n.children)].filter(Boolean).join(' '))).join(' '))
  const hasRef = nodes => nodes.some(n => n.ref || n.frame || (n.children && hasRef(n.children)))

  function childNodesOf(el) {
    const tag = tagOf(el)
    if (tag === 'SLOT') {
      const assigned = el.assignedNodes({ flatten: true })
      if (assigned.length) return assigned
    }
    return (shadowOf(el) ?? el).childNodes
  }

  function mergeText(nodes) {
    const out = []
    for (const node of nodes) {
      const last = out.at(-1)
      if (node.text !== undefined && !node.block && last?.text !== undefined && !last.block) last.text += ` ${node.text}`
      else out.push(node)
    }
    return out
  }

  // Returns the list of snapshot nodes an element contributes: itself, or its hoisted children.
  function build(node, opts, parentCursor) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = clean(node.nodeValue)
      return text ? [{ text }] : []
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return []
    const el = node
    const tag = tagOf(el)
    if (SKIP.has(tag) || el.hasAttribute('data-cobrowse') || el.getAttribute('aria-hidden') === 'true') return []
    const style = getComputedStyle(el)
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return []
    // checkVisibility also catches content-visibility (closed <details>), but calls boxless display:contents hidden.
    if (style.display !== 'contents' && !el.checkVisibility()) return []
    if (opts.viewportOnly) {
      const r = el.getBoundingClientRect()
      if (r.width && r.height && (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth)) return []
    }

    const role = roleOf(el)
    const interactive = isInteractive(el, role, style, parentCursor)
    const attrs = attrsOf(el, role, style)
    let children = []
    if (tag === 'SELECT') {
      const options = [...el.options]
      children = options.slice(0, 40).map(o => ({ role: 'option', name: clean(o.textContent), attrs: o.selected ? ['selected'] : [], children: [] }))
      if (options.length > 40) children.push({ text: `… ${options.length - 40} more options` })
    } else if (isEditableRoot(el)) {
      const text = clean(el.innerText)
      if (text) children = [{ text: clip(text, 200) }]
    } else if (!LEAF.has(tag)) {
      // A label's text becomes the name of its control, so only keep nested controls.
      const skipText = tag === 'LABEL' && el.control
      for (const child of childNodesOf(el)) {
        if (skipText && child.nodeType === Node.TEXT_NODE) continue
        children.push(...build(child, opts, style.cursor))
      }
      children = mergeText(children)
    }

    const targetable = interactive || attrs.includes('scrollable')
    if (!role && !targetable) {
      // Generic container: hoist children, keeping block-level text from merging with its siblings.
      if (!/^(inline|contents)/.test(style.display) && children.length === 1 && children[0].text !== undefined) children[0].block = true
      return children
    }

    const out = { role: role ?? (style.cursor === 'pointer' || el.hasAttribute('onclick') ? 'clickable' : 'generic'), attrs, children }
    out.name = labelOf(el)
    if (targetable) out.ref = refOf(el)
    if (tag === 'IFRAME' || tag === 'FRAME') out.frame = browser.runtime.getFrameId(el)
    if (NAMED_BY_CONTENT.has(out.role) && tag !== 'SELECT' && !isEditableRoot(el) && !hasRef(children)) {
      out.name ||= clip(textOf(children), 120)
      out.children = []
    }
    for (const child of out.children) if (child.text !== undefined) child.text = clip(child.text, 300)
    // Structure without content is noise.
    if (!out.ref && !out.frame && !out.name && !out.children.length && !CELLS.has(role)) return []
    return [out]
  }

  function render(node, depth, lines) {
    const pad = '  '.repeat(depth)
    if (node.text !== undefined) return lines.push(`${pad}- text: ${node.text}`)
    let line = `${pad}- ${node.role}`
    if (node.name) line += ` ${JSON.stringify(node.name)}`
    if (node.ref) line += ` [ref=${node.ref}]`
    if (node.frame) line += ` [frame=f${node.frame}]`
    for (const attr of node.attrs) line += ` [${attr}]`
    const kids = node.children
    if (node.role === 'row' && kids.length && kids.every(k => k.children?.every(c => c.text !== undefined) && !k.ref)) {
      return lines.push(`${line}: ${kids.map(k => k.name || textOf(k.children)).join(' | ')}`)
    }
    if (kids.length === 1 && kids[0].text !== undefined) return lines.push(`${line}: ${kids[0].text}`)
    lines.push(line)
    for (const kid of kids) render(kid, depth + 1, lines)
  }

  const flatten = nodes => nodes.flatMap(n => (n.text !== undefined ? [] : [...(n.ref || n.frame ? [{ ...n, children: [] }] : []), ...flatten(n.children)]))

  function snapshot(opts = {}) {
    const root = opts.selector ? resolve(opts) : document.body ?? document.documentElement
    let nodes = build(root, opts)
    if (opts.interactiveOnly) nodes = flatten(nodes)
    const lines = []
    for (const node of mergeText(nodes)) render(node, 0, lines)
    const page = document.scrollingElement ?? document.documentElement
    return {
      text: lines.join('\n'),
      scroll: { y: Math.round(scrollY), height: page.scrollHeight, viewport: innerHeight },
    }
  }

  function find({ text, limit = 30 }) {
    const needle = text.toLowerCase()
    const hits = []
    for (const el of deepElements()) {
      if (SKIP.has(tagOf(el)) || !el.checkVisibility?.({ visibilityProperty: true })) continue
      const own = [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.nodeValue).join(' ')
      const haystack = [own, el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('title'), el.alt, el.type === 'password' ? '' : el.value]
      if (!haystack.some(s => typeof s === 'string' && s.toLowerCase().includes(needle))) continue
      hits.push(`- ${describe(el)} [ref=${refOf(el)}]`)
      if (hits.length >= limit) break
    }
    return hits.length ? hits.join('\n') : `Nothing on the page matches "${text}".`
  }

  function slice(full, { offset = 0, maxChars = 20000 }) {
    const part = full.slice(offset, offset + maxChars)
    const end = offset + part.length
    return end < full.length ? `${part}\n\n[Showing ${offset}–${end} of ${full.length} chars — pass offset=${end} for more]` : part
  }

  const getText = p => slice((p.selector || p.ref ? resolve(p) : document.body).innerText, p)
  const getHtml = p => slice((p.selector || p.ref ? resolve(p) : document.documentElement).outerHTML, p)

  function check({ text, textGone, selector }) {
    const body = document.body?.innerText ?? ''
    if (text && !body.includes(text)) return false
    if (textGone && body.includes(textGone)) return false
    if (selector && !deepQuery(selector)?.checkVisibility()) return false
    return true
  }

  function rect(p) {
    if (!p.ref && !p.selector) {
      const page = document.scrollingElement ?? document.documentElement
      return { x: 0, y: 0, width: page.scrollWidth, height: Math.min(page.scrollHeight, 16000) }
    }
    const r = resolve(p).getBoundingClientRect()
    return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }
  }

  // ----------------------------------------------------------------- actions

  let hovered = null

  function flash(el) {
    clearHighlight()
    if (document.hidden) return
    const r = el.getBoundingClientRect()
    const box = document.createElement('div')
    box.setAttribute('data-cobrowse', '')
    box.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;left:${r.left - 3}px;top:${r.top - 3}px;width:${r.width + 6}px;height:${r.height + 6}px;box-sizing:border-box;border:2px solid #7c5cff;border-radius:6px;box-shadow:0 0 0 4px #7c5cff33;transition:opacity .4s;`
    document.documentElement.append(box)
    setTimeout(() => (box.style.opacity = '0'), 400)
    setTimeout(() => box.remove(), 800)
  }

  function clearHighlight() {
    for (const el of document.querySelectorAll('[data-cobrowse]')) el.remove()
  }

  // Tells the page hook that dialogs opened in the next few seconds were caused by the agent.
  const arm = () => window.dispatchEvent(new CustomEvent('__cobrowse_arm'))

  function prepare(el, p) {
    if (el.disabled) throw new Error(`${describe(el)} is disabled.`)
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    arm()
    if (p.highlight) flash(el)
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  }

  const modifierInit = (modifiers = []) => ({
    altKey: modifiers.includes('Alt'),
    ctrlKey: modifiers.includes('Control'),
    metaKey: modifiers.includes('Meta'),
    shiftKey: modifiers.includes('Shift'),
  })

  function mouse(el, type, { x, y }, extra = {}) {
    const init = {
      bubbles: !/enter|leave/.test(type), cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x + (window.mozInnerScreenX ?? 0), screenY: y + (window.mozInnerScreenY ?? 0),
      button: 0, buttons: 0, ...extra,
    }
    const event = type.startsWith('pointer')
      ? new PointerEvent(type, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true })
      : new MouseEvent(type, init)
    return el.dispatchEvent(event)
  }

  function moveTo(el, at, extra) {
    if (hovered !== el) {
      if (hovered?.isConnected) for (const type of ['pointerout', 'pointerleave', 'mouseout', 'mouseleave']) mouse(hovered, type, at, extra)
      for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter']) mouse(el, type, at, extra)
      hovered = el
    }
    mouse(el, 'pointermove', at, extra)
    mouse(el, 'mousemove', at, extra)
  }

  const FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]'

  // A document without system focus — every background tab — moves focus silently. Pages then miss
  // their focus handlers, and keyboard-shortcut extensions take typing for commands, so the events
  // the browser withheld are fired by hand.
  function focus(el) {
    const previous = deepActive()
    if (el) el.focus({ preventScroll: true })
    else previous?.blur?.()
    const now = deepActive()
    if (document.hasFocus() || now === previous) return
    const fire = (target, type, relatedTarget) => target.dispatchEvent(new FocusEvent(type, { bubbles: /in|out/.test(type), composed: true, relatedTarget }))
    if (previous && previous !== document.body) for (const type of ['blur', 'focusout']) fire(previous, type, el)
    if (now && now !== document.body) for (const type of ['focus', 'focusin']) fire(now, type, previous)
  }

  const focusFor = el => focus(el.closest(FOCUSABLE))

  function clickAt(el, at, { button = 'left', doubleClick, modifiers } = {}) {
    const code = { left: 0, middle: 1, right: 2 }[button]
    const extra = { ...modifierInit(modifiers), button: code }
    const held = { ...extra, buttons: { left: 1, middle: 4, right: 2 }[button] }
    moveTo(el, at, extra)

    const link = el.closest('a[href]')
    const newTab = link && button !== 'right' && (link.target === '_blank' || button === 'middle' || extra.metaKey || extra.ctrlKey)
    let open
    // Untrusted clicks can't open new tabs (popup blocker), so the background script opens them instead.
    const intercept = e => {
      if (!e.defaultPrevented) open = link.href
      e.preventDefault()
    }
    if (newTab) window.addEventListener(button === 'middle' ? 'auxclick' : 'click', intercept, { once: true })

    for (let count = 1; count <= (doubleClick ? 2 : 1); count++) {
      mouse(el, 'pointerdown', at, { ...held, detail: count })
      if (mouse(el, 'mousedown', at, { ...held, detail: count })) focusFor(el)
      mouse(el, 'pointerup', at, { ...extra, detail: count })
      mouse(el, 'mouseup', at, { ...extra, detail: count })
      if (button === 'right') mouse(el, 'contextmenu', at, extra)
      else mouse(el, button === 'middle' ? 'auxclick' : 'click', at, { ...extra, detail: count })
    }
    if (doubleClick) mouse(el, 'dblclick', at, { ...extra, detail: 2 })
    window.removeEventListener('click', intercept)
    window.removeEventListener('auxclick', intercept)
    return open
  }

  // Text goes where the pointer was last pressed. Keyboard-shortcut extensions go by that as well:
  // without the press they take the keystrokes that follow for their own commands.
  let entered
  function enter(el, at) {
    if (entered !== deepActive() || !within(entered, el)) clickAt(el, at)
    entered = deepActive()
  }

  function click(p) {
    let el, at
    if (p.x !== undefined) {
      at = { x: p.x, y: p.y }
      el = elementAt(p.x, p.y)
      if (!el) throw new Error(`Nothing at ${p.x},${p.y} — coordinates are viewport CSS pixels.`)
      const tag = tagOf(el)
      if (tag === 'IFRAME' || tag === 'FRAME') {
        const r = el.getBoundingClientRect()
        return { frame: browser.runtime.getFrameId(el), x: p.x - r.left - el.clientLeft, y: p.y - r.top - el.clientTop }
      }
      arm()
      if (p.highlight) flash(el)
    } else {
      el = resolve(p)
      at = prepare(el, p)
    }
    if (tagOf(el) === 'OPTION') {
      const select = el.closest('select')
      el.selected = true
      changed(select)
      return { text: `Selected ${describe(el)}` }
    }
    // Events land on the innermost element under the pointer, like a real click would.
    const top = elementAt(at.x, at.y)
    const target = top && within(el, top) ? top : el
    const covered = top && !within(el, top) && !within(top, el)
    const text = `${p.doubleClick ? 'Double-clicked' : 'Clicked'} ${describe(el)}${covered ? ` (it was covered by ${describe(top)}, clicked through)` : ''}`
    return { text, open: clickAt(target, at, p) }
  }

  function hover(p) {
    const el = resolve(p)
    moveTo(el, prepare(el, p))
    return { text: `Hovering ${describe(el)}` }
  }

  function changed(el) {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function selectContents(el) {
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  }

  // Inserts at the caret. execCommand goes through the editor so frameworks see genuine input events;
  // the manual path covers unfocused documents and input types without a text selection.
  function insertText(el, text) {
    if (document.execCommand('insertText', false, text)) return
    if (el.isContentEditable) {
      const range = getSelection().getRangeAt(0)
      range.deleteContents()
      range.insertNode(document.createTextNode(text))
      getSelection().collapseToEnd()
    } else if (el.selectionStart !== null && el.selectionStart !== undefined) {
      el.setRangeText(text, el.selectionStart, el.selectionEnd, 'end')
    } else {
      el.value += text
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }))
  }

  function setValue(el, value) {
    const tag = tagOf(el)
    if (tag === 'SELECT') {
      const wanted = [value].flat().map(String)
      const options = [...el.options]
      const hits = wanted.map(w => options.find(o => o.value === w || clean(o.textContent) === w) ?? options.find(o => clean(o.textContent).toLowerCase().includes(w.toLowerCase())))
      const missing = wanted.filter((_, i) => !hits[i])
      if (missing.length) throw new Error(`No option ${missing.map(m => `"${m}"`).join(', ')} in ${describe(el)}. Options: ${options.map(o => clean(o.textContent)).join(' | ')}`)
      for (const option of options) option.selected = hits.includes(option)
      return changed(el)
    }
    if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      const want = value === true || value === 'true' || value === 'on'
      if (el.checked !== want) clickAt(el, prepare(el, {}))
      return
    }
    if (tag === 'INPUT' && el.type === 'file') throw new Error('Use upload_file for file inputs.')
    enter(el, prepare(el, {}))
    value = String(value)
    if (isEditableRoot(el) || el.isContentEditable) {
      selectContents(el)
      if (value) insertText(el, value)
      else document.execCommand('delete')
      return
    }
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') throw new Error(`${describe(el)} can't be filled — it is not an input, select or editable element.`)
    if (tag === 'TEXTAREA' || TEXT_LIKE.has(el.type)) {
      el.select()
      if (value ? document.execCommand('insertText', false, value) : document.execCommand('delete')) {
        if (el.value === value) return el.dispatchEvent(new Event('change', { bubbles: true }))
      }
    }
    // Through Xray vision this is the native setter, so framework-level overrides (React) still notice the change.
    el.value = value
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function fill(p) {
    const fields = p.fields ?? [p]
    const done = []
    for (const field of fields) {
      const el = resolve(field)
      prepare(el, p)
      setValue(el, field.value)
      done.push(describe(el))
    }
    if (p.submit) key(deepActive(), 'Enter')
    return { text: `Filled ${done.join(', ')}${p.submit ? ' and pressed Enter' : ''}` }
  }

  const KEYS = {
    Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39,
    ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45, Space: 32,
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i])),
  }
  const MODIFIERS = { Control: 'Control', Ctrl: 'Control', Alt: 'Alt', Option: 'Alt', Shift: 'Shift', Meta: 'Meta', Cmd: 'Meta', Command: 'Meta' }

  function parseKey(combo) {
    const parts = combo === '+' ? ['+'] : combo.split('+').map(s => s || '+')
    const name = parts.pop()
    const modifiers = parts.map(m => {
      if (!MODIFIERS[m]) throw new Error(`Unknown modifier "${m}" in "${combo}".`)
      return MODIFIERS[m]
    })
    if (name === 'Space' || name === ' ') return { key: ' ', code: 'Space', keyCode: 32, modifiers }
    if (KEYS[name]) return { key: name, code: name, keyCode: KEYS[name], modifiers }
    if ([...name].length !== 1) throw new Error(`Unknown key "${name}". Use names like Enter, Tab, Escape, ArrowDown, or a single character.`)
    const upper = name.toUpperCase()
    const code = /[A-Z]/.test(upper) ? `Key${upper}` : /\d/.test(name) ? `Digit${name}` : ''
    return { key: name, code, keyCode: upper.charCodeAt(0), modifiers }
  }

  function tabbables() {
    return [...deepElements()].filter(el => el.matches(FOCUSABLE) && el.tabIndex >= 0 && !el.disabled && el.checkVisibility?.({ visibilityProperty: true }))
  }

  const isTextEntry = el => el.isContentEditable || tagOf(el) === 'TEXTAREA' || (tagOf(el) === 'INPUT' && (TEXT_LIKE.has(el.type) || ['date', 'time', 'datetime-local', 'month', 'week'].includes(el.type)))

  // What the browser would have done for a trusted key press, as far as pages commonly depend on it.
  function keyDefault(el, { key: k, modifiers }) {
    const tag = tagOf(el)
    const command = modifiers.includes('Meta') || modifiers.includes('Control')
    const editable = isTextEntry(el)
    if (command) {
      if (k.toLowerCase() === 'a' && editable) el.select ? el.select() : selectContents(el)
      return
    }
    if (k.length === 1 && editable) {
      if (el.dispatchEvent(new KeyboardEvent('keypress', { key: k, charCode: k.charCodeAt(0), keyCode: k.charCodeAt(0), bubbles: true, cancelable: true, composed: true, view: window }))) insertText(el, k)
      return
    }
    const at = () => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    }
    switch (k) {
      case 'Enter':
        if (tag === 'TEXTAREA') insertText(el, '\n')
        else if (el.isContentEditable) document.execCommand(modifiers.includes('Shift') ? 'insertLineBreak' : 'insertParagraph')
        else if (tag === 'INPUT' && el.form && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file'].includes(el.type)) {
          const submitter = [...el.form.elements].find(e => !e.disabled && (e.type === 'submit' || e.type === 'image'))
          if (submitter) clickAt(submitter, at())
          else el.form.requestSubmit()
        } else if (['BUTTON', 'A', 'SUMMARY'].includes(tag) || ['button', 'link', 'menuitem', 'tab', 'option'].includes(roleOf(el))) clickAt(el, at())
        break
      case ' ':
        if (['BUTTON', 'SUMMARY', 'INPUT'].includes(tag) || INTERACTIVE_ROLES.has(roleOf(el))) clickAt(el, at())
        else scrollBy({ top: innerHeight * 0.9 })
        break
      case 'Tab': {
        const list = tabbables()
        const next = list[(list.indexOf(el) + (modifiers.includes('Shift') ? -1 : 1) + list.length) % list.length]
        if (next) focus(next)
        break
      }
      case 'Backspace':
      case 'Delete':
        if (editable && !document.execCommand(k === 'Delete' ? 'forwardDelete' : 'delete') && el.value !== undefined) {
          const start = el.selectionStart ?? el.value.length
          const end = el.selectionEnd ?? start
          const from = start === end && k === 'Backspace' ? Math.max(0, start - 1) : start
          const to = start === end && k === 'Delete' ? end + 1 : end
          el.value = el.value.slice(0, from) + el.value.slice(to)
          el.setSelectionRange?.(from, from)
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }))
        }
        break
      case 'PageDown':
      case 'PageUp':
        if (!editable) scrollBy({ top: innerHeight * (k === 'PageDown' ? 0.9 : -0.9) })
        break
      case 'Home':
      case 'End':
        if (!editable) scrollTo({ top: k === 'Home' ? 0 : document.documentElement.scrollHeight })
        break
    }
  }

  function key(el, combo) {
    const parsed = parseKey(combo)
    const init = { key: parsed.key, code: parsed.code, keyCode: parsed.keyCode, which: parsed.keyCode, bubbles: true, cancelable: true, composed: true, view: window, ...modifierInit(parsed.modifiers) }
    arm()
    if (el.dispatchEvent(new KeyboardEvent('keydown', init))) keyDefault(el, parsed)
    // Focus may have moved (Tab, Enter on a link…); keyup goes wherever it is now.
    ;(el.isConnected ? el : document.body).dispatchEvent(new KeyboardEvent('keyup', init))
  }

  function press(p) {
    const targeted = p.ref || p.selector
    const el = targeted ? resolve(p) : deepActive() ?? document.body
    if (isTextEntry(el)) enter(el, prepare(el, p))
    else if (targeted) {
      prepare(el, p)
      focusFor(el)
    }
    key(el, p.key)
    return { text: `Pressed ${p.key}${el === document.body ? '' : ` on ${describe(el)}`}` }
  }

  function type(p) {
    const targeted = p.ref || p.selector
    const el = targeted ? resolve(p) : deepActive() ?? document.body
    if (!isTextEntry(el)) throw new Error(`${describe(el)} is not a text field — focus one first (click it or pass ref).`)
    enter(el, prepare(el, p))
    if (el.isContentEditable && targeted) {
      selectContents(el)
      getSelection().collapseToEnd()
    } else if (targeted && (tagOf(el) === 'TEXTAREA' || ['text', 'search', 'url', 'tel', 'password'].includes(el.type))) {
      el.setSelectionRange(el.value.length, el.value.length)
    }
    for (const char of p.text) {
      key(el, char === '\n' ? 'Enter' : char)
    }
    if (p.submit) key(el, 'Enter')
    return { into: describe(el) }
  }

  function scrollParent(el) {
    for (let node = el; node && node !== document.documentElement; node = node.parentElement ?? node.getRootNode().host) {
      const style = getComputedStyle(node)
      if (/auto|scroll/.test(style.overflowY + style.overflowX) && (node.scrollHeight > node.clientHeight + 10 || node.scrollWidth > node.clientWidth + 10)) return node
    }
    return document.scrollingElement ?? document.documentElement
  }

  function scroll(p) {
    const targeted = p.ref || p.selector
    if (targeted && !p.direction) {
      const el = resolve(p)
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      return { text: `Scrolled ${describe(el)} into view` }
    }
    const box = scrollParent(targeted ? resolve(p) : elementAt(innerWidth / 2, innerHeight / 2) ?? document.body)
    const vertical = !['left', 'right'].includes(p.direction)
    const page = vertical ? box.clientHeight : box.clientWidth
    const amount = p.amount ?? Math.round(page * 0.8)
    const delta = { up: -amount, down: amount, left: -amount, right: amount, top: -box.scrollHeight, bottom: box.scrollHeight }[p.direction ?? 'down']
    box.scrollBy({ [vertical ? 'top' : 'left']: delta, behavior: 'instant' })
    const where = vertical ? `${Math.round(box.scrollTop)} of ${box.scrollHeight - box.clientHeight}px` : `${Math.round(box.scrollLeft)} of ${box.scrollWidth - box.clientWidth}px`
    return { text: `Scrolled ${p.direction ?? 'down'} — now at ${where}${box === document.scrollingElement ? '' : ` in ${describe(box)}`}` }
  }

  function dragEvent(el, type, at, dataTransfer) {
    return el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, clientX: at.x, clientY: at.y, dataTransfer }))
  }

  function drag(p) {
    const from = resolve({ ref: p.fromRef, selector: p.fromSelector })
    const to = resolve({ ref: p.toRef, selector: p.toSelector })
    const start = prepare(from, p)
    moveTo(from, start)
    mouse(from, 'pointerdown', start, { buttons: 1 })
    mouse(from, 'mousedown', start, { buttons: 1 })
    const centre = el => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    }
    const end = centre(to)
    if (from.closest('[draggable="true"]')) {
      const data = new DataTransfer()
      dragEvent(from, 'dragstart', start, data)
      dragEvent(to, 'dragenter', end, data)
      dragEvent(to, 'dragover', end, data)
      dragEvent(to, 'drop', end, data)
      dragEvent(from, 'dragend', end, data)
    } else {
      for (let step = 1; step <= 8; step++) {
        const at = { x: start.x + ((end.x - start.x) * step) / 8, y: start.y + ((end.y - start.y) * step) / 8 }
        const over = elementAt(at.x, at.y) ?? to
        mouse(over, 'pointermove', at, { buttons: 1 })
        mouse(over, 'mousemove', at, { buttons: 1 })
      }
      mouse(to, 'pointerup', end)
      mouse(to, 'mouseup', end)
    }
    hovered = to
    return { text: `Dragged ${describe(from)} onto ${describe(to)}` }
  }

  function upload(p) {
    const el = resolve(p)
    const at = prepare(el, p)
    // Firefox hides DataTransfer items from scripts other than the one that added them, so they
    // are added through the page's own DataTransfer for its drop handlers to see the files.
    const data = new window.wrappedJSObject.DataTransfer()
    for (const file of p.files) {
      data.items.add(new File([Uint8Array.from(atob(file.data), c => c.charCodeAt(0))], file.name, { type: file.type }))
    }
    if (tagOf(el) === 'INPUT' && el.type === 'file') {
      el.files = data.files
      changed(el)
    } else {
      for (const type of ['dragenter', 'dragover', 'drop']) dragEvent(el, type, at, data)
    }
    return { text: `Attached ${p.files.map(f => f.name).join(', ')} to ${describe(el)}` }
  }

  // ---------------------------------------------------------------- evaluate

  // Runs in the page (stringified), never here: this world carries the extension's privileges.
  function serialise(value) {
    if (value === undefined) return 'undefined'
    if (value instanceof Node) return value.outerHTML ?? value.nodeValue
    try {
      return JSON.stringify(value, null, 2) ?? String(value)
    } catch {
      return String(value)
    }
  }

  // Compiles without running, to tell expressions from statements and to report syntax errors.
  const syntaxError = source => {
    try {
      new Function(source)
    } catch (error) {
      return error
    }
  }

  // Agent code must not run with the extension's privileges (cross-site requests, extension storage),
  // so it is handed to the page as a script. A src set by a content script is exempt from the page's
  // CSP, which inline scripts and eval are not.
  async function evaluate({ code }) {
    let body = `return (${code}\n)`
    if (syntaxError(`async () => {${body}}`)) body = `${code}\n`
    const invalid = syntaxError(`async () => {${body}}`)
    if (invalid) throw new Error(`${invalid.name}: ${invalid.message}`)
    const event = `__cobrowse_eval_${Math.random().toString(36).slice(2)}`
    const source = `(async () => {
      let out
      try {
        let value = await (async () => {${body}})()
        if (typeof value === 'function') value = await value()
        out = { value: (${serialise})(value) }
      } catch (error) {
        out = { error: (error?.name ?? 'Error') + ': ' + (error?.message ?? error) }
      }
      document.dispatchEvent(new CustomEvent(${JSON.stringify(event)}, { detail: JSON.stringify(out) }))
    })()`
    const script = document.createElement('script')
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    const out = await new Promise((resolve, reject) => {
      document.addEventListener(event, e => resolve(JSON.parse(e.detail)), { once: true })
      script.onerror = () => reject(new Error('The page refused the script.'))
      script.src = url
      document.documentElement.append(script)
    }).finally(() => {
      script.remove()
      URL.revokeObjectURL(url)
    })
    if (out.error) throw new Error(out.error)
    return out.value
  }

  globalThis.__cobrowse = { snapshot, find, getText, getHtml, check, rect, clearHighlight, click, hover, fill, press, type, scroll, drag, upload, evaluate }
})()
