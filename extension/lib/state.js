import { access } from './access.js'
import { loadSettings } from './settings.js'

export const state = { settings: await loadSettings(), connected: false, log: [] }

// shared: tabs the user shared by hand. agent: tabs agents opened themselves.
export const tabs = { shared: new Set(), agent: new Set() }

const saved = await browser.storage.session.get(['shared', 'agent'])
for (const key of ['shared', 'agent']) for (const id of saved[key] ?? []) tabs[key].add(id)

// Called whenever what agents can reach may have changed.
export const watchers = new Set()

function changed() {
  browser.storage.session.set({ shared: [...tabs.shared], agent: [...tabs.agent] })
  for (const notify of watchers) notify()
}

export const accessOf = tab => access(state.settings, tabs, tab)

export function setShared(tabId, on) {
  if (on) tabs.shared.add(tabId)
  else for (const set of [tabs.shared, tabs.agent]) set.delete(tabId)
  changed()
}

export function markAgent(tabId) {
  tabs.agent.add(tabId)
  changed()
}

export function record(entry) {
  state.log.push({ time: Date.now(), ...entry })
  if (state.log.length > 300) state.log.shift()
}

browser.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.settings) return
  state.settings = await loadSettings()
  for (const notify of watchers) notify()
})

browser.tabs.onRemoved.addListener(tabId => {
  if (tabs.shared.delete(tabId) | tabs.agent.delete(tabId)) changed()
})

// A tab an agent's tab opens (window.open, target=_blank) belongs to the agent too.
browser.tabs.onCreated.addListener(tab => {
  if (tabs.agent.has(tab.openerTabId)) markAgent(tab.id)
})
