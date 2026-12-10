# DeepSeek Harness plugins for the sf-skills collection

Every Claude Code plugin under [`plugins/builder/`](../builder) now has a DSH
counterpart here. A Claude Code plugin is *data* — skill folders, slash-command
markdown, agent personas, hook declarations and MCP servers — while a DSH plugin
is *a module that claims that data through DSH services*. These bundles are the
claim: the generator snapshots the upstream resources into each bundle's
`plugin/`, and an upstream edit needs a regenerate (`tools/dsh-convert/generate.mjs`).

- 22 bundles, one per upstream plugin, each named `dsh-sf-<slug>`.
- 175 skills, 15 slash commands, 6 agent personas, 45 hook declarations and
  4 MCP servers, carried across unchanged; the pilot alone accounts for 38
  skills, 14 commands, 1 agent, 42 hooks and 4 MCP servers.
- Zero npm dependencies: everything uses `node:*` only.
- `plugins/builder/**` is never modified.

## Where each Claude Code concept went

| Claude Code plugin | DSH mechanism | Notes |
|---|---|---|
| `skills/<name>/SKILL.md` | `ctx.skills.registerProvider` | One provider per bundle (`sf-<slug>`, rank 600), so a bundle's own skills outrank generic ones. |
| `commands/<name>.md` | `ctx.commands.register` | `$ARGUMENTS` is substituted by the bundle; the body is delivered as the invoking agent's next turn, because a DSH command may not call the model itself. |
| `agents/<name>.md` | preset row in `cordis.patch.yml` + persona section | A preset must exist *before* profile activation, so it is generated, not registered at runtime. The agent body becomes the persona prefix; its `tools:` list becomes row grants; its `skills:` list becomes the preset provider's filter. |
| `hooks` in `.claude-plugin/plugin.json` | `tools/pre-execute` policy + agent/session listeners | `pre-execute` is a `waterfall` the tool pipeline **awaits**, so a hook can answer `deny`. `ctx.tools.guard` is synchronous and cannot. Other events map to `agent/created`, `agent/inbox/inserted`, `session/event`, `agent/turn-stopping`, `agent/disposed`. |
| `.mcp.json` | `@deepseek-ai/dsh-mcp-client` rows | An opt-in server (`salesforce-headless-360`) is a preset row whose config decides, because a profile row's config is frozen at mount. |
| `.claude-plugin/plugin.json#userConfig` | bundle `Config` | Same keys and the same value sets; enum violations raise through the Standard Schema `~standard` contract. |

A preset's `skill-provider` row carries the agent's `skills:` list, so that
preset publishes only those skills; the host row still publishes the full
bundle catalog.

## Layout

```
plugins/dsh/
├── lib/                     shared runtime (skills, commands, agents, hooks, MCP, YAML)
├── salesforce-development/  the pilot: hand-built, adds guards/lifecycle/preset/paint
└── <21 generated bundles>/  index.js + cordis.patch.yml + README.md + locale
```

The generated bundles copy `lib/` and the four runtime modules, so each bundle
is self-contained and can be `link:`-installed on its own. They are **generated**
— do not hand-edit them; change the upstream plugin or
[`tools/dsh-convert/generate.mjs`](tools/dsh-convert/generate.mjs) and rerun.

## Install

```
plugin_manager set_plugin { target: "include:sf-salesforce-development", enabled: true }
```

The row id is `<slug>` for the pilot (`sf-salesforce-development` lives in the
`include:` entry of the desktop profile) and `sf-<slug>` for generated bundles.
`application: "applied"` plus `fiberPhase: "active"` is the proof it is running.

For a generated bundle the same call works once the profile lists the package,
e.g. `"dsh-sf-dx-devops": "link:C:/path/to/plugins/dsh/dx-devops"`.

## Regenerate

```
cd plugins/dsh
node tools/dsh-convert/generate.mjs            # all 21 generated bundles
node tools/dsh-convert/generate.mjs --plugin dx-devops
node tools/dsh-convert/smoke.mjs               # load every bundle against a stub host
```

The pilot has its own generators:

```
node salesforce-development/tools/generate-preset.mjs [--headless-360]
```

## Verify

```
cd plugins/dsh
node --test lib/__tests__/ salesforce-development/__tests__/
node tools/dsh-convert/smoke.mjs
```

`smoke.mjs` imports each `index.js`, calls `apply` with a recording context and
prints what each bundle published. A bundle that fails to load appears with an
`error` field; a bundle that degrades (for example no `ctx.commands`) appears
with `warnings`.

A bundle is a package, not a checkout: everything it reads at run time lives in
`plugin/`, the snapshot the generator copies from `plugins/builder/<slug>/`. To
prove that, one test packs a bundle, installs the tarball into an empty project
and asks the installed copy for its skills:

```
node --test lib/__tests__/installed.test.js
```

## Publish

Each bundle is published as `@rockzhang/dsh-sf-<slug>`. The whole procedure is
one command, run from `plugins/dsh`:

```
node tools/release.mjs 0.4.0      # or --check to verify without rewriting
```

It moves the version, syncs the pilot's shared runtime, regenerates every bundle
from `plugins/builder/`, runs both suites, then packs every tarball and reads it
back. That last step is the only one that inspects what npm would actually
upload — a bundle whose own `lib/` copy was stale shipped `0.3.2-local` with the
infinite-loop bug still in it, because the worktree was fixed and the tarball
was not.

`--check` runs the suites and the tarball gate against the worktree as it
stands. It does not move the version, sync the pilot runtime, or regenerate
bundles, so a stale snapshot or `lib/` copy is reported rather than fixed.

```
npm stage publish --access public      # uploads to the staging queue
npm stage approve <stage-id>           # a maintainer with 2FA makes it live
```

Staged publishing means CI never holds a token that can publish, and a wrong tag
cannot reach the registry unreviewed. A `dsh-v<version>` tag runs
`.github/workflows/release-dsh.yml`, which verifies every bundle with
`tools/dsh-convert/verify-publish.mjs` and stages them through OIDC — the first
release of each package has to be published by hand to bind it to the workflow.
Full procedure: [the runbook](../../docs/dsh/2026-12-07-npm-release-runbook.md).
Staging needs npm ≥ 11.15.0 on Node ≥ 22.14.0.

## Known gaps

- **Painting.** Claude Code paintings (`welcome`, `status`, `org`, `project`,
  `discover`) are host rendering; DSH has none, so the pilot runs the upstream
  painter in-process and prepends its text to the command turn.
- **H360 opt-in is generation-time.** The preset carries the Headless 360 MCP
  row only when `generate-preset.mjs --headless-360` runs; changing
  `headless_360_enabled` alone does not mount it, because a row's config is
  frozen at mount. Rerun the generator and reload.
- **Plugin recommendations read the host's installed-plugin state.** The
  upstream install flow targets Claude Code/Codex and is disabled in DSH; use
  `plugin_manager` to install bundles.
- **AskUserQuestion matcher.** DSH has no separate spelling for it, and its
  `post-ask-question` bridge only advances the upstream plugin-install flow,
  which DSH disables. The upstream `PowerShell` group is matched from the native
  `pwsh` spelling; a hook declared by both the Bash and PowerShell groups runs
  once.
- **`hooks/codex-hooks.json`.** These target Codex, not Claude Code, and are not
  converted.
- **`shared/hooks/*.py`.** Agentforce helper scripts, not hook declarations.
- **Production deploy gate.** The pilot's `sf-deploy-gate` hook denies
  production deploys through `tools/pre-execute`; the 21 generated bundles carry
  the same adapter, so a bundle whose upstream declares no hooks mounts none.

