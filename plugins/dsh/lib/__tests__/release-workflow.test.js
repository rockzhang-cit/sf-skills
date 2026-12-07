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


test('staging one bundle never aborts the remaining bundles', () => {
  const wf = workflow()
  const stageStep = wf.slice(wf.indexOf('name: Stage the bundles'))
  assert.ok(
    /if npm stage publish/u.test(stageStep) || /(?:'npm stage publish|\|\| )/u.test(stageStep),
    'a failing bundle must be caught, because a partially trusted set would otherwise lose every later bundle'
  )
  assert.match(stageStep, /failed=\$\(\(failed \+ 1\)\)|failed=1|FAILED/u, 'the step must count failures')
  assert.match(stageStep, /exit 1/u, 'the step must still fail the job at the end when any bundle failed')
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


test('staging steps accept the absolute bundle paths bundleDirs() returns', () => {
  const wf = workflow()
  assert.ok(
    !/require\('\.\/\$dir\/package\.json'\)/u.test(wf),
    'bundleDirs() returns absolute paths, so prefixing ./ makes require fail in CI'
  )
  assert.match(wf, /require\(process\.argv\[1\] \+ '\/package\.json'\)|require\(process\.argv\[1\]/u)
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
