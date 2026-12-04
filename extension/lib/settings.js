export const CAPABILITIES = {
  read: ['Read pages', 'Page structure, text, HTML and console output of shared tabs'],
  interact: ['Interact with pages', 'Click, type, fill forms, press keys, scroll, drag'],
  navigate: ['Navigate', 'Load URLs, go back/forward and reload in shared tabs'],
  tabs: ['Open and close tabs', 'Open new tabs, close or focus shared tabs'],
  screenshot: ['Take screenshots', 'Capture shared tabs as images'],
  evaluate: ['Run JavaScript', 'Execute arbitrary scripts in shared tabs'],
  upload: ['Upload files', 'Attach files from disk to file inputs and drop zones'],
  network: ['Inspect network', 'URLs, status and headers of requests made by shared tabs'],
  cookies: ['Cookies', 'Read, set and delete cookies of shared tabs'],
  downloads: ['Downloads', 'Start downloads and list recent ones'],
  history: ['History', 'Search your browsing history'],
  bookmarks: ['Bookmarks', 'Search your bookmarks'],
}

const OFF_BY_DEFAULT = ['cookies', 'downloads', 'history', 'bookmarks']

export const DEFAULTS = {
  enabled: true,
  port: 47600,
  capabilities: Object.fromEntries(Object.keys(CAPABILITIES).map(c => [c, !OFF_BY_DEFAULT.includes(c)])),
  allow: [],
  block: [],
  agentTabsAnywhere: true,
  groupAgentTabs: true,
  highlight: true,
}

export async function loadSettings() {
  const { settings = {} } = await browser.storage.local.get('settings')
  return { ...DEFAULTS, ...settings, capabilities: { ...DEFAULTS.capabilities, ...settings.capabilities } }
}

export async function updateSettings(patch) {
  const settings = { ...(await loadSettings()), ...patch }
  await browser.storage.local.set({ settings })
  return settings
}
