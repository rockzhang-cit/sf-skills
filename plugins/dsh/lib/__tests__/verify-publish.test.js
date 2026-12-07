import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundleDirs, verifyManifest, versionOf } from '../../tools/dsh-convert/verify-publish.mjs'

test('verifyManifest flags a private or absolute-path package', () => {
  const bad = { private: true, files: ['../lib'], version: '0.1.0' }
  const result = verifyManifest(bad, { expectedVersion: '0.1.0' })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some(problem => /private/u.test(problem)))
  assert.ok(result.problems.some(problem => /\.\./u.test(problem)))
})

test('verifyManifest accepts a publishable manifest', () => {
  const good = {
    name: '@rockzhang/dsh-sf-x',
    private: false,
    files: ['index.js', 'lib', 'plugin'],
    version: '1.2.3',
    engines: { node: '>=22.14.0' },
  }
  assert.deepEqual(verifyManifest(good, { expectedVersion: '1.2.3' }), { ok: true, problems: [] })
})

test('verifyManifest rejects a version that disagrees with the tag', () => {
  const stale = {
    name: '@rockzhang/dsh-sf-x',
    private: false,
    files: ['index.js'],
    version: '1.2.3',
    engines: { node: '>=22.14.0' },
  }
  const result = verifyManifest(stale, { expectedVersion: '9.9.9' })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some(problem => /does not match the tag/u.test(problem)))
})

test('versionOf reads a release tag', () => {
  assert.equal(versionOf('dsh-v0.4.0'), '0.4.0')
  assert.equal(versionOf('dsh-v1.0.0-rc.1'), '1.0.0-rc.1')
  assert.equal(versionOf('v0.4.0'), undefined)
  assert.equal(versionOf('dsh-vlatest'), undefined)
})

test('bundleDirs finds every converted bundle and skips lib', () => {
  const dirs = bundleDirs()
  assert.equal(dirs.length, 22)
  assert.ok(!dirs.some(dir => dir.endsWith('\\lib') || dir.endsWith('/lib')))
  for (const dir of dirs) assert.ok(existsSync(join(dir, 'package.json')), `${dir} has no manifest`)
})
