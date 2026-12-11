/**
 * The upstream command surfaces, run in-process.
 *
 * Claude Code paints `/welcome`, `/status`, `/org`, `/project` and the
 * read-only `/discover` modes through its `UserPromptExpansion` channel: the
 * command body then says "it is already shown". DSH has no painting channel,
 * so this module runs the same upstream script with the same payload and hands
 * the printed surface to the command handler, which prepends it to the body.
 * The facts stay the script's; the model only adds its read.
 *
 * The payload is the one `cmd_command_paint` expects: a slash-command
 * expansion carrying `command_name` and `command_args`. Running the script is
 * the only seam that reaches the whole painter table (status/welcome/org/
 * project plus discovery's overview/hints branches) without reimplementing it.
 *
 * @module ./paint
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { pythonCommand } from './lib/hooks.js'
import { hookEnv, hookText } from './lib/lifecycle.js'

/** The upstream plugin name the painters qualify commands with. */
export const PAINT_PLUGIN = 'salesforce-development'

/** Commands whose body expects a painted surface. */
export const PAINT_COMMANDS = new Set(['welcome', 'status', 'org', 'project', 'discover'])

/** The read-only discovery arguments that paint; everything else is body-driven. */
const DISCOVERY_PAINT_ARGS = new Set(['', 'next', 'whats next', "what's next", 'where', 'journey', 'overview'])

/** Budget for one painted surface. */
export const PAINT_TIMEOUT_MS = 30_000

/**
 * The compact instruction delivered after a painted surface.
 *
 * The upstream body that follows a painted command is written for a host that
 * displays the surface separately; pasting it into the user's message exposes
 * internal "already shown / do not redraw" prose. The surface is authoritative,
 * so this short instruction is all the model needs.
 */
export const PAINTED_INSTRUCTION = 'The Salesforce surface above is the authoritative result. Give a brief read of what it means for the current work and the single most useful next step. Do not reproduce, reformat, or restate it; do not mention facts or lists it does not contain; treat facts it omits as unknown.'

/** ANSI SGR sequences; the model does not need the host's colors. */
const ANSI = /\u001b\[[0-9;]*m/gu

/**
 * The label line that replaces `welcome`'s block-art banner.
 *
 * DSH renders a message body in its proportional UI font, so the upstream's
 * six-line FIGlet lockup (and the dotted raster) loses its columns. A fenced
 * block does not help: DSH does not parse user-message Markdown. The banner is
 * therefore dropped and its identity becomes one readable line.
 */
export const WELCOME_LABEL = 'Salesforce Development'

/**
 * Replace the upstream block-art banner with a plain label.
 *
 * Only `welcome` paints art. The art is every contiguous run of block and
 * box-drawing lines at the top of the surface, plus the letter-spaced wordmark
 * line beneath it; everything after (plugin counts, org, project, nudge) is
 * already plain text and is kept as-is.
 * @param command - the painted command.
 * @param surface - the ANSI-stripped surface.
 * @returns the surface with the banner replaced by {@link WELCOME_LABEL}.
 */
export function withoutBanner(command, surface) {
  const text = String(surface ?? '')
  if (command !== 'welcome') return text
  const lines = text.split('\n')
  const isArt = line => /^[\s█╗╔╚╝═║]+$/u.test(line) && /[█╗╔╚╝═]/u.test(line)
  const isWordmark = line => /^\s*h\s*e\s*a\s*d\s+l\s*e\s*s\s*s\s*·/u.test(line)
  let cut = 0
  while (cut < lines.length && (lines[cut].trim() === '' || isArt(lines[cut]) || isWordmark(lines[cut]))) cut += 1
  if (cut === 0) return text
  return [WELCOME_LABEL, ...lines.slice(cut)].join('\n').replace(/^\n+/u, '')
}

/**
 * Whether one command invocation expects a painted surface.
 *
 * `/discover` paints only its render-only modes; `--json`, `journey inspect`,
 * `journey reset`, `plugins` and `features` are body-driven by design.
 * @param command - the command name.
 * @param args - the text after the command name.
 * @returns true when the upstream painter is expected to produce a surface.
 */
export function paintExpected(command, args) {
  if (!PAINT_COMMANDS.has(command)) return false
  if (command !== 'discover') return true
  const normalized = String(args ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')
  return DISCOVERY_PAINT_ARGS.has(normalized)
}

/**
 * Run the upstream command painter and return its visible text.
 *
 * The script reads a `UserPromptExpansion` payload from stdin and writes a
 * hook decision to stdout; `systemMessage` carries the surface. Failures are
 * silent here (the caller decides whether to add a fallback note) because a
 * broken paint must not break the command.
 * @param ctx - the plugin context, for `ctx.shell`.
 * @param options - `{ source, config, command, args, cwd, sessionId }`.
 * @returns the surface with its banner replaced by a label, or '' when silent.
 */
export async function runCommandPaint(ctx, options) {
  const source = options.source
  const moduleFile = join(source, 'scripts', 'sf_context.py')
  const shell = ctx.shell
  if (!existsSync(moduleFile) || typeof shell?.resolve !== 'function' || typeof shell?.execute !== 'function') return ''
  const payload = {
    hook_event_name: 'UserPromptExpansion',
    expansion_type: 'slash_command',
    command_name: `${PAINT_PLUGIN}:${options.command}`,
    command_args: String(options.args ?? ''),
    session_id: String(options.sessionId ?? ''),
    cwd: String(options.cwd ?? ''),
  }
  const command = [...pythonCommand(process.platform), moduleFile, 'prompt-dispatch'].map(quote).join(' ')
  try {
    const spec = shell.resolve({
      command,
      workdir: options.cwd || source,
      timeoutMs: PAINT_TIMEOUT_MS,
      stdin: JSON.stringify(payload),
      // NO_COLOR keeps the surface readable as model context; the upstream
      // renderer honors it. `SF_AGENT_CLIENT=claude` pins the host identity:
      // the "codex" branch substitutes the dotted raster in `_plain_lockup()`,
      // whose top and bottom rows are ragged, while the Claude branch keeps the
      // 81-column FIGlet art that lines up.
      env: { ...hookEnv(options.config ?? {}, source), NO_COLOR: '1', SF_AGENT_CLIENT: 'claude' },
    })
    const execution = await shell.execute(spec)
    const result = await execution.result()
    if (result.timedOut || result.exitCode !== 0) {
      ctx.logger?.warn?.(`paint: "${options.command}" exited ${String(result.exitCode)}`)
      return ''
    }
    return withoutBanner(options.command, hookText(String(result.stdout?.text ?? '')).replace(ANSI, '').trim())
  } catch (error) {
    ctx.logger?.warn?.(`paint: "${options.command}" could not run: ${error instanceof Error ? error.message : String(error)}`)
    return ''
  }
}

/** Quote one argv token for a command line. */
function quote(token) {
  return /[\s"']/u.test(token) ? `"${token.replace(/"/gu, '\\"')}"` : token
}
