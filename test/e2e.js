// Drives a throwaway headless Firefox through the real MCP server and extension.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { HUB_PORT, backdoor, call, clients, connect, denied, evaluate, origin, raw, ref, site, snap, start, stop, tab, textOf, tmp } from './harness.js'

before(() => start())
after(() => stop())

test('status describes the connection', async () => {
  const status = await call('status')
  assert.match(status, /Connected to Firefox/)
  assert.match(status, /Allowed: read, interact/)
  assert.match(status, /Turned off by the user: cookies, downloads, history, bookmarks/)
  assert.match(status, /Your current tab — Tab \d+: Cobrowse fixture/)
})

test('snapshot shows what a person would see', async () => {
  const text = await snap()
  for (const expected of [
    /^Tab \d+: Cobrowse fixture — http/,
    /- heading "Fixture" \[level=1\]/,
    /- navigation "Primary"/,
    /- link "Other page" \[ref=[a-z]{2}\d+\] \[href=\/other\.html\]/,
    /- textbox "Name" \[ref=[a-z]{2}\d+\]/,
    /- textbox "Email" \[ref=[a-z]{2}\d+\] \[type=email\]/,
    /- textbox "Password" \[ref=[a-z]{2}\d+\] \[type=password\] \[value="••••"\]/,
    /- combobox "Country" \[ref=[a-z]{2}\d+\] \[value="Choose…"\]/,
    /- option "Japan"/,
    /- checkbox "Accept terms" \[ref=[a-z]{2}\d+\]/,
    /- radio "Free" \[ref=[a-z]{2}\d+\] \[checked\]/,
    /- textbox "Notes" \[ref=[a-z]{2}\d+\] \[editable\]/,
    /- button "Disabled button" \[ref=[a-z]{2}\d+\] \[disabled\]/,
    /- clickable "A clickable card" \[ref=[a-z]{2}\d+\]/,
    /- button "Shadow button" \[ref=[a-z]{2}\d+\]/,
    /- iframe "Same-origin frame" \[frame=f\d+\]\n\s+- button "Frame button" \[ref=f\d+[a-z]{2}\d+\]/,
    /- iframe "Cross-origin frame" \[frame=f\d+\]\n\s+- button "Frame button" \[ref=f\d+[a-z]{2}\d+\]/,
    /- generic "Scroller" \[ref=[a-z]{2}\d+\] \[scrollable\]/,
    /- row: Fruit \| Price/,
    /- row: Pear \| $/m,
    /The very bottom/,
  ]) {
    assert.match(text, expected)
  }
  assert.doesNotMatch(text, /INVISIBLE-TEXT|hunter2|Hidden details body/)

  const compact = await snap({ interactiveOnly: true })
  assert.match(compact, /- button "Create account"/)
  assert.doesNotMatch(compact, /heading|Fruit/)
  assert.doesNotMatch(await snap({ viewportOnly: true }), /The very bottom/)
  assert.match(await snap({ selector: 'table' }), /\n\n- table\n  - row: Fruit \| Price/)
  assert.match(await snap({ maxChars: 300 }), /Snapshot cut at 300 of \d+ chars/)
})

test('fill_form handles every kind of control', async () => {
  const text = await snap()
  const at = pattern => ({ ref: /\[ref=(\w+)\]/.exec(text.split('\n').find(l => pattern.test(l)))[1] })
  await call('fill_form', {
    tabId: tab,
    fields: [
      { ...at(/textbox "Name"/), value: 'Ada Lovelace' },
      { ...at(/textbox "Email"/), value: 'ada@example.com' },
      { ...at(/spinbutton "Age"/), value: '36' },
      { ...at(/textbox "Birthday"/), value: '1815-12-10' },
      { ...at(/slider "Volume"/), value: '8' },
      { ...at(/textbox "Bio"/), value: 'Line one\nLine two' },
      { ...at(/combobox "Country"/), value: 'Japan' },
      { ...at(/listbox "Toppings"/), value: ['Cheese', 'Olives'] },
      { ...at(/checkbox "Accept terms"/), value: true },
      { ...at(/radio "Pro"/), value: true },
      { ...at(/textbox "Notes"/), value: 'Rich text here' },
    ],
  })
  const after = await call('click', { tabId: tab, ...at(/button "Create account"/), snapshot: true })
  assert.match(after, /Clicked button "Create account"/)
  assert.match(after, /- combobox "Country" \[ref=[a-z]{2}\d+\] \[value="Japan"\]/)
  assert.deepEqual(JSON.parse(await textOf('submitted')), {
    name: 'Ada Lovelace', email: 'ada@example.com', password: 'hunter2', age: '36', birthday: '1815-12-10', volume: '8',
    bio: 'Line one\nLine two', country: 'jp', toppings: ['Cheese', 'Olives'], terms: 'on', plan: 'pro',
    editor: 'Rich text here', submitter: 'Create account',
  })

  await call('fill', { tabId: tab, ...at(/checkbox "Accept terms"/), value: false })
  await call('fill', { tabId: tab, selector: '#name', value: 'Grace', submit: true })
  const resubmitted = JSON.parse(await textOf('submitted'))
  assert.equal(resubmitted.name, 'Grace')
  assert.equal(resubmitted.terms, undefined)
  assert.equal(resubmitted.submitter, 'Create account')
  assert.match(await denied('fill', { tabId: tab, ...at(/combobox "Country"/), value: 'Atlantis' }), /No option "Atlantis".*Japan \| France/)
})

test('framework-controlled inputs notice fill and type', async () => {
  await call('fill', { tabId: tab, selector: '#controlled', value: 'abc' })
  assert.equal(await textOf('controlled-state'), 'state:abc')
  await call('type', { tabId: tab, selector: '#controlled', text: 'de' })
  assert.equal(await textOf('controlled-state'), 'state:abcde')
  assert.equal(await call('type', { tabId: tab, selector: '#controlled', text: 'fgh', delay: 30 }), 'Typed "fgh" into textbox "Controlled input"')
  assert.equal(await textOf('controlled-state'), 'state:abcdefgh')
  await call('fill', { tabId: tab, selector: '#controlled', value: '' })
  assert.equal(await textOf('controlled-state'), 'state:')
})

test('focus events fire even though the tab is in the background', async () => {
  assert.equal(await evaluate('document.hasFocus()'), 'false')
  await evaluate('document.activeElement.blur(); document.getElementById("focus-log").textContent = ""')
  await call('fill', { tabId: tab, selector: '#search', value: 'a' })
  await call('type', { tabId: tab, selector: '#keys', text: 'b' })
  await call('click', { tabId: tab, selector: '#double' })
  await call('click', { tabId: tab, selector: 'h1' })
  assert.equal(await textOf('focus-log'), 'focusin:search focusout:search focusin:keys focusout:keys focusin:double focusout:double ')
  await evaluate('document.getElementById("search").value = ""; document.getElementById("keys").value = ""; document.getElementById("key-log").textContent = ""')
})

test('typing gets past keyboard-shortcut extensions', async () => {
  const opened = Number(/Tab (\d+)/.exec(await call('open_tab', { url: `${origin}/shortcuts.html` }))[1])
  const value = code => call('evaluate', { tabId: opened, code })
  await call('type', { tabId: opened, selector: '#field', text: 'fox', delay: 10 })
  await call('press_key', { tabId: opened, key: 'x' })
  assert.equal(await value('document.getElementById("field").value'), '"foxx"')
  await call('fill', { tabId: opened, selector: '#editor', value: 'x' })
  await call('type', { tabId: opened, selector: '#editor', text: 'yz' })
  assert.equal(await value('document.getElementById("editor").textContent'), '"xyz"')
  await call('fill', { tabId: opened, selector: '#field', value: 'again' })
  assert.equal(await value('document.activeElement.id'), '"field"')
  assert.equal(await value('document.getElementById("commands").textContent'), '""')
  await call('close_tab', { tabId: opened })
})

test('typing drives key-event widgets', async () => {
  const typed = await call('type', { tabId: tab, selector: '#search', text: 'to', snapshot: true })
  assert.match(typed, /- option "Tokyo" \[ref=[a-z]{2}\d+\]/)
  await call('click', { tabId: tab, ref: /- option "Toronto" \[ref=(\w+)\]/.exec(typed)[1] })
  assert.equal(await evaluate('document.getElementById("search").value'), '"Toronto"')

  await call('type', { tabId: tab, selector: '#keys', text: 'hi' })
  await call('press_key', { tabId: tab, key: 'Control+b' })
  await call('press_key', { tabId: tab, key: 'Backspace' })
  await call('press_key', { tabId: tab, key: 'ArrowDown' })
  assert.equal(await textOf('key-log'), 'h i C-b Backspace ArrowDown ')
  assert.equal(await evaluate('document.getElementById("keys").value'), '"h"')
  await call('press_key', { tabId: tab, key: 'Shift+Tab' })
  assert.equal(await evaluate('document.activeElement.id'), '"search"')
  assert.match(await denied('press_key', { tabId: tab, key: 'Hyper+x' }), /Unknown modifier/)
})

test('pointer actions', async () => {
  assert.match(await call('click', { tabId: tab, selector: '#counter' }), /Clicked button "Clicked 0 times"/)
  assert.equal(await textOf('counter'), 'Clicked 1 times')
  await call('click', { tabId: tab, selector: '#double', doubleClick: true })
  assert.equal(await textOf('pointer-log'), 'double-clicked')
  await call('click', { tabId: tab, selector: '#context', button: 'right' })
  assert.equal(await textOf('pointer-log'), 'context menu')
  await call('click', { tabId: tab, selector: '#modified', modifiers: ['Shift'] })
  assert.equal(await textOf('pointer-log'), 'shift:true')
  await call('click', { tabId: tab, ref: await ref(/clickable "A clickable card"/) })
  assert.equal(await textOf('pointer-log'), 'card clicked')
  assert.match(await call('click', { tabId: tab, selector: '#covered' }), /covered by .*clicked through/)
  assert.equal(await textOf('pointer-log'), 'covered clicked')
  assert.match(await denied('click', { tabId: tab, ref: await ref(/"Disabled button"/) }), /is disabled/)
  assert.match(await denied('click', { tabId: tab, ref: 'zz99999' }), /is gone — take a new snapshot/)
  assert.match(await denied('click', { tabId: tab, selector: '#nope' }), /No element matches/)

  assert.match(await call('hover', { tabId: tab, selector: '#hover-target', snapshot: true }), /- menuitem "Menu action"/)
  await call('hover', { tabId: tab, selector: '#counter' })
  assert.doesNotMatch(await snap(), /Menu action/)

  await call('click', { tabId: tab, ref: await ref(/button "More details"/) })
  assert.match(await snap(), /Hidden details body/)
})

test('clicking by coordinates, also into frames', async () => {
  const at = selector => evaluate(`const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }`).then(JSON.parse)
  const before = await textOf('counter')
  await call('click', { tabId: tab, ...(await at('#counter')) })
  assert.notEqual(await textOf('counter'), before)

  const frame = await at('iframe')
  await call('click', { tabId: tab, x: frame.x - 150 + 40, y: frame.y - 40 + 18 })
  assert.match(await snap(), /Same-origin frame.*\n.*\n.*\n\s+- text: frame clicked/)
})

test('frames and shadow DOM are first-class', async () => {
  const text = await snap()
  const [same, cross] = [...text.matchAll(/- button "Frame button" \[ref=(f\d+[a-z]{2}\d+)\]/g)].map(m => m[1])
  await call('click', { tabId: tab, ref: cross })
  const inputs = [...text.matchAll(/- textbox "Frame input" \[ref=(f(\d+)[a-z]{2}\d+)\]/g)]
  await call('fill', { tabId: tab, ref: inputs[1][1], value: 'in the frame' })
  assert.equal(await evaluate('document.querySelector("input").value', { frameId: Number(inputs[1][2]) }), '"in the frame"')
  assert.equal(await evaluate('location.search', { frameId: Number(inputs[1][2]) }), '"?cross"')
  assert.ok(same)

  await call('click', { tabId: tab, ref: await ref(/"Shadow button"/) })
  await call('fill', { tabId: tab, ref: await ref(/"Shadow input"/), value: 'in the shadow' })
  const after = await snap()
  assert.match(after, /shadow clicked/)
  assert.match(after, /"Shadow input" \[ref=[a-z]{2}\d+\] \[value="in the shadow"\]/)
  assert.equal((after.match(/frame clicked/g) ?? []).length, 2)
})

test('links, new tabs and history', async () => {
  const opened = await call('click', { tabId: tab, selector: '#blank-link' })
  assert.match(opened, /Opened new Tab \d+: Other page — .*other\.html\?new/)
  const child = Number(/Opened new Tab (\d+)/.exec(opened)[1])
  assert.match(await call('get_text', { tabId: child }), /OTHER-CONTENT/)
  assert.match(await call('list_tabs'), new RegExp(`Tab ${child}: Other page .* \\[opened by an agent\\]`))
  await call('close_tab', { tabId: child })
  assert.doesNotMatch(await call('list_tabs'), new RegExp(`Tab ${child}:`))
  assert.match(await denied('snapshot', { tabId: child }), /not shared with agents/)

  assert.match(await call('click', { tabId: tab, selector: '#plain-link' }), /Page is now Tab \d+: Other page/)
  assert.match(await call('go_back', { tabId: tab }), /Cobrowse fixture/)
  assert.match(await call('go_forward', { tabId: tab, snapshot: true }), /Other page[^]*- text: OTHER-CONTENT/)
  assert.match(await call('go_forward', { tabId: tab }), /Nothing to go forward to/)
  assert.match(await call('navigate', { tabId: tab, url: `${site}/app.html` }), /Tab \d+: Cobrowse fixture/)
  assert.match(await call('reload', { tabId: tab }), /Cobrowse fixture/)
  assert.match(await call('navigate', { tabId: tab, url: 'http://127.0.0.1:1/' }), /Navigation failed/)
  await call('navigate', { tabId: tab, url: `${origin}/app.html` })
})

test('responses Firefox shows in its own viewer', async () => {
  const landed = await call('navigate', { tabId: tab, url: `${origin}/data.json`, snapshot: true })
  assert.match(landed, /^Tab \d+: .*data\.json\n\nNo snapshot: Firefox doesn't let extensions read this page/)
  assert.match(await denied('snapshot', { tabId: tab }), /built-in viewer/)
  assert.equal(await call('get_text', { tabId: tab }), '{"answer":42,"method":"GET"}')
  assert.match(await call('get_text', { tabId: tab, maxChars: 10 }), /^{"answer":\n\n\[Showing 0–10 of 28 chars/)
  assert.ok((await raw('screenshot', { tabId: tab })).image)

  await call('navigate', { tabId: tab, url: `${origin}/app.html` })
  await evaluate('const f = document.createElement("form"); f.method = "post"; f.action = "/data.json"; document.body.append(f); f.submit()')
  await call('wait_for', { tabId: tab, url: 'data.json' })
  assert.match(await denied('get_text', { tabId: tab }), /built-in viewer/)
  await call('navigate', { tabId: tab, url: `${origin}/app.html` })
})

test('dialogs are answered instead of blocking', async () => {
  await call('click', { tabId: tab, selector: '#confirm' })
  assert.equal(await textOf('dialog-log'), 'deleted')
  assert.match(await call('handle_dialog', { tabId: tab, accept: false }), /dismissed/)
  await call('click', { tabId: tab, selector: '#confirm' })
  assert.equal(await textOf('dialog-log'), 'kept')
  await call('handle_dialog', { tabId: tab, accept: true, promptText: 'report.txt' })
  await call('click', { tabId: tab, selector: '#prompt' })
  assert.equal(await textOf('dialog-log'), 'renamed:report.txt')
  const log = await call('console_messages', { tabId: tab, level: 'dialog' })
  assert.match(log, /\[dialog\] confirm\("Really delete\?"\) → accepted\n\[dialog\] confirm\("Really delete\?"\) → dismissed\n\[dialog\] prompt\("New name\?"\) → "report.txt"/)
})

test('files and dragging', async () => {
  const hello = join(tmp, 'hello.txt')
  const data = join(tmp, 'data.json')
  await writeFile(hello, 'hi there')
  await writeFile(data, '{"a":1}')
  assert.match(await call('upload_file', { tabId: tab, selector: '#file', paths: [hello, data] }), /Attached hello.txt, data.json/)
  assert.equal(await textOf('file-log'), 'hello.txt|text/plain|hi there;data.json|application/json|{"a":1}')
  assert.match(await snap(), /filechooser "Attachment" \[ref=[a-z]{2}\d+\] \[type=file\] \[files="hello.txt, data.json"\]/)
  await call('upload_file', { tabId: tab, selector: '#dropzone', paths: [data] })
  assert.equal(await textOf('file-log'), 'data.json|application/json|{"a":1}')
  assert.match(await denied('upload_file', { tabId: tab, selector: '#file', paths: [join(tmp, 'missing.txt')] }), /ENOENT/)

  await call('drag', { tabId: tab, fromSelector: '#item', toSelector: '#bin' })
  assert.equal(await textOf('drag-log'), 'dropped:item-1')
  await call('drag', { tabId: tab, fromSelector: '#knob', toSelector: '#bin' })
  assert.ok(JSON.parse(await evaluate('parseFloat(document.getElementById("knob").style.left)')) > 0)
})

test('scrolling', async () => {
  assert.match(await call('scroll', { tabId: tab, direction: 'bottom' }), /Scrolled bottom — now at (\d+) of \1px/)
  assert.match(await snap({ viewportOnly: true }), /The very bottom/)
  await call('scroll', { tabId: tab, direction: 'top' })
  assert.equal(await evaluate('scrollY'), '0')
  await call('scroll', { tabId: tab, direction: 'down', amount: 300 })
  assert.equal(await evaluate('scrollY'), '300')
  assert.match(await call('scroll', { tabId: tab, selector: '#scroller', direction: 'down' }), /in div "Scroller"/)
  assert.ok(JSON.parse(await evaluate('document.getElementById("scroller").scrollTop')) > 0)
  assert.match(await call('scroll', { tabId: tab, selector: '#bottom' }), /into view/)
  assert.match(await snap({ maxChars: 200 }), /Scrolled to \d+ of \d+px/)
})

test('reading: text, html, find', async () => {
  assert.match(await call('get_text', { tabId: tab }), /Sign up[^]*The very bottom/)
  const page = await call('get_text', { tabId: tab, maxChars: 50 })
  assert.match(page, /\[Showing 0–50 of \d+ chars — pass offset=50 for more\]/)
  assert.equal(await call('get_text', { tabId: tab, selector: 'h1' }), 'Fixture')
  assert.match(await call('get_html', { tabId: tab, selector: '#bottom' }), /^<p id="bottom">The very bottom<\/p>$/)
  const found = await call('find', { tabId: tab, text: 'pear' })
  assert.match(found, /- cell "Pear" \[ref=[a-z]{2}\d+\]/)
  assert.equal(await call('get_text', { tabId: tab, ref: /ref=(\w+)/.exec(found)[1] }), 'Pear')
  assert.match(await call('find', { tabId: tab, text: 'you@example' }), /textbox "Email"/)
  assert.match(await call('find', { tabId: tab, text: 'zzzz' }), /Nothing on the page matches/)
})

test('screenshots of a background tab', async () => {
  const png = Buffer.from('89504e47', 'hex')
  const viewport = await raw('screenshot', { tabId: tab })
  assert.equal(viewport.image.mimeType, 'image/png')
  const bytes = Buffer.from(viewport.image.data, 'base64')
  assert.ok(bytes.subarray(0, 4).equals(png))
  // Not blank: a rendered page compresses far worse than a flat colour.
  assert.ok(bytes.length > 5000, `viewport screenshot is only ${bytes.length} bytes`)
  const full = await raw('screenshot', { tabId: tab, fullPage: true })
  assert.ok(full.image.data.length > viewport.image.data.length)
  const element = await raw('screenshot', { tabId: tab, selector: '#counter', format: 'jpeg', quality: 60 })
  assert.equal(element.image.mimeType, 'image/jpeg')
  assert.ok(element.image.data.length < viewport.image.data.length)
  const path = join(tmp, 'shot.png')
  assert.match(await call('screenshot', { tabId: tab, path }), /saved to .*shot\.png/)
  assert.ok((await readFile(path)).subarray(0, 4).equals(png))
})

test('evaluate runs as the page, never with the extension\'s privileges', async () => {
  assert.equal(await evaluate('1 + 1'), '2')
  assert.equal(await evaluate('const a = 2; return a * 21'), '42')
  assert.equal(await evaluate('await new Promise(r => setTimeout(() => r("later"), 50))'), '"later"')
  assert.equal(await evaluate('() => document.title'), '"Cobrowse fixture"')
  assert.equal(await evaluate('document.querySelector("h1")'), '<h1>Fixture</h1>')
  assert.equal(await evaluate('window.appGlobal'), '{\n  "answer": 42\n}')
  assert.equal(await evaluate('// a comment\nappGlobal.answer + 1 // trailing'), '43')
  assert.match(await denied('evaluate', { tabId: tab, code: 'nope()' }), /ReferenceError: nope is not defined/)
  assert.match(await denied('evaluate', { tabId: tab, code: 'throw new Error("mine")' }), /Error: mine/)
  assert.match(await denied('evaluate', { tabId: tab, code: 'let let = 1' }), /SyntaxError/)
  // Not a secure context, so no crypto.randomUUID and friends.
  const blank = Number(/Tab (\d+)/.exec(await call('open_tab'))[1])
  assert.equal(await evaluate('isSecureContext', { tabId: blank }), 'false')
  await call('close_tab', { tabId: blank })

  assert.equal(await evaluate('typeof browser + typeof chrome + typeof wrappedJSObject + typeof exportFunction'), '"undefinedundefinedundefinedundefined"')
  const crossSite = `http://localhost:${new URL(origin).port}/private.html`
  assert.match(await denied('evaluate', { tabId: tab, code: `await (await fetch(${JSON.stringify(crossSite)})).text()` }), /NetworkError/)
})

test('pages with a strict CSP', async () => {
  await call('navigate', { tabId: tab, url: `${origin}/csp.html` })
  await call('click', { tabId: tab, selector: '#b' })
  assert.equal(await textOf('out'), 'guarded clicked')
  await call('fill', { tabId: tab, selector: 'input', value: 'typed past CSP' })
  assert.equal(await evaluate('document.querySelector("input").value'), '"typed past CSP"')
  assert.equal(await evaluate('cspGlobal'), '"page-secret"')
  assert.match(await denied('evaluate', { tabId: tab, code: 'eval("1")' }), /EvalError/)
  await call('navigate', { tabId: tab, url: `${origin}/app.html` })
})

test('console and network recording', async () => {
  await call('click', { tabId: tab, selector: '#log' })
  await call('click', { tabId: tab, selector: '#throw' })
  const log = await call('console_messages', { tabId: tab })
  assert.match(log, /\[navigation\] .*app\.html\n\[log\] fixture loaded/)
  assert.match(log, /\[warn\] careful {"a":1}/)
  assert.match(log, /\[error\] Error: boom-error/)
  assert.match(log, /\[error\] Uncaught Error: uncaught-boom/)
  assert.doesNotMatch(await call('console_messages', { tabId: tab, level: 'warn', clear: true }), /boom/)
  assert.match(await call('console_messages', { tabId: tab }), /No console messages/)

  await call('click', { tabId: tab, selector: '#fetch' })
  await call('wait_for', { tabId: tab, text: 'echo:{"hello":"world"}' })
  assert.match(await call('network_requests', { tabId: tab, filter: 'app.html' }), /200 GET .*app\.html \(main_frame, \d+ms/)
  const detailed = await call('network_requests', { tabId: tab, filter: '/api/echo', headers: true })
  assert.match(detailed, /200 POST .*\/api\/echo\?q=1 \(xmlhttprequest/)
  assert.match(detailed, /request body: {"hello":"world"}/)
  assert.match(detailed, /request headers: {.*"User-Agent"/)
})

test('wait_for', async () => {
  await evaluate('setTimeout(() => document.body.append("LATE-ARRIVAL"), 600)')
  assert.match(await call('wait_for', { tabId: tab, text: 'LATE-ARRIVAL' }), /Condition met/)
  await evaluate('setTimeout(() => (location.href = "/other.html"), 300)')
  assert.match(await call('wait_for', { tabId: tab, url: 'other.html', text: 'OTHER-CONTENT' }), /Condition met\. Tab \d+: .*other\.html/)
  assert.match(await denied('wait_for', { tabId: tab, selector: '#never', timeout: 1 }), /Timed out waiting for/)
  await call('navigate', { tabId: tab, url: `${origin}/app.html` })
})

test("the user's tabs stay private until shared", async () => {
  const mine = (await backdoor('__tabs')).find(t => t.url.includes('private.html')).id
  const refused = await denied('snapshot', { tabId: mine })
  assert.match(refused, /not shared with agents/)
  assert.equal(refused, (await denied('snapshot', { tabId: 99999 })).replace('99999', mine))
  assert.match(await denied('screenshot', { tabId: mine }), /not shared/)
  assert.match(await denied('evaluate', { tabId: mine, code: '1' }), /not shared/)
  assert.doesNotMatch(await call('list_tabs'), /Private page/)

  await backdoor('__share', { tabId: mine, on: true })
  assert.match(await call('get_text', { tabId: mine }), /PRIVATE-CONTENT/)
  assert.match(await call('list_tabs'), /Private page — .* \[shared by user/)
  assert.match(await call('list_tabs', { query: 'PRIVATE' }), /^Tab \d+: Private page.*$/)
  await backdoor('__share', { tabId: mine, on: false })
  assert.match(await denied('get_text', { tabId: mine }), /not shared/)

  await backdoor('__settings', { allow: [`${site}/private*`] })
  assert.match(await call('get_text', { tabId: mine }), /PRIVATE-CONTENT/)
  assert.match(await call('list_tabs'), /Private page — .* \[matches allow list/)
  await backdoor('__settings', { block: [`${site}/private*`] })
  assert.match(await denied('get_text', { tabId: mine }), /not shared/)
  await backdoor('__share', { tabId: mine, on: true })
  assert.match(await denied('get_text', { tabId: mine }), /blocked for agents/)
  assert.match(await denied('navigate', { tabId: tab, url: `${origin}/private.html` }), /don't allow agents to open/)
  await backdoor('__settings', { allow: [], block: [] })
  await backdoor('__share', { tabId: mine, on: false })
  await call('status')
})

test('capabilities gate what agents may do', async () => {
  const { DEFAULTS } = await import('../extension/lib/settings.js')
  assert.match(await denied('get_cookies', { tabId: tab }), /"Cookies" is turned off for agents/)
  assert.match(await denied('search_history', { query: 'app' }), /"History" is turned off/)

  const all = Object.fromEntries(Object.keys(DEFAULTS.capabilities).map(c => [c, true]))
  await backdoor('__settings', { capabilities: all })
  await call('set_cookie', { tabId: tab, name: 'flavour', value: 'oat' })
  assert.equal(JSON.parse(await call('get_cookies', { tabId: tab, name: 'flavour' }))[0].value, 'oat')
  assert.equal(await evaluate('document.cookie'), '"flavour=oat"')
  await call('delete_cookie', { tabId: tab, name: 'flavour' })
  assert.equal(await call('get_cookies', { tabId: tab }), '[]')
  assert.match(await call('search_history', { query: 'app.html' }), /Cobrowse fixture — .*app\.html/)
  assert.equal(await call('search_bookmarks', { query: 'no-such-bookmark' }), 'No matches.')
  assert.match(await call('download', { url: `${origin}/other.html`, filename: 'cobrowse-e2e.html' }), /Started download/)
  assert.match(await call('list_downloads', { query: 'cobrowse-e2e' }), /cobrowse-e2e\.html/)

  await backdoor('__settings', { capabilities: { ...all, interact: false, evaluate: false, screenshot: false, tabs: false, navigate: false } })
  assert.match(await denied('click', { tabId: tab, selector: '#counter' }), /"Interact with pages" is turned off/)
  assert.match(await denied('evaluate', { tabId: tab, code: '1' }), /"Run JavaScript" is turned off/)
  assert.match(await denied('screenshot', { tabId: tab }), /turned off/)
  assert.match(await denied('open_tab', { url: origin }), /turned off/)
  assert.match(await denied('navigate', { tabId: tab, url: origin }), /turned off/)
  assert.match(await snap(), /Fixture/)
  await backdoor('__settings', { capabilities: DEFAULTS.capabilities })
})

test('agent tabs can be confined to the allow list', async () => {
  await backdoor('__settings', { agentTabsAnywhere: false, allow: [`${site}/other*`] })
  assert.match(await denied('snapshot', { tabId: tab }), /not shared/)
  assert.match(await denied('open_tab', { url: `${origin}/app.html` }), /don't allow agents to open/)
  const opened = await call('open_tab', { url: `${origin}/other.html` })
  const confined = Number(/Tab (\d+)/.exec(opened)[1])
  assert.match(await denied('navigate', { tabId: confined, url: `${origin}/app.html` }), /don't allow/)
  // A link out of the allow list still navigates, but the agent loses the tab there.
  assert.equal(await call('click', { tabId: confined, selector: 'a', snapshot: true }), `Tab ${confined} is now on a page that is not shared with agents.`)
  assert.match(await denied('snapshot', { tabId: confined }), /not shared/)
  await backdoor('__settings', { agentTabsAnywhere: true, allow: [] })
  await call('close_tab', { tabId: confined })
})

test('redirects and frames are not a way around the block list', async () => {
  const port = new URL(origin).port
  await backdoor('__settings', { block: [`${site}/private*`, `localhost:${port}`] })

  const opened = await call('open_tab', { url: `${origin}/redirect?to=/private.html`, snapshot: true })
  assert.match(opened, /^Opened tab \d+, but it ended up on a page that is not shared with agents\.$/)
  const stray = Number(/tab (\d+)/.exec(opened)[1])
  assert.match(await denied('get_text', { tabId: stray }), /blocked for agents/)
  assert.equal(await call('navigate', { tabId: tab, url: `${origin}/redirect?to=/private.html`, snapshot: true }), `Tab ${tab} is now on a page that is not shared with agents.`)
  assert.match(await call('status'), /You have no current tab/)
  await backdoor('__settings', { block: [`localhost:${port}`] })
  await call('close_tab', { tabId: stray })
  await call('navigate', { tabId: tab, url: `${origin}/app.html` })

  const text = await snap()
  assert.equal(text.match(/- button "Frame button"/g).length, 1)
  assert.match(text, /- iframe "Cross-origin frame" \[frame=f(\d+)\]\n\s+- text: \(That frame shows a site that is not shared with agents\.\)/)
  const blockedFrame = Number(/"Cross-origin frame" \[frame=f(\d+)\]/.exec(text)[1])
  assert.match(await denied('evaluate', { tabId: tab, code: 'document.title', frameId: blockedFrame }), /not shared with agents/)
  assert.match(await denied('click', { tabId: tab, selector: 'button', frameId: blockedFrame }), /not shared with agents/)
  assert.match(await denied('screenshot', { tabId: tab }), /embeds a site that is not shared/)
  await backdoor('__settings', { block: [] })
  assert.equal((await snap()).match(/- button "Frame button"/g).length, 2)
})

test('nothing lingers from a tab the agent has lost', async () => {
  const mine = (await backdoor('__tabs')).find(t => t.url.includes('private.html')).id
  await backdoor('__share', { tabId: mine, on: true })
  await evaluate('console.log("while shared")', { tabId: mine })
  assert.match(await call('console_messages', { tabId: mine }), /while shared/)
  assert.match(await call('network_requests', { tabId: tab }), /app\.html/)
  await backdoor('__share', { tabId: mine, on: false })
  await backdoor('__share', { tabId: mine, on: true })
  assert.match(await call('console_messages', { tabId: mine }), /No console messages/)
  await backdoor('__share', { tabId: mine, on: false })

  const before = await ref(/button "Clicked/)
  await call('reload', { tabId: tab })
  assert.match(await denied('click', { tabId: tab, ref: before }), /is gone — take a new snapshot/)
})

test('secrets and internals stay out of reach', async () => {
  await evaluate('document.cookie = "session=s3cret"; await fetch("/api/echo")')
  const hidden = await call('network_requests', { tabId: tab, filter: '/api/echo', headers: true })
  assert.match(hidden, /"Cookie":"\(hidden: needs the Cookies capability\)"/)
  assert.doesNotMatch(hidden, /s3cret/)
  await evaluate('document.cookie = "session=; max-age=0"')
  assert.match(await call('find', { tabId: tab, text: 'hunter2' }), /Nothing on the page matches/)

  const settingsTab = await backdoor('__view', { path: 'ui/options.html' })
  await backdoor('__settings', { allow: ['*'] })
  await backdoor('__share', { tabId: settingsTab, on: true })
  assert.match(await denied('screenshot', { tabId: settingsTab }), /not shared with agents/)
  assert.doesNotMatch(await call('list_tabs'), /moz-extension/)
  assert.match(await denied('open_tab', { url: 'about:config' }), /don't allow agents to open/)
  await backdoor('__settings', { allow: [] })
  await backdoor('__share', { tabId: settingsTab, on: false })

  await evaluate(`for (const detail of ['null', '{', '{"level":"navigation","text":"https://forged.example/"}', '{"level":"log","text":"genuine"}']) window.dispatchEvent(new CustomEvent('__cobrowse', { detail }))`)
  const log = await call('console_messages', { tabId: tab })
  assert.match(log, /\[log\] genuine/)
  assert.doesNotMatch(log, /forged/)

  assert.ok((await snap({ maxChars: 5 })).length < 300)
  assert.doesNotMatch(await call('click', { tabId: tab, selector: 'shadow-widget' }), /covered/)
})

test('unloaded tabs are listed without loading them, and wake up when used', async () => {
  const lazy = []
  for (const n of [1, 2, 3]) lazy.push(await backdoor('__open', { url: `${origin}/other.html?lazy=${n}`, discarded: true, title: `Lazy ${n}` }))
  await backdoor('__settings', { allow: [`${site}/other.html?lazy*`] })
  const unloaded = async () => (await backdoor('__tabs')).filter(t => lazy.includes(t.id) && t.discarded).map(t => t.id)

  const listed = await call('list_tabs', { query: 'lazy' })
  assert.equal(listed.match(/matches allow list, unloaded\]/g)?.length, 3, listed)
  assert.deepEqual(await unloaded(), lazy)

  assert.match(await call('get_text', { tabId: lazy[1] }), /OTHER-CONTENT/)
  assert.deepEqual(await unloaded(), [lazy[0], lazy[2]])

  for (const id of lazy) await call('close_tab', { tabId: id })
  await backdoor('__settings', { allow: [] })
})

test('agent tabs are kept together in a tab group', async () => {
  const { groupId } = (await backdoor('__tabs')).find(t => t.id === tab)
  const groups = await backdoor('__groups')
  assert.deepEqual(groups.map(g => [g.id, g.title]), [[groupId, 'Agents']])
})

test('the settings page controls what agents get', async () => {
  const path = 'ui/options.html'
  await backdoor('__view', { path })
  const ui = async step => (await backdoor('__dom', { path, steps: [step] }))[0]

  assert.match(await denied('get_cookies', { tabId: tab }), /turned off/)
  assert.equal((await ui({ selector: '[data-capability=cookies]', click: true })).checked, true)
  assert.equal(await call('get_cookies', { tabId: tab }), '[]')
  await ui({ selector: '[data-capability=cookies]', click: true })
  assert.match(await denied('get_cookies', { tabId: tab }), /turned off/)

  const mine = (await backdoor('__tabs')).find(t => t.url.includes('private.html')).id
  await ui({ selector: '[data-list=allow]', value: `  ${site}/private*\n\n` })
  assert.match(await call('get_text', { tabId: mine }), /PRIVATE-CONTENT/)
  await ui({ selector: '[data-list=block]', value: `${site}/private*` })
  assert.match(await denied('get_text', { tabId: mine }), /not shared/)
  await ui({ selector: '[data-list=allow]', value: '' })
  await ui({ selector: '[data-list=block]', value: '' })

  await ui({ selector: '[data-setting=agentTabsAnywhere]', click: true })
  assert.match(await denied('snapshot', { tabId: tab }), /not shared/)
  await ui({ selector: '[data-setting=agentTabsAnywhere]', click: true })
  await snap()

  await new Promise(resolve => setTimeout(resolve, 2100))
  assert.match((await ui({ selector: '#reachable' })).text, /Cobrowse fixture — opened by an agent/)
  assert.match((await ui({ selector: '#log' })).text, /e2e-1 +get_cookies +✗ "Cookies" is turned off/)
  assert.match((await ui({ selector: '#connection' })).text, /agent connected/)

  const extra = Number(/Tab (\d+)/.exec(await call('open_tab', { url: `${origin}/other.html` }))[1])
  await new Promise(resolve => setTimeout(resolve, 2100))
  await ui({ selector: '#reachable .tab-row:last-child button', click: true })
  assert.match(await denied('snapshot', { tabId: extra }), /not shared/)
})

test('the toolbar popup shares the tab it is opened on', async () => {
  const mine = (await backdoor('__tabs')).find(t => t.url.includes('private.html')).id
  const path = `ui/popup.html?tabId=${mine}`
  await backdoor('__view', { path })
  const ui = async step => (await backdoor('__dom', { path, steps: [step] }))[0]
  const reason = async () => (await ui({ selector: '#reason' })).text

  assert.equal((await ui({ selector: '#site' })).text, site)
  assert.equal(await reason(), 'Not shared with agents')
  await ui({ selector: '#share', click: true })
  assert.equal(await reason(), 'Shared by you — agents can use this tab')
  assert.match(await call('get_text', { tabId: mine }), /PRIVATE-CONTENT/)
  await ui({ selector: '#share', click: true })
  assert.match(await denied('get_text', { tabId: mine }), /not shared/)

  assert.equal((await ui({ selector: '#always' })).text, `Always share ${site}`)
  assert.equal((await ui({ selector: '#always', click: true })).text, `Stop always sharing ${site}`)
  assert.equal(await reason(), `Always shared (matches ${site})`)
  assert.equal((await ui({ selector: '#share' })).disabled, true)
  assert.match(await call('get_text', { tabId: mine }), /PRIVATE-CONTENT/)

  assert.equal((await ui({ selector: '#never', click: true })).text, `Unblock ${site}`)
  assert.equal(await reason(), `Never shared (matches ${site})`)
  assert.equal((await ui({ selector: '#always' })).text, `Always share ${site}`)
  assert.match(await denied('snapshot', { tabId: tab }), /blocked for agents/)
  await ui({ selector: '#never', click: true })
  assert.equal(await reason(), 'Not shared with agents')

  // Once paused the backdoor is cut off too, so pause, look and resume in one go.
  const [, paused, , resumed] = await backdoor('__dom', { path, steps: [{ selector: '#enabled', click: true }, { selector: '#reason' }, { selector: '#enabled', click: true }, { selector: '#reason' }] })
  assert.equal(paused.text, 'Agents are paused')
  assert.equal(resumed.text, 'Not shared with agents')
  await snap()
})

test('web pages cannot talk to the hub', async () => {
  const attempt = `
    const ws = new WebSocket('ws://127.0.0.1:${HUB_PORT}')
    return new Promise(resolve => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ role: 'agent' }))
        ws.send(JSON.stringify({ id: '1', method: 'list_browsers', agent: { id: 'x', name: 'x' } }))
      }
      ws.onmessage = e => resolve('answered ' + e.data)
      ws.onclose = () => resolve('closed')
    })`
  assert.equal(await evaluate(attempt), '"closed"')
  assert.match(JSON.stringify(await backdoor('list_browsers')), /Firefox/)
})

test('several agents share one browser, and survive the hub going away', async () => {
  const second = await connect()
  assert.match(await call('status', {}, second), /You have no current tab/)
  assert.match(await denied('snapshot', {}, second), /No tab selected yet/)
  assert.match(await call('snapshot', { tabId: tab }, second), /Fixture/)
  assert.match(await call('list_browsers', {}, second), /^[\w-]{36}  Firefox [\d.ab]+$/)
  const id = (await call('list_browsers')).split('  ')[0]
  assert.match(await call('select_browser', { id }, second), /Using .* Firefox/)
  assert.match(await denied('select_browser', { id: 'nope' }), /No connected browser/)

  // The first server owns the hub port; closing it forces the second to take over and the browser to reconnect.
  await clients.shift().close()
  assert.match(await call('snapshot', { tabId: tab }, second), /Fixture/)
})

test('pausing cuts everything off', async () => {
  await backdoor('__settings', { enabled: false })
  assert.match(await denied('snapshot', { tabId: tab }), /paused Cobrowse/)
  assert.match(await denied('list_tabs'), /paused Cobrowse/)
})
