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

import { sep } from 'node:path'

import { INTERPRETERS, buildPayload, dshText, hookArgv, runHook } from './hooks.js'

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
    // The hook code reads Claude's userConfig spelling; the MCP launcher reads
    // the SF_ spelling above. Set both so status and opt-in agree.
    CLAUDE_PLUGIN_OPTION_HEADLESS_360_ENABLED: config.headless_360_enabled ?? 'disabled',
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
  // The substitution must be a *quoted* path on the command line but a *bare*
  // path once {@link splitCommand} has removed the quotes. `JSON.stringify`
  // supplied the first and destroyed the second: it escapes every backslash,
  // so on Windows `C:\Users\x` became the literal `C:\\Users\\x`. Node tolerates
  // that spelling in `existsSync`, which is why the guards stayed green while
  // every spawned hook was handed a path nothing could resolve.
  //
  // Inside the quotes only `"` and `\` need escaping, so those are the only
  // two; a Windows path keeps its own backslashes and gains none.
  // Escape only at the end, on the assembled token: escaping the root first
  // would double the backslashes that the separator normalisation later walks
  // over, which is exactly the bug this function was fixed for.
  const escape = text => String(text).replace(/["\\]/gu, char => `\\${char}`)
  // The tail after the placeholder (`/scripts/sf-context`) is written with `/`
  // in every upstream `plugin.json`; gluing it to a Windows root would give
  // `C:\a\b/scripts/x`. Both spellings resolve, but a path with two separators
  // cannot be copied out of a log and reproduced, so it is normalised here.
  let out = String(command)
  // Upstream writes the placeholder two ways and both must land on one path:
  //   `"${CLAUDE_PLUGIN_ROOT}"/scripts/sf-context`   tail outside the quotes
  //   `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/x.py"` tail inside the quotes
  // The tail is always written with `/`, so it is normalised to `sep` as it is
  // glued on; the result is one quoted token either way.
  out = out.replace(/"\$\{CLAUDE_PLUGIN_ROOT\}"([\\/][^\s"]*)?/gu, (match, tail) =>
    `"${escape(`${root}${(tail ?? '').replace(/[\\/]/gu, sep)}`)}"`)
  out = out.replace(/"\$\{CLAUDE_PLUGIN_ROOT\}([\\/][^\s"]*)"/gu, (match, tail) =>
    `"${escape(`${root}${(tail ?? '').replace(/[\\/]/gu, sep)}`)}"`)
  // Whatever no longer carries quotes (a bare `$CLAUDE_PLUGIN_ROOT` the shell
  // would expand unquoted) is substituted on its own.
  out = out.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/gu, () => escape(root))
  return out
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
  //
  // Inside double quotes a backslash escapes the next character, as it does for
  // a POSIX shell, so that is where `expandCommand` puts the one escape it
  // needs — a Windows path keeps its own backslashes and gains none.
  let current = ''
  let quoted = false
  let started = false
  let escaped = false
  for (const char of String(command)) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (quoted && char === '\\') {
      escaped = true
      continue
    }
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
  // A dangling escape is a literal backslash: dropping it would silently move
  // a file to a path the upstream never wrote.
  if (escaped) current += '\\'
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
 * @param nativeName - the DSH tool name, before the Claude spelling is applied.
 * @returns true when the group applies to that tool.
 */
export function matcherAdmits(matcher, toolName, nativeName = '') {
  if (matcher === undefined || matcher === '' || matcher === '*') return true
  // Claude distinguishes the PowerShell tool from Bash; DSH spells both shells
  // `pwsh`/`bash` and maps them to `Bash`. Keep the native spelling so the
  // upstream `PowerShell` group still applies to a pwsh call.
  if (String(matcher).trim() === 'PowerShell') {
    return nativeName === 'pwsh' || nativeName === 'powershell' || toolName === 'PowerShell'
  }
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
 * Upstream writes two forms:
 * - `Bash(sf project deploy *)`, a command prefix with `*` wildcards;
 * - `Edit(force-app/**)` / `Write(...)` / `MultiEdit(...)`, a path glob.
 * DSH maps every edit tool to `Edit`, so a `MultiEdit` condition applies to an
 * `Edit` call. An unrecognised form still holds, which keeps a hook running
 * rather than silently disabling it.
 * @param condition - the upstream `if` string.
 * @param toolName - the tool name in the Claude spelling.
 * @param command - the shell command, when the tool is a shell.
 * @param filePath - the edited file, when the tool writes to one.
 * @returns true when the hook should run.
 */
export function conditionHolds(condition, toolName, command, filePath = '') {
  if (condition === undefined || condition === '') return true
  const match = /^([A-Za-z]+)\((.+)\)$/u.exec(String(condition).trim())
  if (match === null) return true
  const [, tool, rawPattern] = match
  const pattern = rawPattern.trim()
  if (tool === 'Bash') {
    if (toolName !== 'Bash') return false
    const parts = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    return new RegExp(parts.join('.*'), 'u').test(String(command ?? ''))
  }
  if (toolName !== tool && !(tool === 'MultiEdit' && toolName === 'Edit')) return false
  if (filePath === '') return false
  return globPattern(pattern).test(String(filePath).replace(/\\/gu, '/'))
}

/**
 * Compile a path glob into a matcher that works for relative and absolute
 * paths: `force-app/**` matches `force-app/main/x.cls` and
 * `C:/project/force-app/main/x.cls`.
 * @param pattern - the upstream glob, with `/` or `\` separators.
 * @returns the matcher.
 */
function globPattern(pattern) {
  const normalized = pattern.replace(/\\/gu, '/').replace(/^\.\//u, '')
  let out = ''
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        out += '.*'
        index += 1
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') {
      out += '[^/]'
    } else {
      out += char.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    }
  }
  return new RegExp(`(?:^|/)${out}$`, 'u')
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
 * Run one hook program through `ctx.shell`, the host's supported seam.
 *
 * `runHook` spawns a child with piped stdio, which the Windows file sandbox
 * denies; `ctx.shell` is the documented path for a plugin that needs a
 * program's stdin and stdout, and it is what `guards.js` and `paint.js` use.
 * The return shape matches `runHook` so the caller does not care which ran it.
 * @param spec - one hook spec.
 * @param payload - the JSON object the hook reads from stdin.
 * @param options - `{ config, root, timeoutMs, cwd, shell, logger }`.
 * @returns `{ exitCode, signal, timedOut, stdout, stderr }`; never rejects.
 */
async function shellHook(spec, payload, options) {
  const shell = options.shell
  if (typeof shell?.resolve !== 'function' || typeof shell?.execute !== 'function') {
    return { exitCode: null, signal: null, timedOut: false, stdout: '', stderr: 'no shell service' }
  }
  // `hookArgv` is what turns the upstream spelling into something this host
  // can start: `python3 x.py` becomes `py -3 x.py` on Windows, the Bash shims
  // become their Python/Node modules. `runHook` applies it internally; this
  // path must apply it too, or the shell gets a program name the platform
  // cannot resolve and the hook fails exactly as it did before.
  const argv = hookArgv(spec.argv ?? [], process.platform)
  const command = commandLine(argv)
  if (command === '') return { exitCode: null, signal: null, timedOut: false, stdout: '', stderr: 'empty hook command' }
  try {
    const execution = await shell.execute(shell.resolve({
      command,
      workdir: options.cwd === '' ? undefined : options.cwd,
      timeoutMs: options.timeoutMs ?? LIFECYCLE_TIMEOUT_MS,
      stdin: JSON.stringify(payload ?? {}),
      env: hookEnv(options.config ?? {}, options.root ?? ''),
    }))
    const result = await execution.result()
    return {
      exitCode: result.exitCode ?? null,
      signal: result.signal ?? null,
      timedOut: result.timedOut === true,
      stdout: String(result.stdout?.text ?? ''),
      stderr: String(result.stderr?.text ?? ''),
    }
  } catch (error) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Run every spec registered for one event, in declaration order.
 *
 * Hooks are sequential because the upstream ones write shared state (telemetry
 * buffers, journey history); running them concurrently would race that state.
 * @param specs - specs for this event, already filtered by matcher.
 * @param payload - the event payload.
 * @param options - `{ config, root, timeoutMs, cwd, spawn, shell, logger }`.
 * @returns `{ texts }`: the text of the hooks that exited 0, in order.
 */
export async function runSpecs(specs, payload, options = {}) {
  const texts = []
  for (const spec of specs) {
    let result
    try {
      // The shell service is the only seam the sandbox admits, so it is tried
      // first; `spawn` remains for a host that injects one (tests, POSIX).
      result = options.shell !== undefined
        ? await shellHook(spec, payload, options)
        : await runHook({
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
      // A hook that could not start at all says so, loudly: the earlier
      // version returned "no spawn available" and the caller read it as a
      // quiet non-event, so the whole Hook surface stayed silent.
      const reason = stderr !== '' ? stderr.slice(0, 500) : 'no output'
      options.logger?.warn?.(`lifecycle: "${spec.command}" exited ${String(result.exitCode)}: ${reason}`)
      continue
    }
    const text = hookText(result.stdout)
    if (text !== '') texts.push(text)
  }
  return { texts }
}

/**
 * Quote argv into a command line for `ctx.shell.resolve`.
 * @param argv - the tokens to run.
 * @returns a command line the executor can spawn.
 */
export function commandLine(argv) {
  return argv.map(token => (/[\s"']/u.test(token) ? `"${token.replace(/"/gu, '\\"')}"` : token)).join(' ')
}

/**
 * What a hook said, as model context.
 *
 * A hook speaks the Claude Code protocol: one JSON object on stdout carrying
 * the text in `output` (the advisory field) or `systemMessage` (the user-facing
 * one). Delivering the raw line would hand the model a JSON blob instead of
 * the assessment inside it — for `post-tool-validate.py`, the 165-point SLDS
 * score it exists to report. Plain text is delivered as written, because a
 * hook that prints prose meant every character of it.
 * @param stdout - a hook's stdout.
 * @returns the text to deliver, or an empty string.
 */
export function hookText(stdout) {
  const raw = String(stdout ?? '').trim()
  if (raw === '') return ''
  if (!raw.startsWith('{')) return dshText(raw)
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return dshText(raw)
  }
  if (parsed === null || typeof parsed !== 'object') return dshText(raw)
  // `output` first: it is the advisory payload (`post-tool-validate.py`'s
  // score), and a hook that sets both meant the assessment for the model.
  for (const field of ['output', 'systemMessage', 'hookSpecificOutput']) {
    const value = field === 'hookSpecificOutput' ? parsed.hookSpecificOutput?.additionalContext : parsed[field]
    if (typeof value === 'string' && value.trim() !== '') return dshText(value.trim())
  }
  // `{"continue": true}` with nothing else is a hook saying "nothing to
  // report". Delivering it would spend a message on an empty answer.
  return ''
}
