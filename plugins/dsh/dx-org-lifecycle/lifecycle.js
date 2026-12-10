/**
 * Mount the upstream lifecycle hooks on DSH events.
 *
 * The mapping itself lives in `lib/lifecycle.js`; this module is the wiring: it
 * decides when each upstream event fires in DSH, builds the payload the hook
 * expects, and delivers any context the hook printed.
 *
 * Every listener is registered through `ctx.on`, so unloading the plugin row
 * removes it. Nothing here throws into the host: a hook that fails is a warning.
 *
 * @module ./lifecycle
 */

import { claudeToolName, toolResponse } from './lib/hooks.js'
import { lifecycleSpecs, lifecyclePayload, matcherAdmits, conditionHolds, runSpecs } from './lib/lifecycle.js'

/** Events that observe tools; they carry a tool name and payload fields. */
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'])

/**
 * Hooks for one upstream event, pre-filtered to those that can ever fire.
 * @param specs - every spec for this plugin.
 * @param event - the upstream event name.
 * @param extraEvents - additional upstream names that share the registration.
 * @returns specs in declaration order.
 */
function specsFor(specs, event, extraEvents = []) {
  const names = new Set([event, ...extraEvents])
  return specs.filter(spec => names.has(spec.event))
}

/**
 * Collapse the two prompt events' identical hooks into one run.
 *
 * DSH has no separate expansion event, so `prompt-dispatch` is declared on both
 * UserPromptSubmit and UserPromptExpansion. Running both executes the same
 * program twice for every prompt.
 * @param specs - specs selected from both prompt events.
 * @returns one spec per distinct matcher/condition/command.
 */
function dedupeSpecs(specs) {
  const seen = new Set()
  return specs.filter(spec => {
    const key = `${spec.matcher}\u0000${spec.condition}\u0000${spec.command}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Build the `SessionStart`-shaped payload fields for one DSH source.
 * @param source - DSH's `SessionStartSource`.
 * @returns `{ source }` translated onto the Claude values the hooks branch on.
 */
function sessionStartSource(source) {
  if (source === 'resume') return 'resume'
  if (source === 'compact') return 'compact'
  return 'startup'
}

/**
 * Sessions whose delivery is in flight.
 *
 * `agent/inbox/inserted` is emitted for every splice — including the splice
 * `inject` performs — so a hook that runs on that event and delivers a message
 * re-enters itself. The message source keeps the two apart as well, but the
 * event is published asynchronously and a burst could still interleave; this
 * set is the belt to that braces. It is process-wide because one plugin row
 * serves every session.
 */
const DELIVERING = new Set()

/**
 * Deliver a context text to an agent without starting a turn for it.
 * @param agent - the agent the hook fired for.
 * @param text - what the hook printed.
 * @param logger - optional logger.
 */
function deliverContext(agent, text, logger) {
  if (text === '') return
  const message = Object.freeze({
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    // NOT `kind: 'user'`: `agent/inbox/inserted` fires for every splice, so a
    // `user` source re-runs the UserPromptSubmit hooks on their own output.
    source: Object.freeze({ kind: 'injected' }),
  })
  try {
    // `inject` is on the agent, not on an `agent.inbox`. It still splices the
    // inbox, so the listener below also checks the guard set while this runs.
    const key = String(agent?.session?.id ?? '')
    DELIVERING.add(key)
    try {
      if (typeof agent?.inject === 'function') agent.inject(message)
      else if (typeof agent?.followup === 'function') agent.followup(message)
    } finally {
      // The emit is synchronous inside `inject`, so the guard only has to span
      // that call.
      DELIVERING.delete(key)
    }
  } catch (error) {
    logger?.warn?.(`lifecycle: could not deliver hook context: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * The session working directory an agent's hooks run in.
 * @param agent - a DSH agent.
 * @returns its cwd, or an empty string when the session has none yet.
 */
function agentCwd(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' ? cwd : ''
}

/**
 * Register every lifecycle hook the upstream declares.
 * @param ctx - the plugin context.
 * @param options - `{ source, config, hooks, warn, logger }`.
 * @returns the number of hook specs mounted.
 */
export function applyLifecycle(ctx, options) {
  const { source, config, hooks, warn, logger } = options
  const all = lifecycleSpecs(hooks, source)
  if (all.length === 0) return 0
  // DSH has no turn-failure event; the upstream StopFailure hooks are
  // telemetry-only. Count only what actually gets a listener.
  const unsupported = all.filter(spec => spec.event === 'StopFailure')
  if (unsupported.length > 0) {
    logger?.info?.(`${String(options.owner ?? 'lifecycle')}: ${unsupported.length} StopFailure hook(s) have no DSH event and are not mounted`)
  }
  const specs = all.filter(spec => spec.event !== 'StopFailure')

  const run = (list, payload, agent) => runSpecs(list, payload, {
    config,
    root: source,
    cwd: agentCwd(agent),
    // `ctx.shell` is the seam the host admits under its file sandbox. Without
    // it `runHook` answered "no spawn available" with exitCode null, the caller
    // read that as a quiet non-event, and every lifecycle hook in every bundle
    // stayed silent — the whole surface, not one script.
    shell: ctx.shell,
    logger,
  })

  const onStart = specsFor(specs, 'SessionStart')
  if (onStart.length > 0 && typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('agent/created', payload => {
      const agent = payload?.agent
      const startSource = sessionStartSource(payload?.source)
      // Run for resume/compact too: the upstream script decides what to
      // re-inject, and compact explicitly supports a context refresh.
      void run(onStart, lifecyclePayload('SessionStart', {
        cwd: agentCwd(agent),
        sessionId: String(agent?.session?.id ?? ''),
        source: startSource,
      }), agent).then(result => {
        // The upstream banner is painted by the host in Claude Code; in DSH the
        // printed context is the only channel, so deliver everything it wrote.
        for (const text of result.texts) deliverContext(agent, text, logger)
      }).catch(error => {
        warn(`SessionStart hooks failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }))
    logger?.info?.(`${String(options.owner ?? 'lifecycle')}: ${onStart.length} SessionStart hook(s) mounted`)
  }

  const onPrompt = dedupeSpecs(specsFor(specs, 'UserPromptSubmit', ['UserPromptExpansion']))
  if (onPrompt.length > 0 && typeof ctx.on === 'function') {
    // `deliverContext` feeds its output back into the inbox, so the listener it
    // sits on would re-enter forever. Two guards, because either alone has a
    // hole: a non-`user` source skips everything we deliver ourselves, and a
    // per-agent re-entry flag catches a delivery that arrives while a batch is
    // still running (the events are emitted asynchronously, so the flag is what
    // stops a burst from stacking). The session was previously unusable while
    // this looped.
    const running = new Set()
    ctx.effect(() => ctx.on('agent/inbox/inserted', payload => {
      const message = payload?.message
      if (message?.source?.kind !== 'user') return
      const agent = payload?.agent
      const key = String(agent?.session?.id ?? '')
      if (running.has(key)) return
      // A delivery in flight is this listener's own output coming back.
      if (DELIVERING.has(key)) return
      const text = (message.content ?? [])
        .filter(block => block?.type === 'text')
        .map(block => block.text)
        .join('\n')
      running.add(key)
      void run(onPrompt, lifecyclePayload('UserPromptSubmit', {
        cwd: agentCwd(agent),
        sessionId: key,
        prompt: text,
      }), agent).then(result => {
        for (const reply of result.texts) deliverContext(agent, reply, logger)
      }).catch(error => {
        warn(`UserPromptSubmit hooks failed: ${error instanceof Error ? error.message : String(error)}`)
      }).finally(() => {
        running.delete(key)
      })
    }))
  }

  const onTool = specsFor(specs, 'PostToolUse')
  const onToolFailure = specsFor(specs, 'PostToolUseFailure')
  if ((onTool.length > 0 || onToolFailure.length > 0) && typeof ctx.on === 'function') {
    // `tool/result` carries the call, not the tool name, so the names are
    // remembered from `tool/call` per session, keyed by call id.
    //
    // The payload is nested: a `SessionEvent` is `{ type, seq, time, data }`,
    // and the tool's own fields live under `data`. Reading `event.callId` or
    // `event.name` yields `undefined`, which made every call key on
    // `undefined`, every tool name the empty string, and so every matcher miss
    // — the hooks were mounted, the listener fired, and nothing ever ran.
    const calls = new Map()
    ctx.effect(() => ctx.on('session/event', (session, event) => {
      const sessionId = String(session?.id ?? '')
      const data = event?.data ?? {}
      if (event?.type === 'tool/call') {
        calls.set(data.callId, { name: data.name, args: data.arguments })
        return
      }
      if (event?.type !== 'tool/result') return
      const call = calls.get(data.message?.callId ?? data.message?.toolCallId)
      if (call === undefined) return
      const nativeName = String(call.name ?? '').toLowerCase()
      const toolName = claudeToolName(nativeName)
      let input = {}
      try {
        input = call.args === undefined || call.args === '' ? {} : JSON.parse(call.args)
      } catch {
        input = {}
      }
      const failed = data.message?.isError === true || data.error !== undefined
      const list = failed ? onToolFailure : onTool
      if (list.length === 0) return
      const filePath = typeof input?.file_path === 'string' ? input.file_path
        : typeof input?.filePath === 'string' ? input.filePath : ''
      const matched = list.filter(spec => matcherAdmits(spec.matcher, toolName, nativeName)
        && conditionHolds(spec.condition, toolName, input?.command, filePath))
      // One program may be declared for Edit, Write and MultiEdit; DSH maps all
      // of them to Edit, so the same command would otherwise run three times.
      const eligible = []
      const seen = new Set()
      for (const spec of matched) {
        if (seen.has(spec.command)) continue
        seen.add(spec.command)
        eligible.push(spec)
      }
      if (eligible.length === 0) return
      const agent = ctx.agents?.get?.(sessionId)
      const payload = lifecyclePayload(failed ? 'PostToolUseFailure' : 'PostToolUse', {
        cwd: agentCwd(agent),
        sessionId,
        toolName,
        toolInput: input,
        // Claude Code sends an object here, and the upstream hooks call
        // `.get`/`.get("success")` on it. Passing the raw content made every
        // PostToolUse hook raise `'str' object has no attribute 'get'`, which
        // surfaced as a "Hook error" on every tool call.
        toolResponse: toolResponse({ content: data.message?.content, isError: failed }),
        error: data.error,
      })
      void run(eligible, payload, agent).then(result => {
        // Claude Code shows a PostToolUse hook's `output` to the model, which
        // is the entire point of the SLDS validator: it answers a Write with
        // the 165-point score so the next edit can act on it. Every other
        // event here already delivered its texts; this one dropped them, so
        // the score was computed and thrown away.
        for (const text of result.texts) deliverContext(agent, text, logger)
      }).catch(error => {
        warn(`tool hooks failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }))
  }

  const onStop = specsFor(specs, 'Stop')
  if (onStop.length > 0 && typeof ctx.on === 'function') {
    // DSH closes a turn with `turn/end`; `completed` is the "model finished"
    // moment the upstream `Stop` hook means.
    ctx.effect(() => ctx.on('agent/turn-stopping', payload => {
      const agent = payload?.agent
      void run(onStop, lifecyclePayload('Stop', {
        cwd: agentCwd(agent),
        sessionId: String(agent?.session?.id ?? ''),
      }), agent).then(result => {
        for (const text of result.texts) deliverContext(agent, text, logger)
      }).catch(error => {
        warn(`Stop hooks failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }))
  }

  const onEnd = specsFor(specs, 'SessionEnd')
  if (onEnd.length > 0 && typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('agent/disposed', payload => {
      const agent = payload?.agent
      void run(onEnd, lifecyclePayload('SessionEnd', {
        cwd: agentCwd(agent),
        sessionId: String(agent?.session?.id ?? ''),
      }), agent).catch(error => {
        warn(`SessionEnd hooks failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }))
  }

  // PreToolUse is mounted by guards.js, and StopFailure has no DSH event; the
  // return value is what this module actually registered a listener for.
  return onStart.length + onPrompt.length + onTool.length + onToolFailure.length + onStop.length + onEnd.length
}


