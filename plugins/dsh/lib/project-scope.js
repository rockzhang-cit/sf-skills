/**
 * Whether the skills this bundle publishes belong in the caller's project.
 *
 * A DSH profile serves every project on the machine, and a plugin row mounts
 * once for all of them. Registering the whole catalog globally therefore puts
 * ~15k tokens of Salesforce instructions in a profile that may be working on a
 * Rails app — and gives the model Salesforce-shaped answers to questions that
 * were never about Salesforce.
 *
 * `SkillProvider.list` receives the directory DSH is asking for, so the decision
 * can be made per lookup instead of once at mount, where no session exists yet.
 * This is a DSH capability Claude Code does not have: there, a plugin's skills
 * are visible everywhere it is installed.
 *
 * @module ./lib/project-scope
 */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** The file that marks a Salesforce DX project root. */
export const PROJECT_MARKER = 'sfdx-project.json'

/** How far up from a starting directory the probe looks before giving up. */
export const PROBE_DEPTH = 8

/**
 * Whether one directory is inside a Salesforce DX project.
 * @param start - a directory, usually the one DSH is listing skills for.
 * @returns true when `sfdx-project.json` is at or above it.
 */
export function inSalesforceProject(start) {
  if (typeof start !== 'string' || start === '') return false
  let current
  try {
    current = resolve(start)
  } catch {
    return false
  }
  for (let depth = 0; depth < PROBE_DEPTH; depth += 1) {
    try {
      if (existsSync(join(current, PROJECT_MARKER))) return true
    } catch {
      return false
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return false
}

/**
 * A system-prompt section's text, evaluated for one session.
 *
 * A profile serves every project on the machine and a plugin row mounts once,
 * so an unconditionally registered persona lands in front of a session that is
 * not about this plugin and never selected that agent. DSH evaluates a
 * section's `text` on every prompt assembly and drops an empty result, so the
 * persona can answer nothing outside its project.
 * @param text - the persona body.
 * @param options - `{ always }` pins the answer, for a single-project profile.
 * @returns a `text` provider for `ctx.systemPrompt.section`.
 */
export function projectScopedText(text, options = {}) {
  const always = options.always === true
  return (context = {}) => {
    if (always) return text
    const session = context?.session
    return inSalesforceProject(session?.header?.cwd ?? process.cwd()) ? text : ''
  }
}

/**
 * Wrap a provider so it answers only inside a Salesforce DX project.
 *
 * The provider is registered either way and reports an empty catalog outside a
 * project, rather than being skipped at mount: a skill list is read per session
 * under that session's directory, and a provider decided once at activation
 * cannot see it.
 * @param provider - `{ name, list, get }`.
 * @param options - `{ always }` forces the global answer, for a profile pinned
 *   to one project through `SF_SFDX_PROJECT_ROOT`.
 * @returns the same provider shape, scoped.
 */
export function projectScoped(provider, options = {}) {
  const always = options.always === true
  return {
    name: provider.name,
    list: async lookup => {
      if (!always && !inSalesforceProject(lookup?.cwd ?? process.cwd())) return []
      return provider.list(lookup)
    },
    get: async (candidate, lookup) => {
      if (!always && !inSalesforceProject(lookup?.cwd ?? process.cwd())) return undefined
      return provider.get(candidate, lookup)
    },
  }
}
