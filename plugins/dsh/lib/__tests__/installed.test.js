/**
 * A bundle must find its resources after `npm install`.
 *
 * These run against a real tarball, installed into a directory that holds no
 * checkout: that is the only place where `repoRoot()` stops working and the
 * packaged `plugin/` snapshot is all there is.
 *
 * @module dsh-sf-skills-test-install
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dshRoot = join(import.meta.dirname, '..', '..')

/**
 * Pack one bundle and install it into a throwaway project.
 * @param name - the bundle directory name.
 * @returns the temporary project root.
 */
function installed(name) {
  const work = mkdtempSync(join(tmpdir(), 'dsh-install-'))
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const tgz = execFileSync(npm, ['pack', '--pack-destination', work, '--ignore-scripts'], {
    cwd: join(dshRoot, name),
    encoding: 'utf8',
    shell: process.platform === 'win32',
  }).trim().split(/\r?\n/u).at(-1)
  execFileSync(npm, ['init', '-y'], { cwd: work, stdio: 'ignore', shell: process.platform === 'win32' })
  execFileSync(npm, ['install', tgz, '--no-audit', '--no-fund'], {
    cwd: work,
    stdio: 'ignore',
    shell: process.platform === 'win32',
  })
  return work
}

test('an installed generated bundle resolves its own resources', { timeout: 180_000 }, () => {
  const work = installed('integration')
  try {
    const dir = join(work, 'node_modules', '@rockzhang', 'dsh-sf-integration')
    assert.ok(existsSync(join(dir, 'plugin', 'skills')), 'tarball shipped no snapshot')
    // Load the installed module and ask it where upstream lives.
    const script = `
      import { pathToFileURL } from 'node:url'
      import { join } from 'node:path'
      const base = join(process.argv[1])
      const mod = await import(pathToFileURL(join(base, 'index.js')).href)
      const lib = await import(pathToFileURL(join(base, 'lib', 'skills.js')).href)
      const upstream = mod.upstreamDir()
      console.log(JSON.stringify({
        upstream,
        inside: upstream.startsWith(base),
        skills: lib.discoverSkills(join(upstream, 'skills')).length,
      }))
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script, dir], {
      cwd: work,
      encoding: 'utf8',
    })
    const result = JSON.parse(out.trim())
    assert.equal(result.upstream, join(dir, 'plugin'))
    assert.equal(result.inside, true, 'upstream escaped the installed package')
    assert.ok(result.skills > 0, 'installed bundle discovered no skills')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
