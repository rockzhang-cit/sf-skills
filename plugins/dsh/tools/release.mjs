#!/usr/bin/env node
/**
 * The release procedure, as one command.
 *
 * Every step here exists because skipping it shipped a broken version:
 *
 * - `0.3.2-local` was packed from a worktree whose bundle copies were stale,
 *   so the infinite-loop fix was not inside the tarball that got installed.
 * - `0.3.0` needed 22 manifests and `BUNDLE_VERSION` moved together, by hand,
 *   and a half-done bump is undone by the next `generate.mjs` run.
 *
 * The order is the point: set the version, sync the pilot runtime, regenerate
 * every bundle from upstream, prove the snapshots are current, run the suites,
 * then pack and read the tarballs back. Nothing is staged or published here —
 * that is the workflow's job on a `dsh-v<version>` tag. `--check` runs the
 * verification half only: it never moves the version or regenerates bundles
 * (ignored bytecode may still be cleaned before packing).
 *
 * Usage, from anywhere:
 *
 *     node plugins/dsh/tools/release.mjs 0.4.0        # prepare a release
 *     node plugins/dsh/tools/release.mjs --check      # verify without writing
 *
 * @module ./release
 */

import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SEMVER } from './release-version.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const dshRoot = resolve(here, '..')
const repo = resolve(dshRoot, '..', '..')

/**
 * Run one step and fail loudly.
 *
 * No shell: every step is `node <script>`, and `shell: true` re-parses the
 * command line, so a Node installed under `C:\Program Files` fails with
 * `'C:\Program' is not recognized` before the script is ever reached.
 * @param label - what the step proves.
 * @param command - the program.
 * @param args - its arguments.
 * @param cwd - where to run it.
 */
function step(label, command, args, cwd = dshRoot) {
  process.stdout.write(`\n▸ ${label}\n`)
  execFileSync(command, args, { cwd, stdio: 'inherit' })
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const check = argv.includes('--check')
  const version = argv.find(argument => !argument.startsWith('--'))

  if (version !== undefined && !SEMVER.test(version)) {
    console.error(`release: "${version}" is not a semver version`)
    process.exit(1)
  }

  if (!check) {
    if (version === undefined) {
      console.error('release: pass the version to release, or --check to verify the worktree')
      process.exit(1)
    }
    step(`set every bundle to ${version}`, process.execPath, [join(here, 'release-version.mjs'), version])
    // The pilot's `lib/` is hand-synced: `generate.mjs` returns before copying
    // it. Do it before the generators so a stale copy cannot survive a release.
    step('sync the shared runtime into the pilot', process.execPath, [join(here, 'sync-lib.mjs')])
    // A version change alone leaves every `plugin/` snapshot and every copied
    // `lib/` at their previous contents; the generator is what makes the tree
    // self-consistent again.
    step('regenerate every bundle from plugins/builder', process.execPath, [join(here, 'dsh-convert', 'generate.mjs')])
    step('regenerate the pilot patch', process.execPath, [join(dshRoot, 'salesforce-development', 'tools', 'generate-preset.mjs')])
  }

  // `snapshot-fresh`, `lib-sync` and the publish tests live here: a stale
  // snapshot or a stale pilot copy is the exact failure this order prevents,
  // so it must fail before packing. `--check` deliberately skips the
  // generators: it reports a stale worktree instead of rewriting it.
  step('run the shared suites', process.execPath, ['--test', 'lib/__tests__/'])
  step('run the pilot suites', process.execPath, ['--test', 'salesforce-development/__tests__/'])

  // The only check that reads the *packed* tree rather than the worktree.
  // `release-pack` removes ignored bytecode before packing; that is not a
  // tracked-file write, and the suites above can create it by running a hook.
  step('pack every bundle and verify the tarballs', process.execPath, [join(here, 'release-pack.mjs')])

  if (!check) {
    process.stdout.write(
      `\nReady to release ${version}. Next:\n`
      + `  git add -A && git commit -m "chore(dsh): release ${version}"\n`
      + `  git tag dsh-v${version} && git push origin dsh-v${version}\n`
      + `  # then approve the staged tarballs: npm stage approve <id>\n`
      + `  # and install them here: plugin_manager install_bundle { target: "<package>@${version}" }\n`,
    )
  } else {
    process.stdout.write('\nThe worktree is release-ready; nothing was rewritten.\n')
  }
  void repo
}
