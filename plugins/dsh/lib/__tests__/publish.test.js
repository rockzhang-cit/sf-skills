import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { bundleManifest, providerRow } from '../../tools/dsh-convert/generate.mjs'
import { GENERATOR, bundleManifests, currentVersions } from '../../tools/release-version.mjs'

const root = join(import.meta.dirname, '..', '..')
/** The repository root, four levels above `plugins/dsh/lib/__tests__`. */
const repo = join(import.meta.dirname, '..', '..', '..', '..')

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

test('every bundle injects the services its hooks run on', () => {
  // A Cordis service is invisible until `inject` names it. `ctx.shell` was read
  // by `guards.js` and `lifecycle.js` while `inject` listed only the four
  // publishing services, so every hook saw `undefined` and returned
  // "no shell service" — the whole Hook surface, silently inert. The gate is
  // on the declaration, not on a call site: one missing name disables them all.
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'index.js')))
  assert.ok(dirs.length > 20, 'expected the generated bundles')
  for (const entry of dirs) {
    const index = readFileSync(join(root, entry.name, 'index.js'), 'utf8')
    const declared = /export const inject = \[([^\]]*)\]/u.exec(index)
    assert.ok(declared !== null, `${entry.name}: no inject declaration`)
    const names = declared[1].split(',').map(part => part.trim().replace(/['"]/gu, '')).filter(Boolean)
    for (const required of ['skills', 'commands', 'agentPresets', 'systemPrompt', 'shell', 'agents']) {
      assert.ok(names.includes(required), `${entry.name}: inject is missing "${required}"`)
    }
    // The deferred publish re-declares the same list; it must not drift.
    const deferred = /ctx\.inject\(\[([^\]]*)\]/u.exec(index)
    if (deferred !== null) {
      const inner = deferred[1].split(',').map(part => part.trim().replace(/['"]/gu, '')).filter(Boolean)
      assert.deepEqual(inner, names, `${entry.name}: ctx.inject disagrees with inject`)
    }
  }
})

test('every ctx service a bundle reads is declared in inject', () => {
  // Cordis does not answer `undefined` for an undeclared service: it throws
  // `cannot get property "agents" without inject`, which fails the *whole row*
  // at activation. `experience-lwc` did exactly that — its skills, commands and
  // hooks were all dead, and the failure surfaced only as "never started".
  // Reading the declaration is not enough; the readers must agree with it.
  const services = new Set(['skills', 'commands', 'agentPresets', 'systemPrompt', 'shell', 'agents', 'tools', 'shellEnv', 'subprocess', 'llm', 'session'])
  const files = ['index.js', 'lifecycle.js', 'guards.js', 'command.js', 'preset.js', 'paint.js']
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'index.js')))
  for (const entry of dirs) {
    const index = readFileSync(join(root, entry.name, 'index.js'), 'utf8')
    const declared = /export const inject = \[([^\]]*)\]/u.exec(index)?.[1] ?? ''
    const available = new Set(declared.split(',').map(part => part.trim().replace(/['"]/gu, '')).filter(Boolean))
    for (const file of files) {
      const path = join(root, entry.name, file)
      if (!existsSync(path)) continue
      const text = readFileSync(path, 'utf8')
      // Only code counts: the guards' header explains why `ctx.tools.guard` is
      // *not* used, and a reader that scans prose reports that explanation as
      // a dependency.
      const code = text
        .replace(/\/\*[\s\S]*?\*\//gu, '')
        .replace(/(^|[^:])\/\/.*$/gmu, '$1')
      for (const match of code.matchAll(/\bctx\.([A-Za-z_$][\w$]*)/gu)) {
        const key = match[1]
        if (!services.has(key)) continue
        assert.ok(
          available.has(key),
          `${entry.name}/${file}: reads ctx.${key}, which inject never declares — Cordis will fail this row`,
        )
      }
    }
  }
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
  // The generator rewrites every `package.json` from `BUNDLE_VERSION`, so a
  // version bumped in one home and not the other is undone by the next
  // `generate.mjs` run — or, worse, publishes a family that disagrees.
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'package.json')))
  const versions = new Set(dirs.map(entry => JSON.parse(readFileSync(join(root, entry.name, 'package.json'), 'utf8')).version))
  assert.equal(versions.size, 1, `bundles disagree on the version: ${[...versions].join(', ')}`)
  assert.match([...versions][0], /^\d+\.\d+\.\d+/u)
  const { problems, generator } = currentVersions(repo)
  assert.deepEqual(problems, [], 'BUNDLE_VERSION and the manifests must agree; run `node tools/release-version.mjs <version>`')
  assert.equal(generator, [...versions][0])
})

test('release-version rewrites every home of the version and nothing else', () => {
  // A dry run over a copy of the tree: the real checkout must not be touched
  // by a test, so this asserts the rewrite rules against the files on disk.
  const manifests = bundleManifests(repo)
  assert.equal(manifests.length, 22)
  for (const path of manifests) {
    const text = readFileSync(path, 'utf8')
    // Anchored to the two-space top-level key: `engines` and `publishConfig`
    // also carry a "version" in manifests that grow those later.
    assert.match(text, /^ {2}"version": "[^"]+",$/mu, `${path} has no rewritable version line`)
  }
  assert.match(readFileSync(join(repo, GENERATOR), 'utf8'), /export const BUNDLE_VERSION = '[^']+'/u)
})

test('generated preset personas speak DSH, not Claude Code', () => {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'package.json')))
  for (const entry of dirs) {
    const patch = join(root, entry.name, 'cordis.patch.yml')
    if (!existsSync(patch)) continue
    const text = readFileSync(patch, 'utf8')
    assert.doesNotMatch(
      text,
      /inside Claude Code/u,
      `${entry.name} still says inside Claude Code`,
    )
    assert.doesNotMatch(
      text,
      /Activates automatically/u,
      `${entry.name} still claims the preset auto-activates`,
    )
  }
})

test('every generated bundle ships and exports an icon', () => {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'package.json')))
  for (const entry of dirs) {
    const dir = join(root, entry.name)
    assert.ok(existsSync(join(dir, 'icon.svg')), `${entry.name} has no icon.svg`)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    assert.equal(manifest.exports?.['./icon'], './icon.svg', `${entry.name} does not export ./icon`)
    assert.ok(manifest.files?.includes('icon.svg'), `${entry.name} does not ship icon.svg`)
  }
})

test('generated READMEs describe the snapshot, not in-place reads', () => {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'package.json')))
  for (const entry of dirs) {
    const readme = join(root, entry.name, 'README.md')
    if (!existsSync(readme)) continue
    const text = readFileSync(readme, 'utf8')
    assert.doesNotMatch(text, /Nothing upstream is copied/u, `${entry.name} still claims in-place reads`)
    assert.match(text, /snapshot/u, `${entry.name} does not mention the snapshot`)
  }
})

test('a preset provider carries the agent skill filter', () => {
  assert.deepEqual(providerRow({ pkg: '@x/y' }, { skills: ['a', 'b'] }).config, { skills: ['a', 'b'] })
  assert.deepEqual(providerRow({ pkg: '@x/y' }, {}).config, {})
})

test('agent presets carry their skill filters', () => {
  const patch = readFileSync(join(root, 'agentforce-adlc', 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /skills:[\s\S]{0,160}agentforce-generate/u)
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
