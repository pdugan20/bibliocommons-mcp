import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

const source = readFileSync('installer/kcls-private-setup/scripts/provision.js', 'utf8')
const provision = runInNewContext(source, {setTimeout: callback => callback()})

function account(id, change = () => {}) {
  const slug = 'kcls-' + randomBytes(12).toString('hex')
  const origin = 'https://' + id + '.example.invalid'
  const options = {skill:'/skill', helpers:'/helpers', checkout:'/site-' + id}
  const operations = []
  const credential = {remote_url:origin + '/source', token:'fictional-token'}
  const fresh = {
    id, slug, latest_version_number:0, current_live_url:null, current_preview_url:null,
    source_repository_credential:credential
  }
  const site = {
    ...fresh, status:'active', attached_page_id:null, current_user_role:'owner', access_mode:'custom',
    hosting_provider:'cloudflare', expected_url:origin,
    access_policy:{
      project_id:id, access_mode:'custom', allowed_workspace_group_ids:[],
      allowed_tenant_group_ids:[], allowed_groups:[], allowed_account_user_ids:[],
      allowed_users:[], allowed_editors:[], external_visitor_count:0
    }
  }
  const vars = {project_id:id, revision:0, entries:[]}
  const deployment = {
    id:'publish-' + id, project_id:id, status:'pending', type:'publish',
    version_id:'first', env_set_revision:1, has_mcp:true, url:origin
  }
  const state = {site, fresh, vars, deployment, operations}
  const ok = output => ({exit_code:0, output})
  const tools = {
    async exec_command({cmd, tty}) {
      assert.ok(!cmd.includes(credential.token))
      if (cmd.includes('prepare.mjs')) return ok(slug)
      assert.ok(cmd.includes("--project-id' '" + id + "'"))
      if (cmd.includes('set-project-id.mjs')) return ok('')
      assert.ok(tty && cmd.includes('site-workflow.mjs'))
      return {session_id:1, output:'Ready for Site workflow JSON on stdin (input is hidden).'}
    },
    async write_stdin({chars}) {
      operations.push('push')
      const input = JSON.parse(chars)
      assert.deepEqual(input.credential, credential)
      assert.ok(!chars.includes(state.key))
      assert.equal(input.commands.at(-1).at(-1), id)
      return ok(JSON.stringify({
        project_id:id, archive:input.archivePath, commit_sha:'a'.repeat(40)
      }))
    },
    async mcp__node_repl__js({code}) {
      assert.match(code, /randomBytes\(32\).*base64/)
      return {content:[{text:randomBytes(32).toString('base64')}]}
    }
  }
  const methods = {
    create_site(args) {
      assert.equal(args.slug, slug)
      assert.equal(args.publish_on_push, undefined)
      return fresh
    },
    get_site() { return site },
    get_environment_variables() { return vars },
    update_environment_variables({set_values:entries}) {
      assert.ok(entries.every(v => v.is_secret))
      assert.equal(entries.find(v => v.key === 'SITE_ORIGIN').value, origin)
      state.key = entries.find(v => v.key === 'SESSION_KEY').value
      vars.entries = entries.map(({key}) => ({key, value:null, is_secret:true}))
      vars.revision++
      return vars
    },
    save_version_and_deploy_private({archive, commit_sha}) {
      assert.equal(archive, options.checkout + '.tar.gz')
      assert.equal(commit_sha, 'a'.repeat(40))
      return deployment
    },
    get_deployment_status({deployment_id}) {
      assert.equal(deployment_id, deployment.id)
      deployment.status = 'succeeded'
      site.latest_version_number = 1
      site.current_live_url = origin
      site.mcp_connection = {plugin_id:'personal-' + id}
      return deployment
    }
  }
  for (const [name, fn] of Object.entries(methods)) {
    tools['mcp__codex_apps__sites_' + name] = async args => {
      operations.push(name)
      if (name !== 'create_site') assert.equal(args.project_id, id)
      const reply = fn(args)
      change(state, name)
      return {structuredContent:structuredClone(reply)}
    }
  }
  return {...state, tools, run:() => provision(tools, options), secret:() => state.key}
}

test('two native accounts get independent private deployments, keys and plugins', async () => {
  const a = account('first')
  const b = account('second')
  const [one, two] = await Promise.all([a.run(), b.run()])
  assert.notEqual(one.origin, two.origin)
  assert.notEqual(one.plugin, two.plugin)
  assert.ok(a.secret() !== b.secret())
  for (const site of [a,b]) {
    assert.equal(Buffer.from(site.secret(), 'base64').length, 32)
    assert.equal(site.operations.filter(n => n === 'create_site').length, 1)
    assert.equal(site.operations.filter(n => n === 'push').length, 1)
  }
  assert.deepEqual(Object.keys(one).sort(), ['origin','plugin'])
})

test('no secret or source goes to an ambiguous or shared Site', async () => {
  for (const change of [
    s => { s.fresh.current_live_url = s.site.expected_url },
    s => { s.site.id = 'another' },
    s => { s.site.current_user_role = 'editor' },
    s => { delete s.site.access_policy },
    s => { s.site.access_policy.access_mode = 'workspace_all' },
    s => { s.site.access_mode = 'public' },
    s => { s.site.access_policy.allowed_users.push({pending:true}) },
    s => { s.site.access_policy.allowed_editors.push({role:'editor'}) },
    s => { s.site.access_policy.allowed_workspace_group_ids.push('group') },
    s => { s.site.access_policy.external_visitor_count = 1 },
    s => { s.site.attached_page_id = 'page' },
    s => { delete s.site.attached_page_id },
    s => { delete s.site.access_policy.external_visitor_count },
    s => { s.site.hosting_provider = undefined },
    s => { s.site.expected_url += '/path' },
    s => { s.vars.entries.push({key:'previous'}) }
  ]) {
    const a = account('fake', change)
    await assert.rejects(a.run(), /Setup stopped/)
    assert.equal(a.operations.includes('update_environment_variables'), false)
    assert.equal(a.operations.includes('push'), false)
  }
})

test('abort on missing tools, unsafe secret metadata, access changes and wrong results', async () => {
  const missing = account('fake')
  delete missing.tools.mcp__codex_apps__sites_save_version_and_deploy_private
  await assert.rejects(missing.run(), /preflight/)
  assert.equal(missing.operations.length, 0)
  for (const [when, mutate, forbidden] of [
    ['update_environment_variables', s => { s.vars.entries[0].is_secret = false }, 'push'],
    ['update_environment_variables', s => { s.site.access_mode = 'public' }, 'push'],
    ['get_environment_variables', s => {
      if (s.operations.includes('push')) s.site.access_policy.allowed_users.push({role:'viewer'})
    }, 'save_version_and_deploy_private'],
    ['get_deployment_status', s => { s.deployment.url = 'https://another.invalid' }],
    ['get_deployment_status', s => { s.deployment.status = 'failed' }],
    ['get_deployment_status', s => { s.deployment.env_set_revision = 2 }],
    ['get_deployment_status', s => { s.site.access_mode = 'workspace_all' }],
    ['get_deployment_status', s => { delete s.site.mcp_connection }],
    ['update_environment_variables', () => { throw new Error('private details') }, 'push']
  ]) {
    const a = account('fake', (state, name) => { if (name === when) mutate(state) })
    await assert.rejects(a.run(), error => /^Setup stopped/.test(error.message) &&
      !error.message.includes('private details'))
    if (forbidden) assert.ok(!a.operations.includes(forbidden))
    assert.equal(a.operations.filter(n => n === 'create_site').length, 1)
  }
})
