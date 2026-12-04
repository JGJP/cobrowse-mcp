const glob = pattern => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i')

const decoded = path => {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

// [scheme://]host[/path], each part a glob matched on its own so a wildcard can't spill from the
// host into the path. A missing scheme or path matches any; a leading "*." also matches the bare domain.
export function matches(pattern, url) {
  let u
  try {
    u = new URL(url)
  } catch {
    return false
  }
  pattern = pattern.trim()
  if (!pattern) return false
  const [, scheme = '*', host, path = '/*'] = /^(?:([^/:]*):\/\/)?([^/]*)(\/.*)?$/.exec(pattern)
  // Spellings a browser treats as the same place must not slip past a block pattern.
  const actualHost = u.host.replace(/\.(?=:|$)/, '')
  const hostMatches = glob(host).test(actualHost) || (host.startsWith('*.') && glob(host.slice(2)).test(actualHost))
  return glob(scheme).test(u.protocol.slice(0, -1)) && hostMatches && glob(path).test(decoded(u.pathname) + u.search)
}

// Never the extension's own pages or the browser's internal ones, whatever the patterns say.
const shareable = url => /^(https?|file):/.test(url)

// tabs: { shared: Set<tabId>, agent: Set<tabId> }
export function access(settings, tabs, tab) {
  if (!settings.enabled) return { allowed: false, reason: 'paused' }
  const url = tab.url ?? ''
  const mine = tabs.agent.has(tab.id)
  if (!shareable(url)) return mine && url === 'about:blank' ? { allowed: true, reason: 'agent' } : { allowed: false, reason: 'unshared' }
  const blocked = settings.block.find(p => matches(p, url))
  if (blocked) return { allowed: false, reason: 'blocked', pattern: blocked }
  if (tabs.shared.has(tab.id)) return { allowed: true, reason: 'shared' }
  const allowed = settings.allow.find(p => matches(p, url))
  if (allowed) return { allowed: true, reason: 'pattern', pattern: allowed }
  if (mine && settings.agentTabsAnywhere) return { allowed: true, reason: 'agent' }
  return { allowed: false, reason: 'unshared' }
}

// Whether an agent may send a tab to this URL, or look inside a frame showing it.
export function canNavigate(settings, url) {
  if (!shareable(url) || settings.block.some(p => matches(p, url))) return false
  return settings.agentTabsAnywhere || settings.allow.some(p => matches(p, url))
}
