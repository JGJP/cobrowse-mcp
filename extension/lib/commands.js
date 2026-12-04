import { canNavigate } from './access.js'
import { monitor } from './monitor.js'
import { UNREADABLE, frameAllowed, inPage, injectHooks, loadError, loaded, navigated, scriptable, settle, sleep, snapshot } from './page.js'
import { CAPABILITIES } from './settings.js'
import { accessOf, markAgent, record, state, tabs } from './state.js'

const SETTINGS_HINT = 'The user can change this in the Cobrowse extension settings.'

// The tab each agent used last, so tabId can be left out.
const current = new Map()

const born = new Map()
browser.tabs.onCreated.addListener(tab => born.set(tab.id, Date.now()))
browser.tabs.onRemoved.addListener(tabId => born.delete(tabId))

const tabLine = tab => `Tab ${tab.id}: ${tab.title || '(untitled)'} — ${tab.url}`
const frameOf = ref => Number(/^f(\d+)/.exec(ref ?? '')?.[1] ?? 0)
const LOST = id => `Tab ${id} is now on a page that is not shared with agents.`
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}\n[… ${text.length - max} more chars]` : text)

function normaliseUrl(url) {
  if (!/^[a-z][a-z0-9+.-]*:(\/\/|[^\d])/i.test(url)) url = `${/^(localhost|127\.|\[::1\])/.test(url) ? 'http' : 'https'}://${url}`
  if (!canNavigate(state.settings, url)) throw new Error(`The user's settings don't allow agents to open ${url}. ${SETTINGS_HINT}`)
  return url
}

async function resolveTab(agent, tabId = current.get(agent.id)) {
  if (tabId === undefined) throw new Error('No tab selected yet. Open one with open_tab, or pass a tabId from list_tabs.')
  const tab = await browser.tabs.get(tabId).catch(() => null)
  const verdict = tab && accessOf(tab)
  if (!verdict?.allowed) {
    // Only explain a block to an agent that already knew the tab; otherwise it would reveal what the user has open.
    const known = tabs.shared.has(tabId) || tabs.agent.has(tabId)
    throw new Error(
      known && verdict.reason === 'blocked'
        ? `Tab ${tabId} is on a site the user has blocked for agents (${verdict.pattern}).`
        : `Tab ${tabId} is not shared with agents (or doesn't exist). The user can share it from the Cobrowse toolbar button or by adding a URL pattern in the extension settings.`,
    )
  }
  current.set(agent.id, tabId)
  monitor(tabId)
  if (!tab.discarded) return tab
  // Waking an unloaded tab commits a placeholder before the real load, so wait for a document that answers.
  await browser.tabs.reload(tabId)
  return loaded(tabId, 30000, () => scriptable(tabId))
}

async function group(tab) {
  const [existing] = await browser.tabGroups.query({ windowId: tab.windowId, title: 'Agents' })
  const groupId = await browser.tabs.group({ tabIds: tab.id, groupId: existing?.id })
  if (!existing) await browser.tabGroups.update(groupId, { title: 'Agents', color: 'purple' })
}

async function openAgentTab(props) {
  const tab = await browser.tabs.create(props)
  markAgent(tab.id)
  monitor(tab.id)
  // Grouping is cosmetic — never fail the open over it.
  if (state.settings.groupAgentTabs) await group(tab).catch(() => {})
  return tab
}

async function pageSnapshot(tab, params = {}) {
  const { text, scroll } = await snapshot(tab.id, params)
  const max = params.maxChars ?? 40000
  let body = text || '(the page has no visible content yet)'
  if (body.length > max) {
    const lineEnd = body.lastIndexOf('\n', max)
    body = `${body.slice(0, lineEnd > 0 ? lineEnd : max)}\n[Snapshot cut at ${max} of ${text.length} chars — narrow it with selector, viewportOnly or interactiveOnly, or raise maxChars]`
  }
  const position = scroll.height > scroll.viewport + 10 ? `\nScrolled to ${scroll.y} of ${scroll.height - scroll.viewport}px` : ''
  return `${tabLine(tab)}${position}\n\n${body}`
}

// JSON and plain-text responses open in viewers no extension can read, so get_text fetches them again
// instead — unless the tab got there by something other than a GET, which must not be repeated.
async function fetchedText(tab, { offset = 0, maxChars = 20000 }, error) {
  const document = [...monitor(tab.id).requests.values()].findLast(r => r.type === 'main_frame')
  if (error.message !== UNREADABLE || !/^https?:/.test(tab.url) || (document && document.method !== 'GET')) throw error
  const response = await fetch(tab.url, { redirect: 'error' })
  if (!/json|text|xml/.test(response.headers.get('content-type') ?? '')) throw error
  const text = await response.text()
  const end = Math.min(text.length, offset + maxChars)
  return `${text.slice(offset, end)}${end < text.length ? `\n\n[Showing ${offset}–${end} of ${text.length} chars — pass offset=${end} for more]` : ''}`
}

const navigationReport = async (tabId, { committed }) => {
  const tab = await loaded(tabId)
  const error = await loadError(tabId)
  if (error) return `Navigation failed: ${error}\n${tabLine(tab)}`
  return `${committed ? '' : 'The navigation has not committed yet (slow server, download, or blocked). '}${tabLine(tab)}${tab.status === 'complete' ? '' : ' (still loading)'}`
}

// A command that forwards to content.js in the frame its target lives in.
const act = (method, cap = 'interact') => ({
  cap,
  settles: true,
  async run(params, tab) {
    const frameId = params.frameId ?? frameOf(params.ref ?? params.fromRef)
    const result = await inPage(tab.id, frameId, method, { ...params, highlight: state.settings.highlight })
    return result?.text ?? 'Done — the page navigated before it could report back.'
  },
})

export const commands = {
  status: {
    tab: false,
    async run(_, __, agent) {
      const { name, version } = await browser.runtime.getBrowserInfo()
      const { capabilities, allow, block, agentTabsAnywhere } = state.settings
      const on = Object.keys(CAPABILITIES).filter(c => capabilities[c])
      const off = Object.keys(CAPABILITIES).filter(c => !capabilities[c])
      const mine = current.has(agent.id) && (await browser.tabs.get(current.get(agent.id)).catch(() => null))
      return [
        `Connected to ${name} ${version}.`,
        `Allowed: ${on.join(', ') || 'nothing'}.`,
        off.length && `Turned off by the user: ${off.join(', ')}.`,
        `You can use: tabs you open yourself (${agentTabsAnywhere ? 'any site' : 'only sites on the allow list'})${allow.length ? `; tabs matching ${allow.join(', ')}` : ''}; ${tabs.shared.size} tab(s) the user shared by hand.`,
        block.length && `Blocked sites: ${block.join(', ')}.`,
        mine && accessOf(mine).allowed ? `Your current tab — ${tabLine(mine)}` : 'You have no current tab; open one with open_tab.',
      ]
        .filter(Boolean)
        .join('\n')
    },
  },

  list_tabs: {
    tab: false,
    async run({ query, limit = 50, offset = 0 }) {
      const needle = query?.toLowerCase()
      const all = (await browser.tabs.query({}))
        .map(tab => ({ tab, verdict: accessOf(tab) }))
        .filter(({ tab, verdict }) => verdict.allowed && (!needle || `${tab.title} ${tab.url}`.toLowerCase().includes(needle)))
      if (!all.length) return 'No tabs are shared with agents right now. Open your own with open_tab.'
      const why = { shared: 'shared by user', pattern: 'matches allow list', agent: 'opened by an agent' }
      const lines = all.slice(offset, offset + limit).map(({ tab, verdict }) => `${tabLine(tab)} [${why[verdict.reason]}${tab.active ? ', active' : ''}${tab.discarded ? ', unloaded' : ''}]`)
      if (all.length > offset + limit) lines.push(`… ${all.length - offset - limit} more — pass offset=${offset + limit}`)
      return lines.join('\n')
    },
  },

  open_tab: {
    cap: 'tabs',
    tab: false,
    async run({ url = 'about:blank', active = false, snapshot: wantSnapshot }, _, agent) {
      if (url !== 'about:blank') url = normaliseUrl(url)
      let tab = await openAgentTab({ url, active })
      current.set(agent.id, tab.id)
      tab = await loaded(tab.id, 30000, t => url === 'about:blank' || t.url !== 'about:blank')
      // A redirect may have taken it somewhere the agent may not go.
      if (!accessOf(tab).allowed) return `Opened tab ${tab.id}, but it ended up on a page that is not shared with agents.`
      const text = `Opened ${tabLine(tab)}${tab.status === 'complete' ? '' : ' (still loading)'}`
      return wantSnapshot && state.settings.capabilities.read ? `${text}\n\n${await pageSnapshot(tab)}` : text
    },
  },

  close_tab: {
    cap: 'tabs',
    async run(_, tab, agent) {
      await browser.tabs.remove(tab.id)
      if (current.get(agent.id) === tab.id) current.delete(agent.id)
      return `Closed tab ${tab.id}`
    },
  },

  focus_tab: {
    cap: 'tabs',
    async run(_, tab) {
      await browser.tabs.update(tab.id, { active: true })
      await browser.windows.update(tab.windowId, { focused: true })
      return `Focused ${tabLine(tab)}`
    },
  },

  navigate: {
    cap: 'navigate',
    navigates: true,
    async run({ url }, tab) {
      url = normaliseUrl(url)
      return navigationReport(tab.id, await navigated(tab.id, () => browser.tabs.update(tab.id, { url })))
    },
  },
  go_back: {
    cap: 'navigate',
    navigates: true,
    async run(_, tab) {
      const outcome = await navigated(tab.id, () => browser.tabs.goBack(tab.id), 4000)
      return outcome.committed ? navigationReport(tab.id, outcome) : 'Nothing to go back to.'
    },
  },
  go_forward: {
    cap: 'navigate',
    navigates: true,
    async run(_, tab) {
      const outcome = await navigated(tab.id, () => browser.tabs.goForward(tab.id), 4000)
      return outcome.committed ? navigationReport(tab.id, outcome) : 'Nothing to go forward to.'
    },
  },
  reload: {
    cap: 'navigate',
    navigates: true,
    async run({ bypassCache }, tab) {
      return navigationReport(tab.id, await navigated(tab.id, () => browser.tabs.reload(tab.id, { bypassCache })))
    },
  },

  snapshot: { cap: 'read', run: (params, tab) => pageSnapshot(tab, params) },
  get_text: {
    cap: 'read',
    run: (params, tab) => inPage(tab.id, params.frameId ?? frameOf(params.ref), 'getText', params).catch(error => fetchedText(tab, params, error)),
  },
  get_html: { cap: 'read', run: (params, tab) => inPage(tab.id, params.frameId ?? frameOf(params.ref), 'getHtml', params) },
  find: { cap: 'read', run: (params, tab) => inPage(tab.id, params.frameId ?? 0, 'find', params) },

  screenshot: {
    cap: 'screenshot',
    async run({ fullPage, ref, selector, format = 'png', quality, scale = 1 }, tab) {
      if (frameOf(ref)) throw new Error('Element screenshots only work in the top frame — capture the viewport instead.')
      const frames = await browser.webNavigation.getAllFrames({ tabId: tab.id })
      if (frames.some(frame => frame.frameId && !frameAllowed(frame.url))) throw new Error('This page embeds a site that is not shared with agents, so it cannot be captured.')
      const rect = fullPage || ref || selector ? await inPage(tab.id, 0, 'rect', { ref, selector }) : undefined
      await inPage(tab.id, 0, 'clearHighlight').catch(() => {})
      const url = await browser.tabs.captureTab(tab.id, { format, quality, scale, rect })
      return {
        text: `Screenshot of tab ${tab.id} (${ref || selector ? 'element' : fullPage ? 'full page' : 'viewport'}${scale === 1 ? ', 1 image px = 1 CSS px' : ''})`,
        image: { data: url.slice(url.indexOf(',') + 1), mimeType: `image/${format}` },
      }
    },
  },

  click: {
    cap: 'interact',
    settles: true,
    async run(params, tab) {
      let frameId = params.frameId ?? frameOf(params.ref)
      let result
      for (let at = params; ; at = { ...params, x: result.x, y: result.y }) {
        result = await inPage(tab.id, frameId, 'click', { ...at, highlight: state.settings.highlight })
        if (result?.frame === undefined) break
        frameId = result.frame
      }
      if (!result) return 'Clicked — the page navigated before it could report back.'
      if (!result.open) return result.text
      if (!state.settings.capabilities.tabs) return `${result.text}. It opens a new tab, which the user has not allowed — use navigate with ${result.open} instead.`
      await openAgentTab({ url: normaliseUrl(result.open), active: false, openerTabId: tab.id })
      return result.text
    },
  },
  hover: act('hover'),
  fill: act('fill'),
  type: {
    cap: 'interact',
    settles: true,
    // The pause between keys happens here, as timers inside a background tab are throttled to a crawl.
    async run({ text, delay, submit, ...params }, tab) {
      const frameId = params.frameId ?? frameOf(params.ref)
      const chunks = delay ? [...text] : [text]
      let result
      for (const [i, chunk] of chunks.entries()) {
        if (i) await sleep(delay)
        result = await inPage(tab.id, frameId, 'type', { ...params, text: chunk, submit: submit && i === chunks.length - 1, highlight: state.settings.highlight && !i })
      }
      const typed = `Typed ${JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}…` : text)}`
      return result ? `${typed} into ${result.into}${submit ? ' and pressed Enter' : ''}` : `${typed} — the page navigated before it could report back.`
    },
  },
  press_key: act('press'),
  scroll: act('scroll'),
  drag: act('drag'),
  upload_file: act('upload', 'upload'),
  fill_form: {
    cap: 'interact',
    settles: true,
    async run({ fields, submit }, tab) {
      const done = []
      for (const [i, field] of fields.entries()) {
        const last = i === fields.length - 1
        const result = await inPage(tab.id, field.frameId ?? frameOf(field.ref), 'fill', { ...field, submit: submit && last, highlight: state.settings.highlight })
        done.push(result?.text ?? 'Filled (the page navigated)')
      }
      return done.join('\n')
    },
  },

  wait_for: {
    cap: 'read',
    async run({ time, timeout = 15, ...condition }, tab) {
      if (time) await sleep(Math.min(time, 60) * 1000)
      const { url, text, textGone, selector } = condition
      if (!(url || text || textGone || selector)) return `Waited ${time ?? 0}s`
      const deadline = Date.now() + Math.min(timeout, 120) * 1000
      for (;;) {
        const now = await browser.tabs.get(tab.id)
        if (!accessOf(now).allowed) throw new Error(LOST(tab.id))
        const urlOk = !url || now.url.includes(url)
        const pageOk = !(text || textGone || selector) || (await inPage(tab.id, 0, 'check', condition).catch(() => false))
        if (urlOk && pageOk) return `Condition met. ${tabLine(now)}`
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${JSON.stringify(condition)}. ${tabLine(now)}`)
        await sleep(200)
      }
    },
  },

  evaluate: {
    cap: 'evaluate',
    settles: true,
    async run({ code, frameId = 0 }, tab) {
      const result = await inPage(tab.id, frameId, 'evaluate', { code })
      return result === undefined ? 'Done — the page navigated before the script returned.' : clip(result, 50000)
    },
  },

  console_messages: {
    cap: 'read',
    run({ level, limit = 50, clear }, tab) {
      const log = monitor(tab.id).console
      const lines = log.filter(e => !level || e.level === level).slice(-limit).map(e => `[${e.level}] ${e.text}`)
      if (clear) log.length = 0
      return lines.join('\n') || 'No console messages recorded (recording starts when an agent first uses the tab).'
    },
  },

  network_requests: {
    cap: 'network',
    run({ filter, limit = 50, headers, clear }, tab) {
      const { requests } = monitor(tab.id)
      // Credentials in headers are cookies by another name.
      const secret = name => !state.settings.capabilities.cookies && /^(cookie|set-cookie|authorization|proxy-authorization)$/i.test(name)
      const shown = (all = {}) => JSON.stringify(Object.fromEntries(Object.entries(all).map(([name, value]) => [name, secret(name) ? '(hidden: needs the Cookies capability)' : value])))
      const lines = [...requests.values()]
        .filter(r => !filter || r.url.includes(filter))
        .slice(-limit)
        .map(r => {
          const outcome = r.error ?? r.status ?? 'pending'
          let line = `${outcome} ${r.method} ${r.url} (${r.type}${r.duration === undefined ? '' : `, ${r.duration}ms`}${r.cached ? ', cached' : ''})`
          if (headers) line += `\n  request headers: ${shown(r.requestHeaders)}${r.body ? `\n  request body: ${r.body}` : ''}\n  response headers: ${shown(r.responseHeaders)}`
          return line
        })
      if (clear) requests.clear()
      return lines.join('\n') || 'No requests recorded (recording starts when an agent first uses the tab).'
    },
  },

  handle_dialog: {
    cap: 'interact',
    async run({ accept = true, promptText }, tab) {
      const entry = monitor(tab.id)
      entry.dialog = { accept, promptText }
      await injectHooks(tab.id, undefined, entry.dialog)
      return `Dialogs in tab ${tab.id} will be ${accept ? 'accepted' : 'dismissed'}${promptText === undefined ? '' : ` (prompts answered with "${promptText}")`}. They are listed by console_messages with level "dialog".`
    },
  },

  get_cookies: {
    cap: 'cookies',
    async run({ name }, tab) {
      const cookies = await browser.cookies.getAll({ url: tab.url, storeId: tab.cookieStoreId, ...(name && { name }) })
      return JSON.stringify(cookies.map(({ storeId, firstPartyDomain, partitionKey, hostOnly, session, ...rest }) => rest), null, 2)
    },
  },
  set_cookie: {
    cap: 'cookies',
    async run({ tabId, ...cookie }, tab) {
      await browser.cookies.set({ url: tab.url, storeId: tab.cookieStoreId, ...cookie })
      return `Set cookie ${cookie.name}`
    },
  },
  delete_cookie: {
    cap: 'cookies',
    async run({ name }, tab) {
      const removed = await browser.cookies.remove({ url: tab.url, storeId: tab.cookieStoreId, name })
      return removed ? `Deleted cookie ${name}` : `No cookie named ${name}`
    },
  },

  search_history: {
    cap: 'history',
    tab: false,
    async run({ query = '', limit = 25 }) {
      const items = await browser.history.search({ text: query, maxResults: limit, startTime: 0 })
      return items.map(i => `${new Date(i.lastVisitTime).toISOString().slice(0, 16)} ${i.title ?? ''} — ${i.url}`).join('\n') || 'No matches.'
    },
  },
  search_bookmarks: {
    cap: 'bookmarks',
    tab: false,
    async run({ query, limit = 25 }) {
      const items = (await browser.bookmarks.search(query)).filter(b => b.url)
      return items.slice(0, limit).map(b => `${b.title} — ${b.url}`).join('\n') || 'No matches.'
    },
  },
  list_downloads: {
    cap: 'downloads',
    tab: false,
    async run({ query, limit = 20 }) {
      const items = await browser.downloads.search({ ...(query && { query: [query] }), limit, orderBy: ['-startTime'] })
      return items.map(d => `${d.state} ${d.filename} (${d.fileSize} bytes) — ${d.url}`).join('\n') || 'No downloads.'
    },
  },
  download: {
    cap: 'downloads',
    tab: false,
    async run({ url, filename }) {
      const id = await browser.downloads.download({ url: normaliseUrl(url), filename, saveAs: false })
      return `Started download ${id}`
    },
  },
}

export async function dispatch({ method, params = {}, agent }) {
  const command = commands[method]
  const entry = { agent: agent.name, method }
  try {
    if (!command) throw new Error(`Unknown command "${method}" — the extension may be older than the MCP server.`)
    if (!state.settings.enabled) throw new Error('The user has paused Cobrowse. They can resume it from the toolbar button.')
    if (command.cap && !state.settings.capabilities[command.cap]) {
      throw new Error(`"${CAPABILITIES[command.cap][0]}" is turned off for agents. ${SETTINGS_HINT}`)
    }
    const tab = command.tab === false ? undefined : await resolveTab(agent, params.tabId)
    if (tab) Object.assign(entry, { tabId: tab.id, url: tab.url })
    const started = Date.now()
    let result = await command.run(params, tab, agent)
    let now = tab && (await browser.tabs.get(tab.id).catch(() => null))
    if (now && (command.settles || command.navigates)) now = await settle(tab.id)
    // Whatever was read came from a page the agent may no longer see (redirect, navigation, unsharing).
    if (now && !accessOf(now).allowed) result = LOST(tab.id)
    else if (command.settles || command.navigates) {
      const extras = []
      if (command.settles && now.url !== tab.url) extras.push(`Page is now ${tabLine(now)}`)
      for (const opened of await browser.tabs.query({ openerTabId: tab.id })) {
        if (born.get(opened.id) < started) continue
        const child = await loaded(opened.id, 5000, t => t.url !== 'about:blank')
        if (accessOf(child).allowed) extras.push(`Opened new ${tabLine(child)}`)
      }
      // The action is done either way; an unreadable result page must not turn it into a failure.
      if (params.snapshot && state.settings.capabilities.read) extras.push('', await pageSnapshot(now).catch(error => `No snapshot: ${error.message}`))
      if (extras.length) result = [result, ...extras].join('\n')
    }
    record({ ...entry, ok: true })
    return result
  } catch (error) {
    record({ ...entry, ok: false, error: error.message })
    throw error
  }
}
