// Reviewed function expression for a private Codex execution cell. No network
// client or ambient account configuration. Tests supply simulated native tools.
(async function provision(tools, { skill, helpers, checkout }) {
  let phase = "preflight"
  const require = condition => { if (!condition) throw new Error(phase) }
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const sites = name => tools["mcp__codex_apps__sites_" + name]
  async function call(name, args) {
    const reply = await sites(name)(args)
    require(!reply.isError && reply.structuredContent)
    return reply.structuredContent
  }

  async function command(args, workdir, input) {
    let r = await tools.exec_command({
      cmd: args.map(quote).join(" "), workdir, tty: !!input, yield_time_ms: 1000
    })
    let output = r.output
    if (input) {
      const ready = "Ready for Site workflow JSON on stdin (input is hidden)."
      if (!output.includes(ready) && r.session_id) {
        r = await tools.write_stdin({session_id:r.session_id, chars:"", yield_time_ms:5000})
        output += r.output
      }
      require(r.session_id && output.includes(ready))
      r = await tools.write_stdin({session_id:r.session_id, chars:JSON.stringify(input)+"\n"})
      output = r.output
    }
    while (r.session_id) {
      r = await tools.write_stdin({session_id:r.session_id, chars:"", yield_time_ms:10000})
      output += r.output
    }
    require(r.exit_code === 0)
    return output.trim().split(/\r?\n/).at(-1)
  }

  try {
    for (const name of ["create_site", "get_site", "get_environment_variables",
      "update_environment_variables", "save_version_and_deploy_private", "get_deployment_status"]) {
      require(typeof sites(name) === "function")
    }
    require(tools.exec_command && tools.write_stdin && tools.mcp__node_repl__js)
    for (const path of [skill, helpers, checkout]) require(/^\/[^\r\n]+$/.test(path))
    const slug = await command(["node", skill+"/scripts/prepare.mjs", helpers, checkout], skill)
    require(/^kcls-[a-f0-9]{24}$/.test(slug))

    phase = "registration"
    const created = await call("create_site", {
      title:"KCLS Connect", slug, creation_intent:"user_requested"
    })
    const project_id = created.id
    require(project_id && created.slug === slug && created.current_live_url === null &&
      created.current_preview_url === null && created.latest_version_number === 0)
    const target = {project_id}
    phase = "saving Site identity"
    await command(["node", helpers+"/set-project-id.mjs", "--project-id", project_id], checkout)

    async function inspect(live = false) {
      phase = "owner-only access"
      const query = {...target, include_mcp_connection:live}
      let s = await call("get_site", query)
      for (let i=0; i<10 && s.status === "creating" && s.id === project_id; i++) {
        await new Promise(resolve => setTimeout(resolve, 2000))
        s = await call("get_site", query)
      }
      const p = s.access_policy
      require(s.id === project_id && s.slug === slug && s.current_user_role === "owner" &&
        s.hosting_provider === "cloudflare" && s.status === "active" && !s.disabled_by &&
        s.attached_page_id === null && s.access_mode === "custom" &&
        p?.project_id === project_id && p.access_mode === "custom" &&
        p.external_visitor_count === 0)
      const empty = a => Array.isArray(a) && a.length === 0
      require([p.allowed_groups, p.allowed_workspace_group_ids, p.allowed_tenant_group_ids].every(empty))
      const users = p.allowed_users
      require(Array.isArray(users) && users.length <= 1)
      const owner = users[0]?.account_user_id
      const onlyOwner = u => owner && u.account_user_id === owner &&
        u.role === "owner" && u.pending === false && !u.is_external
      require(users.every(onlyOwner) &&
        (empty(p.allowed_account_user_ids) || (Array.isArray(p.allowed_account_user_ids) &&
          p.allowed_account_user_ids.length === 1 && owner && p.allowed_account_user_ids[0] === owner)) &&
        (p.allowed_editors === undefined || empty(p.allowed_editors) ||
          (Array.isArray(p.allowed_editors) && p.allowed_editors.length === 1 && onlyOwner(p.allowed_editors[0]))))
      if (!live) require(s.current_live_url === null && s.current_preview_url === null &&
        s.latest_version_number === 0 && !s.mcp_connection)
      return s
    }
    const originOf = url => {
      require(typeof url === "string" && /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?$/.test(url))
      return url.replace(/\/$/, "")
    }
    const origin = originOf((await inspect()).expected_url)
    phase = "new Site environment"
    const initial = await call("get_environment_variables", target)
    require(initial.project_id === project_id && Number.isInteger(initial.revision) &&
      Array.isArray(initial.entries) && !initial.entries.length)
    const credential = created.source_repository_credential ??
      await call("create_source_repository_write_credential", target)
    require(credential?.remote_url && !credential.publish_on_push_accepted)

    // Consume a private nested result in this same cell. Do not print it,
    // interpolate it into commands, persist it, or return native responses.
    phase = "runtime secrets"
    const random = await tools.mcp__node_repl__js({
      code:'nodeRepl.write((await import("node:crypto")).randomBytes(32).toString("base64"))',
      title:"Generating the private Site key"
    })
    const key = random.content?.[0]?.text
    require(!random.isError && random.content.length === 1 && /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(key))
    const saved = await call("update_environment_variables", {...target, set_values:[
      {key:"SESSION_KEY", value:key, is_secret:true},
      {key:"SITE_ORIGIN", value:origin, is_secret:true}
    ]})
    async function checkSecrets() {
      phase = "secret verification"
      const vars = await call("get_environment_variables", target)
      require(saved.project_id === project_id && vars.project_id === project_id &&
        Number.isInteger(saved.revision) && saved.revision > initial.revision &&
        vars.revision === saved.revision && vars.entries.length === 2 &&
        ["SESSION_KEY","SITE_ORIGIN"].every(name =>
          vars.entries.some(v => v.key === name && v.is_secret === true)))
    }
    await checkSecrets()
    require(originOf((await inspect()).expected_url) === origin)
    phase = "private source and build"
    await command(["node", skill+"/scripts/prepare.mjs", "--check-source", project_id], checkout)
    const archivePath = checkout + ".tar.gz"
    const build = JSON.parse(await command(["node", helpers+"/site-workflow.mjs", "--project-id", project_id],
      checkout, {credential, archivePath, commands:[
        ["node", "--test", "test.mjs"], ["bash", "scripts/build.sh"],
        ["node", "scripts/validate-artifact.mjs", project_id]
      ]}))
    require(build.project_id === project_id && build.archive === archivePath && /^[a-f0-9]{40}$/.test(build.commit_sha))
    await checkSecrets()
    require(originOf((await inspect()).expected_url) === origin)
    phase = "private deployment"
    let d = await call("save_version_and_deploy_private", {
      ...target, archive:build.archive, commit_sha:build.commit_sha
    })
    const deployment_id = d.id
    const version = d.version_id
    for (let i=0; i<60 && ["pending","building","publishing"].includes(d.status); i++) {
      require(deployment_id && d.project_id === project_id && d.id === deployment_id)
      await new Promise(resolve => setTimeout(resolve, 3000))
      d = await call("get_deployment_status", {...target, deployment_id})
    }
    require(deployment_id && version && d.id === deployment_id && d.version_id === version &&
      d.project_id === project_id && d.type === "publish" && d.status === "succeeded" &&
      d.has_mcp !== false && d.env_set_revision === saved.revision && originOf(d.url) === origin)
    const live = await inspect(true)
    phase = "Site plugin verification"
    const plugin = live.mcp_connection?.plugin_id
    require(originOf(live.current_live_url) === origin && originOf(live.expected_url) === origin &&
      live.latest_version_number === 1 && typeof plugin === "string" && plugin.trim())
    return {origin, plugin}
  } catch {
    // Native failures may contain credentials or raw upstream content.
    throw new Error("Setup stopped during " + phase + ". Do not retry creation or enter credentials.")
  }
})
