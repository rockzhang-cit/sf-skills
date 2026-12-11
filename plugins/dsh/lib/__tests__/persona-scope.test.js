/**
 * An agent persona belongs to the project it describes.
 *
 * `personaSection()` is registered unconditionally at activation, so a bundle
 * that publishes agents used to put every persona into every session of the
 * profile — including a session in an unrelated project that never selected
 * one. These tests exercise the generated bundle: its section text must answer
 * `''` outside a Salesforce DX project and its body inside one.
 *
 * @module dsh-sf-skills-test-persona-scope
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = join(import.meta.dirname, '..', '..')

/** A throwaway tree: one DX project, one directory outside it. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-persona-'))
  const project = join(dir, 'sf-project')
  const other = join(dir, 'other-project')
  mkdirSync(project, { recursive: true })
  mkdirSync(other, { recursive: true })
  writeFileSync(join(project, 'sfdx-project.json'), '{"packageDirectories":[]}')
  return { project, other, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Load one generated bundle and collect the persona sections it registers.
 * @param bundle - the bundle directory name.
 * @param config - the row config.
 * @returns the persona sections.
 */
async function personaSections(bundle, config = {}) {
  const module = await import(`${pathToFileURL(join(root, bundle, 'index.js')).href}?${Date.now()}`)
  const sections = []
  const ctx = {
    logger: { info() {}, warn() {} },
    effect: fn => fn(),
    on: () => () => {},
    skills: { registerProvider: () => {} },
    commands: { register: () => () => {} },
    systemPrompt: { section: section => { sections.push(section); return () => {} } },
    agentPresets: { register: async () => async () => {} },
  }
  module.apply(ctx, config)
  return sections.filter(section => /:persona:/.test(section.name))
}

test('a generated bundle hides its personas outside a Salesforce project', async () => {
  const files = fixture()
  // A machine-wide pin would make every answer unconditional; this case is
  // about the unpinned profile, so the pin must be absent while it runs.
  const previous = process.env.SF_SFDX_PROJECT_ROOT
  delete process.env.SF_SFDX_PROJECT_ROOT
  try {
    const sections = await personaSections('agentforce-adlc')
    assert.ok(sections.length >= 4, `expected the four ADLC personas, got ${sections.length}`)
    for (const section of sections) {
      assert.equal(typeof section.text, 'function', `${section.name} must answer per session`)
      assert.equal(section.text({ session: { header: { cwd: files.other } } }), '', `${section.name} leaked into an unrelated project`)
      assert.ok(section.text({ session: { header: { cwd: files.project } } }).length > 0, `${section.name} vanished inside its project`)
    }
  } finally {
    if (previous === undefined) delete process.env.SF_SFDX_PROJECT_ROOT
    else process.env.SF_SFDX_PROJECT_ROOT = previous
    files.cleanup()
  }
})

test('a pinned profile keeps its personas everywhere', async () => {
  const files = fixture()
  const previous = process.env.SF_SFDX_PROJECT_ROOT
  try {
    process.env.SF_SFDX_PROJECT_ROOT = files.project
    const sections = await personaSections('agentforce-adlc')
    assert.ok(sections.length > 0)
    for (const section of sections) {
      assert.ok(section.text({ session: { header: { cwd: files.other } } }).length > 0, `${section.name} vanished in a pinned profile`)
    }
  } finally {
    if (previous === undefined) delete process.env.SF_SFDX_PROJECT_ROOT
    else process.env.SF_SFDX_PROJECT_ROOT = previous
    files.cleanup()
  }
})
