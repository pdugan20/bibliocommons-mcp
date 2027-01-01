# Private KCLS holds and loans

This independent example lets you check King County Library System holds
and loans in ChatGPT or Codex. You can also use your own private web page.
The three tools check your connection, list holds and list loans. They cannot
borrow, renew, place or cancel items.

Each recipient installs a Codex skill and runs it once in their own account.
It creates a new owner-only ChatGPT Site with a separate address, source
repository, D1 database, random 32-byte key and Site-generated plugin.
Sharing a plugin alone does not create any of these resources.
There is no central service, author access, analytics or callback to the distributor.

## What you need

- A private Codex workspace on macOS or Linux with Node.js 24 or later,
  Bash, Git, tar and unzip. No npm dependencies or local MCP server are needed.
- The Sites and plugin management tools in the account you want to use,
  plus Codex JavaScript execution with private nested tool results, a Node
  REPL and a terminal. Setup uses the installed Sites scripts.
- Permission to publish a private Cloudflare Worker on Sites with D1,
  runtime secrets and a personal MCP plugin. MCP lets ChatGPT call the
  Site's three tools. Sites must report your owner role, a custom policy
  with no other users or groups, no attached Page and zero external visitors.
  Accounts with missing or ambiguous access information, including a null
  policy, cannot complete this setup.
- A KCLS card and PIN for the final browser step only.

## Install your own copy

1. Obtain `kcls-private-setup.zip` from a source you trust, or build it below.
   Compare its SHA-256 checksum with the value from a trusted build.
   Review the contents before use. The internal hashes detect changes but
   cannot authenticate a publisher.
2. In the directory containing the ZIP, run this once. It preserves hidden
   files and refuses to merge with a previous copy.

   ```bash
   skills="${CODEX_HOME:-$HOME/.codex}/skills"
   mkdir -p "$skills" &&
     test ! -e "$skills/kcls-private-setup" &&
     unzip -n kcls-private-setup.zip -d "$skills"
   ```

3. Start a fresh Codex chat in a new private folder outside any repository.
   Use the account that will own the Site. Send this request.

   > Use $kcls-private-setup to create and privately publish a new owner-only
   > KCLS Site in my account. Verify its personal plugin before giving me
   > the sign-in link.

4. Approve only the expected private setup operations for your own Site.
   If prompted, connect the new plugin under Plugins → Personal → Created by you.
   If a new chat is needed, ask Codex to finish verifying the same installation.
   Do not request another Site.
5. Wait for Codex to verify that the new plugin reports an unlinked card and
   the correct Site address. Compare it with your Site in your account.
   Open that address yourself. **Enter your card and PIN only on your
   own private page.** Never send them in chat. Then try “Which holds are
   ready for pickup?” or “When are my loans due?”

If verification stops, do not enter credentials or share the Site. A partially
configured Site may exist. Check your Sites account and keep the private
checkout for diagnosis. Do not rerun creation or make the Site public.
Keep the Site owner-only for its lifetime. Do not add collaborators or
publish the checkout, deployment archive or runtime values.

## Access and privacy

- Sign-in sends the card and PIN through your Site to KCLS via BiblioCommons.
  The Worker checks the holds page. It never saves those credentials. It
  encrypts the two session cookies with AES-GCM and binds them to your Site,
  viewer and deadline. Protect the cookies and key like credentials.
  KCLS may grant those cookies broader access than this connector uses.
- The database also holds your Site-scoped viewer ID, expiry and short-lived
  sign-in limits. The Worker stores no item lists. Requested titles, branches
  and dates can appear in ChatGPT, subject to your account's data settings.
  Sites hosts the code and data. The distributor receives none of them.
- Access lasts up to 24 hours by default. At each fresh sign-in you can
  check **Stay connected for up to 30 days**. The Worker requests
  “Remember me” when the form offers a recognized field. KCLS can expire
  the session sooner. There are no automatic logins, keepalives or extensions.
  A rejected or shortened session can require a fresh sign-in.
- Expired sessions cannot be used. Cleanup runs on later requests, so an
  idle database may still contain expired ciphertext. Select **Disconnect
  card** on your page to delete the saved session immediately. This does
  not revoke other KCLS sessions or erase prior chats. Disconnect before
  removing the plugin or retiring the Site.

## Build and verify from the repository

From `examples/kcls-connect`, use Python 3.11+ and the tools listed above.
No account, network or library credentials are needed for these checks.

```bash
node --test test.mjs installer.test.mjs
bash scripts/build.sh
node scripts/validate-artifact.mjs
python3 -B scripts/test_package.py
python3 -B scripts/package.py
```

Distribute only `build/kcls-private-setup.zip` and its printed checksum.
The installer directory alone lacks the bundled Worker. The builder reads
an explicit file list and verifies SHA-256 pins. Review any source changes
before updating the corresponding entries in
`installer/kcls-private-setup/pins.json`. The generated Site tracks its own
hosting manifest. The public example contains only an unbound template.

Tests simulate native account operations and KCLS responses with isolated
SQLite databases. They do not verify live publication, KCLS form compatibility
or actual session lifetime. The connector depends on the library's web pages
and may stop working if their format changes. It is unaffiliated with KCLS.
