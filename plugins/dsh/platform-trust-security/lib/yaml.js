/**
 * Minimal Cordis patch YAML writer.
 *
 * The preset row carries the agent's whole composition, so it is generated
 * from `agents/*.md` instead of being hand-maintained. The shapes emitted here
 * are the ones DSH's own `presets/*.patch.yml` files use: maps, sequences,
 * quoted module names, `!!js` expressions (as `{ __jsExpr }`), and multi-line
 * bodies as literal blocks.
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
  return `${spaces}${name}: ${render(value, 0).trimStart()}`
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
