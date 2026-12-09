### Summary

MCP server rows are mounted once when the profile activates, so their `cwd` is fixed before any session exists. Servers that need the **session's** project root — every LSP server, anything that resolves `sfdx-project.json`, `package.json`, `go.mod`, `pyproject.toml` — cannot get it.

### Observed behaviour

A Salesforce LSP host resolves its workspace from `process.cwd()` the first time a tool needs it:

```js
function resolveWorkspace(searchFrom = process.cwd()) {
  const project = nearestSfdxProject(searchFrom)
  if (project) return { root: project, source: 'sfdx-project' }
  ...
}
```

Under DSH it reports the profile directory (or an unrelated project); under Claude Code it reports the session's project. Instrumenting the preset's config validation shows why — the decision happens with no session in scope:

```
2026-12-09T06:51:39Z salesforce-development-preset:
  projectRoot=C:\Users\rockzhang\dsh-workspaces\sf-skills
  source=session:none
  session=(none)
```

That line is written 4 seconds after DSH starts and **before the first session ever exists**. The MCP children start at the same moment:

| Process | Started |
|---|---|
| DSH host | 14:51:35 |
| `sf-lsp-host.bundled.js` | 14:51:39 |
| `sf-mcp-proxy.bundled.js` | 14:51:39 |

Changing the working directory later does not help: the host caches its resolution (`r || (r = Sn(), r)`), and `@deepseek-ai/dsh-mcp-client` exposes only `connect`/`close` — there is no reconnect, so a session-bound `cwd` can never reach a row that is already running.

### Why Claude Code does not have this problem

Claude Code spawns **one MCP process per session**, and the parent `claude` process already runs in the project directory, so the child inherits the right `cwd`. The upstream LSP code is not more careful — its assumption ("I run inside the project") simply holds there and does not hold under a profile-level singleton.

This is not a niche case: `@anthropics/claude-code#54786` reports the same class of problem from the other side (Claude Code silently ignoring a configured `cwd` on Windows), and `context-mode` had to work around DSH-style re-rooting by reading `CLAUDE_PROJECT_DIR` at startup.

### What I tried, and where each stopped

| Approach | Blocked by |
|---|---|
| Inject `cwd` into the MCP rows from the preset | `Config()` is consumed during `register` → `activate` → `mountPreset`, synchronously, with no session |
| Read `DSH_SESSION_ID` in the preset | Unset at profile activation — the only moment the preset runs |
| Decode the workspace from `~/.dsh/sessions/` directory names | Lossy: separators and literal `-` both become `-`, so `.../dsh-workspaces/sf-skills` decodes to `.../dsh/workspaces/sf/skills` |
| Fall back to "most recent session" | Activates on the profile pass and picks whichever project was touched last — a **wrong** root, which is worse than none |
| Defer the mount until a session binds | No lazy hook on the preset registry; `mountPreset` runs inside `register` |
| Wrap the server in a stdio proxy that chdirs on the first `tools/call` | Possible — the host resolves lazily — but it means reimplementing JSON-RPC framing, request correlation and lifecycle inside every plugin |

### Proposal (either)

**1. Re-mount MCP rows when a session binds**, using `session.header.cwd` as the row's `cwd`.

**2. Or expose the session cwd as a template token**, resolved at spawn:

```yaml
- id: salesforce-lsp
  name: "@deepseek-ai/dsh-mcp-client"
  config:
    command: node
    args: ["${CLAUDE_PLUGIN_ROOT}/bin/sf-lsp-host.bundled.js"]
    cwd: "${session.cwd}"     # new token, alongside ${credential:...}
```

Option 2 is the smaller change and matches how `${CLAUDE_PLUGIN_ROOT}` already works: the value is known at spawn time, which is exactly when the child needs it.

### Environment

- DSH desktop profile, Windows, Node v26.14.0
- `@deepseek-ai/dsh-mcp-client` — the row schema already accepts `cwd` and passes it to `StdioClientTransport`, so only the *value* needs a session source
- Reproduces with any MCP server that reads `process.cwd()`
