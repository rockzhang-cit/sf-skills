import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { bundleManifest } from '../../tools/dsh-convert/generate.mjs'

const root = join(import.meta.dirname, '..', '..')

test('bundles are publishable, not private', () => {
  const manifest = bundleManifest(
    { version: '0.1.0', license: 'Apache-2.0' },
    { pkg: '@rockzhang/dsh-sf-x', slug: 'x' },
    ['index.js', 'lib'],
  )
  assert.equal(manifest.private, false)
  assert.equal(manifest.engines.node, '>=22.14.0')
  assert.ok(!manifest.files.includes('..'))
})

test('every generated bundle ships a self-contained lib', () => {
  for (const slug of ['commerce-b2b', 'integration', 'salesforce-code-quality']) {
    for (const file of ['skills.js', 'mcp.js', 'commands.js', 'agents.js']) {
      assert.ok(existsSync(join(root, slug, 'lib', file)), `${slug}/lib/${file} missing`)
    }
  }
})

test('the pilot resolves its lib inside its own package', () => {
  const index = readFileSync(join(root, 'salesforce-development', 'index.js'), 'utf8')
  assert.ok(!/from '\.\.\/lib\//u.test(index), 'pilot still imports ../lib')
  assert.ok(existsSync(join(root, 'salesforce-development', 'lib', 'skills.js')), 'pilot/lib/skills.js missing')
})

test('no bundle imports across its package boundary', () => {
  for (const slug of ['integration', 'salesforce-code-quality', 'salesforce-development']) {
    for (const file of ['index.js', 'guards.js', 'lifecycle.js', 'paint.js']) {
      const path = join(root, slug, file)
      if (!existsSync(path)) continue
      const text = readFileSync(path, 'utf8')
      assert.ok(!/from '\.\.\//u.test(text), `${slug}/${file} imports outside its package`)
    }
  }
})

test('published manifests carry the rockzhang scope', () => {
  const onDisk = JSON.parse(readFileSync(join(root, 'integration', 'package.json'), 'utf8'))
  assert.match(onDisk.name, /^@rockzhang\/dsh-sf-/u)
  assert.equal(onDisk.private, false)
})

test('bundles never ship test files', () => {
  for (const slug of ['salesforce-development', 'integration']) {
    assert.ok(!existsSync(join(root, slug, 'lib', '__tests__')), `${slug}/lib/__tests__ must not ship`)
  }
})

test('every bundle on disk is publishable, pilot included', () => {
  const bundles = ['salesforce-development', 'integration', 'agentforce-adlc', 'service-omni']
  for (const slug of bundles) {
    const manifest = JSON.parse(readFileSync(join(root, slug, 'package.json'), 'utf8'))
    assert.match(manifest.name, /^@rockzhang\/dsh-sf-/u, `${slug} is not scoped`)
    assert.equal(manifest.private, false, `${slug} is still private`)
    assert.ok(!manifest.files.some(entry => entry.includes('..')), `${slug} ships a path outside its directory`)
  }
})

test('all bundles share one version, because one tag releases them together', () => {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'package.json')))
  const versions = new Set(dirs.map(entry => JSON.parse(readFileSync(join(root, entry.name, 'package.json'), 'utf8')).version))
  assert.equal(versions.size, 1, `bundles disagree on the version: ${[...versions].join(', ')}`)
  assert.match([...versions][0], /^\d+\.\d+\.\d+/u)
})

test('every bundle points npm at the repo that runs the release workflow', () => {
  // Trusted publishing checks the manifest's repository against the GitHub
  // repository the OIDC token names, so a missing or wrong entry rejects
  // every tokenless stage publish.
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'package.json')))
  assert.equal(dirs.length, 22)
  for (const entry of dirs) {
    const manifest = JSON.parse(readFileSync(join(root, entry.name, 'package.json'), 'utf8'))
    assert.equal(manifest.repository?.url, 'git+https://github.com/rockzhang-cit/sf-skills.git', `${entry.name} repository`)
    assert.equal(manifest.repository.directory, `plugins/dsh/${entry.name}`, `${entry.name} repository.directory`)
    assert.match(manifest.homepage ?? '', /rockzhang-cit\/sf-skills/u, `${entry.name} homepage`)
  }
})
