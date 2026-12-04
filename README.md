# cobrowse-mcp

An MCP server plus a browser extension that lets agents work in the browser you already have open — your profile, your logins — without asking you for permission on every step. You decide once, in the extension, what agents may do and which tabs they can reach.

Firefox 139+ only for now, developed against Developer Edition.

## Install

Needs Node 20+, pnpm and Firefox 139+. Clone this repository, then:

```sh
pnpm install && pnpm build    # builds dist/server.js and dist/cobrowse.xpi
```

**1. The extension.** Open `dist/cobrowse.xpi` in Firefox and click *Add* (`pnpm ext:install` does that for Developer Edition on macOS). The build is unsigned, so Firefox needs `xpinstall.signatures.required = false` in `about:config` — possible in Developer Edition, Nightly and ESR. Release Firefox only takes a signed build: `web-ext sign --channel unlisted` with your own AMO keys.

**2. The MCP server.** For Claude Code:

```sh
claude mcp add --scope user cobrowse -- node "$PWD/dist/server.js"
```

For any other MCP client, register the same command:

```json
{ "mcpServers": { "cobrowse": { "command": "node", "args": ["/absolute/path/to/cobrowse-mcp/dist/server.js"] } } }
```

Nothing else to configure: no secrets to copy, no per-site prompts. Every MCP server process and every browser with the extension finds the others on `127.0.0.1:47600` (change with `COBROWSE_PORT` and the extension's port setting).

## What agents can reach

A tab is usable by agents when any of these holds — and it is not on the never-shared list:

| How | Where |
| --- | --- |
| You shared that tab | Toolbar button → toggle, tab context menu → *Share with agents* (works on a multi-selection), or `Alt+Shift+S` |
| Its URL matches an always-shared pattern | Settings, or toolbar button → *Always share example.com* |
| An agent opened it | Automatic. Can be confined to the always-shared list in settings |

Patterns are globs, one per line: `github.com`, `*.example.com` (includes `example.com`), `localhost:*`, `docs.google.com/spreadsheets/*`, `https://*.corp.example/*`, or `*` for everything.

Tabs that are not shared are invisible: agents cannot list them, read them, or tell them apart from tabs that do not exist. A green `on` badge on the toolbar button marks tabs agents can use.

What agents may do is a separate set of switches in settings: read pages, interact, navigate, open/close tabs, screenshots, run JavaScript, upload files, inspect network — and, off by default, cookies, downloads, history and bookmarks. The settings page also has a kill switch and a log of what agents did.

## Tools

| | |
| --- | --- |
| Tabs | `list_tabs` `open_tab` `close_tab` `focus_tab` |
| Navigation | `navigate` `go_back` `go_forward` `reload` `wait_for` |
| Reading | `snapshot` `find` `get_text` `get_html` `screenshot` |
| Acting | `click` `hover` `fill` `fill_form` `type` `press_key` `scroll` `drag` `upload_file` `handle_dialog` |
| Debugging | `evaluate` `console_messages` `network_requests` |
| Browser data | `get_cookies` `set_cookie` `delete_cookie` `search_history` `search_bookmarks` `list_downloads` `download` |
| Connection | `status` `list_browsers` `select_browser` |

`snapshot` renders the page as a compact tree — text, structure, form values, iframes and shadow DOM inline — where everything actionable carries a `[ref=kq12]` to pass to the acting tools. Every acting tool takes `snapshot: true` to return the page's new state in the same call.

Agents work in background tabs: nothing steals focus unless `focus_tab` or `open_tab { active: true }` is used. Agent-opened tabs are collected in an "Agents" tab group.

## How it works

```
agent ── stdio ── MCP server ─┐
agent ── stdio ── MCP server ─┼─ ws://127.0.0.1:47600 ── extension ── tabs
                              │   (the first server to start is the hub;
                              └─   another takes over when it exits)
```

- `src/` — the MCP server. Tool schemas live in `tools.ts`; calls are forwarded as-is to the extension, which is where every permission check happens.
- `extension/lib/access.js` — the whole access policy, as pure functions.
- `extension/lib/commands.js` — one entry per tool, each naming the capability it needs.
- `extension/content.js` — injected on demand into frames agents touch: builds snapshots and simulates input.

## Security notes

- The hub listens on loopback only. Web pages cannot reach it (connections carrying a web `Origin` are refused), and browser extensions can only register as a browser, never issue commands. Other local processes can connect; they are trusted, as they could read your browser profile anyway. Another extension could still pose as a browser and receive agents' calls — keep that in mind if you install extensions you do not trust.
- The policy covers frames too: agents cannot read or act inside an iframe showing a site they could not open, and pages embedding one cannot be screenshotted.
- Recording of console and network stops, and what was recorded is dropped, the moment a tab stops being shared. Cookie and authorization headers are hidden unless the Cookies capability is on.
- Agent-supplied JavaScript (`evaluate`) runs in the page's own world, never in the extension's — it cannot make cross-site requests with your cookies or touch the extension's settings.
- Page content is untrusted input to the agent. With *tabs agents open can go anywhere* enabled (the default), a prompt-injected agent can visit any site that is not on the never-shared list while logged in as you. Turn it off, or block sensitive sites, if that matters.
- Password field values are masked in snapshots.

## Limits

Input is simulated with synthetic DOM events, because Firefox gives extensions no trusted input. In practice that means: CSS `:hover` styles do not apply (JS hover handlers do), native widgets such as the file picker and `<select>` popups never open (`upload_file` and `fill` set them directly), and sites that check `event.isTrusted` will notice. Keyboard-shortcut extensions (Surfingkeys, Vimium…) see the simulated keys as well: text entry is safe, because the field is clicked first like they expect, but `press_key` outside a text field runs their commands just as your own key press would. `about:` pages, addons.mozilla.org and the PDF viewer are off limits to all extensions.

## Development

```sh
pnpm test        # access-policy unit tests
pnpm test:e2e    # launches a throwaway headless Firefox Developer Edition and drives the real server + extension
pnpm ext:run     # Firefox with a temporary profile and the extension loaded from source
```

## Other browsers

The hub protocol is browser-agnostic and the hub already accepts several browsers at once (`list_browsers` / `select_browser`), so supporting Chrome or Safari means adding an extension build for them, not changing the server. The Firefox-specific parts are confined to the extension: Manifest V2 background page, `tabs.captureTab`, `runtime.getFrameId`, Xray-based input (`wrappedJSObject`), and CSP-exempt script `src` for `evaluate`. A Chromium build would use a Manifest V3 service worker and `chrome.debugger` for input, screenshots and evaluation.

## License

[MIT](LICENSE)
