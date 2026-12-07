/**
 * Minimal Cordis patch YAML writer and reader.
 *
 * The preset row carries the agent's whole composition, so it is generated
 * from `agents/*.md` instead of being hand-maintained. The shapes emitted here
 * are the ones DSH's own `presets/*.patch.yml` files use: maps, sequences,
 * quoted module names, `!!js` expressions (as `{ __jsExpr }`), and multi-line
 * bodies as literal blocks.
 *
 * {@link parse} reads back exactly the subset {@link render} writes. It exists
 * because the emitter's own indentation is the one thing unit tests could not
 * otherwise check: DSH refuses a whole overlay on a parse error, and a body
 * emitted one column too far left is invisible in the object graph.
 *
 * @module ./yaml
 */

/** Plain scalars YAML would read back as something other than a string. */
const RESERVED = /^(?:true|false|null|~|yes|no|on|off|\d+(?:\.\d+)?|-\d+(?:\.\d+)?)$/iu

/**
 * Quote a scalar only when YAML would otherwise misread it.
 * @param value - a string, number, boolean, or null.
 * @returns the YAML text for the scalar.
 */
export function scalar(value) {
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  const text = String(value)
  const unsafe = text === ''
    || RESERVED.test(text)
    || /^[-?:,[\]{}#&*!|>'"%@`\s]/u.test(text)
    || /[,[\]{}]/u.test(text)
    || /:\s|\s#|\s$/u.test(text)
    // A colon followed by a space starts a mapping (`args:`), which is why
    // plain values never contain ": ". A Windows drive (`C:/Users/...`) is a
    // colon with no space and stays plain — quoting every path instead would
    // double every backslash in the generated patch for no gain.
    || /:\s/u.test(text)
    || text.includes('\n')
  return unsafe ? JSON.stringify(text) : text
}

/**
 * Whether a multi-line string can be written as a literal block.
 * @param text - the candidate string.
 * @returns true when every line is plain printable text without a CR.
 */
function literalable(text) {
  return text !== ''
    && !text.includes('\r')
    && text.split('\n').every(line => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(line))
}

/**
 * Render a multi-line string as a literal block.
 * @param text - the string.
 * @param pad - indentation of the block marker.
 * @returns YAML text.
 */
function literal(text, pad) {
  const body = text.split('\n').map(line => (line === '' ? '' : `${pad}    ${line}`)).join('\n')
  return `${pad}|-\n${body}`
}

/**
 * Render a value as a YAML node at a given indentation.
 * @param value - any JSON-like value; `{ __jsExpr }` becomes `!!js <expr>`.
 * @param indent - number of leading spaces for this node.
 * @returns YAML text without a trailing newline.
 */
export function render(value, indent = 0) {
  const pad = ' '.repeat(indent)
  if (value !== null && typeof value === 'object' && typeof value.__jsExpr === 'string') {
    return `${pad}!!js ${value.__jsExpr}`
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]`
    return value.map(item => {
      if (item !== null && typeof item === 'object' && !Array.isArray(item) && typeof item.__jsExpr !== 'string') {
        const entries = Object.entries(item)
        if (entries.length === 0) return `${pad}- {}`
        const [first, ...rest] = entries
        const head = entry(first[0], first[1], indent + 2)
        const tail = rest.map(([key, item2]) => entry(key, item2, indent + 2)).join('\n')
        return `${pad}- ${head.slice(indent + 2)}${tail === '' ? '' : `\n${tail}`}`
      }
      if (Array.isArray(item)) return `${pad}-\n${render(item, indent + 2)}`
      if (typeof item === 'string' && literalable(item) && item.includes('\n')) return `${pad}-\n${literal(item, indent + 2)}`
      return `${pad}- ${scalar(item)}`
    }).join('\n')
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
    if (entries.length === 0) return `${pad}{}`
    return entries.map(([key, item]) => entry(key, item, indent)).join('\n')
  }
  if (typeof value === 'string' && literalable(value) && value.includes('\n')) return literal(value, pad)
  return `${pad}${scalar(value)}`
}

/**
 * Render one `key: value` mapping entry.
 * @param key - the mapping key.
 * @param value - the mapped value.
 * @param pad - indentation of the key.
 * @returns YAML text.
 */
function entry(key, value, pad) {
  const spaces = ' '.repeat(pad)
  const name = scalar(key)
  if (value !== null && typeof value === 'object' && typeof value.__jsExpr !== 'string'
    && (Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0)) {
    return `${spaces}${name}:\n${render(value, pad + 2)}`
  }
  // The value of a `key:` line starts at `pad + 2`, so a literal block's body
  // must be indented from there — trimming `render(value, 0)` would leave the
  // body at column 0 and the document would no longer parse.
  return `${spaces}${name}: ${render(value, pad + 2).slice(pad + 2)}`
}

/**
 * Whole patch file for the bundle.
 * @param rows - `insert` rows, each `{ id, name, config }`.
 * @param header - comment lines written before the document.
 * @returns YAML text ending with a newline.
 */
export function patchFile(rows, header = []) {
  const comments = header.map(line => (line === '' ? '#' : `# ${line}`)).join('\n')
  return `${comments === '' ? '' : `${comments}\n`}${render([{ insert: rows }])}\n`
}

/**
 * One line of a block literal or a quoted multi-line scalar.
 * @param line - the raw line.
 * @returns the line without its indentation.
 */
function content(line) {
  return line.replace(/^ +/u, '')
}

/**
 * Read a `|-` block starting at `index`, consuming its body lines.
 * @param lines - every line of the document.
 * @param index - index of the line after the block marker.
 * @param indent - the column the body's content starts at.
 * @returns `{ value, next }`.
 */
function block(lines, index, indent) {
  const body = []
  let current = index
  // The body's own indentation is set by its first non-empty line; only that
  // much is structural. Trimming every line instead would flatten the leading
  // spaces an ASCII table or a nested list in the body relies on.
  let bodyIndent = null
  while (current < lines.length) {
    const line = lines[current]
    const blank = line.trim() === ''
    if (!blank && bodyIndent === null) {
      if (indentOf(line) < indent) break
      bodyIndent = indentOf(line)
    }
    if (!blank && indentOf(line) < (bodyIndent ?? indent)) break
    body.push(blank ? '' : line.slice(Math.min(bodyIndent ?? indent, indentOf(line))))
    current += 1
  }
  while (body.length > 0 && body.at(-1) === '') body.pop()
  return { value: body.join('\n'), next: current }
}

/**
 * Count the leading spaces of a line.
 * @param line - the line.
 * @returns the indentation.
 */
function indentOf(line) {
  return line.length - line.replace(/^ */u, '').length
}

/**
 * Split `key: rest` at the first colon outside a quoted key.
 * @param text - a mapping line without indentation.
 * @returns `{ key, rest }`.
 */
function splitKey(text) {
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1)
    const raw = JSON.parse(text.slice(0, end + 1))
    return { key: raw, rest: text.slice(end + 1).replace(/^:/u, '').trim() }
  }
  // A single-quoted key such as `'on':` is a plain string key, not the
  // characters with the quotes still on them.
  if (text.startsWith("'")) {
    const end = text.indexOf("'", 1)
    const raw = text.slice(0, end + 1).slice(1, -1).replaceAll("''", "'")
    return { key: raw, rest: text.slice(end + 1).replace(/^:/u, '').trim() }
  }
  const at = text.indexOf(':')
  return { key: text.slice(0, at).trim(), rest: text.slice(at + 1).trim() }
}

/**
 * Read a flow sequence such as `['dsh-v*', main]`.
 *
 * JSON.parse is not enough: YAML flow sequences leave plain scalars unquoted
 * and use single quotes, and a workflow trigger written both ways must read.
 * @param text - the value, starting at `[`.
 * @returns the parsed array.
 */
function flowSequence(text) {
  let close = text.indexOf(']')
  if (close < 0) close = text.length
  // Anything after the closing bracket means the line was two nodes spliced
  // together, which is never valid YAML; reading it quietly hides the error.
  const tail = text.slice(close + 1).trim()
  if (tail !== '' && tail !== '#' && !tail.startsWith('# ')) {
    throw new Error(`yaml: unexpected text after a flow sequence: ${tail}`)
  }
  const inner = text.slice(1, close).trim()
  if (inner === '') return []
  const items = []
  let current = ''
  let quote = ''
  for (const character of inner) {
    if (quote !== '') {
      current += character
      if (character === quote) quote = ''
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      current += character
      continue
    }
    if (character === ',') {
      items.push(current)
      current = ''
      continue
    }
    current += character
  }
  items.push(current)
  return items.map(item => {
    const token = item.trim()
    if (token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1).replaceAll("''", "'")
    if (token.startsWith('"') && token.endsWith('"')) return JSON.parse(token)
    if (token === 'null' || token === '~') return null
    if (token === 'true' || token === 'false') return token === 'true'
    if (/^-?\d+(?:\.\d+)?$/u.test(token)) return Number(token)
    return token
  })
}

/**
 * Fold a block literal or inline scalar into a JavaScript value.
 * @param rest - text after `key:` or `- `.
 * @param lines - every line of the document.
 * @param index - the line's own index.
 * @param parentIndent - indentation that a block body must exceed.
 * @returns `{ value, next, node }`, where `node` is true when the value is a
 * child collection that starts on later lines.
 */
function value(rest, lines, index, parentIndent) {
  if (rest === '|-' || rest === '|') {
    const read = block(lines, index + 1, parentIndent)
    return { value: read.value, next: read.next }
  }
  if (rest === '') return { value: null, next: index + 1, node: true }
  if (rest.startsWith('[]')) return { value: [], next: index + 1 }
  if (rest.startsWith('{}')) return { value: {}, next: index + 1 }
  if (rest.startsWith('!!js ')) return { value: { __jsExpr: rest.slice(5).trim() }, next: index + 1 }
  if (rest.startsWith('[')) return { value: flowSequence(rest), next: index + 1 }
  if (rest.startsWith("'") && rest.endsWith("'") && rest.length > 1) {
    return { value: rest.slice(1, -1).replaceAll("''", "'"), next: index + 1 }
  }
  if (rest.startsWith('"')) return { value: JSON.parse(rest), next: index + 1 }
  if (rest === 'null') return { value: null, next: index + 1 }
  if (rest === 'true' || rest === 'false') return { value: rest === 'true', next: index + 1 }
  if (/^-?\d+(?:\.\d+)?$/u.test(rest)) return { value: Number(rest), next: index + 1 }
  return { value: rest, next: index + 1 }
}

/**
 * Parse the indentation-sensitive subset {@link render} writes.
 *
 * Supported: block maps, block sequences (including sequences of maps written
 * as `- key: value`), `|-` literal blocks, JSON-quoted scalars, inline flow
 * arrays of scalars, `!!js` expressions, and comments.
 * @param text - the patch file contents.
 * @returns the parsed document.
 */
export function parse(text) {
  const lines = String(text).split(/\r?\n/u)
  let index = 0
  const skip = () => {
    while (index < lines.length && (lines[index].trim() === '' || lines[index].trimStart().startsWith('#'))) index += 1
  }

  /**
   * Parse a block node whose children are indented past `indent`.
   * @param indent - indentation of the node's parent.
   * @returns the node value.
   */
  const node = indent => {
    skip()
    if (index >= lines.length) return null
    const line = lines[index]
    const own = indentOf(line)
    if (own <= indent) return null
    if (content(line).startsWith('- ') || content(line) === '-') return sequence(own)
    return mapping(own)
  }

  /**
   * Whether a plain scalar names a mapping (`key: rest` or `key:`), which is
   * what YAML means by a colon followed by a space or the end of the line.
   * `C:/x.js` has a colon but stays a scalar.
   * @param text - the scalar text.
   * @returns true when it is `key: value`.
   */
  const isMapping = text => /^"(?:[^"\\]|\\.)*"\s*:/u.test(text) || /^(?:[^"\\]|\\.)*:(\s|$)/u.test(text)

  /** Parse a block sequence at `own`. */
  const sequence = own => {
    const items = []
    while (true) {
      skip()
      if (index >= lines.length) break
      const line = lines[index]
      if (indentOf(line) !== own) {
        if (indentOf(line) < own) break
        throw new Error(`yaml: unexpected indentation at line ${index + 1}`)
      }
      const text = content(line)
      if (!text.startsWith('-')) break
      if (text === '-') {
        index += 1
        items.push(node(own))
        continue
      }
      // `- key: value` starts a mapping whose keys sit at `own + 2`.
      const itemText = text.slice(1).trimStart()
      const keyPad = own + (text.length - itemText.length)
      if (itemText.startsWith('{') && itemText.endsWith('}')) {
        index += 1
        items.push({})
        continue
      }
      // A JSON-quoted scalar is a plain item, never a mapping key: only split
      // when the item really is `key: value` (`- k: v`), not `- C:/x.js`.
      if (!isMapping(itemText)) {
        const read = value(itemText, lines, index, own)
        index = read.next
        items.push(read.value)
        continue
      }
      // Rewrite the line as a mapping at keyPad and parse the whole map.
      lines[index] = ' '.repeat(keyPad) + itemText
      items.push(mapping(keyPad))
    }
    return items
  }

  /** Parse a block mapping at `own`. */
  const mapping = own => {
    const map = {}
    while (true) {
      skip()
      if (index >= lines.length) break
      const line = lines[index]
      const lineIndent = indentOf(line)
      if (lineIndent < own) break
      if (lineIndent > own) throw new Error(`yaml: all mapping items must start at the same column at line ${index + 1}`)
      const text = content(line)
      if (text.startsWith('-')) break
      const { key, rest } = splitKey(text)
      const read = value(rest, lines, index, own)
      if (read.node === true) {
        index = read.next
        const child = node(own)
        map[key] = child === null ? null : child
        continue
      }
      map[key] = read.value
      index = read.next
    }
    return map
  }

  return node(-1)
}
