import { updateSettings } from '../lib/settings.js'

const $ = id => document.getElementById(id)
// ?tabId= opens the popup as a page about a specific tab, which is how the tests drive it.
const requested = new URLSearchParams(location.search).get('tabId')
const active = requested ? await browser.tabs.get(Number(requested)) : (await browser.tabs.query({ active: true, currentWindow: true }))[0]
const scriptable = /^(https?|file):/.test(active.url)
const host = scriptable ? new URL(active.url).host || active.url : ''

const REASONS = {
  shared: () => 'Shared by you — agents can use this tab',
  agent: () => 'Opened by an agent',
  pattern: a => `Always shared (matches ${a.pattern})`,
  blocked: a => `Never shared (matches ${a.pattern})`,
  unshared: () => 'Not shared with agents',
  paused: () => 'Agents are paused',
}

// Toggling a site's entry in one list removes it from the other.
async function toggleSite(list, other) {
  const { settings } = await browser.runtime.sendMessage({ type: 'state' })
  const had = settings[list].includes(host)
  await updateSettings({
    [list]: had ? settings[list].filter(p => p !== host) : [...settings[list], host],
    [other]: settings[other].filter(p => p !== host),
  })
}

async function render() {
  const { connected, settings, tab } = await browser.runtime.sendMessage({ type: 'state', tabId: active.id })
  $('dot').classList.toggle('on', connected)
  $('connection').textContent = connected ? 'agent connected' : 'no agent running'
  $('enabled').checked = settings.enabled
  $('site').textContent = host || active.title
  $('reason').textContent = scriptable ? REASONS[tab.access.reason](tab.access) : "Firefox doesn't let extensions use this page"
  $('share').checked = tab.access.allowed
  $('share').disabled = !scriptable || ['pattern', 'blocked', 'paused'].includes(tab.access.reason)
  $('site-actions').hidden = !scriptable
  $('always').textContent = settings.allow.includes(host) ? `Stop always sharing ${host}` : `Always share ${host}`
  $('never').textContent = settings.block.includes(host) ? `Unblock ${host}` : `Never share ${host}`
}

const then = action => async event => {
  await action(event)
  render()
}
$('share').onchange = then(e => browser.runtime.sendMessage({ type: 'share', tabId: active.id, on: e.target.checked }))
$('enabled').onchange = then(e => updateSettings({ enabled: e.target.checked }))
$('always').onclick = then(() => toggleSite('allow', 'block'))
$('never').onclick = then(() => toggleSite('block', 'allow'))
$('settings').onclick = () => browser.runtime.openOptionsPage()
render()
