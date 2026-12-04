import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access, canNavigate, matches } from '../extension/lib/access.js'

test('host patterns', () => {
  assert.ok(matches('github.com', 'https://github.com/a/b'))
  assert.ok(!matches('github.com', 'https://gist.github.com/'))
  assert.ok(!matches('github.com', 'https://evil.com/github.com'))
  assert.ok(matches('*.github.com', 'https://gist.github.com/'))
  assert.ok(matches('*.github.com', 'https://github.com/'))
  assert.ok(!matches('*.github.com', 'https://notgithub.com/'))
  assert.ok(matches('localhost:*', 'http://localhost:3000/x'))
  assert.ok(matches('GitHub.com', 'https://github.com/'))
  assert.ok(matches('*', 'https://anything.example/'))
})

test('host + path patterns', () => {
  assert.ok(matches('docs.google.com/spreadsheets/*', 'https://docs.google.com/spreadsheets/d/1'))
  assert.ok(!matches('docs.google.com/spreadsheets/*', 'https://docs.google.com/document/d/1'))
  assert.ok(matches('example.com/search?q=*', 'https://example.com/search?q=cats'))
})

test('full URL patterns', () => {
  assert.ok(matches('https://*.corp.example/*', 'https://wiki.corp.example/page'))
  assert.ok(matches('https://*.corp.example/*', 'https://corp.example/page'))
  assert.ok(!matches('https://*.corp.example/*', 'http://wiki.corp.example/page'))
  assert.ok(matches('file://*', 'file:///Users/me/a.html'))
})

test('wildcards stay inside the part they are written in', () => {
  assert.ok(!matches('https://*.corp.example/*', 'https://evil.com/.corp.example/'))
  assert.ok(!matches('*.x.com/app/*', 'https://evil.com/a.x.com/app/'))
  assert.ok(!matches('*.example.com', 'https://evil.com/?.example.com'))
  assert.ok(matches('example.com/a/*', 'https://example.com/a/b/c?d=/e'))
})

test('equivalent spellings do not dodge a pattern', () => {
  assert.ok(matches('bank.com', 'https://bank.com./account'))
  assert.ok(matches('bank.com:8443', 'https://bank.com.:8443/'))
  assert.ok(matches('site.example/admin/*', 'https://site.example/%61dmin/users'))
  assert.ok(matches('site.example/admin/*', 'https://SITE.example/Admin/users'))
})

test('junk never matches', () => {
  assert.ok(!matches('', 'https://example.com/'))
  assert.ok(!matches('example.com', 'not a url'))
  assert.ok(!matches('a.c', 'https://abc/'))
})

const settings = (patch = {}) => ({ enabled: true, allow: [], block: [], agentTabsAnywhere: true, ...patch })
const sets = (shared = [], agent = []) => ({ shared: new Set(shared), agent: new Set(agent) })
const tab = { id: 7, url: 'https://bank.example/account' }

test('tabs are private unless something shares them', () => {
  assert.deepEqual(access(settings(), sets(), tab), { allowed: false, reason: 'unshared' })
  assert.equal(access(settings(), sets([7]), tab).reason, 'shared')
  assert.equal(access(settings(), sets([], [7]), tab).reason, 'agent')
  assert.deepEqual(access(settings({ allow: ['*.example'] }), sets(), tab), { allowed: true, reason: 'pattern', pattern: '*.example' })
})

test('block list and pause win over every grant', () => {
  const blocked = settings({ block: ['bank.example'], allow: ['*'] })
  assert.deepEqual(access(blocked, sets([7], [7]), tab), { allowed: false, reason: 'blocked', pattern: 'bank.example' })
  assert.equal(access(settings({ enabled: false, allow: ['*'] }), sets([7]), tab).reason, 'paused')
})

test('agent tabs follow the allow list when they may not roam', () => {
  const strict = settings({ agentTabsAnywhere: false, allow: ['docs.example'] })
  assert.equal(access(strict, sets([], [7]), tab).allowed, false)
  assert.equal(access(strict, sets([], [7]), { id: 7, url: 'https://docs.example/' }).allowed, true)
  assert.equal(canNavigate(strict, 'https://docs.example/x'), true)
  assert.equal(canNavigate(strict, 'https://bank.example/'), false)
  assert.equal(canNavigate(settings({ block: ['bank.example'] }), 'https://bank.example/'), false)
  assert.equal(canNavigate(settings(), 'https://anything.example/'), true)
})

test('internal pages are never shared, whatever the patterns say', () => {
  const open = settings({ allow: ['*'] })
  for (const url of ['moz-extension://abc/ui/options.html', 'about:config', 'view-source:https://a.example/', 'data:text/html,hi']) {
    assert.equal(access(open, sets([7], [7]), { id: 7, url }).allowed, false, url)
    assert.equal(canNavigate(open, url), false, url)
  }
  assert.equal(access(open, sets(), { id: 7, url: 'about:blank' }).allowed, false)
  assert.equal(access(settings(), sets([], [7]), { id: 7, url: 'about:blank' }).allowed, true)
})
