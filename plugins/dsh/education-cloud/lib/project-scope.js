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
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** The file that marks a Salesforce DX project root. */
export const PROJECT_MARKER = 'sfdx-project.json'

/** How far up from a starting directory the probe looks before giving up. */
export const PROBE_DEPTH = 8

/**
 * The project root named by the environment, if any.
 *
 * `SF_SFDX_PROJECT_ROOT` names one project; it does not say that every session
 * on the machine belongs to that project. Returning the resolved value lets a
 * caller compare a session's directory against it instead of trusting its
 * mere presence.
 * @returns the absolute root, or undefined when unset or unusable.
 */
export function declaredRoot() {
  const declared = process.env.SF_SFDX_PROJECT_ROOT
  if (typeof declared !== 'string' || declared === '') return undefined
  try {
    return resolve(declared)
  } catch {
    return undefined
  }
}

/**
 * Whether `start` is `root` itself or lies beneath it.
 *
 * `path.relative` is used instead of `startsWith` so `C:\Projects\ONEForce2`
 * is not treated as inside `C:\Projects\ONEForce`.
 * @param start - the directory to test.
 * @param root - the declared root.
 * @returns true when `start` is root or a descendant.
 */
export function isWithin(start, root) {
  if (typeof start !== 'string' || start === '') return false
  try {
    const rel = relative(resolve(root), resolve(start))
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  } catch {
    return false
  }
}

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
 * Whether one directory belongs to this bundle's project.
 *
 * `always` is for a deployment-time declaration (`config.sourceDir`): a profile
 * built for exactly one project. A runtime environment variable is weaker — it
 * names a root, so it extends where the marker probe may succeed rather than
 * overriding the session's own directory.
 * @param start - the session's directory, or `process.cwd()` when unknown.
 * @param options - `{ always }`, set only for an explicit `sourceDir`.
 * @returns true when the bundle applies to this directory.
 */
export function inScope(start, options = {}) {
  if (options.always === true) return true
  if (typeof start !== 'string' || start === '') return false
  const root = declaredRoot()
  if (root !== undefined && isWithin(start, root)) return true
  return inSalesforceProject(start)
}

/**
 * The directory a lookup or assembly is about.
 * @param candidate - `lookup?.cwd`, `session?.header?.cwd`, or nothing.
 * @returns the directory, falling back to the process directory.
 */
function subject(candidate) {
  return typeof candidate === 'string' && candidate !== '' ? candidate : process.cwd()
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
 * @param options - `{ always }` pins the answer, for an explicit `sourceDir`.
 * @returns a `text` provider for `ctx.systemPrompt.section`.
 */
export function projectScopedText(text, options = {}) {
  const always = options.always === true
  return (context = {}) => {
    const cwd = subject(context?.session?.header?.cwd)
    if (inScope(cwd, { always })) return text
    return ''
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
 * @param options - `{ always }`, set only for an explicit `sourceDir`.
 * @returns the same provider shape, scoped.
 */
export function projectScoped(provider, options = {}) {
  const always = options.always === true
  return {
    name: provider.name,
    list: async lookup => {
      if (!inScope(subject(lookup?.cwd), { always })) return []
      return provider.list(lookup)
    },
    get: async (candidate, lookup) => {
      if (!inScope(subject(lookup?.cwd), { always })) return undefined
      return provider.get(candidate, lookup)
    },
  }
}
