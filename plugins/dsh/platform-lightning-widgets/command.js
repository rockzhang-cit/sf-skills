/**
 * One upstream slash command, mounted as a preset row.
 *
 * A preset is an isolated subtree: the command registry a preset agent reads is
 * that subtree's, not the host's. So every command needs a row inside the
 * preset, and a row needs a module that registers exactly one command. This is
 * that module, parameterised by the row's `config`.
 *
 * It is a copy of `commandDefinition`'s handler from `./commands.js` rather
 * than an import: a preset row is loaded by URL, and DSH does not reload a
 * module by name after a reload of this bundle, so each copy keeps its own
 * `lastBody` and can be reloaded on its own.
 *
 * @module ./command
 */

/** Plugin name reported in diagnostics. */
const OWNER = 'dsh-sf-salesforce-development'

/** The command registry this row contributes to. */
export const inject = ['commands']

/**
 * Submit one prompt as an ordinary turn on the invoking agent.
 * @param agent - the agent the command arrived on.
 * @param text - the rendered command body.
 */
function submit(agent, text) {
  // The delivery methods live on the agent itself, not on an `agent.inbox`:
  // `dsh-agent-loop`'s ReactDriver exposes `followup` (queue a new turn),
  // `steer` (next step) and `inject` (next step, no wake). Reaching through
  // `agent.inbox` found nothing, so every command threw. `followup` is the
  // right one here: a slash command asks for a completed turn, and it wakes
  // the driver, which `inject` deliberately does not.
  const message = Object.freeze({
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
  if (typeof agent?.followup === 'function') agent.followup(message)
  else if (typeof agent?.steer === 'function') agent.steer(message)
  else if (typeof agent?.inject === 'function') agent.inject(message)
  else throw new Error(`${OWNER}: the invoking agent cannot receive a queued turn`)
}

/**
 * Row config.
 * @param value - `{ name, description, hint?, body }` written by the bundle.
 * @returns the validated config.
 */
export function Config(value) {
  const raw = value ?? {}
  for (const key of ['name', 'description', 'body']) {
    if (typeof raw[key] !== 'string' || raw[key] === '') {
      throw new TypeError(`${OWNER}: command row config needs a non-empty "${key}"`)
    }
  }
  return {
    name: raw.name,
    description: raw.description,
    hint: typeof raw.hint === 'string' ? raw.hint : '',
    body: raw.body,
  }
}

Object.defineProperty(Config, '~standard', {
  enumerable: true,
  value: Object.freeze({
    version: 1,
    vendor: OWNER,
    validate: value => {
      try {
        return { value: Config(value) }
      } catch (error) {
        return { issues: [{ message: error.message, path: [] }] }
      }
    },
  }),
})

/**
 * Register the command in the enclosing preset's registry.
 *
 * The registry is reached through `ctx.inject`, so the row waits for the
 * preset's command service instead of assuming activation order.
 * @param ctx - the row's context (the preset subtree).
 * @param config - row config from {@link Config}.
 */
export function apply(ctx, config) {
  ctx.inject(['commands'], child => {
    child.effect(() => child.commands.register({
      name: config.name,
      description: config.description,
      ...config.hint === '' ? {} : { input: { hint: config.hint } },
      handler: invocation => {
        const text = invocation.rawInput.trim()
        submit(invocation.agent, config.body.split('$ARGUMENTS').join(text))
        return { kind: 'success' }
      },
    }))
  })
}
