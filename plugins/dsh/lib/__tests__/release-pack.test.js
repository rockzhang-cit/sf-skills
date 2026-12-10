/**
 * The pack gate must fail on the mistakes that actually reached npm.
 *
 * `release-pack.mjs` reads a *tarball*, because the worktree is not what gets
 * published: a bundle whose own copy of `lib/` was stale shipped `0.3.2-local`
 * with the infinite-loop bug still inside. These tests build a minimal tarball
 * and prove the gate rejects each regression the release fixed.
 *
 * @module dsh-sf-skills-test-release-pack
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { MARKERS, tarballEntries, verifyTarball } from '../../tools/release-pack.mjs'

/**
 * Build a tarball with exactly the files given.
 * @param files - `{ 'path/inside/package': 'contents' }`.
 * @returns the tarball path; the caller removes its parent directory.
 */
function pack(files) {
  const work = mkdtempSync(join(tmpdir(), 'dsh-pack-test-'))
  const root = join(work, 'package')
  for (const [path, contents] of Object.entries(files)) {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, contents)
  }
  const tarball = join(work, 'fixture.tgz')
  // Relative name + cwd works under both GNU tar (Git Bash) and bsdtar
  // (PowerShell); an absolute `C:\...` is read as `host:path` by GNU tar.
  execFileSync('tar', ['-czf', 'fixture.tgz', 'package'], { cwd: work })
  return { tarball, work }
}

/** A tarball that satisfies every marker. */
function healthy() {
  return {
    'lib/hooks.js': 'export function toolResponse(options) { return options }\n',
    'lib/lifecycle.js': '// host module\n',
    'lifecycle.js': "const source = { kind: 'injected' }\nif (typeof agent?.inject === 'function') agent.inject(message)\n",
    'index.js': "export const inject = ['skills', 'commands', 'agentPresets', 'systemPrompt', 'shell', 'agents']\n",
    'plugin/.claude-plugin/plugin.json': '{"name":"x","version":"1.0.0"}\n',
  }
}

test('a tarball with every marker passes', () => {
  const { tarball, work } = pack(healthy())
  try {
    assert.deepEqual(verifyTarball(tarball), { ok: true, problems: [] })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('a tarball from before the hook fix fails the gate', () => {
  // The shipped defect: `tool_response` was the raw content, so
  // `platform-soql-query` raised `'list' object has no attribute 'get'` on
  // every tool call.
  const files = healthy()
  delete files['lib/hooks.js']
  files['lib/hooks.js'] = 'export function buildPayload() {}\n'
  const { tarball, work } = pack(files)
  try {
    const { ok, problems } = verifyTarball(tarball)
    assert.equal(ok, false)
    assert.ok(problems.some(problem => /lib\/hooks\.js lacks/u.test(problem)), problems.join('; '))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('a tarball from before the loop fix fails the gate', () => {
  // A delivery labelled `kind: 'user'` re-ran the UserPromptSubmit hooks on
  // their own output, which is the loop that made the session unusable.
  const files = healthy()
  files['lifecycle.js'] = "const source = { kind: 'user' }\nagent.inbox.inject(message)\n"
  const { tarball, work } = pack(files)
  try {
    const { ok, problems } = verifyTarball(tarball)
    assert.equal(ok, false)
    assert.ok(problems.some(problem => /injected message source/u.test(problem)), problems.join('; '))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('a tarball that ships tests or bytecode fails the gate', () => {
  const files = healthy()
  files['lib/__tests__/hooks.test.js'] = 'test()\n'
  files['plugin/scripts/__pycache__/sf_shim.cpython-315.pyc'] = 'x'
  const { tarball, work } = pack(files)
  try {
    const { ok, problems } = verifyTarball(tarball)
    assert.equal(ok, false)
    assert.ok(problems.some(problem => /stray path/u.test(problem)), problems.join('; '))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('tarballEntries strips the package prefix', () => {
  const { tarball, work } = pack(healthy())
  try {
    const entries = tarballEntries(tarball)
    assert.ok(entries.includes('index.js'))
    assert.ok(!entries.some(entry => entry.startsWith('package/')))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('the marker list names the file each regression lives in', () => {
  // These markers are the release's memory: each one is a bug that reached a
  // published version, so a marker silently dropped is a bug free to return.
  const files = MARKERS.map(([file]) => file)
  assert.ok(files.includes('lib/hooks.js'))
  assert.ok(files.includes('lifecycle.js'))
  assert.ok(files.includes('index.js'))
})
