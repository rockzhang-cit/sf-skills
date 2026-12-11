/**
 * Skills belong to the project they describe.
 *
 * A DSH profile serves every project on the machine and a plugin row mounts
 * once, so a globally registered catalog puts Salesforce instructions in front
 * of a session that is not about Salesforce. `SkillProvider.list` receives the
 * directory being listed, which is the moment the answer is knowable.
 *
 * @module dsh-sf-skills-test-project-scope
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { inSalesforceProject, projectScoped, projectScopedText } from '../project-scope.js'

/** A throwaway tree: one DX project, one directory outside it. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-scope-'))
  const project = join(root, 'sf-project')
  const nested = join(project, 'force-app', 'main')
  const other = join(root, 'other-project')
  mkdirSync(nested, { recursive: true })
  mkdirSync(other, { recursive: true })
  writeFileSync(join(project, 'sfdx-project.json'), '{"packageDirectories":[]}')
  return { root, project, nested, other, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** A provider that always answers, so the wrapper is what is under test. */
function alwaysProvider() {
  return {
    name: 'sf-test',
    list: async () => [{ name: 'a-skill' }],
    get: async () => ({ name: 'a-skill', content: 'body' }),
  }
}

test('inSalesforceProject finds the marker at or above a directory', t => {
  const files = fixture()
  try {
    assert.equal(inSalesforceProject(files.project), true)
    assert.equal(inSalesforceProject(files.nested), true, 'a nested directory must see the root marker')
    assert.equal(inSalesforceProject(files.other), false)
    assert.equal(inSalesforceProject(''), false)
    assert.equal(inSalesforceProject(undefined), false)
  } finally {
    files.cleanup()
  }
})

test('a scoped provider answers inside a project and nowhere else', async t => {
  const files = fixture()
  try {
    const scoped = projectScoped(alwaysProvider())
    assert.equal((await scoped.list({ cwd: files.nested })).length, 1, 'a DX project must see its skills')
    assert.deepEqual(await scoped.list({ cwd: files.other }), [], 'an unrelated project must see none')
    assert.ok(await scoped.get({ name: 'a-skill' }, { cwd: files.nested }))
    assert.equal(await scoped.get({ name: 'a-skill' }, { cwd: files.other }), undefined)
  } finally {
    files.cleanup()
  }
})

test('an explicit sourceDir answers everywhere', async t => {
  const files = fixture()
  try {
    // `config.sourceDir` is a deployment-time declaration: the profile serves
    // exactly this one project, so the session's directory carries no weight.
    const pinned = projectScoped(alwaysProvider(), { always: true })
    assert.equal((await pinned.list({ cwd: files.other })).length, 1)
    assert.ok(await pinned.get({ name: 'a-skill' }, { cwd: files.other }))
  } finally {
    files.cleanup()
  }
})

test('SF_SFDX_PROJECT_ROOT extends the scope to that root only', async t => {
  const files = fixture()
  const previous = process.env.SF_SFDX_PROJECT_ROOT
  try {
    process.env.SF_SFDX_PROJECT_ROOT = files.project
    const scoped = projectScoped(alwaysProvider())
    assert.equal((await scoped.list({ cwd: files.nested })).length, 1, 'a directory under the root must see its skills')
    assert.deepEqual(await scoped.list({ cwd: files.other }), [], 'a directory outside the root must see none')
    assert.deepEqual(await scoped.list({ cwd: `${files.project}2` }), [], 'a sibling with a shared prefix is not inside the root')
  } finally {
    if (previous === undefined) delete process.env.SF_SFDX_PROJECT_ROOT
    else process.env.SF_SFDX_PROJECT_ROOT = previous
    files.cleanup()
  }
})

test('the wrapper keeps the provider name it was given', () => {
  assert.equal(projectScoped(alwaysProvider()).name, 'sf-test')
})

test('projectScopedText answers per session and honors a pinned profile', () => {
  const files = fixture()
  const previous = process.env.SF_SFDX_PROJECT_ROOT
  delete process.env.SF_SFDX_PROJECT_ROOT
  try {
    const text = projectScopedText('PERSONA')
    assert.equal(text({ session: { header: { cwd: files.other } } }), '', 'an unrelated project must see no persona')
    assert.equal(text({ session: { header: { cwd: files.project } } }), 'PERSONA')
    assert.equal(text({ session: { header: { cwd: files.nested } } }), 'PERSONA', 'a nested directory is still inside')
    // A pinned profile has one project, so the answer does not depend on the session.
    assert.equal(projectScopedText('PERSONA', { always: true })({ session: { header: { cwd: files.other } } }), 'PERSONA')
  } finally {
    if (previous === undefined) delete process.env.SF_SFDX_PROJECT_ROOT
    else process.env.SF_SFDX_PROJECT_ROOT = previous
    files.cleanup()
  }
})
