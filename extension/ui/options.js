import { CAPABILITIES, updateSettings } from '../lib/settings.js'

const $ = id => document.getElementById(id)
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}

for (const [key, [title, detail]] of Object.entries(CAPABILITIES)) {
  const toggle = el('input', { type: 'checkbox', className: 'switch', onchange: () => setCapability(key, toggle.checked) })
  toggle.dataset.capability = key
  $('capabilities').append(el('div', { className: 'card row' }, el('div', { className: 'grow' }, el('b', {}, title), el('br'), el('small', {}, detail)), toggle))
}

async function setCapability(key, on) {
  const { settings } = await browser.runtime.sendMessage({ type: 'state' })
  await updateSettings({ capabilities: { ...settings.capabilities, [key]: on } })
}

for (const input of document.querySelectorAll('[data-setting]')) input.onchange = () => updateSettings({ [input.dataset.setting]: input.checked })
for (const input of document.querySelectorAll('[data-number]')) input.onchange = () => input.checkValidity() && Number.isInteger(input.valueAsNumber) && updateSettings({ [input.dataset.number]: input.valueAsNumber })
for (const area of document.querySelectorAll('[data-list]')) {
  area.onchange = () => updateSettings({ [area.dataset.list]: area.value.split('\n').map(line => line.trim()).filter(Boolean) })
}

const WHY = { shared: 'shared by you', agent: 'opened by an agent', blocked: 'never shared', unshared: 'not shared', pattern: 'always shared', paused: 'paused' }

async function render() {
  const { connected, settings, reachable, log } = await browser.runtime.sendMessage({ type: 'state' })
  $('dot').classList.toggle('on', connected)
  $('connection').textContent = connected ? 'agent connected' : 'no agent running'
  for (const input of document.querySelectorAll('[data-setting]')) input.checked = settings[input.dataset.setting]
  for (const input of document.querySelectorAll('[data-capability]')) input.checked = settings.capabilities[input.dataset.capability]
  for (const input of document.querySelectorAll('[data-number]')) if (document.activeElement !== input) input.value = settings[input.dataset.number]
  for (const area of document.querySelectorAll('[data-list]')) if (document.activeElement !== area) area.value = settings[area.dataset.list].join('\n')

  $('reachable').replaceChildren(
    ...reachable.map(tab =>
      el('div', { className: 'row tab-row', style: 'margin-top:6px' },
        el('div', { className: 'grow ellipsis', title: tab.url }, tab.title || tab.url, ' ', el('small', {}, `— ${WHY[tab.access.reason]}`)),
        el('button', { onclick: () => browser.runtime.sendMessage({ type: 'share', tabId: tab.id, on: false }).then(render) }, 'Stop sharing'),
      ),
    ),
  )
  if (!reachable.length) $('reachable').append(el('small', {}, 'None.'))

  $('log').replaceChildren(
    ...log.slice(-100).reverse().map(entry =>
      el('div', { className: entry.ok ? '' : 'fail' },
        `${new Date(entry.time).toLocaleTimeString()}  ${entry.agent}  ${entry.method}${entry.url ? `  ${new URL(entry.url).host}` : ''}${entry.ok ? '' : `  ✗ ${entry.error}`}`,
      ),
    ),
  )
  if (!log.length) $('log').append(el('small', {}, 'Nothing yet.'))
}

render()
setInterval(render, 2000)
