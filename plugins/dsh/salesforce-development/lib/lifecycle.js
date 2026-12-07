/**
 * Lifecycle hooks: Claude Code hook events -> DSH events.
 *
 * Upstream declares hooks on `SessionStart`, `UserPromptSubmit`,
 * `UserPromptExpansion`, `PostToolUse`, `PostToolUseFailure`, `Stop` and
 * `SessionEnd`. DSH has no hook bus, so each one is mapped onto the event that
 * fires at the same moment:
 *
 *   SessionStart        -> `agent/created` (source `startup` only)
 *   UserPromptSubmit    -> `agent/inbox/inserted` for a `kind: 'user'` message
 *   UserPromptExpansion -> the same registration, because DSH has no
 *                          separate expansion event
 *   PostToolUse         -> `session/event` `tool/result`
 *   PostToolUseFailure  -> `session/event` `tool/result` with `error`
 *   Stop                -> `agent/turn-stopping`
 *   SessionEnd          -> `agent/disposed`
 *
 * A hook whose stdout becomes model context (a `SessionStart` context banner)
 * is delivered through `agent.inbox.inject`, the DSH form of "this hook printed
 * context". Hooks are observational: one that throws or times out is logged and
 * skipped, because a broken upstream script must not break the session.
 *
 * @module ./lifecycle
 */

import { buildPayload, runHook } from './hooks.js'

/** Default budget for one lifecycle hook; covers a cold Python start. */
export const LIFECYCLE_TIMEOUT_MS = 20_000

/**
 * The environment contract every hook receives.
 *
 * Upstream scripts read `CLAUDE_PLUGIN_ROOT` and the `user_config` values; DSH
 * passes the row's config instead, under the same variable names, so the
 * upstream scripts run unmodified.
 * @param config - the resolved bundle config.
 * @param root - absolute upstream plugin directory.
 * @returns the environment overlay for the hook process.
 */
export function hookEnv(config, root) {
  const env = {
    CLAUDE_PLUGIN_ROOT: root,
    SF_PLUGIN_UI_MODE: config.ui_mode ?? 'full',
    SF_PLUGIN_SKILLS_FIRST: config.skills_first ?? 'enforce',
    SF_PLUGIN_PLUGIN_MATCH_SENSITIVITY: config.plugin_match_sensitivity ?? 'standard',
    SF_HEADLESS_360_ENABLED: config.headless_360_enabled === 'enabled' ? '1' : '0',
    SFDX_AUTO_DEPLOY: config.auto_deploy === 'non-production' ? '1' : '0',
  }
  // Upstream telemetry uploads to a Salesforce endpoint; the port never does,
  // and tells the upstream scripts so too.
  if (config.telemetry === 'off') {
    env.SF_DISABLE_TELEMETRY = '1'
    env.DO_NOT_TRACK = '1'
  }
  return env
}

/**
 * Expand `${CLAUDE_PLUGIN_ROOT}` in a hook command line.
 *
 * The upstream writes `"${CLAUDE_PLUGIN_ROOT}"/scripts/sf-context detect`, and
 * the shell then glues the quoted root to the unquoted tail. Substituting the
 * root inside the quotes alone would split the path, so the expansion consumes
 * the closing quote and the following path the way the shell does.
 * @param command - the upstream command line.
 * @param root - absolute upstream plugin directory.
 * @returns the command line with the placeholder substituted.
 */
export function expandCommand(command, root) {
  // JSON.stringify rejects lone surrogates, which a repo path cannot contain,
  // and returns a fully quoted string — so no path, quote or backslash in it
  // can glue onto the following argument or escape it.
  const quoted = JSON.stringify(String(root))
  return String(command)
    .replace(/"\$\{CLAUDE_PLUGIN_ROOT\}"([\\/])/gu, (match, separator) => `${quoted}${separator}`)
    .replace(/"\$\{CLAUDE_PLUGIN_ROOT\}"/gu, quoted)
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/gu, quoted)
}

/**
 * Split an expanded command line into argv, the way a POSIX shell would for the
 * quoting the upstream uses (`"<root>"/scripts/sf-context detect`).
 * @param command - an expanded command line.
 * @returns argv tokens.
 */
export function splitCommand(command) {
  const tokens = []
  // The upstream writes `"${CLAUDE_PLUGIN_ROOT}"/scripts/sf-context detect`: a
  // quoted run glued to an unquoted one is a single token, and Windows paths
  // contain the whole line inside one pair of quotes. A small state machine
  // handles both, which a single regex cannot.
  let current = ''
  let quoted = false
  let started = false
  for (const char of String(command)) {
    if (char === '"') {
      quoted = !quoted
      started = true
      continue
    }
    if (!quoted && /\s/u.test(char)) {
      if (started) tokens.push(current)
      current = ''
      started = false
      continue
    }
    current += char
    started = true
  }
  if (started) tokens.push(current)
  return tokens.filter(token => token !== '')
}

/**
 * Whether one hook group's matcher admits a tool name.
 *
 * Empty and `*` admit everything, `a|b` is a union, and anything containing a
 * regular-expression metacharacter (`mcp__.*`) is a pattern.
 * @param matcher - the upstream matcher.
 * @param toolName - the tool name, in the Claude spelling DSH maps onto.
 * @returns true when the group applies to that tool.
 */
export function matcherAdmits(matcher, toolName) {
  if (matcher === undefined || matcher === '' || matcher === '*') return true
  for (const part of String(matcher).split('|')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    if (!/[*(){}[\]\\^$+?]/u.test(trimmed)) {
      if (trimmed === toolName) return true
      continue
    }
    try {
      if (new RegExp(`^(?:${trimmed})$`, 'u').test(toolName)) return true
    } catch {
      continue
    }
  }
  return false
}

/**
 * Whether a `PreToolUse`/`PostToolUse` hook's `if:` condition holds.
 *
 * Upstream uses `Bash(sf project deploy *)`. Only that form is evaluated; any
 * other condition is treated as holding, which keeps a hook running rather
 * than silently disabling it.
 * @param condition - the upstream `if` string.
 * @param toolName - the tool name in the Claude spelling.
 * @param command - the shell command, when the tool is a shell.
 * @returns true when the hook should run.
 */
export function conditionHolds(condition, toolName, command) {
  if (condition === undefined || condition === '') return true
  const match = /^Bash\((.+)\)$/u.exec(String(condition).trim())
  if (match === null) return true
  if (toolName !== 'Bash') return false
  const pattern = match[1].trim().split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')
  return new RegExp(pattern, 'u').test(String(command ?? ''))
}

/**
 * Turn the upstream `hooks` declaration into flat, runnable specs.
 *
 * Only command hooks survive: the upstream ships no `prompt`-type hook, and a
 * prompt hook would need a model call the session would have to account for.
 * @param hooks - the `hooks` object from `plugin.json`.
 * @param root - absolute upstream plugin directory.
 * @returns `[{ event, matcher, condition, command, argv }]` in declaration order.
 */
export function lifecycleSpecs(hooks, root) {
  const specs = []
  for (const [event, groups] of Object.entries(hooks ?? {})) {
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      for (const hook of group?.hooks ?? []) {
        if (hook?.type !== undefined && hook.type !== 'command') continue
        if (typeof hook?.command !== 'string') continue
        const command = expandCommand(hook.command, root)
        specs.push({
          event,
          matcher: group?.matcher ?? '',
          condition: typeof hook.if === 'string' ? hook.if : '',
          command,
          argv: splitCommand(command),
        })
      }
    }
  }
  return specs
}

/**
 * The Claude-spelling payload for one DSH lifecycle moment.
 * @param event - the upstream event name.
 * @param extra - fields merged into the payload (tool name, input, cwd, ...).
 * @returns the JSON object the hook reads from stdin.
 */
export function lifecyclePayload(event, extra = {}) {
  return buildPayload({ event, ...extra })
}

/**
 * Run every spec registered for one event, in declaration order.
 *
 * Hooks are sequential because the upstream ones write shared state (telemetry
 * buffers, journey history); running them concurrently would race that state.
 * @param specs - specs for this event, already filtered by matcher.
 * @param payload - the event payload.
 * @param options - `{ config, root, timeoutMs, cwd, spawn, logger }`.
 * @returns `{ texts }`: stdout of the hooks that exited 0, in order.
 */
export async function runSpecs(specs, payload, options = {}) {
  const texts = []
  for (const spec of specs) {
    let result
    try {
      result = await runHook({
        argv: spec.argv,
        env: hookEnv(options.config ?? {}, options.root ?? ''),
        payload,
        timeoutMs: options.timeoutMs ?? LIFECYCLE_TIMEOUT_MS,
        cwd: options.cwd,
        spawn: options.spawn,
        logger: options.logger,
      })
    } catch (error) {
      options.logger?.warn?.(`lifecycle: "${spec.command}" could not run: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (result.timedOut) {
      options.logger?.warn?.(`lifecycle: "${spec.command}" timed out after ${options.timeoutMs ?? LIFECYCLE_TIMEOUT_MS}ms`)
      continue
    }
    if (result.exitCode !== 0) {
      const stderr = String(result.stderr ?? '').trim()
      if (stderr !== '') options.logger?.warn?.(`lifecycle: "${spec.command}" exited ${result.exitCode}: ${stderr.slice(0, 500)}`)
      continue
    }
    const text = String(result.stdout ?? '').trim()
    if (text !== '') texts.push(text)
  }
  return { texts }
}
