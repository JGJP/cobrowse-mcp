// Starts a throwaway headless Firefox with a copy of the extension, a fixture site and an MCP client.
import assert from 'node:assert/strict'
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import webExt from 'web-ext'
import { WebSocket } from 'ws'

export const HUB_PORT = 47655
const root = join(import.meta.dirname, '..')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript' }

// Extra commands for the copy of the extension under test, standing in for the settings UI.
const TEST_COMMANDS = `
import { updateSettings } from './settings.js'
import { setShared } from './state.js'
commands.__settings = { tab: false, run: async patch => { await updateSettings(patch); await sleep(200); return 'ok' } }
commands.__share = { tab: false, run: ({ tabId, on }) => { setShared(tabId, on); return 'ok' } }
commands.__tabs = { tab: false, run: async () => (await browser.tabs.query({})).map(({ id, url, discarded, groupId }) => ({ id, url, discarded, groupId })) }
commands.__open = { tab: false, run: async props => (await browser.tabs.create(props)).id }
commands.__groups = { tab: false, run: () => browser.tabGroups.query({}) }
commands.__view = { tab: false, run: async ({ path }) => (await loaded((await browser.tabs.create({ url: browser.runtime.getURL(path) })).id)).id }
// Pokes at one of the extension's own pages (settings, popup), which no content script can reach.
commands.__dom = {
  tab: false,
  async run({ path, steps }) {
    const view = browser.extension.getViews().find(v => (v.location.pathname + v.location.search).endsWith(path))
    const results = []
    for (const { selector, click, value } of steps) {
      const el = view.document.querySelector(selector)
      if (click) el.click()
      if (value !== undefined) {
        el.value = value
        el.dispatchEvent(new view.Event('change', { bubbles: true }))
      }
      await sleep(400)
      results.push({ text: el.textContent, value: el.value, checked: el.checked, disabled: el.disabled })
    }
    return results
  },
}
`

export let origin, site, tmp, tab
export const clients = []
let web, firefox

export async function connect() {
  const client = new Client({ name: `e2e-${clients.length + 1}`, version: '0' })
  await client.connect(new StdioClientTransport({ command: 'node', args: [join(root, 'dist/server.js')], env: { ...process.env, COBROWSE_PORT: String(HUB_PORT) } }))
  clients.push(client)
  return client
}

export async function raw(name, args = {}, client = clients[0]) {
  const { content, isError } = await client.callTool({ name, arguments: args })
  return { text: content.filter(c => c.type === 'text').map(c => c.text).join('\n'), image: content.find(c => c.type === 'image'), isError: Boolean(isError) }
}

export async function call(name, args, client) {
  const result = await raw(name, args, client)
  assert.ok(!result.isError, `${name} failed: ${result.text}`)
  return result.text
}

export async function denied(name, args, client) {
  const result = await raw(name, args, client)
  assert.ok(result.isError, `${name} should have been refused but returned: ${result.text}`)
  return result.text
}

// Talks to the hub the way an MCP server does, to reach the test-only commands.
export function backdoor(method, params) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${HUB_PORT}`)
    ws.on('error', reject)
    ws.on('open', () => {
      ws.send(JSON.stringify({ role: 'agent' }))
      ws.send(JSON.stringify({ id: '1', method, params, agent: { id: 'backdoor', name: 'backdoor' } }))
    })
    ws.on('message', data => {
      const { result, error } = JSON.parse(String(data))
      ws.close()
      error ? reject(new Error(error)) : resolve(result)
    })
  })
}

export const evaluate = (code, extra) => call('evaluate', { code, tabId: tab, ...extra })
export const textOf = id => evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`).then(JSON.parse)
export const snap = args => call('snapshot', { tabId: tab, ...args })

export async function ref(pattern, args) {
  const text = await snap(args)
  const line = text.split('\n').find(l => pattern.test(l))
  assert.ok(line, `no snapshot line matches ${pattern}:\n${text}`)
  return /\[ref=(\w+)\]/.exec(line)[1]
}

export async function start(extraCommands = '') {
  web = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://x')
    if (pathname === '/redirect') return response.writeHead(302, { location: new URL(request.url, 'http://x').searchParams.get('to') }).end()
    if (pathname === '/data.json') return response.setHeader('content-type', 'application/json').end(JSON.stringify({ answer: 42, method: request.method }))
    if (pathname === '/api/echo') {
      let body = ''
      for await (const chunk of request) body += chunk
      return response.end(`echo:${body}`)
    }
    try {
      const body = await readFile(join(root, 'test/fixtures', pathname))
      response.setHeader('content-type', TYPES[extname(pathname)] ?? 'text/plain')
      if (pathname === '/csp.html') response.setHeader('content-security-policy', "default-src 'self'")
      response.end(body)
    } catch {
      response.writeHead(404).end('not found')
    }
  })
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
  site = `127.0.0.1:${web.address().port}`
  origin = `http://${site}`

  tmp = await mkdtemp(join(tmpdir(), 'cobrowse-e2e-'))
  const extension = join(tmp, 'extension')
  await cp(join(root, 'extension'), extension, { recursive: true })
  const settings = join(extension, 'lib/settings.js')
  await writeFile(settings, (await readFile(settings, 'utf8')).replace('port: 47600', `port: ${HUB_PORT}`))
  await appendFile(join(extension, 'lib/commands.js'), TEST_COMMANDS + extraCommands)

  await connect()
  firefox = await webExt.cmd.run(
    {
      sourceDir: extension,
      firefox: 'deved',
      args: ['-headless'],
      noInput: true,
      noReload: true,
      startUrl: [`${origin}/private.html`],
      pref: { 'browser.download.dir': join(tmp, 'downloads'), 'browser.download.folderList': 2 },
    },
    { shouldExitProgram: false },
  )
  for (let attempt = 0; (await raw('status')).isError; attempt++) assert.ok(attempt < 8, 'the extension never connected to the hub')
  tab = Number(/Tab (\d+)/.exec(await call('open_tab', { url: `${origin}/app.html` }))[1])
}

export async function stop() {
  await Promise.all(clients.map(client => client.close()))
  await firefox?.exit()
  web?.close()
  await rm(tmp, { recursive: true, force: true })
}

