/**
 * Run one CLI verb (`sf-context <mode>`) in-process and keep its paragraphs.
 *
 * The upstream Claude plugin renders its visible surfaces — the session banner,
 * `status`, `discover overview`, `journey hints` — by painting them directly on
 * the host channel, and its command bodies then say "it is already shown, do
 * NOT run the command". DSH has no such painting side-channel, so the port runs
 * the same script in the plugin's process and hands the text to the command
 * handler: the facts stay the script's, never the model's memory.
 *
 * Uses `ctx.shell`, the documented seam for in-process plugins: the Windows
 * file sandbox denies `stdio: 'pipe'` spawns, while the shell executor is the
 * supported path for a plugin that needs a command's stdout.
 *
 * @module ./paint
 */

import { expandCommand, hookEnv, splitCommand } from '../lib/lifecycle.js'
import { pythonCommand } from '../lib/hooks.js'

/** Surfaces the plugin's own commands expect to have been painted. */
export const PAINTED_VERBS = Object.freeze({
  welcome: ['detect'],
  status: ['detect'],
  discover: ['discover', 'overview'],
})

/** Budget for one painted surface. */
export const PAINT_TIMEOUT_MS = 30_000

/**
 * Run `sf-context <verb>` and return what it printed.
 *
 * Upstream ships shell shims (`scripts/sf-context` is a bash wrapper around
 * `scripts/sf_context.py`) whose `#!/bin/bash` needs a POSIX shell, which a
 * Windows host does not have. The Python module is the program the shim runs
 * once it has resolved its own directory, so the port invokes the module
 * directly with the platform's launcher and keeps the shim out of the path —
 * same script, same arguments, same output, no Bash.
 *
 * @param ctx - the plugin context, for `ctx.shell` and the logger.
 * @param options - `{ source, verb: string[], config, cwd }`.
 * @returns `{ stdout, exitCode, timedOut }`; stdout is empty on any failure.
 */
export async function runPainted(ctx, options) {
  const source = options.source
  const moduleFile = join(source, 'scripts', 'sf_context.py')
  const verb = options.verb ?? []
  if (!existsSync(moduleFile)) {
    ctx.logger?.warn?.(`paint: ${moduleFile} is missing; "${verb.join(' ')}" not painted`)
    return { stdout: '', exitCode: null, timedOut: false }
  }
  const interpreter = pythonCommand(process.platform)
  const command = [...interpreter, moduleFile, ...verb].map(quote).join(' ')
  try {
    const spec = ctx.shell.resolve({
      command,
      workdir: options.cwd ?? source,
      timeoutMs: PAINT_TIMEOUT_MS,
      env: hookEnv(options.config ?? {}, source),
    })
    const execution = await ctx.shell.execute(spec)
    const result = await execution.result()
    if (result.timedOut) {
      ctx.logger?.warn?.(`paint: "${verb.join(' ')}" timed out after ${PAINT_TIMEOUT_MS}ms`)
      return { stdout: '', exitCode: result.exitCode, timedOut: true }
    }
    if (result.exitCode !== 0) {
      ctx.logger?.warn?.(`paint: "${verb.join(' ')}" exited ${String(result.exitCode)}: ${String(result.stderr?.text ?? '').slice(0, 500)}`)
      return { stdout: '', exitCode: result.exitCode, timedOut: false }
    }
    return { stdout: String(result.stdout?.text ?? ''), exitCode: result.exitCode, timedOut: false }
  } catch (error) {
    ctx.logger?.warn?.(`paint: "${verb.join(' ')}" could not run: ${error instanceof Error ? error.message : String(error)}`)
    return { stdout: '', exitCode: null, timedOut: false }
  }
}

/** Quote one argv token for a POSIX-or-PowerShell command line. */
function quote(token) {
  return /[\s"']/u.test(token) ? `"${token.replace(/"/gu, '\\"')}"` : token
}
