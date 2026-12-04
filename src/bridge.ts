import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'

export interface Agent {
  id: string
  name: string
}

export interface BrowserInfo {
  id: string
  name: string
  version: string
}

interface Call {
  method: string
  params?: unknown
  agent: Agent
  browser?: string
}

interface Link {
  call(call: Call): Promise<unknown>
  closed: Promise<void>
}

const NO_BROWSER =
  'No browser is connected. Make sure Firefox is running with the Cobrowse extension installed and enabled, and that its port setting matches COBROWSE_PORT.'

// Sends { id, ...payload } and resolves with the matching { id, result } / { id, error } reply.
function requester(ws: WebSocket) {
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
  ws.on('message', raw => {
    const { id, result, error } = parse(raw)
    const waiting = pending.get(id)
    if (!waiting) return
    pending.delete(id)
    if (error === undefined) waiting.resolve(result)
    else waiting.reject(new Error(error))
  })
  ws.on('close', () => {
    for (const waiting of pending.values()) waiting.reject(new Error('The connection dropped mid-request — try again.'))
    pending.clear()
  })
  return (payload: object) =>
    new Promise<unknown>((resolve, reject) => {
      const id = randomUUID()
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, ...payload }))
    })
}

// Anything in a browser can open a socket to localhost. Pages are turned away; extensions may
// register as a browser but only local processes, which send no Origin, may issue commands.
const fromExtension = (request: IncomingMessage) => /^(moz|chrome|safari-web)-extension:\/\//.test(request.headers.origin ?? '')

const parse = (raw: unknown) => {
  try {
    return JSON.parse(String(raw)) ?? {}
  } catch {
    return {}
  }
}

// The first MCP server process to start owns the port. Browsers connect to it, and so do the
// MCP servers of every other agent session, which relay their calls through it.
function hub(server: WebSocketServer): Link {
  const browsers = new Map<string, { info: BrowserInfo; request: ReturnType<typeof requester> }>()

  async function call({ browser, ...rest }: Call): Promise<unknown> {
    if (rest.method === 'list_browsers') return [...browsers.values()].map(b => b.info)
    for (let waited = 0; !browsers.size && waited < 8000; waited += 250) await sleep(250)
    const target = browser ? browsers.get(browser) : [...browsers.values()].at(-1)
    if (!target) throw new Error(browser && browsers.size ? `Browser ${browser} is no longer connected — see list_browsers.` : NO_BROWSER)
    return target.request(rest)
  }

  server.on('connection', (ws, request) => {
    const extension = fromExtension(request)
    if (request.headers.origin && !extension) return ws.close()
    ws.on('error', () => ws.terminate())
    ws.once('message', raw => {
      const hello = parse(raw)
      if (hello.role === 'browser' && hello.browser?.id) {
        const info: BrowserInfo = hello.browser
        browsers.set(info.id, { info, request: requester(ws) })
        ws.on('close', () => browsers.delete(info.id))
      } else if (hello.role === 'agent' && !extension) {
        ws.on('message', async raw => {
          const { id, ...rest } = parse(raw)
          const reply = await call(rest).then(
            result => ({ id, result }),
            (error: Error) => ({ id, error: error.message }),
          )
          ws.send(JSON.stringify(reply))
        })
      } else {
        ws.close()
      }
    })
  })

  return { call, closed: new Promise(resolve => server.on('close', resolve)) }
}

function listen(port: number) {
  return new Promise<WebSocketServer | undefined>((resolve, reject) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port })
    server.once('listening', () => resolve(server))
    server.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? resolve(undefined) : reject(error)))
  })
}

function join(port: number) {
  return new Promise<Link | undefined>(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    ws.once('error', () => resolve(undefined))
    ws.once('open', () => {
      ws.send(JSON.stringify({ role: 'agent' }))
      resolve({ call: requester(ws), closed: new Promise(done => ws.once('close', () => done())) })
    })
  })
}

async function open(port: number): Promise<Link> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const server = await listen(port)
    if (server) return hub(server)
    const link = await join(port)
    if (link) return link
    await sleep(100)
  }
  throw new Error(`Port ${port} is taken by something that isn't a cobrowse hub. Set COBROWSE_PORT (and the extension's port setting) to another port.`)
}

export class Bridge {
  private link?: Promise<Link>

  constructor(
    private port: number,
    private agent: Agent,
  ) {}

  // Becomes the hub, or joins the existing one; takes over when the hub's process goes away.
  connect(): Promise<Link> {
    return (this.link ??= open(this.port).then(
      link => {
        link.closed.then(() => {
          this.link = undefined
          this.connect().catch(() => {})
        })
        return link
      },
      error => {
        this.link = undefined
        throw error
      },
    ))
  }

  async call(method: string, params?: unknown, browser?: string): Promise<unknown> {
    const link = await this.connect()
    return link.call({ method, params, browser, agent: this.agent })
  }
}
