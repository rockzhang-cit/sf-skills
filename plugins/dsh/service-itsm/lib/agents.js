/**
 * Agent definitions -> a DSH agent preset.
 *
 * Upstream ships `agents/*.md`: a Markdown file with frontmatter (`name`,
 * `description`, `tools`) whose body is the agent's system prompt. Claude Code
 * loads one when the task matches `description`; DSH has no implicit agent
 * selection, so the same file becomes the *options* a preset is declared with.
 *
 * A preset is a Cordis composition. The agent's specialised prompt is a persona
 * row, and the agent's tool allow-list is enforced by turning the tools it did
 * not declare off (`write: false` on `tool-fs`, and so on). The bundle writes
 * that composition into `cordis.patch.yml`'s `preset-<agent>` row, the same
 * shape DSH ships for `standard` and `minimal`; see `presets.js`.
 *
 * @module ./agents
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Frontmatter fields every agent file must carry. */
const REQUIRED_FIELDS = ['name', 'description', 'tools']

/**
 * DSH tools a preset may expose, keyed by DSH tool name.
 *
 * `row` names the plugin row that owns the tool. `shell` is the dialect switch
 * inside the persistent-shell group; every other key is a config field on the
 * row's module.
 */
export const PRESET_TOOLS = Object.freeze({
  Bash: { row: 'shell', config: { bash: true } },
  PowerShell: { row: 'shell', config: { pwsh: true } },
  Read: { row: 'tool-fs', config: { read: true } },
  Write: { row: 'tool-fs', config: { write: true } },
  Edit: { row: 'tool-fs', config: { edit: true } },
  Glob: { row: 'tool-fs-search', config: {} },
  Grep: { row: 'tool-fs-search', config: {} },
  WebSearch: { row: 'tool-web', config: { search: true } },
  WebFetch: { row: 'tool-web', config: { fetch: true } },
})

/**
 * Tools every preset mounts on its own: the preset is an isolated subtree, so
 * a tool the agent must always have needs a row inside it.
 *
 * `glob` and `grep` are one module that registers both tools, so they are
 * always granted together and never count as a grant on their own.
 */
export const ALWAYS_ON = Object.freeze(['Read', 'Glob', 'Grep'])

/** Claude Code tool names that differ from the DSH name. */
const ALIASES = Object.freeze({
  bash: 'Bash',
  shell: 'Bash',
  terminal: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  multiedit: 'Edit',
  notebookedit: 'Edit',
  glob: 'Glob',
  grep: 'Grep',
  websearch: 'WebSearch',
  webfetch: 'WebFetch',
})

/**
 * Split a Markdown file into frontmatter fields and body.
 * @param text - file contents.
 * @returns `{ fields, body }`; `fields` is empty when the file has no frontmatter.
 */
export function splitAgentFile(text) {
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?/u.exec(normalized)
  if (match === null) return { fields: {}, body: normalized.trim() }
  const fields = {}
  for (const line of match[1].split('\n')) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/u.exec(line)
    if (pair !== null) fields[pair[1]] = pair[2].trim()
  }
  return { fields, body: normalized.slice(match[0].length).trim() }
}

/**
 * Normalize a frontmatter `tools` field into DSH tool names.
 *
 * Upstream writes a comma list ("Read, Write, Bash") and a subagent may also
 * earn `*`, which means "every tool". Claude Code names are mapped onto the
 * DSH vocabulary; names with no DSH tool (`Task`, `TodoWrite`, `Skill`) are
 * kept so the caller can count them as unmapped rather than silently grant
 * them.
 * @param value - the raw frontmatter value.
 * @returns DSH tool names, `*` first when the agent declares it.
 */
export function agentTools(value) {
  const text = String(value ?? '').replace(/^\[|\]$/gu, '')
  const names = text.split(/[\s,]+/u).map(name => name.trim()).filter(name => name !== '')
  const mapped = names.map(name => {
    if (name === '*' || name === 'all') return '*'
    return ALIASES[name.toLowerCase()] ?? name
  })
  return [...new Set(mapped)]
}

/**
 * Read an agent's `skills:` frontmatter list.
 *
 * Upstream spells it as a comma list (`agentforce-generate, agentforce-test`)
 * and occasionally as a flow list; both reduce to names.
 * @param value - the raw frontmatter value.
 * @returns unique skill names.
 */
export function agentSkills(value) {
  const text = String(value ?? '').replace(/^\[|\]$/gu, '')
  return [...new Set(text
    .split(/[,\s]+/u)
    .map(item => item.trim().replace(/^["']|["']$/gu, ''))
    .filter(Boolean))]
}

/**
 * Read one agent file.
 * @param file - absolute path to `*.md`.
 * @returns the agent record, or undefined when a required field is missing.
 */
export function readAgent(file) {
  const { fields, body } = splitAgentFile(readFileSync(file, 'utf8'))
  if (body === '' || REQUIRED_FIELDS.some(key => fields[key] === undefined || fields[key] === '')) {
    return undefined
  }
  return {
    name: fields.name,
    description: fields.description,
    tools: agentTools(fields.tools),
    skills: agentSkills(fields.skills),
    body,
    file,
  }
}

/**
 * Discover the agents in an upstream `agents/` directory.
 * @param agentsDir - upstream `agents/` directory.
 * @param onSkip - called with the file name of each skipped markdown file.
 * @returns agent records in directory order.
 */
export function discoverAgents(agentsDir, onSkip = () => {}) {
  let entries
  try {
    entries = readdirSync(agentsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const records = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const record = readAgent(join(agentsDir, entry.name))
    if (record === undefined) {
      onSkip(entry.name)
      continue
    }
    records.push(record)
  }
  return records
}

/**
 * Row flags for an agent's allow-list.
 *
 * Every row this module knows is present so a missing grant is an explicit
 * `false`, never an inherited default. `Bash` grants both shell dialects: the
 * preset row is portable, and on Windows the shell tool is `pwsh`, so an agent
 * whose only CLI work is `sf ...` must not lose it to a dialect choice.
 * @param tools - DSH tool names the agent declared.
 * @returns `{ rows: [{ row, config }], unmapped: string[] }`.
 */
export function toolRowConfigs(tools) {
  const allowed = new Set([...ALWAYS_ON, ...tools])
  const shell = tools.includes('*') || allowed.has('Bash')
  const rows = new Map()
  for (const [tool, spec] of Object.entries(PRESET_TOOLS)) {
    const row = rows.get(spec.row) ?? { row: spec.row, config: {} }
    const granted = spec.row === 'shell' ? shell : tools.includes('*') || allowed.has(tool)
    for (const [key, value] of Object.entries(spec.config)) row.config[key] = granted ? value : false
    rows.set(spec.row, row)
  }
  const unmapped = tools.filter(tool => tool !== '*' && !(tool in PRESET_TOOLS)).sort()
  return { rows: [...rows.values()], unmapped }
}

/**
 * Plan-mode guidance for a converted preset.
 *
 * `@deepseek-ai/dsh-plan-mode` validates its config with `resolveConfig`, which
 * accepts exactly `{ section }` and rejects a missing or blank string — the row
 * below carried no config at all, so every converted preset failed to load with
 * "PlanModeConfig needs a non-empty `section`". The text is the one the model
 * reads while plan mode is active, so it keeps the shipped `standard` preset's
 * rules: explore before proposing, plan rather than execute, and present the
 * plan through `exit_plan_mode` instead of asking in prose.
 */
const PLAN_SECTION = `You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement approves nothing and does not end plan mode: fold the confirmed decision into the plan and submit it through exit_plan_mode.

Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.

Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer.

Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.

When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again.`

/**
 * The preset composition for one agent.
 *
 * Mirrors the shipped `standard` preset: the agent prompt as persona, planning,
 * compaction and the persistent shell inside `isolate` groups (the registry
 * rejects a preset that leaks one of those services into the host realm), then
 * the file/web tool rows and the skill provider row.
 * @param agent - a record from `discoverAgents`.
 * @param options - `{ rows }`: extra rows, e.g. the plugin's own providers.
 * @returns `{ plugins, unmapped }`, with `plugins` ready for the preset config.
 */
export function presetPlugins(agent, options = {}) {
  const { rows, unmapped } = toolRowConfigs(agent.tools)
  const byRow = Object.fromEntries(rows.map(row => [row.row, row.config]))
  const plugins = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: agent.body } },
    {
      id: 'planning',
      name: 'cordis:group',
      group: true,
      isolate: { planMode: true },
      config: [{ id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section: PLAN_SECTION } }],
    },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      ],
    },
    {
      id: 'shell',
      name: 'cordis:group',
      group: true,
      isolate: { terminals: true },
      config: [
        { id: 'pty', name: '@deepseek-ai/dsh-terminal' },
        {
          id: 'terminal',
          name: '@deepseek-ai/dsh-terminal-bash',
          config: { shellDialect: 'pwsh', timeoutMs: 300_000 },
        },
        {
          id: 'tool-pwsh-persistent',
          name: '@deepseek-ai/dsh-tool-pwsh-persistent',
          config: { timeoutMs: 300_000 },
          disabled: !byRow.shell?.bash,
        },
      ],
    },
    {
      id: 'tool-fs',
      name: '@deepseek-ai/dsh-tool-fs',
      config: { read: byRow['tool-fs'].read, write: byRow['tool-fs'].write, edit: byRow['tool-fs'].edit },
    },
    {
      id: 'tool-fs-search',
      name: '@deepseek-ai/dsh-tool-fs-search',
      config: { sampleOverCapGlobResults: false },
    },
    {
      id: 'tool-web',
      name: '@deepseek-ai/dsh-tool-web',
      config: { search: byRow['tool-web'].search, fetch: byRow['tool-web'].fetch },
      disabled: !byRow['tool-web'].search && !byRow['tool-web'].fetch,
    },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { customSkillDirs: [] } },
    ...(options.rows ?? []),
  ]
  return { plugins, unmapped }
}

/**
 * Rewrite the upstream opening sentence for the DSH host.
 *
 * The upstream bodies are written for Claude Code ("operating inside Claude
 * Code with the `salesforce-development` plugin active"). The preset's persona
 * is the whole system prompt of that agent, so the stale host reference would
 * be the only thing telling the model where it is.
 * @param body - the agent's Markdown body.
 * @returns the body with Claude Code references replaced by DSH equivalents.
 */
export function dshBody(body) {
  return body
    .replace(/inside Claude Code with the `([^`]+)` plugin active/gu,
      'inside DeepSeek Harness (DSH) with the `$1` plugin active')
    .replace(/\bClaude Code\b/gu, 'DeepSeek Harness (DSH)')
}

/**
 * Rewrite the upstream agent description for DSH.
 *
 * Claude Code selects the subagent automatically in a Salesforce project; a DSH
 * preset is chosen from the roster. Keep the rest of the description.
 * @param description - the upstream description.
 * @returns the DSH description.
 */
export function dshDescription(description) {
  return String(description ?? '').replace(
    /Activates automatically in Salesforce projects/giu,
    'Select this preset in a Salesforce project',
  )
}

/**
 * A preset definition for one agent.
 *
 * The id is prefixed with the bundle name so two converted plugins never claim
 * the same preset id, and the description is carried through because the GUI
 * lists presets by it.
 * @param agent - a record from `discoverAgents`.
 * @param options - `{ pluginRows, prefix }`: extra rows and the id prefix.
 * @returns a `PresetDefinition` ready for `ctx.agentPresets.register`.
 */
export function presetDefinition(agent, options = {}) {
  const { plugins } = presetPlugins({ ...agent, body: dshBody(agent.body) }, { rows: options.pluginRows })
  return {
    id: `${options.prefix ?? 'agent'}-${agent.name}`,
    name: agent.name,
    description: dshDescription(agent.description),
    order: 900,
    plugins,
  }
}

/**
 * The agent body as a system-prompt section.
 *
 * Used only when no preset registry exists: the persona then reaches every
 * session, which is louder than a preset but still the agent's real prompt.
 * @param agent - a record from `discoverAgents`.
 * @param provider - section-name prefix, so two bundles never collide.
 * @returns a `PromptSection` for `ctx.systemPrompt.section`.
 */
export function personaSection(agent, provider = 'agent') {
  return {
    name: `${provider}:persona:${agent.name}`,
    order: -900,
    text: dshBody(agent.body),
  }
}

/**
 * Preset rows that re-expose this bundle's slash commands inside the preset.
 *
 * A preset is an isolated subtree, so a command row mounted on the host is not
 * visible to it. Each row is an instance of the same bundle module — `name`
 * is the preset-resolvable bundle name, not a `file:` URL, because preset rows
 * mount inside the registry's realm and a URL there resolves only on the host
 * that produced it. The instance carries the upstream directory, so it
 * publishes the same commands from the same source.
 *
 * The row carries the command's description and hint as well as its body:
 * DSH's command registry rejects an entry whose description is empty, so
 * passing only the body left every row failing with
 * `description must not be empty`.
 * @param provider - provider/prefix used for the rows.
 * @param commands - records from `discoverCommands`.
 * @param options - `{ module, sourceDir }`: the bundle module name and the
 * upstream directory to hand each instance.
 * @returns preset rows, empty when the agent has no commands to re-expose.
 */
export function commandPresetRows(provider, commands, options = {}) {
  if (commands.length === 0) return []
  return commands.map(record => ({
    id: `command-${record.name}`,
    name: options.module,
    // A preset row's `name` is the bundle module; the module's Config turns
    // this instance into a command-only publisher of one upstream body.
    config: {
      commandBody: record.body,
      commandName: `${provider}-command-${record.name}`,
      commandDescription: record.description,
      ...record.hint === '' ? {} : { commandHint: record.hint },
    },
  }))
}
