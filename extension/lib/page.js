import { canNavigate } from './access.js'
import { state } from './state.js'

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// The tab's own URL is checked by the caller; frames inside it must not open a side door to other sites.
export const frameAllowed = url => !/^(https?|file):/.test(url) || canNavigate(state.settings, url)

// Firefox shows a failed load as an internal about:neterror document, while the tab keeps the URL that failed.
const failures = new Map()
browser.tabs.onRemoved.addListener(tabId => failures.delete(tabId))
browser.webNavigation.onCommitted.addListener(details => {
  if (details.frameId === 0) failures.delete(details.tabId)
})
browser.webNavigation.onDOMContentLoaded.addListener(details => {
  const query = details.frameId === 0 && /^about:(?:net|cert)error\?(.*)/.exec(details.url)?.[1]
  if (!query) return
  const params = new URLSearchParams(query)
  failures.set(details.tabId, params.get('d') || params.get('e'))
})

export const scriptable = tabId => browser.scripting.executeScript({ target: { tabId }, func: () => true }).then(() => true, () => false)

export async function loadError(tabId) {
  if (await scriptable(tabId)) return
  // The error document finishes loading a moment after the tab reports itself complete.
  for (let waited = 0; !failures.has(tabId) && waited < 500; waited += 50) await sleep(50)
  return failures.get(tabId)
}

// Turns Firefox's refusal to script a document into something an agent can act on.
export const UNREADABLE =
  "Firefox doesn't let extensions read this page: it is either a protected one (about:, addons.mozilla.org) or a response shown in a built-in viewer (JSON, PDF). get_text can still fetch JSON and text documents, and screenshot works."

async function explain(error, tabId) {
  if (!/host permission|cannot access|Invalid tab|No matching/i.test(error.message)) return error
  const failure = await loadError(tabId)
  return new Error(failure ? `The page failed to load: ${failure}` : UNREADABLE)
}

// Calls a method of content.js inside one frame. Resolves to undefined when the document
// was replaced before it could answer, which is what a click that navigates looks like.
export async function inPage(tabId, frameId, method, params = {}) {
  if (frameId) {
    const frame = await browser.webNavigation.getFrame({ tabId, frameId }).catch(() => null)
    if (!frame) throw new Error(`Frame f${frameId} is gone — take a new snapshot.`)
    if (!frameAllowed(frame.url)) throw new Error('That frame shows a site that is not shared with agents.')
  }
  const target = { tabId, frameIds: [frameId] }
  const call = () =>
    browser.scripting.executeScript({
      target,
      args: [method, params],
      func: async (method, params) => {
        if (!globalThis.__cobrowse) return { missing: true }
        try {
          return { value: await globalThis.__cobrowse[method](params) }
        } catch (error) {
          return { error: error.message }
        }
      },
    })
  const run = async () => {
    let [injection] = await call()
    if (injection?.result?.missing) {
      await browser.scripting.executeScript({ target, files: ['/content.js'] })
      ;[injection] = await call()
      if (injection?.result?.missing) throw new Error('The page helper could not be loaded into this document.')
    }
    return injection
  }
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('The page did not respond within 30s — it may be busy or blocked by a modal dialog.')), 30000)
  })
  let injection
  try {
    injection = await Promise.race([run(), timeout])
  } catch (error) {
    throw await explain(error, tabId)
  } finally {
    clearTimeout(timer)
  }
  if (!injection) {
    // No frame took the script at all, which is not the same as a document that went away mid-call.
    const tab = await browser.tabs.get(tabId)
    throw new Error(`Tab ${tabId} did not run the script (status: ${tab.status}${tab.discarded ? ', unloaded' : ''}${tab.hidden ? ', hidden' : ''}, url: ${tab.url}). Try reload, or focus_tab.`)
  }
  if (injection.error) throw new Error(injection.error.message ?? String(injection.error))
  if (injection.result?.error) throw new Error(injection.result.error)
  return injection.result?.value
}

// The tree of the top frame with every visible child frame's tree spliced in under its iframe.
export async function snapshot(tabId, params = {}) {
  let scroll
  const frame = async (frameId, indent) => {
    const result = await inPage(tabId, frameId, 'snapshot', frameId ? { ...params, selector: undefined } : params)
    if (!result) throw new Error('The page navigated while it was being read — try again.')
    scroll ??= result.scroll
    const lines = []
    for (const line of result.text ? result.text.split('\n') : []) {
      lines.push(indent + line)
      const child = /^(\s*)- iframe.*\[frame=f(\d+)\]/.exec(line)
      if (child) lines.push(...(await frame(Number(child[2]), `${indent}${child[1]}  `).catch(error => [`${indent}${child[1]}  - text: (${error.message})`])))
    }
    return lines
  }
  return { text: (await frame(0, '')).join('\n'), scroll }
}

export async function loaded(tabId, timeout = 30000, ready = () => true) {
  const deadline = Date.now() + timeout
  for (;;) {
    const tab = await browser.tabs.get(tabId)
    if ((tab.status === 'complete' && (await ready(tab))) || Date.now() > deadline) return tab
    await sleep(100)
  }
}

// Runs start() and resolves once the tab's top frame has committed a navigation, or clearly won't.
export function navigated(tabId, start, timeout = 30000) {
  const commits = ['onCommitted', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated']
  return new Promise((resolve, reject) => {
    const finish = (settle, outcome) => {
      clearTimeout(timer)
      for (const event of commits) browser.webNavigation[event].removeListener(committed)
      browser.webNavigation.onErrorOccurred.removeListener(aborted)
      settle(outcome)
    }
    const mine = details => details.tabId === tabId && details.frameId === 0
    const committed = details => mine(details) && finish(resolve, { committed: true })
    // An abort is rarely the end: redirects, extensions and the JSON viewer all abort one request and
    // commit another. Only a tab that then sits idle (a download, a cancelled load) is given up on early.
    const aborted = async details => {
      if (!mine(details)) return
      await sleep(1000)
      const tab = await browser.tabs.get(tabId).catch(() => null)
      if (tab?.status !== 'loading') finish(resolve, { committed: false })
    }
    for (const event of commits) browser.webNavigation[event].addListener(committed)
    browser.webNavigation.onErrorOccurred.addListener(aborted)
    const timer = setTimeout(() => finish(resolve, { committed: false }), timeout)
    start().catch(error => finish(reject, error))
  })
}

// Gives a navigation triggered by an action the chance to start, then waits it out.
export async function settle(tabId) {
  await sleep(150)
  const tab = await browser.tabs.get(tabId)
  return tab.status === 'loading' ? loaded(tabId, 15000) : tab
}

// Runs in the page's own world: records console output and errors, and answers alert/confirm/prompt
// for the agent so they can't freeze the page. Dialogs the user triggers in a visible tab stay native.
function pageHook(policy) {
  if (window.__cobrowseHook) {
    window.__cobrowseHook.policy = policy
    return
  }
  const hook = (window.__cobrowseHook = { policy, armedUntil: 0 })
  const emit = (level, text) => window.dispatchEvent(new CustomEvent('__cobrowse', { detail: JSON.stringify({ level, text: String(text).slice(0, 2000), time: Date.now() }) }))
  const show = value => {
    if (typeof value === 'string') return value
    if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ''}`.trim()
    try {
      return JSON.stringify(value) ?? String(value)
    } catch {
      return String(value)
    }
  }
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level]
    console[level] = function (...args) {
      emit(level, args.map(show).join(' '))
      return original.apply(this, args)
    }
  }
  window.addEventListener('error', e => emit('error', `Uncaught ${e.message} (${e.filename}:${e.lineno})`))
  window.addEventListener('unhandledrejection', e => emit('error', `Unhandled rejection: ${show(e.reason)}`))
  window.addEventListener('__cobrowse_arm', () => (hook.armedUntil = Date.now() + 5000))

  const automatic = () => !hook.policy.off && (document.hidden || Date.now() < hook.armedUntil)
  const { alert, confirm, prompt } = window
  window.alert = function (message) {
    if (!automatic()) return alert.call(window, message)
    emit('dialog', `alert("${message}")`)
  }
  window.confirm = function (message) {
    if (!automatic()) return confirm.call(window, message)
    emit('dialog', `confirm("${message}") → ${hook.policy.accept ? 'accepted' : 'dismissed'}`)
    return hook.policy.accept
  }
  window.prompt = function (message, initial = '') {
    if (!automatic()) return prompt.call(window, message, initial)
    const answer = hook.policy.accept ? (hook.policy.promptText ?? initial) : null
    emit('dialog', `prompt("${message}") → ${answer === null ? 'dismissed' : `"${answer}"`}`)
    return answer
  }
}

function relay() {
  if (globalThis.__cobrowseRelay) return
  globalThis.__cobrowseRelay = true
  window.addEventListener('__cobrowse', e => {
    if (typeof e.detail === 'string') browser.runtime.sendMessage({ type: 'page-event', entry: e.detail })
  })
}

export function injectHooks(tabId, frameId, policy) {
  const target = frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] }
  return Promise.allSettled([
    browser.scripting.executeScript({ target, func: relay, injectImmediately: true }),
    browser.scripting.executeScript({ target, func: pageHook, args: [policy], world: 'MAIN', injectImmediately: true }),
  ])
}
