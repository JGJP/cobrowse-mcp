#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, extname, resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { Bridge, type BrowserInfo } from './bridge.js'
import { tools } from './tools.js'

const INSTRUCTIONS = `Drives the browser the user already has open, through the Cobrowse extension. The user decides in the extension which tabs you can reach and what you may do; anything else fails with an explanation you should relay rather than work around.

Work in your own tab: open_tab, then snapshot to read the page and act on elements by the refs it gives you. Pass snapshot: true to an action to see the page afterwards in the same call. When several agents run in parallel, each should open its own tab and pass tabId on every call. Close the tabs you opened when done.`

type Reply = string | { text?: string; image?: { data: string; mimeType: string } }

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.md': 'text/markdown', '.zip': 'application/zip',
}

const agent = { id: randomUUID(), name: 'agent' }
const bridge = new Bridge(Number(process.env.COBROWSE_PORT ?? 47600), agent)
let browser: string | undefined

const { version } = createRequire(import.meta.url)('../package.json')
const server = new McpServer({ name: 'cobrowse', version }, { instructions: INSTRUCTIONS })
server.server.oninitialized = () => {
  agent.name = server.server.getClientVersion()?.name ?? agent.name
}

// Work that has to happen on this side of the socket, where the filesystem is.
const local: Record<string, (args: any) => Promise<Reply>> = {
  async upload_file({ paths, ...args }) {
    const files = await Promise.all(
      (paths as string[]).map(async path => ({
        name: basename(path),
        type: MIME[extname(path).toLowerCase()] ?? 'application/octet-stream',
        data: (await readFile(path)).toString('base64'),
      })),
    )
    return bridge.call('upload_file', { ...args, files }, browser) as Promise<Reply>
  },
  async screenshot({ path, ...args }) {
    const reply = (await bridge.call('screenshot', args, browser)) as Exclude<Reply, string>
    if (!path || !reply.image) return reply
    await writeFile(path, Buffer.from(reply.image.data, 'base64'))
    return `${reply.text}, saved to ${resolve(path)}`
  },
}

function toResult(reply: Reply): CallToolResult {
  if (typeof reply === 'string') return { content: [{ type: 'text', text: reply }] }
  return {
    content: [
      ...(reply.text ? [{ type: 'text' as const, text: reply.text }] : []),
      ...(reply.image ? [{ type: 'image' as const, ...reply.image }] : []),
    ],
  }
}

const guarded = (run: (args: any) => Promise<Reply>) => (args: unknown) =>
  run(args).then(toResult, (error: Error): CallToolResult => ({ isError: true, content: [{ type: 'text', text: error.message }] }))

for (const [name, tool] of Object.entries(tools)) {
  server.registerTool(
    name,
    { description: tool.description, inputSchema: tool.schema, annotations: { readOnlyHint: tool.readOnly ?? false, openWorldHint: true } },
    guarded(local[name] ?? (args => bridge.call(name, args, browser) as Promise<Reply>)),
  )
}

const describeBrowser = (info: BrowserInfo) => `${info.id}  ${info.name} ${info.version}`

server.registerTool(
  'list_browsers',
  { description: 'Browsers currently connected through the Cobrowse extension. Only needed when more than one is open.', inputSchema: {}, annotations: { readOnlyHint: true } },
  guarded(async () => {
    const browsers = (await bridge.call('list_browsers')) as BrowserInfo[]
    return browsers.map(info => `${describeBrowser(info)}${info.id === browser ? '  (selected)' : ''}`).join('\n') || 'No browser is connected.'
  }),
)

server.registerTool(
  'select_browser',
  { description: 'Send the following calls to one specific browser. By default they go to the most recently connected one.', inputSchema: { id: z.string().describe('From list_browsers') } },
  guarded(async ({ id }) => {
    const browsers = (await bridge.call('list_browsers')) as BrowserInfo[]
    const match = browsers.find(info => info.id === id)
    if (!match) throw new Error(`No connected browser has id ${id}.`)
    browser = id
    return `Using ${describeBrowser(match)}`
  }),
)

// Start (or join) the hub right away so the browser is connected by the time the first tool is called.
bridge.connect().catch(() => {})
await server.connect(new StdioServerTransport())
// The hub socket would keep the process alive after the client is gone.
process.stdin.on('end', () => process.exit(0))
