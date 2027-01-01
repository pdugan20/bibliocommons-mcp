// A private, read-only KCLS connector. ChatGPT Sites verifies the viewer.
const LIBRARY = 'https://kcls.bibliocommons.com'
const accountPage = kind => LIBRARY + (kind==='holds' ? '/v2/holds' : '/v2/checkedout')
const LOGIN = LIBRARY + '/user/login'
const DAY = 86400000
const encoding = new TextEncoder()
const from64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0))
const to64 = bytes => btoa(String.fromCharCode(...bytes))
const headers = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
}
const json = value => Response.json(value, {headers})
class LibraryError extends Error {
  constructor(status) { super(); this.status = status }
}
class Reconnect extends LibraryError {}
class BadLogin extends LibraryError {}

async function key(env) {
  return crypto.subtle.importKey('raw', from64(env.SESSION_KEY), 'AES-GCM', false, ['encrypt','decrypt'])
}

async function save(env, viewer, session) {
  const expires = Date.now() + DAY
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const algorithm = {name:'AES-GCM', iv, additionalData:encoding.encode(JSON.stringify([viewer, expires]))}
  const data = await crypto.subtle.encrypt(algorithm, await key(env), encoding.encode(JSON.stringify(session)))
  const sealed = to64(iv) + '.' + to64(new Uint8Array(data))
  await env.DB.prepare('INSERT OR REPLACE INTO library_sessions(viewer, sealed, expires) VALUES (?,?,?)')
    .bind(viewer, sealed, expires).run()
}

async function load(env, viewer) {
  const row = await env.DB.prepare('SELECT sealed, expires FROM library_sessions WHERE viewer = ?').bind(viewer).first()
  if (!row || row.expires <= Date.now()) return null
  const [iv, body] = row.sealed.split('.')
  const algorithm = {name:'AES-GCM', iv:from64(iv), additionalData:encoding.encode(JSON.stringify([viewer,row.expires]))}
  const data = await crypto.subtle.decrypt(algorithm, await key(env), from64(body))
  return {session:JSON.parse(new TextDecoder().decode(data)), ...row}
}

async function remove(env, viewer, row) {
  await env.DB.prepare('DELETE FROM library_sessions WHERE viewer = ? AND sealed = ?').bind(viewer, row.sealed).run()
}

async function allowAttempt(env, viewer) {
  const now = Date.now()
  const value = await env.DB.prepare(
    'INSERT INTO login_limits(viewer,attempts,reset_at) VALUES(?,1,?) ON CONFLICT(viewer) DO UPDATE SET attempts = CASE WHEN reset_at <= ? THEN 1 ELSE attempts+1 END, reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END RETURNING attempts'
  ).bind(viewer, now+300000, now, now).first()
  return value.attempts <= 5
}

function collectCookies(response, jar) {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie() : response.headers.getAll('Set-Cookie')
  for (const cookie of cookies) {
    const [pair] = cookie.split(';')
    const index = pair.indexOf('=')
    if (index > 0) jar.set(pair.slice(0,index),pair.slice(index+1))
  }
}

const fetchLibrary = (url, options = {}) => fetch(url, {
  ...options, redirect:'manual', signal:AbortSignal.timeout(12000),
  headers:{'User-Agent':'KCLS-Connect/1.0 (private read-only library connector)',
    Accept:'text/html', ...options.headers}
})

async function loginForm(check = {}) {
  const jar = new Map()
  const response = await fetchLibrary(LOGIN+'?destination=x',{headers:{'Cache-Control':'no-cache'}})
  check.http = response.status
  if (!response.ok) {
    check.challenge = response.headers.get('cf-mitigated') === 'challenge'
    check.server = ['cloudflare','envoy','nginx'].find(v=>response.headers.get('server')===v)
    throw new LibraryError(response.status)
  }
  const html = await response.text()
  const field = html.match(/<input\b[^>]*\bname=["']authenticity_token["'][^>]*>/i)?.[0]
  const token = field?.match(/\bvalue=["']([^"']+)["']/i)?.[1]
  collectCookies(response,jar)
  check.hasForm = Boolean(token)
  check.hasCookies = Boolean(jar.size)
  check.cookieCount = jar.size
  if (!token || !jar.size) throw new Error('Sign-in unavailable')
  return {jar, token}
}

async function login(card, pin, {jar, token}) {
  const cookies = () => [...jar].map(([k,v])=>k+'='+v).join('; ')
  // Never forward card or PIN on redirects. Follow only same-origin GETs.
  let url = LOGIN
  let response = await fetchLibrary(url, {
    method:'POST', headers:{Cookie:cookies(),Origin:LIBRARY,
      'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({authenticity_token:token, name:card, user_pin:pin}).toString()
  })
  for (let hops=0; hops<=5; hops++) {
    collectCookies(response,jar)
    if (response.status >= 400) throw new LibraryError(response.status)
    const access = jar.get('bc_access_token')
    const id = jar.get('session_id')
    if (access && id) return {id,access}
    if (![301,302,303].includes(response.status) || !response.headers.has('location')) break
    const next = new URL(response.headers.get('location'),url)
    if (next.origin !== LIBRARY || next.username || next.password) break
    url = next.href
    response = await fetchLibrary(url,{headers:{Cookie:cookies()}})
  }
  throw new BadLogin(response.status)
}

// Use the signed-in catalog's own page data. Never evaluate scripts or expose
// the full state, which also contains profile details and session tokens.
function pageState(html,kind) {
  const scripts=/<script\b[^>]*\btype=["']application\/json["'][^>]*>([\s\S]*?)<\/script\s*>/gi
  for (const match of html.matchAll(scripts)) {
    let state
    try { state=JSON.parse(match[1]) } catch { continue }
    if (!state?.auth || !state?.entities) continue
    if (!state.auth.currentUserId) throw new Reconnect(401)
    const info=state.borrowing?.[kind==='holds'?'holds':'checkedout']
    if (!info || info.holdError || info.checkoutError || !info.pagination) continue
    return {entities:state.entities,pagination:info.pagination}
  }
  throw new Error('Unrecognized library page')
}

async function readPage(session, kind, page) {
  const url = new URL(accountPage(kind))
  if (page>1) url.searchParams.set('page',String(page))
  const response = await fetchLibrary(url.href,{cache:'no-store',headers:{
    Cookie:'bc_access_token='+session.access+'; session_id='+session.id,
    'Cache-Control':'no-store'
  }})
  if ([301,302,303,307,308,401].includes(response.status)) throw new Reconnect(response.status)
  if (!response.ok) throw new LibraryError(response.status)
  const {entities,pagination}=pageState(await response.text(),kind)
  const pages=Number(pagination.pages ?? 1)
  if (!Number.isInteger(pages) || pages<0 || pages>20 || Number(pagination.page ?? 1)!==page ||
      (!entities[kind] && pagination.count!==0)) throw new Error('Incomplete library page')
  const items=Object.values(entities[kind] || {}).map(item=>{
    const brief = entities.bibs?.[item.metadataId]?.briefInfo || {}
    const title = item.bibTitle || item.title || [brief.title,brief.subtitle].filter(Boolean).join(': ')
    const shared = {title:title || 'Untitled', author:brief.authors?.[0], format:brief.format,
      url:/^S82C\d+$/.test(item.metadataId) ? LIBRARY+'/v2/record/'+item.metadataId : undefined}
    return kind === 'holds'
      ? {...shared,status:item.status,position:item.holdsPosition,branch:item.pickupLocation?.name || item.pickupLocation?.code,
          pickup_by:item.pickupByDate,expiry:item.expiryDate}
      : {...shared,due:item.dueDate}
  })
  return {items,pages}
}

async function readItems(session, kind) {
  const {items,pages}=await readPage(session,kind,1)
  for(let page=2; page<=pages; page++) items.push(...(await readPage(session,kind,page)).items)
  return items.sort((a,b)=>(a.pickup_by || a.due || 'z').localeCompare(b.pickup_by || b.due || 'z'))
}

const tools = [
  ['kcls_connection','Check whether KCLS is linked. Show the returned sign-in or disconnect link. Never ask for a library card or PIN in chat.'],
  ['kcls_holds','Read KCLS holds and queue positions. Use pickup_by for ready items. Return the sign-in link if needed.'],
  ['kcls_loans','Read KCLS checkouts in due-date order. Return the sign-in link if needed.']
].map(([name,description])=>({name,description,inputSchema:{type:'object',properties:{},additionalProperties:false},
  annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}}))

function unlinked(origin) {
  return {connected:false, message:'Open [Connect KCLS]('+origin+'/) in your browser, then return and repeat your request. Keep your card and PIN out of chat.'}
}

async function callTool(name,viewer,env) {
  const row = await load(env,viewer)
  if (!row) return unlinked(env.SITE_ORIGIN)
  if (name==='kcls_connection') return {connected:true,expires:new Date(row.expires).toISOString(),manage:env.SITE_ORIGIN+'/'}
  const kind = name==='kcls_holds' ? 'holds' : 'checkouts'
  try {
    const items = await readItems(row.session,kind)
    return {connected:true, [kind]:items, count:items.length, url:accountPage(kind)}
  } catch (e) {
    if (!(e instanceof Reconnect)) throw e
    await remove(env,viewer,row)
    return unlinked(env.SITE_ORIGIN)
  }
}

async function mcp(request,viewer,env) {
  const {id,method,params} = await request.json()
  const reply = result => json({jsonrpc:'2.0',id,result})
  const error = (code,message) => json({jsonrpc:'2.0',id,error:{code,message}})
  const capabilities = {tools:{}}
  const serverInfo = {name:'kcls-connect',version:'1.0.0'}
  if (method==='server/discover') return reply({supportedVersions:['2026-07-28'],capabilities,serverInfo})
  if (method==='initialize') return reply({protocolVersion:'2025-11-25',capabilities,serverInfo})
  if (method==='notifications/initialized') return new Response(null,{status:202})
  if (method==='ping') return reply({})
  if (method==='tools/list') return reply({tools})
  if (method!=='tools/call') return error(-32601,'Unknown method')
  if (!viewer || !tools.some(t=>t.name===params?.name) || Object.keys(params.arguments || {}).length)
    return error(-32602,'Sign in to the private plugin and call a listed tool without arguments.')
  try {
    const result = await callTool(params.name,viewer,env)
    return reply({content:[{type:'text',text:result.message || JSON.stringify(result)}], structuredContent:result})
  } catch {
    return reply({isError:true,content:[{type:'text',text:'KCLS could not be reached. Please try again later.'}]})
  }
}

const escape = value => String(value ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const date = iso => /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(iso+'T00:00:00Z').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'}) : ''
function list(items, kind) {
  const holds = kind==='holds'
  const rows = items.map(item=>{
    const info = holds ? [
      item.status==='READY_FOR_PICKUP' ? (date(item.pickup_by) ? 'Pick up by '+date(item.pickup_by) : 'Ready for pickup') :
        item.status==='IN_TRANSIT' ? 'In transit' : item.position ? 'Queue position '+item.position : item.status?.replaceAll('_',' '),
      item.branch
    ] : [date(item.due) ? 'Due '+date(item.due) : 'No due date listed']
    return '<li><a href="'+(item.url || LIBRARY)+'">'+escape(item.title)+'</a><p>'+escape(info.filter(Boolean).join(' · '))+'</p></li>'
  }).join('')
  return '<h1>'+(holds?'Your holds':'Your loans')+'</h1><nav><a href="/">My connection</a><a href="'+(holds?'/loans':'/holds')+'">'+(holds?'View loans':'View holds')+'</a></nav><ul>'+(rows||'<li>No items right now.</li>')+'</ul>'
}

function page({row, message='', content, status=200}={}) {
  const form = `<h1>Connect your card</h1>
  <p>See your King County Library System holds and due dates in ChatGPT or here in your browser.</p>
  <form action="/connect" method="post" target="_self">
    <label for="card">Library card number</label>
    <input id="card" name="card" type="password" inputmode="numeric" autocomplete="off" required maxlength="64" placeholder="Your KCLS card number">
    <label for="pin">PIN or password</label>
    <input id="pin" name="pin" type="password" required autocomplete="off" maxlength="256" placeholder="Your KCLS PIN or password">
    <div class="note"><b>Read-only access for 24 hours</b>
      This private helper sends your details to KCLS through BiblioCommons to verify your account. It saves only an encrypted session, never your card number or PIN. Disconnect here anytime.</div>
    <button type="submit">Connect KCLS</button>
  </form>
  <div class="help"><a href="${LOGIN}">Get sign-in help from KCLS</a></div>`
  const success = row && `<h1>Your card is connected</h1>
    <p>Return to ChatGPT and ask KCLS Connect about your holds or due dates. You can also check them here.</p>
    <nav><a href="/holds">View holds</a><a href="/loans">View loans</a></nav>
    <div class="note">Read-only access ends ${escape(new Date(row.expires).toLocaleString('en-US',{dateStyle:'medium',timeStyle:'short',timeZone:'America/Los_Angeles'}))} Pacific time, or earlier if KCLS ends the session.</div>
    <form method="post" action="/disconnect"><button class="secondary">Disconnect card</button></form>`
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>KCLS Connect · Private library access</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#eff4f1;color:#142f30;font:1rem/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;min-height:100svh;display:grid;place-items:center;padding:2rem 1rem}
main{width:min(100%,29.5rem);min-width:0}section{background:white;padding:2rem 2.25rem;border:1px solid #dae5df;border-radius:1.45rem;box-shadow:0 12px 45px #17352e0b}
header{display:flex;gap:.75rem;align-items:center;margin-bottom:1.75rem;font-size:1.08rem;font-weight:680;letter-spacing:-.02em}svg{height:2.65rem;width:2.65rem;background:#086760;border-radius:.75rem;padding:.5rem}
h1{font-size:1.85rem;line-height:1.16;margin:0;letter-spacing:-.045em;text-wrap:balance}
p{color:#435a5a;margin:.6rem 0 1.4rem}label{display:block;font-size:.94rem;font-weight:620;margin:1rem 0 .34rem}
input,button,nav a{font:inherit;display:block;width:100%;border:1px solid #a7bab5;border-radius:.65rem;padding:.76rem .9rem;min-height:3rem;color:inherit;background:white}
input::placeholder{color:#637774}button,nav a{font-weight:630;cursor:pointer;color:#fff;background:#086760;border-color:#086760;text-decoration:none;text-align:center}button:hover,nav a:hover{background:#034e49;color:white}
:focus-visible{outline:3px solid #259180;outline-offset:3px}a{color:#08615c;text-underline-offset:.18em}nav{display:flex;gap:.7rem;margin-top:1.4rem}nav a{padding:.74rem .35rem}
.note,.alert{font-size:.9rem;line-height:1.47;color:#405954;padding:.9rem 1rem;background:#f0f6f3;border-radius:.7rem;margin:1.25rem 0}b{display:block;color:#184e46;margin:0 0 .3rem}.alert{background:#fff3e5;color:#80360c}
.help,footer{text-align:center;font-size:.9rem;margin-top:1.15rem}footer{color:#526961;font-size:.84rem}.secondary{background:white;color:#086760}
ul{padding:0;margin-bottom:0;list-style:none}li{padding:1rem 0;border-bottom:1px solid #d5e0db;overflow-wrap:anywhere}li a{font-weight:600}li p{margin:.25rem 0 0;font-size:.94rem}li:last-child{border:0}
@media(max-width:32rem){body{padding:0;display:block;background:white}main{margin:auto}section{border:none;box-shadow:none;padding:1.55rem 1.3rem 1rem}header{margin-bottom:1.3rem}footer{margin:.6rem 1rem 1rem}h1{font-size:1.75rem}}
</style></head><body><main><section>
<header><svg viewBox="0 0 28 28" aria-hidden="true" fill="none" stroke="white" stroke-width="2" stroke-linejoin="round"><path d="M3 5v18h5V5zM11 3v20h4V3zM18 7l4 16 4-1-4-16zM3 9h5M11 18h4"/></svg>KCLS Connect</header>
${message?'<p role="alert" class="alert">'+escape(message)+'</p>':''}
${content || success || form}
</section><footer>Independent connector · Unaffiliated with KCLS</footer></main></body></html>`,{status,headers:{...headers,'content-type':'text/html; charset=utf-8'}})
}

async function handle(request,env) {
  const {pathname,origin} = new URL(request.url)
  const viewer = request.headers.get('oai-authenticated-user-id')
  if (pathname==='/mcp' && request.method==='POST') return mcp(request,viewer,env)
  if (pathname==='/library-status' && request.method==='GET') {
    // A reachability check with no card number or PIN.
    const check = {siteOrigin:origin===env.SITE_ORIGIN}
    try {
      await loginForm(check)
      const probe=await fetchLibrary(accountPage('holds'))
      check.catalog=probe.status
      await probe.body?.cancel()
      await key(env)
      check.storage=Boolean(await env.DB.prepare('SELECT COUNT(*) AS n FROM library_sessions').first())
      return json({available:(probe.ok || [301,302,303].includes(probe.status)) && check.storage,...check})
    } catch (error) {
      return json({available:false, ...check, reason:error.name})
    }
  }
  if (!viewer) return new Response('Open this private page while signed in to ChatGPT.',{headers,status:401})
  if (request.method==='POST') {
    if (request.headers.get('origin')!==origin ||
        request.headers.get('content-type')?.split(';')[0]!=='application/x-www-form-urlencoded')
      return new Response('Open the account page and try again.',{headers,status:403})
    if (pathname==='/disconnect') {
      await env.DB.prepare('DELETE FROM library_sessions WHERE viewer = ?').bind(viewer).run()
      return new Response(null,{status:303,headers:{...headers,location:'/'}})
    }
    if (pathname==='/connect') {
      const form = await request.formData()
      const card = form.get('card')?.trim()
      const pin = form.get('pin')?.trim()
      if (!card || !pin || card.length>64 || pin.length>256)
        return page({message:'Enter your library card number and PIN or password.',status:400})
      if (!await allowAttempt(env,viewer))
        return page({message:'Please wait five minutes before trying again.',status:429})
      let stage='FORM'
      try {
        const initial = await loginForm()
        stage='LOGIN'
        const session = await login(card,pin,initial)
        stage='HOLDS'
        await readPage(session,'holds',1)
        stage='SAVE'
        await save(env,viewer,session)
      } catch(e) {
        const detail = e instanceof LibraryError ? e.status : e?.name==='TimeoutError' ? 'TIMEOUT' : 'ERROR'
        const code = (e instanceof BadLogin ? 'SESSION' : stage)+'-'+detail
        const message = e instanceof BadLogin
          ? 'KCLS did not return a usable session. If your card works on the KCLS website, please report this code instead of trying again.'
          : {FORM:'The connector could not load the library sign-in form.',
             LOGIN:'The library sign-in service did not accept the connector request.',
             HOLDS:'KCLS returned a session, but the connector could not read your holds. Please do not re-enter your PIN.',
             SAVE:'Your sign-in worked, but the connector could not save the session.'}[stage]
        // Only fixed labels and HTTP status numbers. Never log the response or exception.
        console.warn('KCLS Connect '+code)
        return page({message:message+' ('+code+')',status:e instanceof BadLogin ? 400 : 503})
      }
      return new Response(null,{status:303,headers:{...headers,location:'/'}})
    }
  }
  if (request.method==='GET' && ['/','/holds','/loans'].includes(pathname)) {
    const row = await load(env,viewer)
    if (!row) {
      try { await loginForm() }
      catch {
        return page({content:`<h1>Sign-in is unavailable</h1>
          <p>The connector could not open the KCLS sign-in page. You can still check your account directly at the library.</p>
          <nav><a href="${LIBRARY}/v2/holds">KCLS holds</a><a href="${LIBRARY}/checkedout">KCLS loans</a></nav>
          <div class="help"><a href="/">Try again</a></div>`})
      }
    }
    if (!row || pathname==='/') return page({row})
    const kind = pathname==='/holds'?'holds':'checkouts'
    try {
      const items = await readItems(row.session,kind)
      return page({content:list(items,kind)})
    } catch(e) {
      if (!(e instanceof Reconnect)) return page({row,message:'Could not reach KCLS. Please try again later.',status:503})
      await remove(env,viewer,row)
      return page({message:'Your KCLS session ended. Sign in again.'})
    }
  }
  return new Response('Page unavailable',{headers,status:404})
}

export default {
  async fetch(request,env,ctx) {
    try {
      // The installer pins the deployment's HTTPS origin. Never build a
      // credential-entry link from an untrusted Host or forwarded header.
      const url = new URL(request.url)
      if (url.protocol !== 'https:' || url.origin !== env.SITE_ORIGIN)
        return new Response('Site origin not configured for this deployment.',{headers,status:403})
      if (ctx?.waitUntil && env.DB && request.headers.has('oai-authenticated-user-id')) {
        const now = Date.now()
        ctx.waitUntil(env.DB.batch([
          env.DB.prepare('DELETE FROM library_sessions WHERE expires <= ?').bind(now),
          env.DB.prepare('DELETE FROM login_limits WHERE reset_at <= ?').bind(now)
        ]).catch(()=>{}))
      }
      return await handle(request,env)
    } catch {
      return new Response('The connector is temporarily unavailable. Please try again later.',{headers,status:503})
    }
  }
}
