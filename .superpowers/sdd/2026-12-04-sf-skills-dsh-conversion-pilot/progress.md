# SDD ledger — plan: docs/superpowers/plans/2026-12-04-sf-skills-dsh-conversion-pilot.md

- Ruling: implementing directly on branch `main` of C:\Users\rockzhang\dsh-workspaces\sf-skills without a git worktree — user asked to implement in this workspace immediately and the work is additive under new dirs (plugins/dsh, tools/dsh-convert, docs/) — cost if wrong: upstream tree is only touched on branch switch.

- Ruling: bundle roots live at plugins/dsh/<name>/ and shared adapters at plugins/dsh/lib/ — one location serves both the linked-install path and the future generator — cost if wrong: symlink-local install layout must be revisited. Observation driving this: `plugin_manager install_bundle link:C:\...\plugins\dsh\salesforce-development` registers the bundle by package name in the profile's `dsh.profile.bundles`, and the failing diagnostic showed `dsh-sf-salesforce-development (dsh-sf-salesforce-development)` — the bundle landing walked to `plugins/dsh/` and loaded `salesforce-development/index.js`. A sibling `../lib/` import therefore works only while the parent directory stays inside "the checkout root"; `__tests__/` in the same package silently picks up `plugins/dsh/package.json` (`"type": "module"`), another sign the landing root is `plugins/dsh/`.

- Ruling: no `cordis.patch.yml` for the pilot bundle — the installed engine composes a bundled plugin by package name alone (`package.json` `name` + `main`), and a patch that inserts a differently named row aborted activation with `TypeError: Cannot read properties of undefined (reading 'validate')` — cost if wrong: a bundle that needs extra rows (the agent preset, MCP clients) cannot declare them; see the open ruling in Task 3.

- Ruling: `Config` stays a plain function object with no `validate` — the same activation failure can come from a declared schema the engine calls `validate` on; without one, DSH accepts the row's `config` verbatim and every consumer applies `DEFAULT_CONFIG` — cost if wrong: a typo in `config` is not rejected at activation.

## Task 1: Bundle skeleton, skill provider, install proof

- RED: `node --test plugins/dsh/lib/__tests__/skills.test.js` → `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '...\plugins\dsh\lib\skills.js'`.
- GREEN: 4/4. Real upstream: 38 skills discovered, 0 routing markers left in summaries, max summary 512 chars.
- RED: `node --test plugins/dsh/salesforce-development/__tests__/bundle.test.js` → module missing, then `ERR_MODULE_NOT_FOUND ... plugins\lib\skills.js` (the `../../lib` path was one level too high; correct is `../lib`).
- GREEN: 2/2.
- Install: `plugin_manager install_bundle link:C:\Users\rockzhang\dsh-workspaces\sf-skills\plugins\dsh\salesforce-development` → package installed, `dsh.profile.bundles` updated, first activation `application: "failed"` with the `validate` diagnostic above; patch removed, `files` fixed, re-activation pending.
