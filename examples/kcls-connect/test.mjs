import assert from 'node:assert/strict'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import worker from './worker/index.js'

const base = 'https://reader.example.invalid'
const db = new DatabaseSync(':memory:')
db.exec(readFileSync('drizzle/0000_sessions.sql','utf8'))
const env={SITE_ORIGIN:base,SESSION_KEY:Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
  DB:{prepare(sql){return {bind(...args){const statement=db.prepare(sql);return {first:()=>statement.get(...args),run:()=>statement.run(...args)}}}}}}
const visit=(path,user='one',body,origin=base)=>worker.fetch(new Request(base+path,{
  method:body?'POST':'GET',headers:{...(user?{'oai-authenticated-user-id':user}:{}),Origin:origin},body
}),env)
const call=async(name,user='one',args={})=>(await visit('/mcp',user,JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}))).json()
const form=()=>new URLSearchParams({card:'demo-card',pin:'mock-password'})
let mode='ok',calls=0
globalThis.fetch=async(url,options)=>{
  calls++
  assert.equal(options.redirect,'manual')
  const u=new URL(url)
  assert.equal(u.origin,'https://kcls.bibliocommons.com')
  if(['/v2/holds','/v2/checkedout'].includes(u.pathname)){
    assert.equal(options.headers.Cookie,'bc_access_token=only-in-session; session_id=mock-41')
    assert.ok(!u.searchParams.has('accountId'))
    if(mode==='expired')return new Response(null,{status:401})
    if(mode==='gateway')return new Response(null,{status:403})
    if(mode==='signedout')return new Response(null,{status:302,headers:{location:'/user/login'}})
    if(mode==='malformed')return new Response('<html>Temporarily unavailable</html>')
    const data={entities:{holds:{A:{metadataId:'S82C5',status:'READY_FOR_PICKUP',pickupByDate:'2031-02-01',expiryDate:'2033-01-01'}},bibs:{S82C5:{briefInfo:{title:'<a>Test',subtitle:'Book 1'}}},checkouts:{B:{bibTitle:'Later',dueDate:'2031-05-05'},C:{bibTitle:'Sooner',dueDate:'2031-01-02'}}}}
    const page=Number(u.searchParams.get('page')||1)
    const kind=u.pathname.endsWith('holds')?'holds':'checkedout'
    data.auth={currentUserId:123,authToken:'do-not-return'}
    data.borrowing={[kind]:{pagination:{page,pages:mode==='multiple'?2:1}}}
    data.entities.checkouts.B.barcode='private-barcode'
    if(page===2)data.entities.holds={D:{metadataId:'S82C6',bibTitle:'Page two'}}
    return new Response('<script type="application/json">{"other":true}</script><script type="application/json">'+JSON.stringify(data)+'</script>')
  }
  if(['/user/login','/success'].includes(u.pathname)){
    assert.match(options.headers['User-Agent'],/^KCLS-Connect\//)
    if(mode==='unavailable')return new Response('',{status:403})
    if(options.method==='POST'){
      const body=new URLSearchParams(options.body)
      assert.equal(body.get('authenticity_token'),'fake')
      assert.equal(options.headers.Cookie,'sid=demo')
      assert.equal(body.get('user_pin'),'mock-password')
      if(mode==='denied')return new Response('sensitive upstream message',{status:403})
      if(mode==='direct')return new Response(null,{status:302,headers:[['location','/sso'],['set-cookie','session_id=mock-41; Secure'],['set-cookie','bc_access_token=only-in-session; Secure']]})
      return new Response(null,{status:302,headers:{location:mode==='bad'?'https://example.invalid/':'/success'}})
    }
    if(u.pathname==='/success')return new Response('',{headers:[['set-cookie','bc_access_token=only-in-session; Secure'],['set-cookie','session_id=mock-41; Secure']]})
    return new Response('<input name="authenticity_token" type="hidden" value="fake" />',{headers:{'set-cookie':'sid=demo; Secure'}})
  }
  throw new Error('unexpected network request')
}
test('private browser and MCP boundaries',async()=>{
  assert.equal((await visit('/','')).status,401)
  assert.equal((await visit('/connect','one',form(),'https://elsewhere.invalid')).status,403)
  assert.equal((await call('kcls_holds','')).error.code,-32602)
  assert.equal((await call('kcls_holds','one',{card:'test'})).error.code,-32602)
  assert.equal((await call('kcls_loans')).result.structuredContent.connected,false)
  assert.equal(calls,0)
})
test('sign-in, private session, separate viewers, data mapping and disconnect',async()=>{
  assert.equal((await visit('/connect','one',form())).status,303)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM library_sessions').all()),/mock-password|demo-card|only-in-session|mock-41|do-not-return|private-barcode/)
  assert.match(await (await visit('/')).text(),/Your card is connected/)
  assert.match(await (await visit('/holds')).text(),/&lt;a&gt;Test: Book 1/)
  assert.equal((await call('kcls_holds','two')).result.structuredContent.connected,false)
  const output=await call('kcls_holds')
  assert.doesNotMatch(JSON.stringify(output),/mock-password|demo-card|only-in-session|mock-41|do-not-return|private-barcode/)
  assert.equal(output.result.structuredContent.holds[0].pickup_by,'2031-02-01')
  assert.equal((await call('kcls_loans')).result.structuredContent.checkouts[0].title,'Sooner')
  mode='bad'
  const fail=await visit('/connect','one',form())
  assert.equal(fail.status,400)
  assert.doesNotMatch(await fail.text(),/mock-password|demo-card/)
  assert.equal((await call('kcls_connection')).result.structuredContent.connected,true)
  assert.equal((await visit('/disconnect','one',new URLSearchParams({a:'b'}))).status,303)
  assert.equal((await call('kcls_connection')).result.structuredContent.connected,false)
})
test('expired sessions require relinking',async()=>{
  mode='ok'
  await visit('/connect','three',form())
  mode='expired'
  assert.equal((await call('kcls_holds','three')).result.structuredContent.connected,false)
  assert.equal((await call('kcls_connection','three')).result.structuredContent.connected,false)
  mode='ok'
  await visit('/connect','three',form())
  db.exec("UPDATE library_sessions SET expires=0")
  assert.equal((await call('kcls_connection','three')).result.structuredContent.connected,false)
})
test('a library session returned on the first redirect works without following SSO',async()=>{
  mode='direct'
  const before=calls
  assert.equal((await visit('/connect','direct',form())).status,303)
  assert.equal(calls-before,3)
})
test('distinguish a blocked sign-in request from an account read failure',async()=>{
  for(const [failure,code] of [['denied','LOGIN-403'],['gateway','HOLDS-403'],['expired','HOLDS-401']]){
    mode=failure
    const result=await visit('/connect',failure,form())
    const html=await result.text()
    assert.ok(html.includes(code),code)
    assert.doesNotMatch(html,/Check your card|sensitive upstream message|only-in-session|mock-41|mock-password|demo-card/)
    assert.equal((await call('kcls_connection',failure)).result.structuredContent.connected,false)
  }
})
test('attempts are limited separately per user',async()=>{
  mode='bad'
  for(let i=0;i<5;i++)assert.equal((await visit('/connect','four',form())).status,400)
  assert.equal((await visit('/connect','four',form())).status,429)
  assert.equal((await visit('/connect','five',form())).status,400)
})
test('the browser hides the card form when the library is unavailable',async()=>{
  mode='unavailable'
  const fallback=await (await visit('/','browser')).text()
  assert.match(fallback,/Sign-in is unavailable/)
  assert.doesNotMatch(fallback,/<input/)
  mode='ok'
  const page=await visit('/','browser')
  assert.equal(page.headers.get('referrer-policy'),'same-origin')
  assert.equal((await page.text()).match(/type="password"/g).length,2)
})
test('every advertised tool offers the same browser link to an unlinked viewer',async()=>{
  const rpc=async method=>(await visit('/mcp','new',JSON.stringify({jsonrpc:'2.0',id:2,method}))).json()
  assert.deepEqual((await rpc('server/discover')).result.supportedVersions,['2026-07-28'])
  const {tools}=(await rpc('tools/list')).result
  assert.deepEqual(tools.map(t=>t.name),['kcls_connection','kcls_holds','kcls_loans'])
  for(const tool of tools){
    assert.equal(tool.annotations.readOnlyHint,true)
    const {result}=await call(tool.name,'new')
    assert.equal(result.structuredContent.connected,false)
    assert.ok(result.content[0].text.includes(base+'/'))
  }
})

test('account pages require signed-in data and do not silently drop subsequent pages',async()=>{
  mode='multiple'
  assert.equal((await visit('/connect','pages',form())).status,303)
  const result=(await call('kcls_holds','pages')).result
  assert.equal(result.structuredContent.count,2)
  assert.equal(result.structuredContent.holds[1].title,'Page two')
  assert.doesNotMatch(JSON.stringify((await call('kcls_loans','pages')).result),/do-not-return|private-barcode/)
  mode='malformed'
  assert.equal((await call('kcls_holds','pages')).result.isError,true)
  mode='signedout'
  assert.equal((await call('kcls_holds','pages')).result.structuredContent.connected,false)
})

test('deployment origin is required and cannot be overridden by request headers',async()=>{
  for(const origin of [undefined, 'https://other.example.invalid', 'http://reader.example.invalid']){
    const response=await worker.fetch(new Request(base+'/'),{...env,SITE_ORIGIN:origin})
    assert.equal(response.status,403)
  }
  const forged=await worker.fetch(new Request('https://other.example.invalid/',{
    headers:{'x-forwarded-host':'reader.example.invalid','oai-authenticated-user-id':'test'}
  }),env)
  assert.equal(forged.status,403)
})
