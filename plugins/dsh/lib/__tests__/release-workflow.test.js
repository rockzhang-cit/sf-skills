import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The repository root, four levels above `plugins/dsh/lib/__tests__`. */
const repo = join(import.meta.dirname, '..', '..', '..', '..')

function workflow() {
  return readFileSync(join(repo, '.github', 'workflows', 'release-dsh.yml'), 'utf8')
}

test('release workflow stages with OIDC and no long-lived token', () => {
  const wf = workflow()
  assert.match(wf, /id-token: write/u)
  assert.match(wf, /npm stage publish --access public/u)
  assert.match(wf, /actions\/checkout@v6/u)
  assert.ok(!/NPM_TOKEN|npm_token/u.test(wf), 'workflow must not use a token secret')
  assert.ok(!/npm publish(?!\s+--)/u.test(wf), 'must stage, never publish directly')
})

test('release workflow runs only from a dsh-v tag or by hand', () => {
  const wf = workflow()
  assert.match(wf, /tags:\s*\['dsh-v\*'\]/u)
  assert.match(wf, /workflow_dispatch:/u)
  assert.ok(!/^\s*pull_request:/mu.test(wf), 'a pull request must never reach the registry')
})

test('release workflow verifies the packages before staging them', () => {
  const wf = workflow()
  const verify = wf.indexOf('verify-publish.mjs')
  const stage = wf.indexOf('npm stage publish')
  assert.ok(verify >= 0, 'workflow must run verify-publish.mjs')
  assert.ok(verify < stage, 'verification must precede staging')
  assert.match(wf, /node-version-file: \.nvmrc/u)
  assert.match(wf, /RELEASE_TAG: dsh-v\$\{\{ steps\.release\.outputs\.version \}\}/u)
})


test('each bundle is its own matrix job, so a failure is retryable', () => {
  const wf = workflow()
  // GitHub re-runs failed jobs, not steps. One job per bundle is what makes a
  // partial failure recoverable with "Re-run failed jobs".
  assert.match(wf, /strategy:/u)
  assert.match(wf, /fail-fast:\s*false/u)
  assert.match(wf, /matrix:\s*\n\s*bundle:\s*\$\{\{\s*fromJSON\(needs\.prepare\.outputs\.bundles\)\s*\}\}/u)
  assert.match(wf, /needs:\s*prepare/u)
  assert.match(wf, /name:\s*Stage\s+\$\{\{\s*matrix\.bundle\s*\}\}/u)
})

test('the matrix is built from bundleDirs(), not a hand-written list', () => {
  const wf = workflow()
  assert.match(wf, /bundleDirs\(\)/u, 'the prepare job must ask verify-publish for the bundles')
  assert.match(wf, /basename\(dir\)/u, 'matrix entries are bundle slugs, not absolute paths')
  assert.match(wf, /fromJSON\(needs\.prepare\.outputs\.bundles\)/u)
})

test('a manual run can target one bundle', () => {
  const wf = workflow()
  assert.match(wf, /bundle:/u)
  assert.match(wf, /ONLY_BUNDLE:/u)
  assert.match(wf, /names\.filter\(name => name === only\)/u)
})


test('a manual run can stage, so the release path is reachable without a tag', () => {
  const wf = workflow()
  const line = wf.split('\n').find(l => /DRY_RUN:/u.test(l))
  assert.ok(line, 'the workflow must define DRY_RUN')
  // `event_name != 'push'` is true for every manual run, so OR-ing it onto the
  // manual input makes dry-run unavoidable: a dispatch could never publish.
  assert.ok(
    !/event_name\s*!=\s*'push'\s*\|\|/u.test(line),
    'a manual dispatch must honour its own dry-run input instead of being forced'
  )
  assert.match(line, /inputs\.dry-run/u, 'the manual input must control DRY_RUN')
})


test('the stage job runs inside its own bundle directory', () => {
  const wf = workflow()
  assert.match(wf, /working-directory:\s*plugins\/dsh\/\$\{\{\s*matrix\.bundle\s*\}\}/u)
  assert.ok(!/require\('\.\/\$dir\/package\.json'\)/u.test(wf), 'the per-bundle job must not rebuild a path from a shell variable')
})


test('OIDC is not shadowed by a placeholder NODE_AUTH_TOKEN', () => {
  const wf = workflow()
  // A registry-url makes setup-node write an .npmrc with NODE_AUTH_TOKEN,
  // and npm then prefers that token over the OIDC exchange, so every
  // stage publish fails with E401 instead of using the trusted publisher.
  assert.ok(
    !/registry-url:/u.test(wf),
    'setup-node registry-url injects NODE_AUTH_TOKEN, which defeats trusted publishing'
  )
})
