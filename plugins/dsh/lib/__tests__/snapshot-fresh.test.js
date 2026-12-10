/**
 * A bundle's snapshot must match the upstream it was generated from.
 *
 * `renderBundle` copies `plugins/builder/<plugin>/` into `plugins/<slug>/plugin/`
 * when the bundle is generated. Nothing re-checks it afterwards, so a merge that
 * moves upstream — `7fedc043` changed 229 files — leaves every bundle shipping
 * the pre-merge content until someone remembers to regenerate. The published
 * tarball then disagrees with the version it claims, and only a manual re-read
 * of the diff finds it.
 *
 * This walks each bundle's snapshot against its upstream and fails on any file
 * that differs, is missing, or was left behind. Copy the exact files it names
 * back into sync, or rerun `node tools/dsh-convert/generate.mjs`.
 *
 * @module dsh-sf-skills-test-snapshots
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { snapshotEntries } from '../../tools/dsh-convert/generate.mjs'

const dshRoot = join(import.meta.dirname, '..', '..')
const upstreamRoot = join(dshRoot, '..', 'builder')

/**
 * Build artifacts that are not part of the snapshot.
 *
 * A hook run from the checkout leaves `__pycache__` beside the Python module;
 * `.gitignore` excludes it and `snapshotPlugin` filters it while copying. The
 * comparison must use the same rule, or running the hooks makes this test fail
 * for a file the snapshot never intended to carry.
 */
const IGNORED = /(?:^|\/)(?:__pycache__|\.pytest_cache)(?:\/|$)/u

/**
 * Every file under one directory, keyed by its path relative to that directory.
 * @param root - the directory to walk.
 * @returns `Map<relativePath, absolutePath>`.
 */
function walk(root) {
  const found = new Map()
  if (!existsSync(root)) return found
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const path = relative(root, full).replace(/\\/gu, '/')
      if (IGNORED.test(path)) continue
      if (entry.isDirectory()) {
        visit(full)
        continue
      }
      if (entry.isFile()) found.set(path, full)
    }
  }
  visit(root)
  return found
}

/**
 * The bundles on disk, with the upstream plugin each one mirrors.
 * @returns `[{ slug, upstream, snapshot }]`.
 */
function pairs() {
  const out = []
  for (const entry of readdirSync(dshRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifest = join(dshRoot, entry.name, 'package.json')
    if (!existsSync(manifest)) continue
    const snapshot = join(dshRoot, entry.name, 'plugin')
    if (!existsSync(snapshot)) continue
    // The bundle's own manifest names the upstream through `repository.directory`
    // (`plugins/dsh/<slug>`), not the source plugin; the source is the directory
    // under `plugins/builder` whose `.claude-plugin/plugin.json` names this slug.
    const slug = entry.name
    out.push({ slug, upstream: join(upstreamRoot, slug), snapshot })
  }
  return out
}

test('every bundle snapshot matches the upstream it was generated from', () => {
  const checked = []
  for (const { slug, upstream, snapshot } of pairs()) {
    const manifest = join(upstream, '.claude-plugin', 'plugin.json')
    if (!existsSync(manifest)) {
      // The pilot reads its resources from the repository checkout instead of a
      // snapshot; `publish.test.js` pins that arrangement separately.
      continue
    }
    checked.push(slug)
    const source = walk(upstream)
    const copied = walk(snapshot)
    const missing = []
    const differing = []
    const extra = []
    for (const [path, sourceFile] of source) {
      // `snapshotEntries` names top-level entries; a file inside one of them is
      // part of the snapshot, anything else is not copied on purpose.
      if (!snapshotEntries.includes(path.split('/')[0])) continue
      const target = copied.get(path)
      if (target === undefined) {
        missing.push(path)
        continue
      }
      if (!readFileSync(sourceFile).equals(readFileSync(target))) differing.push(path)
    }
    for (const [path, targetFile] of copied) {
      // `plugin/` also carries the CommonJS boundary marker that
      // `snapshotPlugin` writes after copying.
      if (path === 'package.json') continue
      if (!snapshotEntries.includes(path.split('/')[0])) continue
      if (!source.has(path)) extra.push(path)
    }
    const problems = []
    if (missing.length > 0) problems.push(`${missing.length} missing (${missing.slice(0, 3).join(', ')})`)
    if (differing.length > 0) problems.push(`${differing.length} stale (${differing.slice(0, 3).join(', ')})`)
    if (extra.length > 0) problems.push(`${extra.length} no longer upstream (${extra.slice(0, 3).join(', ')})`)
    assert.deepEqual(
      problems,
      [],
      `${slug}: snapshot disagrees with plugins/builder/${slug}. Rerun "node tools/dsh-convert/generate.mjs".`,
    )
  }
  assert.ok(checked.length > 15, `expected the generated bundles, found ${checked.length}`)
})
