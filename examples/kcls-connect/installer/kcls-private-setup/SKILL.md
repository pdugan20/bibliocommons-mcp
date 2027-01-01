---
name: kcls-private-setup
description: Set up a new owner-only KCLS holds and loans Site and its personal plugin on explicit request. Never use for library queries, existing Sites, or sharing access.
---

# Set up a private KCLS connector

Use the recipient's own signed-in Codex account and a fresh private chat.
See [recipient instructions](references/setup.md) for prerequisites and privacy.
Do not ask for library credentials, inspect saved sessions, or use an existing
Site, plugin, project ID, source repository or database. Never share the Site.

## Before registration

1. Confirm the user requested creation and private publication. Explain that
   Sites will store encrypted library session cookies and ChatGPT can receive
   titles, dates and pickup locations. Keep all card and PIN entry in the
   recipient's own verified browser page after setup.
2. Read the installed Sites skill, its Worker ESM, identity, storage and Site
   MCP references, and plugin management guidance. Require private nested
   tool results, the Node REPL, shell tools, Sites helper scripts, native
   Sites operations in `scripts/provision.js` and personal plugin support.
   Require a Cloudflare Worker, Site-managed D1 database and runtime secrets.
   Stop on missing prerequisites or incompatible tool schemas.
3. Review the bundled code against the trusted distribution. Run
   `node scripts/prepare.mjs` in this skill directory to verify the inventory.
   Never execute a modified or untrusted installer. Pick a unique absolute
   checkout path in an empty private workspace outside all repositories and
   this skill. The path and its sibling with suffix `.tar.gz` must not exist.

## Install once

Use a single private Codex JavaScript execution cell. Set `skill` to this
installed skill's absolute directory, `helpers` to the installed Sites
plugin's absolute scripts directory, and `checkout` to that new path.
Use the reviewed function expression in `scripts/provision.js` as
`provision`. Run this only after verifying the trusted copy.

```js
const source = await tools.exec_command({
  cmd: "cat scripts/provision.js",
  workdir: skill,
  max_output_tokens: 12000,
});
if (source.exit_code !== 0) throw new Error("Missing installer");
const provision = eval(source.output);
const result = await provision(tools, { skill, helpers, checkout });
store("kclsSetup", result);
text("Private publication verified. Check this Site's personal plugin.");
```

Wait for the cell to finish. Never emit raw tool responses or save them.
Only the verified origin and plugin ID may pass between cells. The nested
Node result goes directly to Sites as a secret. Never run the key generation
step by itself. Never paste a key into chat, arguments, source or logs.

The installer uses the Sites template and source helpers. It checks explicit
owner-only policy before configuring secrets, before pushing, before private
publication and after deployment. It supports only an unattached Site with
an unambiguous custom owner-only policy. Stop if any check fails. Report the
failed stage and that a partial private Site may exist. Preserve the local
checkout for reconciliation. Do not rerun creation, switch deployment modes,
loosen access, or give a sign-in link after failure.

## Verify the personal plugin

Use only the plugin ID from `load("kclsSetup")`. If missing from the active
tools, use plugin management's `suggest_plugins` with only that ID unless
already installed or pending. Have the recipient connect it under Plugins,
Personal, Created by you. If a fresh chat is needed, resume verification only.
Use the saved checkout manifest to fetch that same Site with
`include_mcp_connection: true`. Recheck the ownership, audience and live
origin checks in `inspect` and match its returned plugin before continuing.

Require exactly `kcls_connection`, `kcls_holds` and `kcls_loans` from that
plugin. Call only `kcls_connection` without arguments. Require an unlinked
result with the exact verified origin followed by a slash as the connect
link. This checks signed-in routing, the session key and both database
migrations without library credentials. On a mismatch or unavailable tools,
report incomplete verification. Never substitute a similarly named plugin.

Only after verification give the owner their exact private URL. Ask them
to open it themselves and enter credentials there. Do not automate, watch
or record sign-in. Explain the unchecked 30-day option, the default 24-hour
limit, earlier KCLS expiry, and Disconnect card. Do not claim library access
has been tested.
