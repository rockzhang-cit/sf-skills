/**
 * `PreToolUse` hooks as a DSH `tools/pre-execute` policy.
 *
 * The upstream hooks are the plugin's safety gates: `sf-deploy-gate prod-check`
 * refuses a production deploy the user has not confirmed, `sf-deploy-gate
 * destructive` refuses a delete, `skills-first-advisory` nudges the model toward
 * the owning skill, `lsp-precheck` checks an org connection before an `sf`
 * call. They speak the Claude Code hook protocol — a JSON payload on stdin and a
 * `permissionDecision: 'deny'` on stdout.
 *
 * DSH attaches this kind of decision through `tools/pre-execute`, a waterfall
 * that runs inside the tool pipeline and *is* awaited before dispatch, which is
 * exactly the protocol these hooks were written for. `ctx.tools.guard` is not:
 * `checkGuards` calls a guard synchronously and the pipeline can only await the
 * `pre-execute` waterfall, so a guard would have to answer before the hook had
 * run. The waterfall returns a real `PreToolDecision`, so the port uses it.
 *
 * The hooks run on `ctx.shell`, the documented in-process seam for a plugin
 * that needs a program's stdin and stdout. An allow decision short-circuits the
 * remaining specs for that call, which keeps a common `sf` call at one or two
 * short processes; an advisory hook's printed text becomes model context, the
 * way Claude Code shows it to the model.
 *
 * @module ./guards
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

import { INTERPRETERS, buildPayload, claudeToolName, dshText, hookArgv, parseDecision, pythonCommand } from './lib/hooks.js'
import { conditionHolds, hookEnv, lifecycleSpecs, matcherAdmits } from './lib/lifecycle.js'

/** A guard hook gets a shorter budget than a lifecycle hook: it is on the hot path. */
export const GUARD_TIMEOUT_MS = 15_000

/**
 * The hook's argv as the guard should run it.
 *
 * `hookArgv` rewrites the `sf-context` Bash shim to its Python module; any other
 * `*.sh` spec is run through the platform's Python launcher when the module it
 * wraps is present, because a Windows host has no Bash to run the shim.
 * @param spec - one `PreToolUse` spec.
 * @returns argv for the shell service.
 */
export function guardArgv(spec) {
  const argv = hookArgv(spec.argv, process.platform)
  if (argv.length === 0) return argv
  if (argv[0] === 'py' || argv[0] === 'python3') return argv
  if (/\.(sh|bash)$/u.test(argv[0]) && typeof spec.shellModule === 'string' && existsSync(spec.shellModule)) {
    return [...pythonCommand(process.platform), spec.shellModule, ...argv.slice(1)]
  }
  return argv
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
 * Build the guard specs: `PreToolUse` hooks whose program exists.
 *
 * A spec whose program is missing is skipped loudly rather than silently: the
 * user chose this bundle for these gates.
 * @param hooks - the upstream `hooks` object.
 * @param source - absolute upstream plugin directory.
 * @param warn - logger sink.
 * @returns `[{ ...spec, shellModule }]`.
 */
export function guardSpecs(hooks, source, warn = () => {}) {
  const usable = []
  for (const spec of lifecycleSpecs(hooks, source)) {
    if (spec.event !== 'PreToolUse') continue
    // The program is the first argument AFTER the interpreter, or the whole
    // argv when the hook is `"<root>"/scripts/sf-context detect`; the upstream
    // writes both, and `sf-context` names no extension, so it is easy to miss.
    // `splitCommand` has already removed the shell quoting, so the path is
    // ready for an existence check; stripping quotes again would corrupt a
    // Windows path that legitimately ends in neither.
    const programIndex = INTERPRETERS.has(spec.argv[0]) ? 1 : 0
    const script = spec.argv[programIndex]
    if (script === undefined) continue
    const stripped = String(script).replace(/^["']+|["']+$/gu, '')
    const moduleFile = stripped.replace(/sf-context$/u, 'sf_context.py')
    const hasModule = moduleFile !== stripped && existsSync(moduleFile)
    const present = Boolean(moduleFile) && (hasModule || existsSync(moduleFile))
    if (!present) {
      warn(`guard skipped: "${spec.command}" has no runnable program`)
      continue
    }
    // A Bash shim with no Python or Node module behind it cannot run on a host
    // without Bash, and the failure is silent: the spawn returns empty stdout,
    // `parseDecision` reads that as "no decision", and the guarded action is
    // allowed. `bin/sf-deploy-gate` blocks production deploys and metadata
    // deletes, so losing it must be said out loud rather than inferred from a
    // log line nobody reads.
    if (/\.(?:sh|bash)?$/u.test(stripped) && !hasModule && !moduleFile.endsWith('.js') && shimNeedsBash(stripped)) {
      warn(`guard "${gateName(stripped)}" is a Bash script with no Python module behind it; it cannot run on this host and the gate is NOT active`)
    }
    usable.push({ ...spec, shellModule: hasModule ? moduleFile : undefined })
  }
  return usable
}

/** The last path segment, for a message a user can match against the docs. */
function gateName(script) {
  return String(script).replace(/\\/gu, '/').split('/').at(-1) ?? String(script)
}

/**
 * Whether a guard script is a Bash shim this host cannot execute.
 *
 * A `.py`/`.js`/`.mjs` program is run by its interpreter and needs no Bash. Any
 * other extensionless script is treated as the shim it is upstream: the plugin
 * ships `#!/bin/bash` programs and no Windows equivalent.
 * @param script - the guard's program path.
 * @returns true when the program is a Bash script.
 */
function shimNeedsBash(script) {
  if (/\.(?:py|js|mjs|cjs|exe|cmd|bat)$/u.test(script)) return false
  try {
    const firstLine = readFileSync(script, 'utf8').split('\n', 1)[0]
    return firstLine.startsWith('#!') && /bash/u.test(firstLine)
  } catch {
    return false
  }
}

/**
 * The shell command inside a DSH tool call.
 *
 * DSH spells its shell tool `pwsh`; `claudeToolName` reports that as `Bash`,
 * which is what the upstream matchers and `if:` conditions are written against.
 * @param toolName - the Claude-spelled tool name.
 * @param input - the tool arguments.
 * @returns the command text, or an empty string.
 */
function shellCommand(toolName, input) {
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return ''
  const value = input?.command ?? input?.script ?? input?.cmd
  return typeof value === 'string' ? value : ''
}

/**
 * Run one guard hook and return its decision.
 * @param ctx - plugin context, for `ctx.shell`.
 * @param spec - one `PreToolUse` spec.
 * @param payload - the hook payload.
 * @param options - `{ config, root, warn, logger }`.
 * @returns `{ decision, stdout }`; decision is undefined when the hook could not answer.
 */
async function decide(ctx, spec, payload, options) {
  const shell = ctx.shell
  if (typeof shell?.resolve !== 'function' || typeof shell?.execute !== 'function') return { decision: undefined, stdout: '' }
  const command = commandLine(guardArgv(spec))
  if (command === '') return { decision: undefined, stdout: '' }
  try {
    const execution = await shell.execute(shell.resolve({
      command,
      workdir: payload.cwd === '' ? undefined : payload.cwd,
      timeoutMs: GUARD_TIMEOUT_MS,
      stdin: JSON.stringify(payload),
      env: hookEnv(options.config ?? {}, options.root ?? ''),
    }))
    const result = await execution.result()
    if (result.timedOut) {
      options.warn?.(`guard: "${spec.command}" timed out after ${GUARD_TIMEOUT_MS}ms; the call was allowed`)
      return { decision: undefined, stdout: '' }
    }
    if (result.exitCode !== 0) return { decision: undefined, stdout: '' }
    const stdout = String(result.stdout?.text ?? '')
    return { decision: parseDecision(stdout), stdout }
  } catch (error) {
    options.warn?.(`guard: "${spec.command}" failed: ${error instanceof Error ? error.message : String(error)}`)
    return { decision: undefined, stdout: '' }
  }
}

/**
 * Mount the upstream `PreToolUse` hooks on DSH's pre-execute policy.
 *
 * A hook that cannot run (timeout, crash, missing shell service) allows the
 * call and logs: blocking every `sf` command because a Python script is
 * unreadable would be a worse outcome than the hooks' own fail-open behaviour
 * upstream. Nothing here throws into the pipeline.
 * @param ctx - the plugin context.
 * @param options - `{ source, config, hooks, warn, logger, owner }`.
 * @returns `{ applied, skipped }` hook counts.
 */
export function applyPreToolUseGuards(ctx, options) {
  const { source, config, hooks, warn, logger } = options
  const specs = guardSpecs(hooks, source, warn)
  if (specs.length === 0) return { applied: 0, skipped: 0 }
  // `ctx.effect` is what scopes a listener to this plugin row; without it the
  // listener would outlive the row that registered it.
  const canListen = typeof ctx.effect === 'function' && typeof ctx.on === 'function'
  if (!canListen) {
    warn(`tools/pre-execute is unavailable; ${specs.length} PreToolUse hooks not enforced`)
    return { applied: 0, skipped: specs.length }
  }
  if (typeof ctx.shell?.execute !== 'function') {
    warn(`ctx.shell is unavailable; ${specs.length} PreToolUse hooks not enforced`)
    return { applied: 0, skipped: specs.length }
  }

  const policy = async execution => {
    const nativeName = String(execution?.name ?? '').toLowerCase()
    const toolName = claudeToolName(nativeName)
    const input = isObject(execution?.arguments) ? execution.arguments : {}
    const command = shellCommand(toolName, input)
    const filePath = typeof input.file_path === 'string' ? input.file_path
      : typeof input.filePath === 'string' ? input.filePath : ''
    // The upstream plugin-install flow executes `claude plugin install` (or
    // `codex plugin add`). DSH must not let the model install into another
    // host's plugin store; block it before any upstream hook runs.
    if (toolName === 'Bash' && isUpstreamInstall(command)) {
      return {
        kind: 'deny',
        reason: 'DSH manages plugins with plugin_manager. The upstream plugin-install flow targets Claude Code/Codex and is disabled in this session.',
      }
    }
    const matched = specs.filter(spec => matcherAdmits(spec.matcher, toolName, nativeName)
      && conditionHolds(spec.condition, toolName, command, filePath))
    // The same program is often declared for several conditions (verify-org for
    // deploy and delete, skills-first-advisory for many commands, the
    // PowerShell twin of the Bash advisory). It reads the actual call from
    // stdin, so one run covers them all.
    const applicable = []
    const seen = new Set()
    for (const spec of matched) {
      if (seen.has(spec.command)) continue
      seen.add(spec.command)
      applicable.push(spec)
    }
    if (applicable.length === 0) return { kind: 'allow' }

    const payload = buildPayload({
      event: 'PreToolUse',
      sessionId: String(execution?.agent?.session?.id ?? ''),
      cwd: agentCwd(execution?.agent),
      toolName,
      toolInput: input,
    })
    const advisories = []
    for (const spec of applicable) {
      const { decision } = await decide(ctx, spec, payload, { config, root: source, warn, logger })
      if (decision === undefined) continue
      if (decision.deny === true) {
        return { kind: 'deny', reason: dshText(decision.reason === '' ? `${spec.command} denied this call` : decision.reason) }
      }
      // Claude Code shows a hook's `systemMessage` to the user; DSH's
      // pre-execute decision has no channel for it, and an allow carries no
      // text, so the message is logged rather than dropped silently.
      if (decision.message !== '') advisories.push(decision.message)
    }
    if (advisories.length > 0) {
      const text = dshText(advisories.join('\n'))
      logger?.info?.(text)
      deliverAdvisory(execution?.agent, text)
    }
    return { kind: 'allow' }
  }

  const register = () => ctx.on('tools/pre-execute', policy)
  if (typeof ctx.effect === 'function') ctx.effect(register)
  else register()
  logger?.info?.(`${String(options.owner ?? 'guards')}: ${specs.length} PreToolUse hook(s) mounted on tools/pre-execute`)
  return { applied: specs.length, skipped: 0 }
}

/** A plain object check for tool arguments. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether this shell command is the upstream host-install flow.
 *
 * The body may be rendered as `sf-context plugin-install …` or as
 * `py -3 "…/sf_context.py" plugin-install …`; both must be blocked.
 * @param command - the shell command.
 * @returns true when it invokes the upstream installer.
 */
function isUpstreamInstall(command) {
  return /\bplugin-install\b/u.test(command) && /\b(?:sf-context|sf_context\.py)\b/u.test(command)
}

/**
 * Deliver a hook advisory as model context.
 *
 * Claude Code adds `additionalContext` to the turn; DSH's `tools/pre-execute`
 * decision has no text channel, so the advisory is injected into the agent's
 * inbox. `injected` (not `user`) keeps the lifecycle prompt hooks from running
 * on this message again.
 * @param agent - the agent making the tool call.
 * @param text - the advisory.
 */
function deliverAdvisory(agent, text) {
  if (text === '') return
  const message = Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'injected' }),
  })
  try {
    if (typeof agent?.inject === 'function') agent.inject(message)
    else if (typeof agent?.followup === 'function') agent.followup(message)
  } catch {
    // The advisory is already in the log; a refused delivery must not block.
  }
}

/** The session working directory of the agent making the call. */
function agentCwd(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' ? cwd : ''
}
