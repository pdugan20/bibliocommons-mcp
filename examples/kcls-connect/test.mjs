import assert from 'node:assert/strict'
import test, {afterEach, beforeEach} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync, readdirSync} from 'node:fs'

const base = 'https://reader.example.invalid'
const library = 'https://kcls.bibliocommons.com'
const sensitive = /mock-password|demo-card|only-in-session|mock-41|do-not-return|private-barcode|sensitive upstream message/
const day = 86400000
const form = (extra = {}) => new URLSearchParams({card:'demo-card', pin:'mock-password', ...extra})
const databases = []

// Use a real in-memory SQLite database for each simulated Site.
function install(origin = base) {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  const migrations = new URL('drizzle/', import.meta.url)
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  const env = {
    SITE_ORIGIN:origin,
    SESSION_KEY:Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
    DB:{
      prepare(sql) {
        const statement = db.prepare(sql)
        return {
          bind(...args) {
            return {
              first:() => statement.get(...args),
              run:() => ({meta:statement.run(...args)})
            }
          },
          first:() => statement.get()
        }
      },
      async batch(statements) {
        return statements.map(statement => statement.run())
      }
    }
  }
  const visit = (path, user = 'one', body, from = origin) => worker.fetch(new Request(origin + path, {
    method:body ? 'POST' : 'GET',
    headers:{...(user ? {'oai-authenticated-user-id':user} : {}), Origin:from}, body
  }), env)
  const rpc = async (method, user, params) =>
    (await visit('/mcp', user, JSON.stringify({jsonrpc:'2.0', id:1, method, params}))).json()
  const call = (name, user, args = {}) => rpc('tools/call', user, {name, arguments:args})
  const status = async user => (await call('kcls_connection', user)).result.structuredContent
  const row = (user = 'one') => db.prepare('SELECT * FROM library_sessions WHERE viewer=?').get(user)
  const disconnect = user => visit('/disconnect', user, new URLSearchParams())
  return {db, env, visit, rpc, call, status, row, disconnect}
}

let site, upstream, calls, posts, networkError
beforeEach(() => {
  site = install()
  upstream = {mode:'ok', access:'', session:'', remember:true, token:'only-in-session'}
  calls = []
  posts = []
  networkError = null
})
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  // A Worker can catch errors from fetch. Never let that hide a disallowed request.
  if (networkError) throw networkError
})

globalThis.fetch = async (url, options) => {
  try {
    const u = new URL(url)
    const method = options.method || 'GET'
    calls.push(method + ' ' + u.pathname)
    assert.equal(options.redirect, 'manual')
    assert.equal(u.origin, library)
    assert.doesNotMatch(u.href, sensitive)
    assert.ok(!u.username && !u.password)
    if (method === 'POST') {
      assert.equal(u.href, library + '/user/login')
      const body = new URLSearchParams(options.body)
      assert.equal(body.get('authenticity_token'), 'fake')
      assert.equal(body.get('name'), 'demo-card')
      assert.equal(body.get('user_pin'), 'mock-password')
      assert.equal(options.headers.Cookie, 'sid=demo')
      posts.push(body)
      if (upstream.mode === 'denied') return new Response('sensitive upstream message', {status:403})
      if (upstream.mode === 'direct') return authenticated(302)
      const location = upstream.mode === 'bad' ? (upstream.redirect ?? 'https://example.invalid/') : '/dashboard'
      return new Response(null, {status:302, headers:{location}})
    }
    assert.equal(method, 'GET')
    assert.equal(options.body, undefined)
    assert.doesNotMatch(JSON.stringify(options.headers), /mock-password|demo-card/)
    if (u.pathname === '/user/login') {
      assert.match(options.headers['User-Agent'], /^KCLS-Connect\//)
      if (upstream.mode === 'unavailable') return new Response('', {status:403})
      const remember = upstream.remember ? '<input type="checkbox" name="remember_me" value="1">' : ''
      return new Response('<input name="authenticity_token" type="hidden" value="fake" />' + remember,
        {headers:{'set-cookie':'sid=demo; Secure'}})
    }
    if (u.pathname === '/dashboard') return authenticated(200)
    assert.ok(['/v2/holds', '/v2/checkedout'].includes(u.pathname))
    assert.ok([...u.searchParams.keys()].every(key => key === 'page'))
    if (!options.headers.Cookie && upstream.mode === 'probe') return new Response('', {status:302})
    assert.equal(options.headers.Cookie, 'bc_access_token=' + upstream.token + '; session_id=mock-41')
    if (upstream.onRead) {
      const callback = upstream.onRead
      delete upstream.onRead
      await callback()
    }
    return accountPage(u)
  } catch (error) {
    networkError ??= error
    throw error
  }
}

// Stub fetch before importing the Worker, even if it captures fetch at module scope.
const {default:worker} = await import('./worker/index.js')

function authenticated(status) {
  return new Response(null, {status, headers:[
    ['location', '/sso'],
    ['set-cookie', 'bc_access_token=' + upstream.token + '; Secure' + upstream.access],
    ['set-cookie', 'session_id=mock-41; Secure' + upstream.session]
  ]})
}

function accountPage(u) {
  const {mode} = upstream
  if (mode === 'expired') return new Response(null, {status:401})
  if (mode === 'gateway') return new Response(null, {status:403})
  if (mode === 'signedout') return new Response(null, {status:302, headers:{location:'/user/login'}})
  if (mode === 'loginPage') return new Response('<input name="user_pin" type="password">')
  if (mode === 'malformed') return new Response('<html>Temporarily unavailable</html>')
  const page = Number(u.searchParams.get('page') || 1)
  const kind = u.pathname.endsWith('holds') ? 'holds' : 'checkedout'
  const data = {
    auth:{currentUserId:mode === 'anonymous' ? null : 123, authToken:'do-not-return'},
    borrowing:{[kind]:{pagination:{page, pages:mode === 'multiple' ? 2 : 1}}},
    entities:{
      holds:{A:{metadataId:'S82C5', status:'READY_FOR_PICKUP', pickupByDate:'2031-02-01', expiryDate:'2033-01-01'}},
      bibs:{S82C5:{briefInfo:{title:'<a>Test', subtitle:'Book 1'}}},
      checkouts:{
        B:{bibTitle:'Later', dueDate:'2031-05-05', barcode:'private-barcode'},
        C:{bibTitle:'Sooner', dueDate:'2031-01-02'}
      }
    }
  }
  if (mode === 'nested') {
    data.entities.holds.A.bibTitle = {token:'do-not-return'}
    data.entities.bibs.S82C5.briefInfo.authors = [{barcode:'private-barcode'}]
  }
  if (page === 2) data.entities.holds = {D:{metadataId:'S82C6', bibTitle:'Page two'}}
  return new Response('<script type="application/json">{"other":true}</script><script type="application/json">' +
    JSON.stringify(data) + '</script>', {headers:upstream.cookie ? {'set-cookie':upstream.cookie} : {}})
}

test('private browser and MCP boundaries forbid unauthenticated access and writes', async () => {
  const {visit, call} = site
  for (const path of ['/', '/holds', '/loans']) assert.equal((await visit(path, '')).status, 401)
  for (const path of ['/connect', '/disconnect']) {
    assert.equal((await visit(path, 'one', form(), 'https://elsewhere.invalid')).status, 403)
    assert.equal((await visit(path, 'one', '{}')).status, 403)
    assert.equal((await visit(path, '', form())).status, 401)
  }
  assert.equal((await call('kcls_holds', '')).error.code, -32602)
  for (const args of [{card:'test'}, {remember:'1'}, [], 'unexpected']) {
    assert.equal((await call('kcls_holds', 'one', args)).error.code, -32602)
  }
  for (const name of ['place_hold', 'cancel_hold', 'borrow_digital', 'renew', 'kcls_disconnect']) {
    assert.equal((await call(name)).error.code, -32602)
  }
  assert.equal((await call('kcls_loans')).result.structuredContent.connected, false)
  assert.deepEqual(calls, [])
})

test('only the three read tools are advertised and all link to this installation', async () => {
  const {rpc, call} = site
  assert.deepEqual((await rpc('server/discover')).result.supportedVersions, ['2026-07-28'])
  const {tools} = (await rpc('tools/list')).result
  assert.deepEqual(tools.map(t => t.name), ['kcls_connection', 'kcls_holds', 'kcls_loans'])
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true)
    assert.equal(tool.annotations.destructiveHint, false)
    assert.deepEqual(tool.inputSchema, {type:'object', properties:{}, additionalProperties:false})
    const {result} = await call(tool.name)
    assert.equal(result.structuredContent.connected, false)
    assert.ok(result.content[0].text.includes(base + '/'))
  }
  assert.deepEqual(calls, [])
})

test('the signed-in browser and MCP expose only mapped fields', async () => {
  const {visit, call} = site
  assert.equal((await visit('/connect', 'one', form())).status, 303)
  assert.match(await (await visit('/')).text(), /Your card is connected/)
  assert.match(await (await visit('/holds')).text(), /&lt;a&gt;Test: Book 1/)
  const holds = await call('kcls_holds')
  const loans = await call('kcls_loans')
  assert.doesNotMatch(JSON.stringify([holds, loans]), sensitive)
  assert.equal(holds.result.structuredContent.holds[0].pickup_by, '2031-02-01')
  assert.equal(loans.result.structuredContent.checkouts[0].title, 'Sooner')
  assert.deepEqual(calls, [
    'GET /user/login', 'POST /user/login', 'GET /dashboard', 'GET /v2/holds',
    'GET /v2/holds', 'GET /v2/holds', 'GET /v2/checkedout'
  ])
})

test('the sealed payload contains session cookies and no login credentials', async () => {
  await site.visit('/connect', 'one', form())
  for (const table of ['library_sessions', 'login_limits']) {
    assert.doesNotMatch(JSON.stringify(site.db.prepare('SELECT * FROM ' + table).all()), sensitive)
  }
  const {viewer, expires, sealed} = site.row()
  const [iv, body] = sealed.split('.').map(s => Buffer.from(s, 'base64'))
  const key = await crypto.subtle.importKey('raw', Buffer.from(site.env.SESSION_KEY, 'base64'), 'AES-GCM', false, ['decrypt'])
  const additionalData = Buffer.from(JSON.stringify([base, viewer, expires]))
  const clear = await crypto.subtle.decrypt({name:'AES-GCM', iv, additionalData}, key, body)
  assert.deepEqual(JSON.parse(new TextDecoder().decode(clear)), {access:'only-in-session', id:'mock-41'})
})

test('distinct installations and viewers cannot reuse a copied session', async () => {
  const other = install('https://another.example.invalid')
  assert.notEqual(site.env.SESSION_KEY, other.env.SESSION_KEY)
  assert.equal((await site.visit('/connect', 'one', form())).status, 303)
  assert.equal((await site.status('two')).connected, false)
  assert.equal((await other.status('one')).connected, false)
  assert.equal((await other.visit('/connect', 'one', form())).status, 303)
  assert.equal((await other.status()).manage, other.env.SITE_ORIGIN + '/')
  assert.equal((await site.status()).manage, base + '/')
  const {sealed, expires} = site.row()
  const before = calls.length
  async function rejectCopy(destination, viewer) {
    destination.db.prepare('INSERT OR REPLACE INTO library_sessions VALUES (?, ?, ?)').run(viewer, sealed, expires)
    assert.equal((await destination.call('kcls_holds', viewer)).result.structuredContent.connected, false)
    assert.equal(destination.row(viewer), undefined)
  }
  await rejectCopy(site, 'two')
  await rejectCopy(other, 'one')
  // Even matching keys must not permit reuse across deployment origins.
  other.env.SESSION_KEY = site.env.SESSION_KEY
  await rejectCopy(other, 'one')
  assert.equal((await site.status()).connected, true)
  assert.equal(calls.length, before)
})

test('the sign-in form is private, unchecked by default and absent on upstream failure', async () => {
  upstream.mode = 'unavailable'
  const fallback = await (await site.visit('/')).text()
  assert.match(fallback, /Sign-in is unavailable/)
  assert.doesNotMatch(fallback, /<input/)
  upstream.mode = 'ok'
  const page = await site.visit('/')
  assert.equal(page.headers.get('referrer-policy'), 'same-origin')
  assert.match(page.headers.get('cache-control'), /no-store/)
  assert.match(page.headers.get('content-security-policy'), /form-action 'self'/)
  const html = await page.text()
  assert.equal(html.match(/type="password"/g).length, 2)
  const boxes = html.match(/<input\b[^>]*type="checkbox"[^>]*>/gi)
  assert.equal(boxes.length, 1)
  assert.match(boxes[0], /name="remember"/)
  assert.match(boxes[0], /value="1"/)
  assert.doesNotMatch(boxes[0], /\bchecked\b/i)
  assert.match(html, /24 hours/)
  assert.match(html, /30 days/)
  assert.match(html, /encrypted session cookies/i)
  assert.match(html, /never saves your card or PIN/i)
  assert.match(html, /Past chats remain/i)
})

test('only an explicit fresh opt-in requests Remember me and sets the longer cap', async t => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (const [value, days] of [[null, 1], ['1', 30], ['true', 1], ['1', 30], ['duplicate', 1]]) {
    const body = form()
    if (value === 'duplicate') {
      body.append('remember', '1')
      body.append('remember', '1')
    } else if (value) body.append('remember', value)
    assert.equal((await site.visit('/connect', 'one', body)).status, 303)
    assert.equal(site.row().expires, now + days * day)
    assert.deepEqual(posts.at(-1).getAll('remember_me'), days === 30 ? ['1'] : [])
  }
  upstream.remember = false
  assert.equal((await site.visit('/connect', 'two', form({remember:'1'}))).status, 303)
  assert.equal(posts.at(-1).has('remember_me'), false)
})

test('earliest required cookie expiry limits access and a deleted cookie cannot sign in', async t => {
  const now = Date.UTC(2030, 0, 1)
  t.mock.method(Date, 'now', () => now)
  const connect = () => site.visit('/connect', 'one', form({remember:'1'}))
  upstream.session = '; Expires=' + new Date(now + 3600000).toUTCString()
  upstream.access = '; Max-Age=7200'
  assert.equal((await connect()).status, 303)
  assert.equal(site.row().expires, now + 3600000)
  upstream.access = '; max-age=30'
  assert.equal((await connect()).status, 303)
  assert.equal(site.row().expires, now + 30000)
  await site.disconnect()
  upstream.access = '; Max-Age=0'
  assert.equal((await connect()).status, 400)
  assert.equal(site.row(), undefined)
})

test('reading never renews access and the local expiry requires a fresh sign-in', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await site.visit('/connect', 'one', form({remember:'1'}))
  const initial = site.row()
  now += 30 * day - 1
  assert.equal((await site.call('kcls_loans')).result.structuredContent.connected, true)
  assert.deepEqual(site.row(), initial)
  const before = calls.length
  now++
  assert.equal((await site.status()).connected, false)
  assert.equal((await site.call('kcls_holds')).result.structuredContent.connected, false)
  assert.equal(site.row(), undefined)
  assert.equal(calls.length, before)
})

test('untrusted origins and forwarded headers cannot select the sign-in URL', async () => {
  for (const origin of [undefined, 'https://other.example.invalid', 'http://reader.example.invalid']) {
    const response = await worker.fetch(new Request(base + '/'), {...site.env, SITE_ORIGIN:origin})
    assert.equal(response.status, 403)
  }
  const forged = await worker.fetch(new Request('https://other.example.invalid/', {
    headers:{'x-forwarded-host':'reader.example.invalid', 'oai-authenticated-user-id':'test'}
  }), site.env)
  assert.equal(forged.status, 403)
  assert.deepEqual(calls, [])
})

test('missing or invalid runtime bindings fail before any sign-in or outbound request', async () => {
  const valid = {...site.env}
  const missingSchema = install()
  missingSchema.db.exec('DROP TABLE login_limits')
  for (const invalid of [
    {DB:undefined}, {DB:missingSchema.env.DB}, {SESSION_KEY:undefined},
    {SESSION_KEY:btoa('wrong size')}, {SESSION_KEY:Buffer.alloc(16).toString('base64')}
  ]) {
    Object.assign(site.env, valid, invalid)
    assert.equal((await (await site.visit('/library-status', '')).json()).available, false)
    const page = await site.visit('/')
    assert.equal(page.status, 503)
    assert.doesNotMatch(await page.text(), /<form|<input/)
    assert.equal((await site.visit('/connect', 'one', form())).status, 503)
    assert.equal((await site.call('kcls_connection')).result.isError, true)
  }
  assert.deepEqual(calls, [])
  Object.assign(site.env, valid)
  upstream.mode = 'probe'
  assert.equal((await (await site.visit('/library-status', '')).json()).available, true)
  assert.deepEqual(calls, ['GET /user/login', 'GET /v2/holds'])
})

test('login stops after obtaining session cookies and never follows arbitrary redirects', async () => {
  upstream.mode = 'direct'
  assert.equal((await site.visit('/connect', 'one', form())).status, 303)
  assert.deepEqual(calls, ['GET /user/login', 'POST /user/login', 'GET /v2/holds'])
  const original = site.row()
  for (const destination of ['https://example.invalid/', '/account/change', '/dashboard?next=change']) {
    upstream.redirect = destination
    upstream.mode = 'bad'
    const fail = await site.visit('/connect', 'one', form({remember:'1'}))
    assert.equal(fail.status, 400)
    assert.doesNotMatch(await fail.text(), sensitive)
    assert.deepEqual(site.row(), original)
  }
})

test('a blocked sign-in and failed account reads give safe, distinct diagnostics', async () => {
  for (const [mode, code] of [['denied','LOGIN-403'], ['gateway','HOLDS-403'], ['expired','HOLDS-401']]) {
    upstream.mode = mode
    const response = await site.visit('/connect', 'one', form())
    const html = await response.text()
    assert.ok(html.includes(code), code)
    assert.doesNotMatch(html, sensitive)
    assert.equal(site.row(), undefined)
  }
})

test('attempts are limited separately per viewer', async () => {
  upstream.mode = 'bad'
  for (let i = 0; i < 5; i++) assert.equal((await site.visit('/connect', 'one', form())).status, 400)
  assert.equal((await site.visit('/connect', 'one', form())).status, 429)
  assert.equal((await site.visit('/connect', 'two', form())).status, 400)
  assert.equal(posts.length, 6)
})

test('paginated account data is complete and malformed responses do not return partial results', async () => {
  upstream.mode = 'multiple'
  await site.visit('/connect', 'one', form())
  const result = (await site.call('kcls_holds')).result
  assert.equal(result.structuredContent.count, 2)
  assert.equal(result.structuredContent.holds[1].title, 'Page two')
  upstream.mode = 'nested'
  const nested = await site.call('kcls_holds')
  assert.doesNotMatch(JSON.stringify(nested), sensitive)
  assert.equal(nested.result.structuredContent.holds[0].title, '<a>Test: Book 1')
  upstream.mode = 'malformed'
  assert.equal((await site.call('kcls_holds')).result.isError, true)
  assert.equal((await site.status()).connected, true)
})

test('an upstream expiry, denial, redirect or signed-out page requires relinking', async () => {
  for (const mode of ['expired', 'gateway', 'signedout', 'anonymous', 'loginPage']) {
    upstream.mode = 'ok'
    assert.equal((await site.visit('/connect', 'one', form())).status, 303)
    upstream.mode = mode
    const response = await site.call('kcls_holds')
    assert.equal(response.result.structuredContent.connected, false)
    assert.equal(site.row(), undefined)
    assert.equal((await site.status()).connected, false)
  }
})

test('disconnect cancels a pending login and a read without affecting other viewers', async () => {
  await site.visit('/connect', 'two', form())
  upstream.onRead = () => site.disconnect('one')
  assert.equal((await site.visit('/connect', 'one', form())).status, 409)
  assert.equal(site.row(), undefined)
  assert.equal((await site.visit('/connect', 'one', form())).status, 303)
  upstream.mode = 'multiple'
  upstream.onRead = () => site.disconnect('one')
  const before = calls.length
  assert.equal((await site.call('kcls_holds')).result.structuredContent.connected, false)
  assert.equal(calls.length, before + 1)
  assert.equal(site.row(), undefined)
  assert.equal((await site.status('two')).connected, true)
  assert.equal((await site.disconnect('two')).status, 303)
  assert.equal(site.row('two'), undefined)
})

test('a replaced session cannot return stale results or clear its successor', async () => {
  await site.visit('/connect', 'one', form())
  const initial = site.row()
  upstream.onRead = () => site.visit('/connect', 'one', form())
  const stale = await site.call('kcls_loans')
  assert.equal(stale.result.structuredContent.connected, false)
  assert.doesNotMatch(JSON.stringify(stale), /Later|Sooner/)
  assert.notEqual(site.row().sealed, initial.sealed)
  assert.equal((await site.status()).connected, true)
})

test('earlier access-token and verification deadlines shorten a fresh login', async t => {
  const now = Date.UTC(2030, 0, 1)
  t.mock.method(Date, 'now', () => now)
  const payload = Buffer.from(JSON.stringify({exp:now / 1000 + 900})).toString('base64url')
  upstream.token = 'mock.' + payload + '.example'
  assert.equal((await site.visit('/connect', 'one', form())).status, 303)
  assert.equal(site.row().expires, now + 900000)
  upstream.cookie = 'session_id=mock-41; Max-Age=50'
  assert.equal((await site.visit('/connect', 'one', form())).status, 303)
  assert.equal(site.row().expires, now + 50000)
})

test('shortened or deleted cookies on a subsequent read revoke access', async () => {
  for (const cookie of ['session_id=mock-41; Max-Age=60', 'bc_access_token=; Max-Age=0']) {
    upstream.cookie = undefined
    assert.equal((await site.visit('/connect', 'one', form())).status, 303)
    upstream.cookie = cookie
    assert.equal((await site.call('kcls_loans')).result.structuredContent.connected, false)
    assert.equal(site.row(), undefined)
  }
})
