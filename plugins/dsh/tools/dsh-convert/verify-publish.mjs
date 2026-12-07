#!/usr/bin/env node
/**
 * Gate the release: refuse to stage a bundle that would install broken.
 *
 * A published package has no repository around it, so anything the bundle
 * reads must travel inside it. These checks read the manifest and the packed
 * file list, which is exactly what `npm publish` would upload.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** Bundles that carry a preset row and therefore ship an `icon.svg`. */
const PILOT = 'salesforce-development'

/**
 * Check a manifest without touching the disk.
 * @param manifest - parsed `package.json`.
 * @param options - `{ expectedVersion }`, the version the release tag names.
 * @returns `{ ok, problems }`.
 */
export function verifyManifest(manifest, options = {}) {
  const problems = []
  if (manifest.private !== false) problems.push('private must be false')
  if (typeof manifest.name !== 'string' || !manifest.name.startsWith('@')) {
    problems.push('name must be scoped, because the scope is the publish target')
  }
  for (const entry of manifest.files ?? []) {
    if (entry.startsWith('..')) problems.push(`files entry "${entry}" escapes the package`)
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) problems.push('files must list the published tree')
  if (manifest.engines?.node !== '>=22.14.0') problems.push('engines.node must be ">=22.14.0" for staged publishing')
  if (options.expectedVersion !== undefined && manifest.version !== options.expectedVersion) {
    problems.push(`version ${manifest.version} does not match the tag ${options.expectedVersion}`)
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Check a bundle on disk, including the file list npm would upload.
 * @param dir - absolute bundle directory.
 * @param options - `{ expectedVersion }`.
 * @returns `{ ok, problems }`.
 */
export function verifyBundle(dir, options = {}) {
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) return { ok: false, problems: [`${manifestPath} is missing`] }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const { ok, problems } = verifyManifest(manifest, options)
  if (!ok) return { ok, problems }

  const upstream = JSON.parse(readFileSync(join(dir, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8'))
  const commands = upstream.commands !== undefined || existsSync(join(dir, 'plugin', 'commands'))
  const skills = upstream.skills !== undefined || existsSync(join(dir, 'plugin', 'skills'))
  for (const [entry, required] of [['index.js', true], ['lib/skills.js', true], ['plugin/skills', skills], ['plugin/commands', commands]]) {
    if (required && !existsSync(join(dir, entry))) problems.push(`missing ${entry}`)
  }

  const packed = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: dir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
  // npm >= 11 keys the report by package name; older versions returned an array.
  const report = JSON.parse(packed)
  const { files, size } = Array.isArray(report) ? report[0] : Object.values(report)[0]
  for (const { path } of files) {
    if (/^[A-Za-z]:[\\/]/u.test(path)) problems.push(`packed path is absolute: ${path}`)
    if (path.includes('node_modules')) problems.push(`packed path comes from node_modules: ${path}`)
    if (/(?:^|\/)__tests__(?:\/|$)/u.test(path)) problems.push(`packed path ships tests: ${path}`)
  }
  // Every bundle copies its runtime lib; a tarball without it cannot load.
  if (!files.some(({ path }) => path.startsWith('lib/'))) problems.push('tarball ships no lib/')
  // `salesforce-test-drive` is commands-only upstream, so ask for whatever the
  // bundle actually has on disk rather than for a tree it never had.
  if (skills && !files.some(({ path }) => path.startsWith('plugin/skills/'))) problems.push('tarball ships no plugin/skills/')
  if (commands && !files.some(({ path }) => path.startsWith('plugin/commands/'))) problems.push('tarball ships no plugin/commands/')
  if (!files.some(({ path }) => path === 'plugin/.claude-plugin/plugin.json')) problems.push('tarball ships no plugin/.claude-plugin/plugin.json')
  if (size > 100 * 1024 * 1024) problems.push(`tarball is ${(size / 1024 / 1024).toFixed(1)}MB, over the npm limit`)

  return { ok: problems.length === 0, problems }
}

/** Every bundle directory beside `lib/`, which is itself not a bundle. */
export function bundleDirs() {
  const root = resolve(here, '..', '..')
  const skip = new Set(['lib', 'node_modules', 'tools', 'docs'])
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !skip.has(entry.name) && existsSync(join(root, entry.name, 'package.json')))
    .map(entry => join(root, entry.name))
}

/**
 * Parse `dsh-v1.2.3` into `1.2.3`.
 * @param tag - the release tag.
 * @returns the version, or `undefined` for a malformed tag.
 */
export function versionOf(tag) {
  const match = /^dsh-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(tag)
  return match?.[1]
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const expectedVersion = process.env.RELEASE_TAG ? versionOf(process.env.RELEASE_TAG) : undefined
  if (process.env.RELEASE_TAG && !expectedVersion) {
    console.error(`release-dsh: malformed tag ${process.env.RELEASE_TAG}, expected dsh-v<semver>`)
    process.exit(1)
  }
  const dirs = bundleDirs()
  let failed = 0
  for (const dir of dirs) {
    const { ok, problems } = verifyBundle(dir, { expectedVersion })
    if (!ok) {
      failed += 1
      console.error(`${dir}`)
      for (const problem of problems) console.error(`  - ${problem}`)
    }
  }
  if (failed > 0) {
    console.error(`release-dsh: ${failed} of ${dirs.length} bundles are not publishable`)
    process.exitCode = 1
  } else {
    console.log(`release-dsh: ${dirs.length} bundles verified${expectedVersion ? ` at ${expectedVersion}` : ''}`)
  }
}
