/**
 * Claude Code hook adapter: payload, decision parsing, and process execution.
 *
 * The upstream plugin ships Python (`scripts/sf_context.py`, `scripts/sf-deploy-gate`)
 * and Node (`scripts/sf-mcp-proxy.bundled.js`) hook programs that speak the
 * Claude Code hook protocol: a JSON payload on stdin, and one JSON decision on
 * stdout when the hook wants to say something. This module speaks that protocol
 * from the DSH side so those programs run unmodified.
 *
 * @module ../lib/hooks
 */

import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'

/** Default budget for one hook; covers a cold Python start on Windows. */
export const HOOK_TIMEOUT_MS = 20_000

/** Bytes of hook output kept in memory; a hook that prints more is cut. */
export const MAX_HOOK_OUTPUT = 65_536

/**
 * DSH tool name -> the Claude Code spelling the upstream hooks match on.
 *
 * Upstream matches `Bash`, `Edit|Write|MultiEdit`, `Skill`, `Task` and
 * `mcp__.*`; DSH spells those `pwsh`/`bash`, `write`/`edit`, `skill`, `task`
 * and the same `mcp__*` names.
 */
const TOOL_NAMES = Object.freeze({
  bash: 'Bash',
  pwsh: 'Bash',
  powershell: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  multiedit: 'Edit',
  glob: 'Glob',
  grep: 'Grep',
  task: 'Task',
  agent: 'Task',
  skill: 'Skill',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  todowrite: 'TodoWrite',
  todo_write: 'TodoWrite',
})

/**
 * Translate a DSH tool name into the Claude Code spelling.
 * @param tool - a DSH tool name such as `pwsh`.
 * @returns the Claude spelling (`Bash`), or the input unchanged.
 */
export function claudeToolName(tool) {
  if (typeof tool !== 'string' || tool === '') return ''
  const key = tool.toLowerCase()
  return TOOL_NAMES[key] ?? tool
}

/**
 * The text of a DSH `tool/result` content array.
 *
 * `data.message.content` is `[{ type: 'text', text }, ...]`; a hook that
 * formats output wants the text, not the envelopes.
 * @param content - the content array, or a bare string.
 * @returns the joined text.
 */
export function toolResultText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => (typeof part === 'string' ? part : String(part?.text ?? '')))
    .filter(text => text !== '')
    .join('\n')
}

/**
 * Build Claude Code's `tool_response` object for a DSH tool result.
 *
 * Upstream hooks read this as a *dict*: `platform-soql-query` runs
 * `tool_response.get("success", True)` before anything else, so handing it the
 * raw content string raised `'str' object has no attribute 'get'` on every
 * single tool call and the SOQL validation never ran. `PostToolUseFailure`
 * passed only because its hooks got no response at all.
 *
 * `success` is the field the upstream gates on; `exitCode` and the two streams
 * are what a hook formats when it reports a shell failure.
 * @param options - `{ content, isError }` from the DSH event.
 * @returns the response object Claude Code would have sent.
 */
export function toolResponse(options = {}) {
  const output = toolResultText(options.content)
  const success = options.isError !== true
  const response = { success, exit_code: success ? 0 : 1, stdout: success ? output : '' }
  if (!success) response.stderr = output
  return response
}

/**
 * Rewrite Claude Code plugin-qualified slash commands for DSH.
 *
 * Upstream model-facing text says `/salesforce-development:status`; DSH
 * registers that command as `/status`. Only the qualified form is rewritten,
 * and a leading slash inside a URL or path is left alone.
 * @param text - the text to rewrite.
 * @returns the text with `/<plugin>:<command>` reduced to `/<command>`.
 */
export function dshText(text) {
  return String(text ?? '').replace(/(?<![A-Za-z0-9_/])\/([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)/gu, '/$2')
}

/**
 * Build the stdin payload for one Claude Code hook event.
 *
 * The field names are the upstream protocol's: a hook that reads
 * `tool_input.command` or `hook_event_name` cannot tell DSH from Claude Code.
 * @param fields - `{ event, cwd, sessionId, transcriptPath, prompt, ... }`.
 * @returns the payload object, ready to serialize.
 */
export function buildPayload(fields = {}) {
  const payload = {
    hook_event_name: fields.event ?? '',
    session_id: fields.sessionId ?? '',
    cwd: fields.cwd ?? '',
  }
  if (fields.transcriptPath !== undefined) payload.transcript_path = fields.transcriptPath
  if (fields.source !== undefined) payload.source = fields.source
  if (fields.prompt !== undefined) payload.prompt = fields.prompt
  if (fields.toolName !== undefined) payload.tool_name = fields.toolName
  if (fields.toolInput !== undefined) payload.tool_input = fields.toolInput
  if (fields.toolResponse !== undefined) payload.tool_response = fields.toolResponse
  if (fields.error !== undefined) payload.error = fields.error
  return { ...payload, ...(fields.extra ?? {}) }
}

/**
 * Read a hook's decision from its stdout.
 *
 * Three shapes are honoured, in the upstream's precedence order:
 * - `hookSpecificOutput.permissionDecision: 'deny'` with its reason;
 * - top-level `decision: 'block'` with `reason`;
 * - `systemMessage` / `output` / `hookSpecificOutput.additionalContext`,
 *   the channels a hook uses to speak to the user or the model.
 *
 * `additionalContext` is the advisory channel a `PreToolUse` hook uses to
 * nudge the model (`skills-first-advisory`, `scaffold-gate`); it never blocks.
 * `output` is the advisory channel a `PostToolUse` hook uses to hand the model
 * what it computed — `post-tool-validate.py` answers a Write with the 165-point
 * SLDS score in exactly that field. It is not a decision, so it never blocks;
 * it is returned as `message` so the caller can deliver it.
 * Unparsable stdout is not a decision: the hook said something the protocol
 * does not define, and inventing a meaning for it would be worse than ignoring
 * it.
 * @param stdout - the hook's stdout.
 * @returns `{ deny, reason, message, stop }`.
 */
export function parseDecision(stdout) {
  const text = String(stdout ?? '').trim()
  const decision = { deny: false, reason: '', message: '', stop: false }
  if (text === '' || !text.startsWith('{')) return decision
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return decision
  }
  if (parsed === null || typeof parsed !== 'object') return decision
  const specific = parsed.hookSpecificOutput
  if (specific !== null && typeof specific === 'object' && specific.permissionDecision === 'deny') {
    decision.deny = true
    decision.reason = String(specific.permissionDecisionReason ?? parsed.reason ?? '').trim()
  } else if (parsed.decision === 'block') {
    decision.deny = true
    decision.reason = String(parsed.reason ?? '').trim()
  }
  if (typeof parsed.systemMessage === 'string' && parsed.systemMessage.trim() !== '') {
    decision.message = parsed.systemMessage.trim()
  } else if (typeof parsed.output === 'string' && parsed.output.trim() !== '') {
    decision.message = parsed.output.trim()
  } else if (specific !== null && typeof specific === 'object'
      && typeof specific.additionalContext === 'string' && specific.additionalContext.trim() !== '') {
    decision.message = specific.additionalContext.trim()
  }
  if (parsed.continue === false) decision.stop = true
  return decision
}

/**
 * The interpreter argv for the platform's Python 3.
 *
 * Windows resolves `python3` to the Microsoft Store stub or to nothing at all,
 * so the launcher (`py -3`) is the reliable spelling there.
 * @param platform - `process.platform`.
 * @returns argv prefix, e.g. `['py', '-3']` or `['python3']`.
 */
export function pythonCommand(platform) {
  return platform === 'win32' ? ['py', '-3'] : ['python3']
}

/**
 * Interpreters the upstream puts in front of a script.
 *
 * An upstream command is either `"<root>"/scripts/sf-context detect` (program
 * first) or `python3 "<root>/x.py"` (interpreter first); both spellings appear
 * in the shipped plugins, so a reader that assumes either one misses half.
 */
export const INTERPRETERS = Object.freeze(new Set(['py', 'python', 'python3', 'node', 'bash', 'sh', 'pwsh', 'powershell']))

/**
 * The argv for one upstream hook command.
 *
 * Upstream writes `"${CLAUDE_PLUGIN_ROOT}"/scripts/sf-context detect`: a POSIX
 * shell expands the quotes, then execs the shim. The shim is `#!/bin/bash` and
 * merely resolves its own directory and `exec python3 sf_context.py "$@"`, so on
 * a host without Bash the port runs the Python module directly — same script,
 * same arguments. Anything else (`.js`, `.exe`, `.cmd`) runs as written.
 *
 * `bin/lsp-precheck` is the same situation with a Node payload: a Bash shim
 * that gates on the command it sees, then pipes the payload to
 * `lsp-precheck.bundled.js`. Its self-gate is redundant here — {@link
 * conditionHolds} already filters on the upstream `if:`, and the guard sets a
 * `cwd` before running the hook — so the Node entry point runs directly. Without
 * this the shim needs a Bash the Windows host does not have, and the Apex
 * pre-deploy diagnostics silently never ran. The shim fails open, so nothing was
 * blocked: the check just did not happen.
 * @param argv - the expanded command line, split into tokens.
 * @param platform - `process.platform`.
 * @returns argv for `spawn`.
 */
export function hookArgv(argv, platform) {
  const tokens = argv ?? []
  const [script, ...rest] = tokens
  if (script === undefined) return []
  if (/[\\/]sf-context$/u.test(script)) {
    const moduleFile = script.replace(/sf-context$/u, 'sf_context.py')
    return [...pythonCommand(platform), moduleFile, ...rest]
  }
  if (/[\\/]lsp-precheck$/u.test(script)) {
    const moduleFile = script.replace(/lsp-precheck$/u, 'lsp-precheck.bundled.js')
    return ['node', moduleFile, ...rest]
  }
  // `sf-deploy-gate` is not a thin shim: 700 lines of Bash hold the gate's
  // control flow, and the failure without Bash is silent — empty stdout reads
  // as "no decision", so a production deploy is allowed. The bundle ships the
  // same gate in Node (`lib/deploy-gate-cli.js`, beside the other shared
  // modules), which calls the very `sf_shim.py` helpers the Bash version calls.
  if (/[\\/]plugin[\\/]scripts[\\/]sf-deploy-gate$/u.test(script)) {
    // `script` is `<pkg>/plugin/scripts/sf-deploy-gate`; the bundle keeps
    // `deploy-gate-cli.js` at the package root's `lib/`. Climbing three levels
    // reaches that root, and `join` keeps the separator platform-native —
    // a hard-coded `/lib/` left a mixed-separator path that `existsSync`
    // accepts on Windows and rejects everywhere else.
    const driver = join(dirname(dirname(dirname(script))), 'lib', 'deploy-gate-cli.js')
    return ['node', driver, ...rest]
  }
  // Upstream spells its Python hooks `python3 "<root>/x.py"`. On Windows that
  // is the Microsoft Store stub, and spawning the `.py` directly fails outright
  // — no file association exists, so `CreateProcess` rejects it. The platform
  // launcher is the spelling that works, and it costs nothing when the upstream
  // already wrote `python3`: the replacement drops it first.
  if (/\.py$/iu.test(script)) {
    return [...pythonCommand(platform), script, ...rest]
  }
  if (INTERPRETERS.has(script) && /\.py$/iu.test(String(rest[0] ?? ''))) {
    return [...pythonCommand(platform), ...rest]
  }
  return [script, ...rest]
}

/**
 * Run one hook program and collect its output.
 *
 * stdin is the payload and is closed immediately, so a hook that never reads it
 * (a telemetry counter) still exits. A hook that overruns its budget is killed:
 * the session must not wait on a broken script.
 * @param options - `{ argv, env, payload, timeoutMs, cwd, spawn, logger }`.
 * @returns `{ exitCode, signal, timedOut, stdout, stderr }`; never rejects.
 */
export function runHook(options) {
  const platform = options.platform ?? process.platform
  const spawnProcess = options.spawn
  if (spawnProcess === undefined) {
    // The plugin's own host denies `stdio: 'pipe'` spawns under the Windows
    // file sandbox, so the in-plugin path (`ctx.shell`) is preferred; this
    // module stays usable without it for tests and POSIX hosts.
    return Promise.resolve({ exitCode: null, signal: null, timedOut: false, stdout: '', stderr: 'no spawn available' })
  }
  const argv = hookArgv(options.argv ?? [], platform)
  if (argv.length === 0) {
    return Promise.resolve({ exitCode: null, signal: null, timedOut: false, stdout: '', stderr: 'empty hook command' })
  }
  const timeoutMs = options.timeoutMs ?? HOOK_TIMEOUT_MS
  const stdinText = typeof options.payload === 'string' ? options.payload : JSON.stringify(options.payload ?? {})
  return new Promise(resolveHook => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let child
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child?.kill?.()
      } catch {
        // Already gone; `close` reports it.
      }
    }, timeoutMs)
    timer.unref?.()
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveHook(result)
    }
    try {
      child = spawnProcess(argv[0], argv.slice(1), {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      clearTimeout(timer)
      resolveHook({ exitCode: null, signal: null, timedOut: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) })
      return
    }
    child.stdout?.on?.('data', chunk => {
      if (stdout.length >= MAX_HOOK_OUTPUT) return
      stdout += String(chunk)
    })
    child.stderr?.on?.('data', chunk => {
      if (stderr.length >= MAX_HOOK_OUTPUT) return
      stderr += String(chunk)
    })
    child.on?.('error', error => {
      finish({ exitCode: null, signal: null, timedOut, stdout, stderr: stderr === '' ? String(error?.message ?? error) : stderr })
    })
    child.on?.('close', (exitCode, signal) => {
      finish({ exitCode: exitCode ?? null, signal: signal ?? null, timedOut, stdout, stderr })
    })
    try {
      child.stdin?.on?.('error', () => {})
      child.stdin?.end?.(stdinText)
    } catch {
      // The program exited before reading stdin; `close` already settled.
    }
  })
}
