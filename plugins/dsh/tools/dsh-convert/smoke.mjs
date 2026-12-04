/**
 * Load every converted bundle the way DSH would, with a stub host.
 *
 * The generated bundles cannot be unit-tested one by one in the pilot's test
 * files; this harness imports each `index.js`, calls `apply` with a recording
 * context, and reports what it published. It runs in a child process so one
 * broken bundle cannot mask the others.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const dshRoot = resolve(import.meta.dirname, '..', '..')
const portable = (value) => JSON.parse(JSON.stringify(value))

function stub(name, options) {
  const seen = {
    name,
    skills: [],
    commands: [],
    sections: [],
    listeners: [],
    warnings: [],
    infos: [],
    executed: [],
  }
  const ctx = {
    logger: {
      warn: (message) => seen.warnings.push(String(message)),
      info: (message) => seen.infos.push(String(message)),
    },
    effect(fn) {
      fn()
      return () => {}
    },
    inject(names, callback) {
      callback(ctx)
    },
    skills: { registerProvider: (provider) => seen.skills.push(provider) },
    commands: { register: (definition) => seen.commands.push(definition) },
    agentPresets: { register: async () => async () => {} },
    systemPrompt: { section: (section) => seen.sections.push(section) },
    tools: {
      guard: () => () => {},
      waterfall(thisArg, event, listener) {
        if (typeof listener === 'function') seen.listeners.push([event, listener])
      },
    },
    on(event, listener) {
      if (typeof listener === 'function') seen.listeners.push([event, listener])
    },
    shell: {
      resolve: (request) => request,
      execute: async (request) => {
        seen.executed.push(request)
        return {
          result: async () => ({
            exitCode: 0,
            timedOut: false,
            stdout: { text: '', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        }
      },
    },
    ...options,
  }
  return { ctx, seen }
}

const results = []
for (const entry of readdirSync(dshRoot, { withFileTypes: true })) {
  if (!entry.isDirectory() || ['lib', 'tools', 'node_modules', '__tests__'].includes(entry.name)) continue
  const dir = join(dshRoot, entry.name)
  if (!existsSync(join(dir, 'package.json')) || !existsSync(join(dir, 'index.js'))) continue
  const record = { plugin: entry.name }
  try {
    const mod = await import(pathToFileURL(join(dir, 'index.js')).href)
    const { ctx, seen } = stub(mod.name)
    if (typeof mod.apply !== 'function') throw new Error('no apply export')
    await mod.apply(ctx, {})
    const provider = seen.skills.length === 0 ? [] : await seen.skills[0]().list()
    record.skills = provider.length
    record.commands = seen.commands.map((definition) => definition.name)
    record.sections = seen.sections.map((section) => section.name)
    record.listeners = seen.listeners.map(([event]) => event)
    record.warnings = seen.warnings.length
    record.infos = seen.infos
    record.sample = seen.commands[0] === undefined
      ? undefined
      : (() => {
        const definition = seen.commands[0]
        try {
          return JSON.stringify(definition)
        } catch (error) {
          return String(error)
        }
      })()
  } catch (error) {
    record.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  }
  results.push(record)
}

process.stdout.write(`${JSON.stringify(portable(results), null, 2)}\n`)
void readFileSync
