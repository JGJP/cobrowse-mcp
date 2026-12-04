import { injectHooks } from './page.js'
import { accessOf, watchers } from './state.js'

const monitors = new Map()
const LIMIT = 500

function push(list, entry) {
  list.push(entry)
  if (list.length > LIMIT) list.shift()
}

function bodyOf(requestBody) {
  if (requestBody?.formData) return JSON.stringify(requestBody.formData)
  const bytes = requestBody?.raw?.[0]?.bytes
  return bytes && new TextDecoder().decode(bytes.slice(0, 4000))
}

const headersOf = headers => Object.fromEntries(headers.map(h => [h.name, h.value]))

// Starts recording console output and network requests for a tab the first time an agent uses it.
export function monitor(tabId) {
  if (monitors.has(tabId)) return monitors.get(tabId)
  const requests = new Map()
  const update = (details, patch) => Object.assign(requests.get(details.requestId) ?? {}, patch)
  const handlers = {
    onBeforeRequest: [
      d => {
        requests.set(d.requestId, { method: d.method, url: d.url, type: d.type, started: d.timeStamp, body: bodyOf(d.requestBody) })
        if (requests.size > LIMIT) requests.delete(requests.keys().next().value)
      },
      ['requestBody'],
    ],
    onSendHeaders: [d => update(d, { requestHeaders: headersOf(d.requestHeaders) }), ['requestHeaders']],
    onCompleted: [
      d => update(d, { status: d.statusCode, cached: d.fromCache, duration: Math.round(d.timeStamp - (requests.get(d.requestId)?.started ?? d.timeStamp)), responseHeaders: headersOf(d.responseHeaders) }),
      ['responseHeaders'],
    ],
    onErrorOccurred: [d => update(d, { error: d.error })],
  }
  for (const [event, [handler, ...extra]] of Object.entries(handlers)) {
    browser.webRequest[event].addListener(handler, { urls: ['<all_urls>'], tabId }, ...extra)
  }
  const entry = { console: [], requests, dialog: { accept: true }, handlers }
  monitors.set(tabId, entry)
  injectHooks(tabId, undefined, entry.dialog)
  return entry
}

// Recording must not outlive access: a tab the agent has lost is forgotten, buffers and all.
function forget(tabId) {
  const entry = monitors.get(tabId)
  if (!entry) return
  for (const [event, [handler]] of Object.entries(entry.handlers)) browser.webRequest[event].removeListener(handler)
  monitors.delete(tabId)
  injectHooks(tabId, undefined, { off: true })
}

browser.tabs.onRemoved.addListener(forget)

watchers.add(async () => {
  for (const tabId of monitors.keys()) {
    const tab = await browser.tabs.get(tabId).catch(() => null)
    if (!tab || !accessOf(tab).allowed) forget(tabId)
  }
})

browser.webNavigation.onCommitted.addListener(details => {
  const entry = monitors.get(details.tabId)
  if (!entry) return
  if (details.frameId === 0) {
    if (!accessOf({ id: details.tabId, url: details.url }).allowed) return forget(details.tabId)
    push(entry.console, { level: 'navigation', text: details.url, time: Date.now() })
  }
  injectHooks(details.tabId, details.frameId, entry.dialog)
})

const LEVELS = ['log', 'info', 'warn', 'error', 'debug', 'dialog']

// Pages can dispatch these events themselves, so take nothing about their shape on trust.
browser.runtime.onMessage.addListener((message, sender) => {
  const entry = message.type === 'page-event' && monitors.get(sender.tab?.id)
  if (!entry) return
  try {
    const { level, text } = JSON.parse(message.entry)
    if (LEVELS.includes(level) && typeof text === 'string') push(entry.console, { level, text: text.slice(0, 2000) })
  } catch {}
})
