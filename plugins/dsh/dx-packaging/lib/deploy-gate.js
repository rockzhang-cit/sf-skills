/**
 * The deploy gate as a Node program, so it runs where Bash does not.
 *
 * `plugin/scripts/sf-deploy-gate` is a 705-line Bash script that blocks
 * production deploys and metadata deletes. It embeds its real logic in
 * `python3 -c` blocks and delegates command parsing to `sf_shim.py`, so the
 * Bash around them is only control flow, argument handling and the JSON the
 * hook protocol reads.
 *
 * A Windows host has no Bash, and the failure there is silent rather than
 * loud: the spawn produces empty stdout, `parseDecision` reads that as "no
 * decision", and the guarded deploy is allowed. This module keeps the gate
 * active by reproducing the control flow in Node and calling the same Python
 * helpers the upstream script calls — one implementation of the classification
 * and parsing rules, two front ends.
 *
 * Exit status is always 0: the decision travels in stdout.
 *
 * @module ./deploy-gate
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** This module's directory, so the bundle's script directory is found by default. */
const HERE = dirname(fileURLToPath(import.meta.url))

/** Emitted on every decision so a denial is never misattributed to the caller. */
export const GATE_TAG = '[salesforce-development · deploy-gate]'

/** Returned when a target flag is present but its value cannot be read. */
const UNRESOLVED_TARGET = '__sf_gate_unresolved__'

/** Returned when one command names more than one target org. */
const MULTIPLE_TARGETS = '__sf_gate_multiple__'

/**
 * Emit a decision and stop.
 * @param payload - the hook response object.
 * @returns the JSON line to print.
 */
export function decisionLine(payload) {
  return JSON.stringify(payload)
}

/**
 * A PreToolUse denial.
 * @param reason - why the action is blocked, addressed to the developer.
 * @returns the hook response object.
 */
export function denyPayload(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `${GATE_TAG} ${reason}`,
    },
  }
}

/**
 * An allow, optionally with a note for the developer.
 * @param note - the classification decision to surface, or empty.
 * @returns the hook response object.
 */
export function allowPayload(note) {
  if (note === '') return { continue: true }
  return { continue: true, systemMessage: `${GATE_TAG} ${note}` }
}

/**
 * Run a Python helper, the way the Bash script's `python3 -c` blocks do.
 * @param source - the Python program.
 * @param args - its command-line arguments.
 * @param options - `{ input }`: text fed to the program's stdin.
 * @returns stdout, trimmed; empty when Python is missing or the program failed.
 */
export function runPython(source, args, options = {}) {
  const result = spawnSync(pythonCommand(process.platform), ['-c', source, ...args], {
    encoding: 'utf8',
    input: options.input ?? '',
    timeout: 20_000,
  })
  if (result.error !== undefined || result.status !== 0) return ''
  return String(result.stdout ?? '').trim()
}

/**
 * The Python launcher for this platform, matching the rest of the port.
 * @param platform - `process.platform`.
 * @returns argv prefix.
 */
export function pythonCommand(platform) {
  return platform === 'win32' ? 'py' : 'python3'
}

/**
 * Classify a `{ "result": <org> }` document into a bucket.
 *
 * The Python program reads the document on stdin, exactly as the Bash gate
 * pipes it in, so a fixture works the same on both front ends.
 * @param orgJson - the document.
 * @param python - the Python runner (injectable for tests).
 * @returns `production` | `sandbox` | `scratch` | `trial` | `unknown`.
 */
export function classifyOrgJson(orgJson, python = runPython) {
  const bucket = python(CLASSIFY_ORG_SOURCE, [], { input: orgJson })
  return bucket === '' ? 'unknown' : bucket
}

/**
 * Whether a command carries a destructiveChanges manifest.
 * @param payload - the hook payload.
 * @param python - the Python runner.
 * @returns true when the deploy deletes metadata.
 */
export function isDestructiveDeploy(payload, python = runPython) {
  return python(DESTRUCTIVE_SOURCE, [payload]) === 'true'
}

/**
 * Whether a command actually invokes the given `sf` subcommand.
 * @param payload - the hook payload.
 * @param spec - e.g. `sf project deploy start|quick`.
 * @param python - the Python runner.
 * @returns true when the command is in first-executable position.
 */
export function commandMatches(payload, spec, python = runPython) {
  return python(COMMAND_MATCHES_SOURCE, [payload, spec]) === 'true'
}

/**
 * Whether every deploy call carries its own production confirmation.
 * @param payload - the hook payload.
 * @param scriptDir - the directory holding `sf_shim.py`.
 * @param python - the Python runner.
 * @returns true when each deploy started with `CONFIRM_PROD=1` or `--I-CONFIRM-PROD`.
 */
export function inlineConfirmation(payload, scriptDir, python = runPython) {
  return python(INLINE_CONFIRMATION_SOURCE, [payload, scriptDir]) === 'true'
}

/**
 * Resolve the target org named by one gate mode.
 *
 * An empty result means "the command names no org", which the caller resolves
 * to the configured default. It is deliberately distinct from the sentinels:
 * the Bash gate treats an unreadable flag and a bare command differently, and
 * collapsing the two would deny every deploy that relies on `target-org`.
 * @param payload - the hook payload.
 * @param scriptDir - the directory holding `sf_shim.py`.
 * @param mode - `prod-check` or `destructive`.
 * @param python - the Python runner.
 * @returns the org, empty for the default, or a sentinel when unreadable.
 */
export function extractTargetOrg(payload, scriptDir, mode, python = runPython) {
  return python(EXTRACT_TARGET_SOURCE, [payload, scriptDir, UNRESOLVED_TARGET, mode, MULTIPLE_TARGETS])
}

/**
 * The edited file path from a PostToolUse payload.
 * @param payload - the hook payload.
 * @param python - the Python runner.
 * @returns the path, or empty.
 */
export function editedFile(payload, python = runPython) {
  return python(EDITED_FILE_SOURCE, [payload])
}

/**
 * Pick one org record out of `sf org list --json` output.
 * @param orgListJson - the CLI output.
 * @param target - alias, username or org id.
 * @param python - the Python runner.
 * @returns `{ "result": <record> }`, or empty when there is no match.
 */
export function pickOrgRecord(orgListJson, target, python = runPython) {
  return python(PICK_ORG_SOURCE, [target], { input: orgListJson })
}

/** The org classifier, copied from the Bash heredoc so both front ends agree. */
const CLASSIFY_ORG_SOURCE = String.raw`
import datetime, json, sys
try:
    data = json.load(sys.stdin).get('result', {})
except Exception:
    print('unknown'); sys.exit(0)

if not data or (
    not (data.get('instanceUrl') or '')
    and not data.get('isSandbox')
    and not data.get('isScratch')
    and not data.get('isDevHub')
):
    print('unknown'); sys.exit(0)

is_sandbox = bool(data.get('isSandbox'))
is_scratch = bool(data.get('isScratch'))
instance   = (data.get('instanceUrl') or '').lower()
def _future(value):
    try:
        today = datetime.datetime.now(datetime.timezone.utc).date()
        return datetime.date.fromisoformat(str(value)[:10]) >= today
    except ValueError:
        return False
has_trial_exp = _future(data.get('trailExpirationDate') or data.get('trialExpirationDate'))
is_sandbox_host = 'test.salesforce.com' in instance or '--' in instance
TRIAL_HOST_MARKERS = (
    'orgfarm-',
    '.pc-rnd.',
    '.develop.my.salesforce.com',
    '.demo.my.salesforce.com',
    '.scratch.my.salesforce.com',
)
is_trial_host = has_trial_exp or any(m in instance for m in TRIAL_HOST_MARKERS)

if is_scratch:
    print('scratch')
elif is_sandbox or is_sandbox_host:
    print('sandbox')
elif is_trial_host:
    print('trial')
else:
    print('production')
`

/** The destructive-deploy detector. */
const DESTRUCTIVE_SOURCE = String.raw`
import json, sys
try:
    cmd = json.loads(sys.argv[1]).get('tool_input', {}).get('command', '')
except Exception:
    cmd = ''
markers = ('--pre-destructive-changes', '--post-destructive-changes', 'destructivechanges')
print('true' if any(m in cmd.lower() for m in markers) else 'false')
`

/** The command-position matcher, including its documented lexing gaps. */
const COMMAND_MATCHES_SOURCE = String.raw`
import json, re, shlex, sys
try:
    cmd = json.loads(sys.argv[1]).get('tool_input', {}).get('command', '')
except Exception:
    cmd = ''

spec = [set(p.split('|')) if '|' in p else p for p in sys.argv[2].split()]

def _basename(tok):
    base = tok.replace(chr(92), '/').rsplit('/', 1)[-1].lower()
    for ext in ('.cmd', '.exe', '.bat'):
        if base.endswith(ext):
            base = base[:-len(ext)]
    return base

_WRAPPERS = {'command', 'exec', 'builtin', 'time', 'env', 'nohup', 'setsid', 'sudo', 'nice'}
_CONTROL = {'if', 'elif', 'while', 'until', 'then', 'else', 'do'}
def _seg_matches(tokens):
    i = 0
    while i < len(tokens):
        t = tokens[i]
        if re.match('^[A-Za-z_][A-Za-z0-9_]*=', t):
            i += 1
        elif _basename(t) in _WRAPPERS or _basename(t) in _CONTROL:
            i += 1
        else:
            break
    exe = tokens[i:]
    if len(exe) < len(spec):
        return False
    exe = [_basename(exe[0])] + exe[1:]
    for tok, want in zip(exe, spec):
        if isinstance(want, set):
            if tok not in want:
                return False
        elif tok != want:
            return False
    return True

def _scan(text):
    text = text.replace(chr(36) + chr(39), chr(39)).replace(chr(36) + chr(34), chr(34))
    try:
        lex = shlex.shlex(text, posix=True, punctuation_chars=True)
        lex.whitespace_split = True
        lex.commenters = ''
        tokens = list(lex)
    except ValueError:
        flat = ' '.join(text.lower().split())
        words = sys.argv[2].split()
        head = ' '.join(words[:-1])
        return any((head + ' ' + alt).strip() in flat for alt in words[-1].split('|'))
    punct = set('();<>|&')
    seg = []
    for t in tokens:
        if not t.strip():
            continue
        if all(c in punct for c in t):
            if seg and _seg_matches(seg):
                return True
            seg = []
        else:
            seg.append(t)
    return bool(seg and _seg_matches(seg))

cleaned = cmd.replace(chr(92) + chr(10), '')
matched = _scan(cleaned) or any(_scan(line) for line in cleaned.splitlines() if line.strip())

print('true' if matched else 'false')
`

/** Whether every deploy call carries an inline production confirmation. */
const INLINE_CONFIRMATION_SOURCE = String.raw`
import json, re, sys
try:
    cmd = json.loads(sys.argv[1]).get('tool_input', {}).get('command', '') or ''
    sys.path.insert(0, sys.argv[2])
    # Same split as EXTRACT_TARGET_SOURCE: a bundle without sf_shim.py must not
    # read a bare deploy as "no inline confirmation", which asks the user to
    # confirm a production deploy that was never a production deploy.
    try:
        from sf_shim import inline_prod_confirmation, mutation_verb, scan_sf
    except ImportError:
        deploy = re.search(r'\bsf\s+project\s+deploy\s+(?:start|quick)\b', cmd)
        print('false' if deploy is None else
              ('true' if re.search(r'CONFIRM_PROD=1|--I-CONFIRM-PROD', cmd) else 'false'))
        sys.exit(0)
    calls = [c for c in scan_sf(cmd, heredoc_bodies='scan').calls
             if mutation_verb(c.argv) in ('deploy-start', 'deploy-quick')]
    print('true' if calls and all(inline_prod_confirmation(c) for c in calls) else 'false')
except Exception:
    print('false')
`

/** The target-org resolver, including its ambiguity sentinels. */
const EXTRACT_TARGET_SOURCE = String.raw`
import json, re, sys
unresolved, multiple = sys.argv[3], sys.argv[5]
try:
    cmd = json.loads(sys.argv[1]).get('tool_input', {}).get('command', '') or ''
    sys.path.insert(0, sys.argv[2])
    # The import is separated from the parse on purpose. Bundled with it, a
    # bundle that ships this gate without sf_shim.py answered "unresolved" for
    # every command — the same value an ambiguous --target-org produces — so
    # the gate denied every deploy and told the user to fix an argument that
    # was correct. Missing sf_shim is a different fact from an unreadable one.
    try:
        from sf_shim import mutation_verb, scan_sf, target_orgs
        have_shim = True
    except ImportError:
        have_shim = False
    if not have_shim:
        # The simple spellings are still decidable without the parser: a
        # literal -o/--target-org after the subcommand. Only a command this
        # cannot read is unresolved, which is what the sentinel is for.
        verb = re.search(r'\bsf\s+project\s+(deploy\s+(?:start|quick)|delete)\b', cmd)
        if verb is None:
            print(''); sys.exit(0)
        m = (re.search(r'(?:^|\s)--target-org[= ](\S+)', cmd)
             or re.search(r'(?:^|\s)-o[= ](\S+)', cmd))
        if m is None:
            print(''); sys.exit(0)
        print(m.group(1).strip('"').strip("'")); sys.exit(0)
    wanted = ('delete',) if sys.argv[4] == 'destructive' else ('deploy-start', 'deploy-quick')
    scan = scan_sf(cmd, heredoc_bodies='scan')
    calls = ([c for c in scan.calls if mutation_verb(c.argv) in wanted]
             or [c for c in scan.calls if mutation_verb(c.argv)])
    if calls:
        orgs, readable = [], True
        for call in calls:
            targets, ambiguous = target_orgs(call.argv)
            if len(targets) > 1:
                print(unresolved); sys.exit(0)
            if ambiguous:
                readable = False
                continue
            orgs.append(targets[0] if targets else '')
        if not readable:
            print(unresolved); sys.exit(0)
        orgs = list(dict.fromkeys(orgs))
        if len(orgs) > 1:
            print(multiple); sys.exit(0)
        if scan.unparsed:
            print(unresolved); sys.exit(0)
        print(orgs[0]); sys.exit(0)
    m = (re.search(r'(?:^|\s)--target-org[= ](\S+)', cmd)
         or re.search(r'(?:^|\s)-o[= ](\S+)', cmd))
    if m:
        print(m.group(1)); sys.exit(0)
    flag = re.search(r'--target-?org|--targetusername|(?:^|\s)-[ou]', cmd)
    print(unresolved if flag else '')
except Exception:
    print(unresolved)
`

/** The edited-file reader for the auto-deploy path. */
const EDITED_FILE_SOURCE = String.raw`
import json, sys
try:
    ti = json.loads(sys.argv[1]).get('tool_input', {})
    print(ti.get('file_path') or ti.get('filePath') or '')
except Exception:
    pass
`

/** Match one org record out of `sf org list --json`. */
const PICK_ORG_SOURCE = String.raw`
import json, sys
target = sys.argv[1].lower()
try:
    data = json.load(sys.stdin).get('result', {}) or {}
except Exception:
    sys.exit(0)
for rows in data.values():
    for o in rows if isinstance(rows, list) else []:
        names = (o.get('alias'), o.get('username'), o.get('orgId')) if isinstance(o, dict) else ()
        if target and target in [str(n).lower() for n in names if n]:
            print(json.dumps({'result': o}))
            sys.exit(0)
`

/**
 * The tools this gate's modes serve.
 *
 * `prod-check` and `destructive` guard a shell command; `auto-deploy` runs after
 * a file edit. A payload that matches neither is not this gate's concern.
 */
const SHELL_TOOL = 'Bash'
const EDIT_TOOL = /^(?:Edit|Write|MultiEdit)$/u

/**
 * Decide one `prod-check` invocation.
 *
 * Mirrors the Bash `prod-check` branch: self-gate to a mutating deploy, resolve
 * the target org, classify it, then deny a production target unless the command
 * carries its own confirmation. A destructiveChanges deploy to production is
 * denied outright — `sf project deploy start` with a deletion manifest is never
 * allowed there, confirmed or not.
 * @param options - `{ payload, command, commandString, scriptDir, python, runSf }`.
 * @returns the hook response object.
 */
export function decideProdCheck(options) {
  const { payload, commandString, scriptDir, matched } = options
  const python = options.python ?? runPython
  const runSf = options.runSf ?? runSfCli
  if (!matched && commandString !== undefined && !commandMatches(payload, 'sf project deploy start|quick', python)) {
    return allowPayload('')
  }
  const resolved = resolveTargetOrg(options)
  if (resolved.deny !== undefined) return denyPayload(resolved.deny)
  const org = resolved.org
  if (org === '') {
    return denyPayload("No target org configured. Run 'sf config set target-org <alias>' before deploying.")
  }
  const bucket = orgBucket(org, { scriptDir, python, runSf })
  const destructive = commandString === undefined ? false : isDestructiveDeploy(payload, python)
  if (bucket === 'production' && destructive) {
    return denyPayload(
      `BLOCKED: destructive deploy (destructiveChanges manifest) against Production org '${org}'. This DELETES metadata, and 'sf project deploy start' with destructive changes is never allowed on Production, even with CONFIRM_PROD=1. Follow the 'platform-destructive-deploy' skill: validate with 'sf project deploy validate' (it returns a job ID), confirm the deletion with the user, then promote it with 'CONFIRM_PROD=1 sf project deploy quick --job-id <id>'. Add the marker only AFTER the user has confirmed, never to pre-empt the check. If the validation ran 0 Apex tests, Salesforce won't quick-deploy it; give the user the command to run themselves.`,
    )
  }
  const confirmed = commandString === undefined ? false : inlineConfirmation(payload, scriptDir, python)
  if (bucket === 'production' && !confirmed) {
    return denyPayload(
      `BLOCKED: target org '${org}' appears to be a Production org. Production deploys must be explicitly confirmed by the developer. Recommended workflow — use the 'platform-metadata-deploy' skill's production path:
1. 'sf project deploy validate' to validate (returns a 10-day job ID)
2. confirm the target and job with the user, then promote with 'CONFIRM_PROD=1 sf project deploy quick --job-id <id>'
The 'CONFIRM_PROD=1' marker relays that already-obtained confirmation to this hook — add it only AFTER the user has confirmed, never to pre-empt the check.`,
    )
  }
  if (bucket === 'production') {
    return allowPayload(`Deploy gate: target org '${org}' classified as production — explicit confirmation present, allowing deploy.`)
  }
  if (destructive) {
    return allowPayload(
      `Deploy gate: target org '${org}' classified as ${bucket} — non-production. ⚠️ This is a DESTRUCTIVE deploy (destructiveChanges manifest) — it deletes metadata. The 'platform-destructive-deploy' skill validates the deletion set first; allowing on a non-prod org.`,
    )
  }
  return allowPayload(`Deploy gate: target org '${org}' classified as ${bucket} — non-production, allowing deploy.`)
}

/**
 * Decide one `destructive` invocation (`sf project delete`).
 * @param options - the same shape {@link decideProdCheck} takes.
 * @returns the hook response object.
 */
export function decideDestructive(options) {
  const { payload, commandString, scriptDir } = options
  const python = options.python ?? runPython
  const runSf = options.runSf ?? runSfCli
  if (!options.matched && commandString !== undefined && !commandMatches(payload, 'sf project delete', python)) {
    return allowPayload('')
  }
  const resolved = resolveTargetOrg(options)
  if (resolved.deny !== undefined) return denyPayload(resolved.deny)
  const org = resolved.org
  if (org === '') return denyPayload('No target org configured.')
  const bucket = orgBucket(org, { scriptDir, python, runSf })
  if (bucket === 'production') {
    return denyPayload(
      `BLOCKED: destructive operation against Production org '${org}'. 'sf project delete' is never allowed on Production. Use the 'platform-destructive-deploy' skill: it validates the deletion as a destructiveChanges manifest and, after the user confirms, promotes it with 'sf project deploy quick'.`,
    )
  }
  return allowPayload(`Deploy gate: target org '${org}' classified as ${bucket} — non-production, allowing destructive op.`)
}

/**
 * Resolve the org a gate should classify.
 * @param options - `{ payload, scriptDir, target, targetSet, python, runSf }`.
 * @returns `{ org }` or `{ deny }` when the target is unreadable or ambiguous.
 */
export function resolveTargetOrg(options) {
  const python = options.python ?? runPython
  const runSf = options.runSf ?? runSfCli
  let org
  if (options.targetSet === true) {
    org = String(options.target ?? '')
  } else if (options.commandString === undefined) {
    org = ''
  } else {
    org = extractTargetOrg(options.payload, options.scriptDir, options.mode, python)
    if (org === '') org = defaultOrg(runSf)
  }
  if (org === UNRESOLVED_TARGET) {
    return { deny: 'The target org of this command could not be read. Pass one literal --target-org <alias>.' }
  }
  if (org === MULTIPLE_TARGETS) {
    return { deny: 'This command deploys or deletes in more than one org. Run one command per org so each target org is checked.' }
  }
  return { org }
}

/**
 * The configured default org, or empty.
 * @param runSf - the `sf` runner.
 * @returns the alias.
 */
export function defaultOrg(runSf = runSfCli) {
  const fromEnv = process.env.SF_TARGET_ORG ?? process.env.SFDX_TARGET_ORG
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  const out = runSf(['config', 'get', 'target-org', '--json'])
  if (out === '') return ''
  return runPython(
    String.raw`
import json, sys
try:
    data = json.load(sys.stdin)
    for r in data.get('result', []):
        if r.get('name') == 'target-org':
            print(r.get('value', ''))
            break
except Exception:
    pass
`,
    [],
    { input: out },
  )
}

/**
 * The bucket for one org.
 * @param org - alias, username or id.
 * @param options - `{ scriptDir, python, runSf }`.
 * @returns the bucket.
 */
export function orgBucket(org, options) {
  const python = options.python ?? runPython
  const runSf = options.runSf ?? runSfCli
  const listed = runSf(['org', 'list', '--skip-connection-status', '--json'])
  if (listed !== '') {
    const record = pickOrgRecord(listed, org, python)
    if (record !== '') return classifyOrgJson(record, python)
  }
  const display = runSf(['org', 'display', '--target-org', org, '--json'])
  return classifyOrgJson(display, python)
}

/**
 * Run `sf` and return stdout, or empty when it fails.
 *
 * `shell: false` with the bare `sf` name. On Windows `sf` resolves to a `sf.cmd`
 * batch shim, and Node refuses to spawn that without a shell (`spawnSync
 * sf.cmd EINVAL`), while `shell: true` concatenates the arguments into a command
 * line the child re-parses — DEP0190 — so a target org containing a space or a
 * quote would split. The bare name has both properties: `spawnSync('sf', args,
 * { shell: false })` succeeds on Windows and on POSIX, and the argv stays intact.
 * @param args - CLI arguments.
 * @returns stdout.
 */
export function runSfCli(args) {
  const result = spawnSync('sf', args, { encoding: 'utf8', timeout: 60_000, shell: false })
  if (result.error !== undefined || result.status !== 0) return ''
  return String(result.stdout ?? '').trim()
}

/**
 * Read the hook payload from stdin.
 * @param read - the stdin reader (injectable for tests).
 * @returns the raw text.
 */
export function readPayload(read = () => readFileSync(0, 'utf8')) {
  try {
    return String(read() ?? '')
  } catch {
    return ''
  }
}

/**
 * Decide one `auto-deploy` invocation (a PostToolUse edit under `force-app`).
 *
 * Opt-in through `SFDX_AUTO_DEPLOY=1`, and never deploys to production or to an
 * org whose bucket is `unknown`: the convenience must not become a way to
 * bypass the production gate.
 * @param options - `{ payload, scriptDir, python, runSf }`.
 * @returns the hook response object, or undefined to stay silent.
 */
export function decideAutoDeploy(options) {
  const python = options.python ?? runPython
  const runSf = options.runSf ?? runSfCli
  if (process.env.SFDX_AUTO_DEPLOY !== '1') return undefined
  const file = editedFile(options.payload, python)
  if (file === '') return undefined
  const org = process.env.SFDX_AUTO_DEPLOY_ORG ?? defaultOrg(runSf)
  if (org === '') return undefined
  const bucket = orgBucket(org, { scriptDir: options.scriptDir, python, runSf })
  if (bucket === 'production' || bucket === 'unknown') return undefined
  const result = spawnSync(
    'sf',
    ['project', 'deploy', 'start', '--source-dir', file, '--target-org', org, '--wait', '30', '--json'],
    { encoding: 'utf8', timeout: 600_000, shell: false },
  )
  const ok = result.error === undefined && result.status === 0
  return allowPayload(
    ok
      ? `Auto-deploy: '${file}' → ${org} (${bucket}) succeeded.`
      : `Auto-deploy: '${file}' → ${org} (${bucket}) FAILED (exit ${String(result.status ?? '?')}). Fix and redeploy manually; auto-deploy will not retry.`,
  )
}

/**
 * Parse the gate's flags, as the Bash option loop does.
 * @param argv - `process.argv.slice(2)`.
 * @returns `{ command, matched, confirmed, target, targetSet, client, bad }`.
 */
export function parseGateArgs(argv) {
  const parsed = { command: argv[0] ?? 'prod-check', matched: false, confirmed: false, target: '', targetSet: false, client: 'claude', bad: '' }
  if (parsed.command !== 'prod-check' && parsed.command !== 'destructive') return parsed
  const rest = argv.slice(1)
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (token === '--matched') parsed.matched = true
    else if (token === '--confirmed') parsed.confirmed = true
    else if (token === '--target') {
      parsed.targetSet = true
      parsed.target = rest[index + 1] ?? ''
      index += 1
    } else if (token === '--client') {
      parsed.client = rest[index + 1] ?? ''
      if (parsed.client !== 'claude' && parsed.client !== 'codex') parsed.bad = `--client ${parsed.client}`
      index += 1
    } else parsed.bad = token
  }
  return parsed
}

/**
 * Decide one hook invocation and return the JSON the hook protocol reads.
 * @param options - `{ argv, payload, scriptDir, ... }`, all injectable.
 * @returns the decision line, or empty when the gate has nothing to say.
 */
export function decide(options) {
  const argv = options.argv ?? []
  const scriptDir = options.scriptDir ?? join(HERE, '..', 'plugin', 'scripts')
  const parsed = parseGateArgs(argv)
  if (parsed.bad !== '') {
    return decisionLine(denyPayload(`Unknown gate option '${parsed.bad}'; refusing to evaluate this command.`))
  }
  const payloadText = options.payload ?? readPayload()
  if (parsed.command === 'classify') {
    return classifyOrgJson(payloadText, options.python ?? runPython)
  }
  if (parsed.command === 'bucket') {
    const target = argv[1] ?? ''
    if (target === '') return ''
    return orgBucket(target, { scriptDir, python: options.python ?? runPython, runSf: options.runSf ?? runSfCli })
  }
  const toolName = toolNameOf(payloadText)
  if (parsed.command === 'auto-deploy') {
    if (!EDIT_TOOL.test(toolName)) return ''
    const response = decideAutoDeploy({ ...options, payload: payloadText, scriptDir })
    return response === undefined ? '' : decisionLine(response)
  }
  if (toolName !== SHELL_TOOL) return ''
  const commandString = commandOf(payloadText)
  const shared = {
    payload: payloadText,
    commandString,
    scriptDir,
    matched: parsed.matched,
    mode: parsed.command,
    target: parsed.target,
    targetSet: parsed.targetSet,
    python: options.python ?? runPython,
    runSf: options.runSf ?? runSfCli,
  }
  const response = parsed.command === 'destructive' ? decideDestructive(shared) : decideProdCheck(shared)
  return decisionLine(response)
}

/**
 * The tool name in a hook payload.
 * @param payload - the raw JSON.
 * @returns the name, in the Claude spelling, or empty.
 */
function toolNameOf(payload) {
  const name = fieldOf(payload, 'tool_name') ?? fieldOf(payload, 'toolName')
  return typeof name === 'string' ? name : ''
}

/**
 * The shell command in a hook payload.
 * @param payload - the raw JSON.
 * @returns the command, or undefined when the payload carries none.
 */
function commandOf(payload) {
  const inferred = inferToolName(payload)
  if (inferred !== '' && inferred !== SHELL_TOOL) return undefined
  const input = fieldOf(payload, 'tool_input') ?? fieldOf(payload, 'toolInput')
  if (input === null || typeof input !== 'object') return undefined
  const command = input.command
  return typeof command === 'string' ? command : undefined
}

/**
 * The tool name a payload implies when it does not name one.
 *
 * DSH's `tools/pre-execute` waterfall hands over the caller's own payload, which
 * may carry no `tool_name`. A payload with a `command` is a shell call; one with
 * a `file_path` is an edit. Guessing here keeps a gate that would otherwise read
 * the wrong branch from silently allowing the action.
 * @param payload - the raw JSON.
 * @returns the inferred name, or empty.
 */
function inferToolName(payload) {
  const input = fieldOf(payload, 'tool_input') ?? fieldOf(payload, 'toolInput')
  if (input === null || typeof input !== 'object') return ''
  if (typeof input.command === 'string') return SHELL_TOOL
  if (typeof input.file_path === 'string' || typeof input.filePath === 'string') return 'Edit'
  return ''
}

/**
 * Read one top-level field out of a payload.
 * @param payload - the raw JSON.
 * @param key - the field name.
 * @returns the value, or undefined.
 */
function fieldOf(payload, key) {
  try {
    const parsed = JSON.parse(String(payload ?? ''))
    return parsed === null || typeof parsed !== 'object' ? undefined : parsed[key]
  } catch {
    return undefined
  }
}
