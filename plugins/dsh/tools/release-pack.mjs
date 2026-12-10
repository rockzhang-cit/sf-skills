#!/usr/bin/env node
/**
 * Pack every bundle and prove the tarball carries the code it claims.
 *
 * `npm pack` is the only honest check on a release: the file list, the
 * snapshot, and every `lib/` copy are read from the *packed* tree, not from the
 * worktree. A stale bundle copy is invisible until someone installs it, and by
 * then the version is on the registry — this repository shipped `0.3.2-local`
 * with the infinite-loop bug still in it for exactly that reason.
 *
 * For each tarball this asserts the markers the last release fixed:
 *
 * - `lib/hooks.js` exports `toolResponse` (the `'list' object` hook error),
 * - `lifecycle.js` delivers with `kind: 'injected'` (the message loop exposed
 *   the host's `agent/inbox/inserted`, which re-ran the prompt hooks),
 * - delivery goes through `agent.inject`/`agent.followup`, never `agent.inbox`
 *   (that property does not exist; the methods are on the agent),
 * - `index.js` declares `agents` in `inject` (a missing name fails the row),
 * - no `__pycache__` and no tests are inside.
 *
 * The delivery markers are checked in the bundle's own `lifecycle.js`, not in
 * `lib/`: the host module is shared, the delivery module is the pilot's copy.
 * A generated bundle's `lib/` is written by `generate.mjs` from the shared
 * tree, so it is covered by the `lib/hooks.js` marker below.
 *
 * Usage, from anywhere:
 *
 *     node plugins/dsh/tools/release-pack.mjs              # pack into a temp dir
 *     node plugins/dsh/tools/release-pack.mjs --out dist   # keep the tarballs
 *     node plugins/dsh/tools/release-pack.mjs --plugin integration
 *     node plugins/dsh/tools/release-pack.mjs --no-clean   # report bytecode, do not delete it
 *
 * @module ./release-pack
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { bundleDirs } from './dsh-convert/verify-publish.mjs'
import { currentVersions } from './release-version.mjs'

/**
 * Markers every tarball must carry, keyed by the file that carries them.
 *
 * Each one is a bug that reached a published version. They are cheap to check
 * and impossible to satisfy by accident.
 */
export const MARKERS = Object.freeze([
  ['lib/hooks.js', /export function toolResponse\b/u, 'hook payload builder (the \'list\' object hook error)'],
  ['lifecycle.js', /kind: 'injected'/u, 'injected message source (the prompt-hook loop)'],
  ['lifecycle.js', /agent\?\.inject|agent\.inject/u, 'delivery through the agent, not agent.inbox'],
  ['index.js', /agents/u, 'the `agents` service in inject'],
  ['plugin/.claude-plugin/plugin.json', /"name"/u, 'the upstream plugin manifest'],
])

/**
 * The argv that runs npm without a shell.
 *
 * On Windows `npm` is a `.cmd` shim: `execFileSync('npm', …, {shell:true})` is
 * the deprecated spelling (DEP0190), and `shell:false` cannot start a `.cmd`.
 * npm's own CLI is a JavaScript file, so running it with the current Node
 * binary is the same command with no shell. The two standard layouts are
 * checked; a Windows install matching neither is reported rather than silently
 * falling back to a shell.
 * @param platform - `process.platform`.
 * @param execPath - the Node binary.
 * @param appData - `%APPDATA%`, when present.
 * @returns `{ command, prefix }` for `execFileSync`.
 */
export function npmInvocation(platform = process.platform, execPath = process.execPath, appData = process.env.APPDATA) {
  if (platform !== 'win32') return { command: 'npm', prefix: [] }
  const candidates = [
    join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    appData === undefined ? '' : join(appData, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const cli = candidates.find(candidate => candidate !== '' && existsSync(candidate))
  if (cli === undefined) {
    throw new Error('npm-cli.js was not found beside node or under %APPDATA%\\npm; cannot pack without a shell')
  }
  return { command: execPath, prefix: [cli] }
}

/**
 * List a tarball's entries without unpacking it.
 * @param tarball - absolute path to the `.tgz`.
 * @returns the entry paths, `package/` prefix stripped.
 */
export function tarballEntries(tarball) {
  // Run tar from the tarball's directory with a bare name: GNU tar reads an
  // absolute Windows path (`C:\...`) as `host:path`, while bsdtar accepts it.
  // A relative name is the one spelling both accept.
  const out = execFileSync('tar', ['-tzf', basename(tarball)], {
    cwd: dirname(tarball),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return out
    .split(/\r?\n/u)
    .map(line => line.replace(/^package\//u, ''))
    .filter(line => line !== '')
}

/**
 * Read one file out of a tarball.
 * @param tarball - absolute path to the `.tgz`.
 * @param entry - the path inside the tarball.
 * @returns the file text.
 */
export function tarballFile(tarball, entry) {
  return execFileSync('tar', ['-xzOf', basename(tarball), `package/${entry}`], {
    cwd: dirname(tarball),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
}

/**
 * Check one packed tarball against the release markers.
 * @param tarball - absolute path to the `.tgz`.
 * @returns `{ ok, problems }`.
 */
export function verifyTarball(tarball) {
  const problems = []
  const entries = tarballEntries(tarball)
  const set = new Set(entries)
  for (const [entry, pattern, description] of MARKERS) {
    if (!set.has(entry)) {
      problems.push(`missing ${entry} (${description})`)
      continue
    }
    if (!pattern.test(tarballFile(tarball, entry))) problems.push(`${entry} lacks ${description}`)
  }
  const stray = entries.filter(entry => /(?:^|\/)(?:__pycache__|__tests__)(?:\/|$)/u.test(entry))
  if (stray.length > 0) problems.push(`tarball ships ${stray.length} stray path(s): ${stray.slice(0, 3).join(', ')}`)
  return { ok: problems.length === 0, problems }
}

/**
 * Remove the directories npm would otherwise publish.
 *
 * `.gitignore` covers `__pycache__`, but `npm pack` does not read it: the
 * pilot's snapshot picked up `plugin/scripts/__pycache__` the first time a
 * hook was run from a checkout, and it shipped in the tarball. `generate.mjs`
 * filters these while copying; the pilot's snapshot is not re-copied on every
 * run, so it needs the same cleaning here.
 * @param root - the directory to sweep.
 * @returns the directories removed.
 */
export function cleanBytecode(root) {
  const removed = []
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = join(dir, entry.name)
      if (entry.name === '__pycache__' || entry.name === '.pytest_cache') {
        rmSync(full, { recursive: true, force: true })
        removed.push(full)
        continue
      }
      visit(full)
    }
  }
  visit(root)
  return removed
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const argv = process.argv.slice(2)
  const outIndex = argv.indexOf('--out')
  const onlyIndex = argv.indexOf('--plugin')
  // `--check` uses this: report stray bytecode instead of deleting it, so the
  // check itself never writes to the worktree.
  const noClean = argv.includes('--no-clean')
  const keep = outIndex >= 0
  const out = keep ? resolve(argv[outIndex + 1]) : mkdtempSync(join(tmpdir(), 'dsh-pack-'))
  const only = onlyIndex >= 0 ? argv[onlyIndex + 1] : undefined

  const { problems: versionProblems } = currentVersions(repo)
  for (const problem of versionProblems) console.error(`version: ${problem}`)
  if (versionProblems.length > 0) process.exitCode = 1

  const dirs = bundleDirs().filter(dir => only === undefined || dir.endsWith(only))
  if (dirs.length === 0) {
    console.error(`release-pack: no bundle matches "${only ?? '*'}"`)
    process.exit(1)
  }

  let failed = 0
  for (const dir of dirs) {
    const slug = dir.replace(/\\/gu, '/').split('/').at(-1)
    try {
      const cleaned = noClean ? [] : cleanBytecode(dir)
      if (cleaned.length > 0) console.log(`     cleaned ${cleaned.length} bytecode dir(s) from ${slug}`)
      const npm = npmInvocation()
      execFileSync(npm.command, [...npm.prefix, 'pack', '--pack-destination', out, '--ignore-scripts'], {
        cwd: dir,
        stdio: 'ignore',
        windowsHide: true,
      })
      const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version
      const tarball = join(out, `rockzhang-dsh-sf-${slug}-${version}.tgz`)
      if (!existsSync(tarball)) throw new Error(`npm pack produced no ${tarball}`)
      const { ok, problems } = verifyTarball(tarball)
      if (!ok) {
        failed += 1
        console.error(`FAIL ${slug}`)
        for (const problem of problems) console.error(`  - ${problem}`)
      } else {
        console.log(`ok   ${slug}`)
      }
    } catch (error) {
      failed += 1
      console.error(`FAIL ${slug}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (!keep) rmSync(out, { recursive: true, force: true })
  else console.log(`\ntarballs in ${out}`)

  if (failed > 0 || versionProblems.length > 0) {
    console.error(`\nrelease-pack: ${failed} of ${dirs.length} bundle(s) are not shippable`)
    process.exitCode = 1
  } else {
    console.log(`\nrelease-pack: ${dirs.length} bundle(s) packed and verified`)
  }
}
