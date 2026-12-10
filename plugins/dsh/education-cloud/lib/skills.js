/**
 * Skill discovery for the Salesforce DSH bundles.
 *
 * The upstream sf-skills plugins keep their skills in `skills/<name>/SKILL.md`
 * next to `references/`, `assets/` and `scripts/`. Those trees are the single
 * source of truth and are read in place: copying 26 MB of skills into every
 * bundle would fork them on the first upstream edit.
 *
 * Two upstream conventions shape this module:
 *
 *   1. Frontmatter is YAML with quoted, folded (`>`) and literal (`|`) scalars.
 *      A regex reader that only understands `key: value` would silently drop
 *      descriptions that wrap across lines, so the parser here understands the
 *      three scalar forms the upstream files actually use.
 *   2. `description` carries routing instructions ("TRIGGER when …"), sometimes
 *      several hundred characters long. DSH puts the description verbatim in
 *      the catalog of every session, so the published text is a short summary;
 *      the full text stays reachable from the skill body's own frontmatter.
 *
 * @module dsh/lib/skills
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Routing markers that separate the capability from its invocation rules. */
const ROUTING_MARKERS = ['TRIGGER when', 'DO NOT TRIGGER when', 'Trigger when']

/** Hard cap on a published description, in characters. */
const SUMMARY_CAP = 512

/**
 * Strip a leading YAML frontmatter block.
 * @param content - raw `SKILL.md` text.
 * @returns the body with no frontmatter; an unterminated block is left alone.
 */
export function stripFrontmatter(content) {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(content)
  return (match?.[1] ?? content).trim()
}

/**
 * Split a frontmatter block into `key` and the raw lines that belong to it.
 *
 * A line belongs to the previous key when it is indented or is a continuation
 * of a `key: value` whose value was a block header (`>` / `|`).
 * @param block - frontmatter text without the `---` fences.
 * @returns ordered `[key, lines]` pairs.
 */
function splitEntries(block) {
  const entries = []
  let current
  for (const line of block.split(/\r?\n/)) {
    const pair = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line)
    if (pair !== null && (entries.length === 0 || !current?.block)) {
      current = { key: pair[1], lines: [pair[2]], block: false }
      entries.push(current)
      continue
    }
    if (current === undefined) continue
    const continuation = /^[ \t]+(.*)$/.exec(line)
    if (continuation !== null) {
      current.lines.push(continuation[1])
      if (/^[>|][+-]?\d*$/.test(current.lines[0].trim()) && current.lines.length === 1) {
        current.block = true
      }
      continue
    }
    // A new top-level key ends the block; an empty line inside a block scalar
    // is a paragraph break and is preserved.
    if (current.block && line.trim() === '') {
      current.lines.push('')
      continue
    }
    if (pair !== null) {
      current = { key: pair[1], lines: [pair[2]], block: false }
      entries.push(current)
      continue
    }
    current.block = false
  }
  return entries.map(entry => [entry.key, entry])
}

/**
 * Resolve one entry's raw lines into a plain string value.
 * @param entry - the entry produced by {@link splitEntries}.
 * @returns the scalar value.
 */
function entryValue(entry) {
  const first = entry.lines[0].trim()
  const header = /^([>|])([+-]?)$/.exec(first)
  if (header !== null) {
    const rest = entry.lines.slice(1)
    while (rest.length > 0 && rest[rest.length - 1].trim() === '') rest.pop()
    return header[1] === '>'
      ? rest.map(line => line.trim()).join(' ').replace(/\s+/g, ' ').trim()
      : rest.join('\n').trim()
  }
  if ((first.startsWith('"') && first.endsWith('"') && first.length > 1) ||
      (first.startsWith("'") && first.endsWith("'") && first.length > 1)) {
    return first.slice(1, -1)
  }
  const parts = [first, ...entry.lines.slice(1).map(line => line.trim())]
  return parts.filter(part => part !== '').join(' ').trim()
}

/**
 * Read every top-level `key: value` field a `SKILL.md` declares.
 * @param content - raw `SKILL.md` text.
 * @returns declared fields; `name` and `description` are '' when absent.
 */
export function readFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content)
  const fields = {}
  if (match !== null) {
    for (const [key, entry] of splitEntries(match[1])) {
      if (!(key in fields)) fields[key] = entryValue(entry)
    }
  }
  return { name: fields.name ?? '', description: fields.description ?? '', fields }
}

/**
 * Shorten a description for publication in the skill catalog.
 *
 * Cuts at the first routing marker and trims a dangling separator; a
 * description with no marker is returned unchanged.
 * @param description - the upstream description.
 * @returns the catalog-sized summary.
 */
export function summarizeDescription(description) {
  let summary = description
  let cut = summary.length
  for (const marker of ROUTING_MARKERS) {
    const at = summary.indexOf(marker)
    if (at !== -1 && at < cut) cut = at
  }
  if (cut < summary.length) summary = summary.slice(0, cut)
  summary = summary.trim().replace(/[\s;,:\-]+$/, '').trim()
  if (summary === '' ) return description.trim().slice(0, SUMMARY_CAP)
  return summary.slice(0, SUMMARY_CAP).trim()
}

/**
 * Read a short routing signal from a description.
 *
 * The catalog shows {@link summarizeDescription}; the skill-first routing
 * section needs a sentence short enough to mint a skill-first rule from, so it
 * cuts the summary at its first sentence boundary and a hard 160 characters.
 * @param description - the upstream description.
 * @returns the routing-sized signal.
 */
export function routingSignal(description) {
  const summary = summarizeDescription(description)
  const sentence = /^([\s\S]*?[.!?])(?=\s|$)/.exec(summary)?.[1]
    ?? summary
  return sentence.trim().replace(/[.!?]+$/u, '').slice(0, 160).trim()
}

/**
 * Read one skill directory.
 * @param dir - absolute path of the skill directory.
 * @param source - provider name recorded on the record.
 * @returns the record, or undefined when the directory is not a skill.
 */
export function readSkill(dir, source) {
  let content
  try {
    content = readFileSync(join(dir, 'SKILL.md'), 'utf8')
  } catch {
    return undefined
  }
  const { name, description } = readFrontmatter(content)
  if (name === '' || description === '') return undefined
  return {
    name,
    description,
    summary: summarizeDescription(description),
    signal: routingSignal(description),
    dir,
    content: stripFrontmatter(content),
    source,
  }
}

/**
 * Discover every skill in a plugin's `skills/` directory.
 * @param skillsDir - absolute path of the upstream `skills/` directory.
 * @param source - provider name recorded on every record.
 * @param onSkip - called with the directory name of each skipped entry.
 * @returns records sorted by directory name.
 */
export function discoverSkills(skillsDir, source, onSkip = () => {}) {
  let entries
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const records = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue
    const record = readSkill(join(skillsDir, entry.name), source)
    if (record === undefined) {
      onSkip(entry.name)
      continue
    }
    records.push(record)
  }
  return records
}

/**
 * Keep only the skills one agent declares.
 *
 * An upstream `agents/*.md` may carry `skills: a, b`; a preset provider row
 * receives that list and publishes the subset. An absent or empty list keeps
 * every skill, which is what the host row and agents without the field use.
 * @param records - records from {@link discoverSkills}.
 * @param names - the declared skill names, or undefined.
 * @param onMissing - called with each name no record carries.
 * @returns the filtered records.
 */
export function filterSkills(records, names, onMissing = () => {}) {
  if (!Array.isArray(names) || names.length === 0) return records
  const wanted = new Set(names)
  const kept = records.filter(record => wanted.has(record.name))
  const found = new Set(kept.map(record => record.name))
  for (const name of names) if (!found.has(name)) onMissing(name)
  return kept
}

/**
 * Render records as `SkillProvider` catalog items.
 * @param records - records from {@link discoverSkills}.
 * @param provider - provider name.
 * @param rank - lower rank wins inside a layer.
 * @returns catalog items.
 */
export function toProviderItems(records, provider, rank) {
  return records.map(record => ({
    name: record.name,
    description: record.summary,
    provider,
    source: provider,
    rank,
    invocation: { modelInvocable: true, userInvocable: true },
    path: join(record.dir, 'SKILL.md'),
    resourceBase: { kind: 'directory', path: record.dir },
    locator: record.dir,
  }))
}

/**
 * Resolve one catalog item to a full skill definition.
 * @param records - records from {@link discoverSkills}.
 * @param candidate - the item DSH asks for (its `locator` is the skill dir).
 * @param provider - provider name.
 * @param rank - provider rank.
 * @returns the definition, or undefined when the directory no longer exists.
 */
export function getSkill(records, candidate, provider, rank) {
  const dir = candidate?.locator
  if (typeof dir !== 'string') return undefined
  const record = readSkill(dir, provider) ?? records.find(item => item.dir === dir)
  if (record === undefined) return undefined
  return {
    name: candidate.name,
    description: record.summary,
    provider,
    source: provider,
    rank,
    invocation: { modelInvocable: true, userInvocable: true },
    path: join(dir, 'SKILL.md'),
    resourceBase: { kind: 'directory', path: dir },
    content: record.content,
    metadata: { declared: record.name, fullDescription: record.description },
  }
}
