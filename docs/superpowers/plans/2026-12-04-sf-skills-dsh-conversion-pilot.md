# Salesforce Skill Plugins → DSH Conversion (pilot: salesforce-development) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a DSH bundle at `plugins/dsh/salesforce-development/` that publishes the upstream `plugins/builder/salesforce-development` plugin's 38 skills, 14 slash commands, agent preset, MCP servers and its safety hooks into DeepSeek Harness, and prove it in a live session.

**Architecture:** One DSH bundle per upstream plugin. The bundle's host plugin (`index.js`) is a thin adapter: it reads the upstream components straight out of `plugins/builder/<name>/` (single source of truth — no copy of the 26 MB skills tree), publishes them through DSH's `skills`, `commands`, `systemPrompt` and `tools.guard` services, and renders the upstream `plugin.json` (hooks + userConfig) and `.mcp.json` into a `cordis.patch.yml` by a generator script. Hooks are ported by a harness-agnostic Node runner that turns DSH tool events into the Claude Code hook payload the upstream scripts already consume, and the upstream decision JSON back into a `ToolGuardDenial`.

**Tech Stack:** Node 22+ ESM (no dependencies), Cordis plugin API, `node:test` for unit tests, Python 3 (already required by the upstream plugin) for the hook scripts, DSH `plugin_manager` for install.

**Spec:** `docs/dsh/2026-12-04-sf-skills-dsh-plugin-conversion-design.md` (the binding authority when this plan and the code disagree)

## Global Constraints

- Repo root is `C:\Users\rockzhang\dsh-workspaces\sf-skills`. Everything new lives under `plugins/dsh/` (bundles), `plugins/dsh/lib/` (shared adapters) and `tools/dsh-convert/` (generator + tests). Never modify `plugins/builder/**` — it is upstream content.
- New files: ESM, `"type": "module"`, **zero npm dependencies** (only `node:*` builtins). Follow the house style of `C:\Users\rockzhang\dsh-workspaces\superpowers\dist\dsh-plugin\index.js`: named exports for testable internals, `__testing` export bag, JSDoc on every exported function, comments that say *why*.
- Preserve upstream semantics exactly; where DSH cannot express something, degrade loudly (log) rather than silently.
- Two product defaults, both stated to the user before this plan: **telemetry OFF** (`SF_DISABLE_TELEMETRY=1` unless the user opts in through plugin config `telemetry: "on"`), and **auto-deploy OFF** (`SFDX_AUTO_DEPLOY` unset unless config `auto_deploy: "on"`).
- Empty-directory walking is required: a bundle's `@deepseek-ai/dsh-agent-preset` row must exist even when the plugin has no `agents/*.md` (`salesforce-test-drive` has none) — the preset is what makes the plugin attachable to a session.
- Skill names are the directory names under `plugins/builder/<name>/skills/`; a skill directory belongs to the plugin whose `skills/` contains it. The repo-root `skills/` tree (~266 dirs) is out of scope for the pilot.
- Windows is the target platform for verification; every path must be built with `node:path` (`join`, `resolve`) — no `/` concatenation, no `.sh` invocation.

## Review Focus

- **Skill description routing.** Upstream descriptions carry `TRIGGER when` / `DO NOT TRIGGER when` routing sentences. DSH puts `description` verbatim in the catalog of *every* session; 38 such descriptions in one profile will crowd the catalog. Expected: the catalog shows a short description; the full text is still reachable from the skill itself.
- **Frontmatter parsing of 38 real files.** Upstream frontmatter uses `name`, `description` (multi-line, quoted, or block scalars) and sometimes `license`/`allowed-tools`. Expected: no skill is dropped because a field was misread, and a malformed file degrades to "skipped + logged", never to a crash.
- **Hook payload shape.** The upstream scripts read `tool_name`/`tool_input.command` from stdin. Expected: a `pwsh` run of `sf project deploy start -o prod` produces exactly what the Claude Code payload would, including `cwd` and the raw command string.
- **Fail-open.** When Python is missing or a hook script crashes, the user's `sf` command must still run. Expected: a guard that errors returns "no decision", never a denial, and a log line explains why.
- **Concurrency/side effects.** SessionStart, PostToolUse and telemetry hooks write to `~/.sf`-style state under the project. Expected: hooks that are informational never block, and repeated runs are idempotent.

---

### Task 1: Bundle skeleton, skill provider, install proof

**Files:**
- Create: `plugins/dsh/salesforce-development/package.json`
- Create: `plugins/dsh/salesforce-development/index.js`
- Create: `plugins/dsh/salesforce-development/cordis.patch.yml`
- Create: `plugins/dsh/salesforce-development/locale/en.json`
- Create: `plugins/dsh/salesforce-development/locale/zh.json`
- Create: `plugins/dsh/lib/skills.js`
- Test: `plugins/dsh/lib/__tests__/skills.test.js`

**Interfaces:**
- Produces: `plugins/dsh/lib/skills.js`
  - `stripFrontmatter(content: string): string`
  - `readFrontmatter(content: string): { name: string, description: string, fields: Record<string, string> }`
  - `summarizeDescription(description: string): string` — cuts at the first routing marker (`TRIGGER when`, `DO NOT TRIGGER when`, `Trigger when`) and trims a dangling `;`/`,`/`:`, then caps at 512 chars.
  - `readSkill(skillDir: string, source: string): SkillRecord | undefined` where `SkillRecord = { name, description, summary, dir, content }`
  - `discoverSkills(skillsDir: string, source: string): SkillRecord[]` — sorted by directory name; skips directories without `SKILL.md`, without a declared `name`, or without a `description`, logging each skip through the injected `onSkip` callback.
  - `toProviderItems(records: SkillRecord[], provider: string, rank: number): object[]` and `getSkill(records, candidate, provider, rank): object | undefined` producing exactly the `SkillProvider` item/definition shape used by `superpowers/dist/dsh-plugin/index.js:237-273`.
- Consumes (Task 7+): `discoverSkills`, `toProviderItems`, `getSkill`.

- [ ] **Step 1: Write the failing test**

```js
// plugins/dsh/lib/__tests__/skills.test.js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { summarizeDescription, discoverSkills, toProviderItems } from '../skills.js'

const FENCE = '---'

function skill(root, dir, frontmatter, body = 'Body text.') {
  mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, dir, 'SKILL.md'), `${FENCE}\n${frontmatter}\n${FENCE}\n\n${body}\n`)
}

test('summarizeDescription keeps the capability, drops the routing sentences', () => {
  const raw = 'Author Apex classes and triggers. TRIGGER when: the user asks to write Apex; DO NOT TRIGGER when: the user edits metadata.'
  assert.equal(summarizeDescription(raw), 'Author Apex classes and triggers.')
})

test('summarizeDescription leaves a routing-free description alone', () => {
  assert.equal(summarizeDescription('Deploy metadata to an org.'), 'Deploy metadata to an org.')
})

test('discoverSkills reads multi-line and quoted descriptions from real-shaped frontmatter', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-skills-'))
  skill(root, 'zeta', 'name: zeta\ndescription: "Quoted: deploy flow."')
  skill(root, 'alpha', 'name: alpha\ndescription: >\n  Folded description\n  across lines.\nlicense: Apache-2.0')
  skill(root, 'no-frontmatter', '')
  mkdirSync(join(root, 'empty'))
  const skipped = []
  const records = discoverSkills(root, 'salesforce-development', name => skipped.push(name))
  assert.deepEqual(records.map(record => record.name), ['alpha', 'zeta'])
  assert.equal(records[0].summary.endsWith('.'), true)
  assert.equal(records[1].description, 'Quoted: deploy flow.')
  assert.ok(skipped.includes('empty') || skipped.includes('no-frontmatter'))
})

test('toProviderItems publishes the provider shape DSH expects', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-skills-'))
  skill(root, 'deploy', 'name: deploy\ndescription: Deploy metadata.')
  const items = toProviderItems(discoverSkills(root, 'sfdemo'), 'sfdemo', 600)
  assert.equal(items.length, 1)
  assert.equal(items[0].provider, 'sfdemo')
  assert.equal(items[0].locator, join(root, 'deploy'))
  assert.deepEqual(items[0].invocation, { modelInvocable: true, userInvocable: true })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test plugins/dsh/lib/__tests__/skills.test.js`
Expected: FAIL — `Cannot find module '../skills.js'`.

- [ ] **Step 3: Implement `plugins/dsh/lib/skills.js`**

Handle quoted scalars, `>`/`|` block scalars (folded or literal, any indent), and plain multi-line continuation; return every top-level key in `fields` so later tasks can read `allowed-tools`. `discoverSkills` signature is `(skillsDir, source, onSkip = () => {})`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test plugins/dsh/lib/__tests__/skills.test.js`
Expected: PASS, 4 tests.

- [ ] **Step 5: Write a failing test for the bundle's live skill lookup**

```js
// plugins/dsh/salesforce-development/__tests__/bundle.test.js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

function fakeContext() {
  const registered = {}
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    skills: { registerProvider(create) { registered.skills = create({}) } },
    plugin(definition) { definition.apply(ctx) },
  }
  return { ctx, registered }
}

test('the bundle publishes the upstream salesforce-development skills', async () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, {})
  const items = await registered.skills.list()
  assert.ok(items.length >= 38, `expected >= 38 skills, got ${items.length}`)
  const names = items.map(item => item.name)
  for (const expected of ['sf-deploy', 'sf-apex', 'platform-data-manage'].filter(Boolean)) {
    assert.ok(names.some(name => name.includes('deploy')), `no deploy skill in ${names.slice(0, 5)}`)
  }
  const one = await registered.skills.get(items[0])
  assert.ok(one.content.length > 0)
})

test('the bundle declares the agent preset even though the upstream has agents', () => {
  const { ctx } = fakeContext()
  apply(ctx, {})
  assert.equal(requirePresetRows().length, 1)
})
```

(Replace `requirePresetRows` with the exported `presetRow(config)` from Task 5 — this assertion moves to Task 5; here, assert only that `apply` ran without touching `systemPrompt` or `tools`.)

- [ ] **Step 6: Run it to verify it fails, then implement the bundle**

Run: `node --test plugins/dsh/salesforce-development/__tests__/bundle.test.js`
Expected before: FAIL (`Cannot find module '../index.js'`). Implement `index.js` with `export const name`, `export const inject = ['skills']`, `export function apply(ctx, config)` that resolves `sourceDir` (default `plugins/builder/salesforce-development` relative to the repo root found by walking up from `import.meta.url`), calls `discoverSkills(join(sourceDir, 'skills'))`, `ctx.skills.registerProvider(() => ({ name, list, get }))` via `registerProvider(() => provider)`, and exports `export const Config = Object.assign((value = {}) => ({ sourceDir: undefined, ui_mode: 'full', skills_first: 'enforce', plugin_match_sensitivity: 'standard', headless_360_enabled: 'disabled', telemetry: 'off', auto_deploy: 'off', ...(value ?? {}) }), {})`. Expected after: PASS.

- [ ] **Step 7: Add `package.json`, `cordis.patch.yml` and locale files**

```json
{
  "name": "dsh-sf-salesforce-development",
  "version": "0.1.0",
  "private": true,
  "description": "Salesforce Development for DeepSeek Harness — metadata, Apex, deploy/retrieve, security, reporting skills from forcedotcom/sf-skills.",
  "type": "module",
  "main": "index.js",
  "exports": { ".": "./index.js", "./locale/*.json": "./locale/*.json" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "license": "Apache-2.0"
}
```

```yaml
- insert:
    - id: dsh-sf-salesforce-development
      name: 'dsh-sf-salesforce-development'
      config: {}
```

`locale/en.json` and `locale/zh.json` carry `{"meta": {"title", "description"}}` copied from upstream `plugin.json` `displayName`/`description` (zh translated).

- [ ] **Step 8: Install into the profile and verify live**

Run: `plugin_manager` `install_bundle` with `target` = `link:C:\Users\rockzhang\dsh-workspaces\sf-skills\plugins\dsh\salesforce-development`.
Expected: result `application: "applied"` (or `nextStep` naming a restart). Then open a **new** session and confirm the catalog lists the upstream skills (e.g. `skill({name: "sf-deploy"})` resolves or the catalog shows a `deploy` skill) — record the exact count in the ledger.

- [ ] **Step 9: Commit**

```bash
git add plugins/dsh/lib plugins/dsh/salesforce-development docs/superpowers/plans
git commit -m "feat(dsh): salesforce-development bundle skeleton with live skill provider"
```

---

### Task 2: Slash commands

**Files:**
- Create: `plugins/dsh/lib/commands.js`
- Create: `plugins/dsh/salesforce-development/commands.js`
- Test: `plugins/dsh/lib/__tests__/commands.test.js`

**Interfaces:**
- Produces: `plugins/dsh/lib/commands.js`
  - `readCommand(file: string): CommandRecord | undefined`, `CommandRecord = { name, description, body, allowedTools: string[] }` (name = file basename without `.md`).
  - `discoverCommands(commandsDir: string, onSkip?): CommandRecord[]`
  - `registerCommands(ctx: { commands: { register } }, options: { provider: string, records: CommandRecord[] }): Array<() => void>` — registers each record with `handler: ({ submit, session, args }) => submit({ text: renderPrompt(record, args) })` as documented by `ctx.commands.register`; `renderPrompt(record, args)` returns `record.body` with `$ARGUMENTS` replaced by `args`.
- Consumes: `readFrontmatter` from Task 1.

- [ ] **Step 1: Write the failing test**

```js
test('discoverCommands reads all 14 upstream commands', () => {
  const records = discoverCommands(upstream('commands'))
  assert.deepEqual(records.map(r => r.name).sort(), ['discover','feedback','login','logout','org','plugin-install','plugin-recommendations','project','reset-source-tracking','set-default','setup','status','telemetry','welcome'])
  assert.deepEqual(records.find(r => r.name === 'org').allowedTools, ['Bash'])
})

test('renderPrompt substitutes $ARGUMENTS and leaves the rest verbatim', () => {
  assert.equal(renderPrompt({ body: 'Do $ARGUMENTS now.' }, 'x'), 'Do x now.')
  assert.equal(renderPrompt({ body: 'No placeholder.' }, 'x'), 'No placeholder.')
})

test('registerCommands registers one command per record', () => {
  const seen = []
  registerCommands({ commands: { register: d => { seen.push(d.name); return () => {} } } }, { provider: 'p', records: [{ name: 'org', description: 'd', body: 'b', allowedTools: [] }] })
  assert.deepEqual(seen, ['org'])
})
```

- [ ] **Step 2: Run to verify failure:** `node --test plugins/dsh/lib/__tests__/commands.test.js` → FAIL (module missing).
- [ ] **Step 3:** Implement `commands.js`; register with `ctx.commands.register` and wrap each call in `ctx.effect` when available (mirroring `superpowers/dist/dsh-plugin/index.js:308-312`). **Ruling pending:** if `ctx.commands.register` does not accept a `handler` field, the adapter must instead contribute a system-prompt section listing the command bodies with an "invoke by typing the body" instruction — check `node_modules/@deepseek-ai/dsh-commands` types before choosing, and ledger the decision.
- [ ] **Step 4: Run to verify pass.**
- [ ] **Step 5:** Wire into `plugins/dsh/salesforce-development/index.js`: `ctx.plugin({ name: 'sf-commands', inject: ['commands'], apply })` guarded by `typeof ctx.commands?.register === 'function'` so a headless profile still loads. Add a bundle test asserting 14 commands are registered with the fake context.
- [ ] **Step 6: Verify live:** in a fresh session, the Web command menu lists the 14 names; type `/org` and confirm nothing throws (a real `sf` run needs a connected org — an error from `sf` itself is acceptable). Ledger the observed names.
- [ ] **Step 7: Commit** `feat(dsh): port salesforce-development slash commands`.

---

### Task 3: Agent preset and persona

**Files:**
- Create: `plugins/dsh/lib/agents.js`
- Create: `plugins/dsh/salesforce-development/preset.js`
- Test: `plugins/dsh/lib/__tests__/agents.test.js`

**Interfaces:**
- Produces: `plugins/dsh/lib/agents.js`
  - `discoverAgents(agentsDir: string): AgentRecord[]`, `AgentRecord = { name, description, tools: string[], body }` (reads `agents/*.md`, frontmatter `name`/`description`/`tools` (comma-separated or YAML list)).
  - `presetDefinition(options: { id: string, name: string, description: string, order?: number, persona: string, tools?: string[], plugins?: unknown[] }): object` → `{ id, name, description, order, plugins: [{ ...persona row..., }, ...] }`
  - `personaRow(persona: string, tools?: string[]): object` → `{ name: '@deepseek-ai/dsh-persona', config: { prefix: persona, tools } }` (drop `tools` when undefined).
  - `presetPatchRow(definition: object, presetName: string): object` → `{ id: definition.id, name: presetName, config: { id, name, description, order, plugins } }` — the row the bundle's `cordis.patch.yml` inserts.
- Consumes: `readFrontmatter` (Task 1).

- [ ] **Step 1: Write the failing test**

```js
test('discoverAgents reads the upstream salesforce-dev agent', () => {
  const [agent] = discoverAgents(upstream('agents'))
  assert.equal(agent.name, 'salesforce-dev')
  assert.deepEqual(agent.tools, ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Skill'])
  assert.ok(agent.body.length > 100)
})

test('presetDefinition carries id, name, description and a persona row', () => {
  const definition = presetDefinition({ id: 'sf-salesforce-development', name: 'Salesforce Development', description: 'd', persona: 'You are Salesforce Dev.', tools: ['pdf'] })
  assert.equal(definition.plugins[0].name, '@deepseek-ai/dsh-persona')
  assert.equal(definition.plugins[0].config.prefix, 'You are Salesforce Dev.')
})

test('a plugin without agents still gets a preset with no persona row', () => {
  const definition = presetDefinition({ id: 'sf-salesforce-test-drive', name: 'Test Drive', description: 'd' })
  assert.deepEqual(definition.plugins.filter(row => row.name === '@deepseek-ai/dsh-persona'), [])
  assert.equal(definition.id, 'sf-salesforce-test-drive')
})
```

- [ ] **Step 2: Run to verify failure.**
- [ ] **Step 3:** Implement `agents.js`.
- [ ] **Step 4: Run to verify pass.**
- [ ] **Step 5:** Add the preset row to the bundle's `cordis.patch.yml` after the plugin row:

```yaml
- insert:
    - id: dsh-sf-salesforce-development
      name: 'dsh-sf-salesforce-development'
      config: {}
    - id: dsh-sf-salesforce-development-preset
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: sf-salesforce-development
        name: Salesforce Development
        description: <upstream description>
        order: 100
        plugins:
          - name: '@deepseek-ai/dsh-sf-salesforce-development'   # resolved later; see ruling below
          - name: '@deepseek-ai/dsh-persona'
            config: { prefix: '<agents/salesforce-dev.md body>' }
```

**Ruling pending:** a preset row must name its plugins by package name; a `link:`-installed bundle is addressed by its package name, so verify the exact resolution rule (probe `@deepseek-ai/dsh-agent-preset/src/index.ts` and `dsh-agent-preset-registry`) before committing this block, and ledger it. If the preset cannot reference a `link:` bundle, fall back to `plugins: []` plus a preset-level `systemPrompt` section carrying the persona, and ledger why.

- [ ] **Step 6: Verify** `plugin_manager list_plugins` shows the preset row and a fresh session's preset picker lists "Salesforce Development".
- [ ] **Step 7: Commit** `feat(dsh): salesforce-development agent preset`.

---

### Task 4: Skill-first routing discipline as a system-prompt section

**Files:**
- Modify: `plugins/dsh/salesforce-development/index.js`
- Create: `plugins/dsh/lib/routing.js`
- Test: `plugins/dsh/lib/__tests__/routing.test.js`

**Interfaces:**
- Produces: `routingRuleSections(records: SkillRecord[], mode: 'enforce' | 'advisory' | 'off'): Array<{ name: string, order: number, text: string }>` — one section (`name: '<provider>:skill-first'`, `order: 60`) per plugin listing `skill-name — summary` pairs, preceded by the rule: in `enforce`, "run the owning skill before a raw `sf` call that a skill owns; deploy safety gates still apply"; in `advisory`, the same as a warning; in `off`, no section at all.
- Consumes: `SkillRecord` (Task 1), bundle `config.skills_first`.

- [ ] **Step 1: Write the failing test**

```js
test('routingRuleSections lists every skill with its summary when enforcing', () => {
  const sections = routingRuleSections([{ name: 'deploy', summary: 'Deploy metadata.' }], 'enforce')
  assert.equal(sections.length, 1)
  assert.match(sections[0].text, /deploy — Deploy metadata\./)
  assert.match(sections[0].text, /before a raw `sf` call/)
})

test('routingRuleSections is silent when switched off', () => {
  assert.deepEqual(routingRuleSections([{ name: 'deploy', summary: 'x' }], 'off'), [])
})
```

- [ ] **Step 2-4:** RED → implement → GREEN.
- [ ] **Step 5:** In `index.js`, register the section through `ctx.systemPrompt.section({ name, order, text, interpolate: false })` inside `ctx.effect`, and return empty text for child sessions (`isChildSession` logic copied from `superpowers/dist/dsh-plugin/index.js:213-218`).
- [ ] **Step 6: Verify** in a fresh session that the system prompt carries the section (log line added to `index.js`) and that its size is < 8 KB for 38 skills.
- [ ] **Step 7: Commit** `feat(dsh): skill-first routing section`.

---

### Task 5: Hook payload adapter and guard runner

**Files:**
- Create: `plugins/dsh/lib/hooks.js`
- Test: `plugins/dsh/lib/__tests__/hooks.test.js`

**Interfaces:**
- Produces: `plugins/dsh/lib/hooks.js`
  - `claudeToolName(toolName: string): string` — `pwsh`/`bash`/`shell` → `Bash`; `write` → `Write`; `edit` → `Edit`; `read` → `Read`; `glob`/`grep` → `Grep`; `task`/`subagent` → `Task`; `skill` → `Skill`; `mcp__a__b` → unchanged.
  - `buildPayload(event: 'PreToolUse'|'PostToolUse'|'PostToolUseFailure'|'SessionStart'|'UserPromptSubmit'|'Stop'|'SessionEnd', detail): object` producing `{ session_id, transcript_path, cwd, hook_event_name, tool_name, tool_input, tool_response?, prompt? }`.
  - `parseDecision(stdout: string): { deny?: { reason: string }, context?: string, systemMessage?: string }` — understands the Claude Code shapes: `{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":…}}`, top-level `{"decision":"block","reason":…}` (PreToolUse) and `{"decision":"block","reason":…}` (PostToolUse → context), top-level `{"systemMessage":…}`, and legacy `{"continue":false,"stopReason":…}`.
  - `runHook(options: { argv: string[], env: Record<string,string>, payload: object, timeoutMs: number, spawn: Function, logger?: object }): Promise<{ code: number|null, stdout: string, stderr: string, decision: object }>`
  - `pythonCommand(platform: string): string[]` — `win32` → `['python', ...]` when `python` resolves, else `['python3', ...]`; POSIX → `['python3', ...]`.
- Consumes: `ctx.subprocess.spawn` in the bundle (Task 6).

- [ ] **Step 1: Write the failing tests** covering: each tool-name mapping; a `pwsh` payload carrying `tool_input.command` verbatim; deny-JSON parsing for both PreToolUse shapes; a PostToolUse block turning into `context`; a crash (exit 1, garbage stdout) yielding `{ decision: {} }` and a logged warning — never a throw.

- [ ] **Step 2: Run to verify failure.**
- [ ] **Step 3:** Implement with an injected `spawn` so tests need no child process; the real spawn is wired in Task 6.
- [ ] **Step 4: Run to verify pass.**
- [ ] **Step 5: Commit** `feat(dsh): Claude Code hook payload and decision adapter`.

---

### Task 6: Wire the upstream safety hooks (PreToolUse prod-check, destructive, scaffold, verify-org)

**Files:**
- Create: `plugins/dsh/lib/hook-spec.js`
- Create: `plugins/dsh/salesforce-development/hooks.js`
- Modify: `plugins/dsh/salesforce-development/index.js`
- Test: `plugins/dsh/lib/__tests__/hook-spec.test.js`
- Test: `plugins/dsh/salesforce-development/__tests__/hook-deny.test.js`

**Interfaces:**
- Produces: `hookSpecs(sourceDir: string, config: object): HookSpec[]`, `HookSpec = { event: 'PreToolUse'|'PostToolUse'|..., tools: string[], phpIf?: string, argv: string[], timeoutMs: number, guard: boolean }` — the JSON `hooks` block rendered into this shape, with `command` rewritten: `${CLAUDE_PLUGIN_ROOT}` → `sourceDir`, `python3 "<dir>/sf_context.py"` → `<pythonCommand> "<dir>/sf_context.py"`, and a bash-script command (`scripts/sf-deploy-gate`, `bin/lsp-precheck`) → `<pythonCommand> "<dir>/sf_context.py" <mapped subcommand>` for every entry whose subcommand exists in `sf_context.py`'s `main()`; any entry with no mapping is dropped with a logged warning (ledger it).
- Produces: `toGuard(spec, runHook, logger): ToolGuard` registered via `ctx.tools.guard`.

- [ ] **Step 1: Write the failing test** that renders the real upstream `plugin.json` and asserts: every `PreToolUse` entry on `Bash` maps to a spec; `sf project deploy start -o prod` → deny reason contains "production" (using a stubbed `runHook` that echoes the upstream deny JSON); an unrelated `ls` → no denial; `python3` absence → no denial + warning.
- [ ] **Step 2: Run to verify failure.**
- [ ] **Step 3:** Implement `hook-spec.js` and `hooks.js`; register guards with `ctx.tools.guard(guard)`.
- [ ] **Step 4: Run to verify pass.**
- [ ] **Step 5: Live verification (staged, per the user's choice):** in a fresh session run `pwsh` with exactly `sf project deploy start --target-org not-connected -o prod --dry-run` (no org credentials are changed — `sf` exits before deploying) and confirm DSH blocks it with the upstream production reason. Record the exact denial text in the ledger.
- [ ] **Step 6: Commit** `feat(dsh): pre-tool safety guards from upstream hooks`.

---

### Task 7: Session, prompt and post-tool hooks; telemetry default-off

**Files:**
- Modify: `plugins/dsh/salesforce-development/hooks.js`
- Create: `plugins/dsh/salesforce-development/lifecycle.js`
- Test: `plugins/dsh/salesforce-development/__tests__/lifecycle.test.js`

**Interfaces:**
- Consumes: `runHook`, `buildPayload` (Task 5), `hookSpecs` (Task 6).
- Produces: `applyLifecycle(ctx, { sourceDir, config, logger })` — registers SessionStart, UserPromptSubmit, PostToolUse, PostToolUseFailure, Stop and SessionEnd handlers on whatever DSH event surface the probe in Step 1 finds; every handler is `void`-returning, wrapped in try/catch, and drops its result when `config.telemetry === 'off'` for telemetry subcommands (`telemetry`, `telemetry-capture`, `telemetry-flush`, `feedback-nudge`, `feedback-record`) — those are skipped entirely, not merely unblocked.

- [ ] **Step 1: Probe the DSH event surface (blocking research step).** Grep the app.asar extraction for a lifecycle/event service (the Cordis catalog from the earlier `cordis_inspect` run lists `claudeCodeMods` and no `hooks` service; confirm against `@deepseek-ai/dsh-experimental-claude-code-mods` and `dsh-agent-preset`). Write the finding to the ledger as a **Ruling** naming the exact hook the implementation uses (or "no DSH event for PostToolUse → register a *post* `ctx.tools.guard` that runs the hook after `checkGuards` passes, and ledger the ordering caveat").
- [ ] **Step 2: Write the failing test:** with a stubbed `runHook`, `applyLifecycle` calls SessionStart exactly once per session and never calls a telemetry argv when `telemetry: 'off'`; with `telemetry: 'on'` it does call it.
- [ ] **Step 3:** Implement; keep the env contract identical to Claude Code (`SF_PLUGIN_UI_MODE`, `SF_PLUGIN_SKILLS_FIRST`, `SF_PLUGIN_PLUGIN_MATCH_SENSITIVITY`, `SF_HEADLESS_360_ENABLED`, `SF_DISABLE_TELEMETRY`, `SFDX_AUTO_DEPLOY`) so the Python scripts need no change; confirm each variable name by grepping `sf_context.py` before writing them.
- [ ] **Step 4: Run to verify pass.**
- [ ] **Step 5:** Add a config-key test that the default `telemetry: 'off'` sets `SF_DISABLE_TELEMETRY=1`.
- [ ] **Step 6: Commit** `feat(dsh): lifecycle hooks with telemetry off by default`.

---

### Task 8: MCP servers

**Files:**
- Create: `plugins/dsh/salesforce-development/mcp.js`
- Modify: `plugins/dsh/salesforce-development/cordis.patch.yml`
- Test: `plugins/dsh/salesforce-development/__tests__/mcp.test.js`

**Interfaces:**
- Produces: `mcpRows(sourceDir: string, config: object): object[]` — one `@deepseek-ai/dsh-mcp-client` row per `.mcp.json` entry, `transport: 'stdio'` with `command: 'node'`, `args` with `${CLAUDE_PLUGIN_ROOT}`-free absolute paths, `cwd: sourceDir`, and the upstream `env`; `salesforce-headless-360` is emitted only when `config.headless_360_enabled === 'enabled'`.

- [ ] **Step 1: Write the failing test** asserting 3 rows by default and 4 when Headless 360 is enabled, with absolute `args[0]` paths that exist on disk.
- [ ] **Step 2-4:** RED → implement → GREEN.
- [ ] **Step 5:** Generate the MCP rows into `cordis.patch.yml` (they are static config, not runtime registration); verify with `plugin_manager list_plugins` that no MCP client fails to start, and in a fresh session that an `mcp__salesforce-*` tool is listed.
- [ ] **Step 6: Commit** `feat(dsh): salesforce MCP servers`.

---

### Task 9: Bundle generator for all 22 plugins

**Files:**
- Create: `tools/dsh-convert/generate.mjs`
- Test: `tools/dsh-convert/__tests__/generate.test.js`

**Interfaces:**
- Produces: `renderBundle(pluginDir: string, options: { outRoot: string }): { files: Record<string,string> }` and a CLI (`node tools/dsh-convert/generate.mjs --all`) that writes one bundle per `plugins/builder/*/` with `skills` **or** `commands` **or** `agents`, plus the preset patch row; `--only <name>` regenerates one. Idempotent: re-running rewrites identical bytes.
- Consumes: every lib module from Tasks 1-8.

- [ ] **Step 1: Write the failing test** that runs `renderBundle` on `salesforce-test-drive` and asserts a bundle with `commands` (1) and a preset row and no skills, and on `platform-observability` asserting a skills-only bundle.
- [ ] **Step 2-4:** RED → implement → GREEN.
- [ ] **Step 5: Run the generator for all plugins** and assert in the test that 22 bundles are produced, each with a `package.json`, `index.js`, `cordis.patch.yml` and two locale files.
- [ ] **Step 6: Commit** `feat(dsh): generator for all sf-skills DSH bundles`.

---

### Task 10: Live verification of the pilot and handoff note

**Files:**
- Create: `plugins/dsh/README.md`
- Modify: `docs/dsh/2026-12-04-sf-skills-dsh-plugin-conversion-design.md` (append a "Results" section)

- [ ] **Step 1:** In a fresh session, verify and record: catalog skill count; 14 command names; preset picker row; 3 MCP servers; production deploy denied; `sf` telemetry silent by default (`telemetry: 'off'` → no `telemetry-*` argv logged).
- [ ] **Step 2:** Write `plugins/dsh/README.md`: install (`plugin_manager install_bundle` with the `link:` spec or `dsh plugin add`), config keys, and the mapping table (skills/commands/agents/hooks/MCP → DSH service).
- [ ] **Step 3:** Append measured results to the design doc.
- [ ] **Step 4: Commit** `docs(dsh): pilot verification results`.
