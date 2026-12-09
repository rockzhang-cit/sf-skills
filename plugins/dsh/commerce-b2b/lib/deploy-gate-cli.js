#!/usr/bin/env node
/**
 * The `sf-deploy-gate` hook, runnable where Bash is not.
 *
 * `plugin/scripts/sf-deploy-gate` is the upstream Bash original; this is the
 * entry point `hookArgv` substitutes for it so the production-deploy and
 * metadata-delete gates stay active on a Windows host. The decision logic lives
 * in `deploy-gate.js`; this file only wires stdin, argv and stdout to it.
 *
 * Exit status is always 0: the decision travels in stdout, the way the hook
 * protocol reads it.
 *
 * @module ./deploy-gate-cli
 */

import { decide, readPayload } from './deploy-gate.js'

try {
  const line = decide({ argv: process.argv.slice(2), payload: readPayload() })
  if (line !== '') process.stdout.write(line.endsWith('\n') ? line : `${line}\n`)
} catch (error) {
  // The gate is a safety net, not a wall: an internal failure must not wedge the
  // session. Say so instead of vanishing, because a silent empty stdout is
  // exactly the failure this port exists to remove.
  process.stderr.write(`sf-deploy-gate: internal error, allowing: ${error instanceof Error ? error.message : String(error)}\n`)
  process.stdout.write('{"continue": true}\n')
}
