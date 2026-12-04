import { dispatch } from './lib/commands.js'
import { loadSettings } from './lib/settings.js'
import { accessOf, setShared, state, tabs, watchers } from './lib/state.js'

// ------------------------------------------------------------- hub connection

let socket
let port

async function browserInfo() {
  let { browserId } = await browser.storage.local.get('browserId')
  if (!browserId) {
    browserId = crypto.randomUUID()
    await browser.storage.local.set({ browserId })
  }
  const { name, version } = await browser.runtime.getBrowserInfo()
  return { id: browserId, name, version }
}

// The MCP server only exists while an agent session is running, so keep knocking.
function connect() {
  port = state.settings.port
  let ws
  try {
    ws = socket = new WebSocket(`ws://127.0.0.1:${port}`)
  } catch {
    // An unusable port setting; keep trying so fixing it is enough.
    return setTimeout(connect, 2000)
  }
  ws.onopen = async () => {
    ws.send(JSON.stringify({ role: 'browser', browser: await browserInfo() }))
    state.connected = true
  }
  ws.onmessage = async ({ data }) => {
    const { id, ...call } = JSON.parse(data)
    const reply = await dispatch(call).then(
      result => ({ id, result }),
      error => ({ id, error: error.message }),
    )
    ws.send(JSON.stringify(reply))
  }
  ws.onclose = () => {
    state.connected = false
    setTimeout(connect, 2000)
  }
}
connect()

// ------------------------------------------------------------------ toolbar

async function refreshBadge(tab) {
  const { allowed } = accessOf(tab)
  await browser.browserAction.setBadgeText({ tabId: tab.id, text: allowed ? 'on' : '' })
  await browser.browserAction.setTitle({ tabId: tab.id, title: allowed ? 'Cobrowse — agents can use this tab' : 'Cobrowse' })
}

async function refreshVisible() {
  browser.browserAction.setBadgeBackgroundColor({ color: state.settings.enabled ? '#1f9d55' : '#888' })
  browser.browserAction.setBadgeText({ text: state.settings.enabled ? '' : 'off' })
  for (const tab of await browser.tabs.query({ active: true })) refreshBadge(tab)
}

watchers.add(() => {
  refreshVisible()
  if (state.settings.port !== port) socket?.close()
})
refreshVisible()
browser.tabs.onActivated.addListener(async ({ tabId }) => refreshBadge(await browser.tabs.get(tabId)))
// Per-tab badges are cleared by navigation.
browser.tabs.onUpdated.addListener((tabId, change, tab) => refreshBadge(tab), { properties: ['url', 'status'] })

// --------------------------------------------- sharing from the tab strip / keyboard

// Sharing by hand is toggled on what the user did to the tab, not on whether it is reachable right now
// (it may be paused, blocked, or reachable through a pattern).
const isShared = tabId => tabs.shared.has(tabId) || tabs.agent.has(tabId)

browser.menus.create({ id: 'share', type: 'checkbox', title: 'Share with agents', contexts: ['tab'] })
browser.menus.onShown.addListener(async (info, tab) => {
  if (!info.menuIds.includes('share')) return
  await browser.menus.update('share', { checked: isShared(tab.id) })
  browser.menus.refresh()
})
browser.menus.onClicked.addListener(async (info, tab) => {
  const selected = tab.highlighted ? await browser.tabs.query({ highlighted: true, windowId: tab.windowId }) : [tab]
  for (const each of selected) setShared(each.id, info.checked)
})

browser.commands.onCommand.addListener(async () => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
  setShared(tab.id, !isShared(tab.id))
})

// --------------------------------------------------------- popup and options

const describeTab = tab => ({ id: tab.id, title: tab.title, url: tab.url, access: accessOf(tab) })

browser.runtime.onMessage.addListener((message, sender) => {
  // Only the extension's own pages may read state or share tabs — not content scripts.
  if (!sender.url?.startsWith(browser.runtime.getURL(''))) return
  switch (message.type) {
    case 'state':
      return (async () => ({
        connected: state.connected,
        // Read fresh: the page asking may have written settings a moment ago.
        settings: (state.settings = await loadSettings()),
        tab: message.tabId === undefined ? undefined : describeTab(await browser.tabs.get(message.tabId)),
        reachable: (await Promise.all([...new Set([...tabs.shared, ...tabs.agent])].map(id => browser.tabs.get(id).catch(() => null))))
          .filter(Boolean)
          .map(describeTab),
        log: state.log,
      }))()
    case 'share':
      return Promise.resolve(setShared(message.tabId, message.on))
  }
})
