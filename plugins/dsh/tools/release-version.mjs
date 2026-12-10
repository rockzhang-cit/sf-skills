#!/usr/bin/env node
/**
 * Set one version across the whole bundle family.
 *
 * A `dsh-v<version>` tag publishes all 22 bundles at once, so they have to
 * agree before the tag exists: `verify-publish.mjs` refuses a bundle whose
 * `version` is not the tag's, and it is right to — a half-bumped family ships
 * a bundle that disagrees with its siblings about the API it was built for.
 *
 * The version has two homes. `BUNDLE_VERSION` in the generator is the source of
 * truth (a re-run of the generator rewrites every `package.json` from it), so
 * bumping only the manifests would be undone by the next `generate.mjs` run.
 * The pilot's `package.json` is hand-written and therefore a third home.
 *
 * Usage, from anywhere:
 *
 *     node plugins/dsh/tools/release-version.mjs 0.4.0
 *     node plugins/dsh/tools/release-version.mjs            # report only
 *
 * @module ./release-version
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The generator that owns the version every generated bundle is written with. */
export const GENERATOR = join('plugins', 'dsh', 'tools', 'dsh-convert', 'generate.mjs')

/** The hand-written pilot, which no generator rewrites. */
export const PILOT_MANIFEST = join('plugins', 'dsh', 'salesforce-development', 'package.json')

/** Directories beside the bundles that are not bundles. */
const SKIP = new Set(['lib', 'node_modules', 'tools', 'docs', '__tests__'])

/**
 * Semantic versions npm will accept, prerelease included.
 *
 * Deliberately not `semver`'s grammar: this repository ships no dependencies,
 * and the release workflow already checks the tag with the same shape.
 */
export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u

/**
 * Every bundle manifest in the family.
 * @param repo - the repository root.
 * @returns absolute paths, sorted, one per bundle.
 */
export function bundleManifests(repo) {
  const root = join(repo, 'plugins', 'dsh')
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !SKIP.has(entry.name))
    .map(entry => join(root, entry.name, 'package.json'))
    .filter(existsSync)
    .sort()
}

/**
 * Read the version the generator would write.
 * @param repo - the repository root.
 * @returns the version string, or undefined when the constant is missing.
 */
export function generatorVersion(repo) {
  const text = readFileSync(join(repo, GENERATOR), 'utf8')
  return /export const BUNDLE_VERSION = '([^']*)'/u.exec(text)?.[1]
}

/**
 * Every version in the family, keyed by the file that carries it.
 * @param repo - the repository root.
 * @returns `{ manifests: [{ path, version }], generator, problems }`.
 */
export function currentVersions(repo) {
  const manifests = bundleManifests(repo).map(path => ({
    path,
    version: JSON.parse(readFileSync(path, 'utf8')).version,
  }))
  const generator = generatorVersion(repo)
  const problems = []
  if (generator === undefined) problems.push(`${GENERATOR} declares no BUNDLE_VERSION`)
  const versions = new Set(manifests.map(entry => entry.version))
  if (versions.size !== 1) problems.push(`bundles disagree on the version: ${[...versions].join(', ')}`)
  if (generator !== undefined && manifests.length > 0 && manifests[0].version !== generator) {
    problems.push(`BUNDLE_VERSION is ${generator} but the bundles are ${manifests[0].version}; rerun generate.mjs`)
  }
  return { manifests, generator, problems }
}

/**
 * Rewrite the version everywhere it is declared.
 *
 * `JSON.parse`/`stringify` would reorder every manifest, so the replacement is
 * textual: only the `version` value on line 2 changes and the diff stays one
 * line per bundle.
 * @param repo - the repository root.
 * @param version - the version to write.
 * @returns the absolute paths that were written.
 */
export function setVersion(repo, version) {
  if (!SEMVER.test(version)) throw new Error(`"${version}" is not a semver version`)
  const written = []

  const generatorPath = join(repo, GENERATOR)
  const generator = readFileSync(generatorPath, 'utf8')
  const next = generator.replace(/(export const BUNDLE_VERSION = ')[^']*(')/u, `$1${version}$2`)
  if (next === generator && generatorVersion(repo) !== version) {
    throw new Error(`${GENERATOR} does not carry a BUNDLE_VERSION line to rewrite`)
  }
  if (next !== generator) {
    writeFileSync(generatorPath, next)
    written.push(generatorPath)
  }

  for (const path of bundleManifests(repo)) {
    const text = readFileSync(path, 'utf8')
    // Anchored to the top-level key: `"version"` also appears inside
    // `engines` and `publishConfig` in a manifest that grows those later.
    const replaced = text.replace(/^(\s{2}"version":\s*")[^"]*(")/mu, `$1${version}$2`)
    if (replaced === text) continue
    writeFileSync(path, replaced)
    written.push(path)
  }
  return written
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const [version] = process.argv.slice(2).filter(argument => !argument.startsWith('-'))
  if (version === undefined) {
    const { manifests, generator, problems } = currentVersions(repo)
    console.log(`BUNDLE_VERSION ${generator ?? '(missing)'} across ${manifests.length} bundles`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exitCode = problems.length === 0 ? 0 : 1
  } else {
    const written = setVersion(repo, version)
    console.log(`set ${written.length} file(s) to ${version}`)
    for (const path of written) console.log(`  ${path.slice(repo.length + 1).replace(/\\/gu, '/')}`)
  }
}
