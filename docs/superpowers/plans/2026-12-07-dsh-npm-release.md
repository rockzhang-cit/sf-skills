# DSH 插件发布到 npm（stage publish + OIDC）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `plugins/dsh` 的 22 个 bundle 成为可独立安装的 npm 包，并通过 GitHub Actions（tag 触发、OIDC、`npm stage publish`）发布到 rockzhang 的公开 npm。

**Architecture:** 生成器改为产出自包含包：共享 `lib/` 复制进每个包，上游资源快照进 `plugin/`，运行期从包自身位置解析。CI 用 OIDC 免 secret 发起 stage，人工 `npm stage approve` 上线。

**Tech Stack:** Node ≥ 22.14（`.nvmrc` v22.22.1）、npm CLI ≥ 11.15、GitHub Actions、`node --test`。

**Spec:** `docs/dsh/2026-12-07-dsh-npm-release-design.md`

## Global Constraints

- 不改上游 `plugins/builder/**`（逐字取自 spec §2）。
- 版本以 `package.json` 为准，tag 必须匹配；不自动改版本（spec §2）。
- 发布目标 `https://registry.npmjs.org`，`--access public`（spec §4/m02309）。
- CI 不持有任何长期 npm token；`permissions: { contents: read, id-token: write }`（spec §5.4）。
- `actions/checkout` 用最新 major（spec §5.4）。
- tarball 内不得出现 `C:\`、`../lib`、`plugins/builder`（spec §2 反目标）。
- 测试命令：`node --test plugins/dsh/lib/__tests__/ plugins/dsh/salesforce-development/__tests__/` 必须全绿（spec §6）。
- 所有生成文件的行尾为 LF（仓库已有 `.gitattributes`）。

## Review Focus

- **在非仓库目录安装**：包被 `npm i` 到任意 `node_modules` 后，`upstreamDir()` 不能依赖上溯四层到仓库根，否则装完即失效（最高风险，Task 3 覆盖）。
- **缺资源而非报错**：`plugin/` 未随包发布时，skills 为空、hooks 静默不挂载。要用测试断言文件存在，而不是只测不抛错（Task 4 覆盖）。
- **YAML 里的反斜杠与引号**：`${CLAUDE_PLUGIN_ROOT}/scripts/...` 写进 YAML 时若被 `scalar()` 误判为需要引号，会双重转义。要断言解析回来的字面值（Task 2 覆盖）。
- **版本漂移**：tag `dsh-v0.1.0` 与 22 个包内版本不一致时，CI 必须失败而不是发布错版本（Task 5 覆盖）。
- **静默跳过**：`npm stage publish` 失败时不能吞掉继续发下一个包，否则部分包上线、部分没上线（Task 5 覆盖）。

---

### Task 1: 生成器输出自包含包（lib 内联）

**Files:**
- Modify: `plugins/dsh/tools/dsh-convert/generate.mjs:148-166`（`bundleManifest`）
- Modify: `plugins/dsh/tools/dsh-convert/generate.mjs:565`（`files` 列表）
- Test: `plugins/dsh/lib/__tests__/publish.test.js`（Create）

**Interfaces:**
- Produces: `bundleManifest(manifest, identity, files)` 返回的 `private` 为 `false`，且含 `engines: { node: '>=22.14.0' }`。
- Produces: 每个 bundle 目录含自己的 `lib/*.js`（7 个文件），`index.js` 的 `../lib/x.js` import 在包内可解析。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { bundleManifest } from '../tools/dsh-convert/generate.mjs'

test('bundles are publishable, not private', () => {
  const manifest = bundleManifest({ version: '0.1.0', license: 'Apache-2.0' }, { pkg: 'dsh-sf-x', slug: 'x' }, ['index.js', 'lib'])
  assert.equal(manifest.private, false)
  assert.equal(manifest.engines.node, '>=22.14.0')
  assert.ok(!manifest.files.includes('..'))
})

test('every generated bundle ships its own lib', () => {
  const root = join(import.meta.dirname, '..', '..')
  for (const slug of ['commerce-b2b', 'integration', 'salesforce-code-quality']) {
    for (const file of ['skills.js', 'mcp.js', 'commands.js', 'agents.js']) {
      assert.ok(existsSync(join(root, slug, 'lib', file)), `${slug}/lib/${file} missing`)
    }
  }
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: FAIL —`assert.equal(manifest.private, false)`, actual `true`。

- [ ] **Step 3: 改 `bundleManifest` 与 `renderBundle`**

在 `bundleManifest` 中：`private: true` → `private: false`；在 `license` 之后加 `engines: { node: '>=22.14.0' }`。`renderBundle` 的 `files` 由固定数组改为过滤后写入：

```js
const files = ['index.js', 'cordis.patch.yml', 'README.md', 'locale', 'lib', 'lifecycle.js', 'guards.js', 'command.js', 'preset.js', 'plugin']
  .filter(name => existsSync(join(dir, name)))
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: PASS（2 tests）。若 `lib/` 仍缺失，检查 `renderBundle:547` 的 `cpSync` 是否在写 `files` 之前执行。

- [ ] **Step 5: 重新生成并提交**

```bash
node plugins/dsh/tools/dsh-convert/generate.mjs
git add plugins/dsh/tools/dsh-convert/generate.mjs plugins/dsh/lib/__tests__/publish.test.js plugins/dsh
git commit -m "feat(dsh): ship shared lib inside every bundle so packages are publishable"
```

---

### Task 2: MCP 路径恢复为 `${CLAUDE_PLUGIN_ROOT}` 占位

**Files:**
- Modify: `plugins/dsh/salesforce-development/tools/generate-preset.mjs`（`presetPatchRows` 的 mcp 行，line 50）
- Modify: `plugins/dsh/lib/mcp.js:95-103`（绝对路径校验）
- Test: `plugins/dsh/lib/__tests__/publish.test.js`（追加）

**Interfaces:**
- Consumes: Task 1 的 `lib/mcp.js` 已随包内联。
- Produces: 生成的 `cordis.patch.yml` 中 MCP `args` 形如 `${CLAUDE_PLUGIN_ROOT}/scripts/sf-mcp-proxy.bundled.js`，不含盘符。
- Produces: `mcpRow(server, declaration, { provider, root, config, warn })` 在 `script` 为占位符时先展开再校验。

- [ ] **Step 1: 写失败测试**

```js
test('patch declares MCP scripts portably', () => {
  const root = join(import.meta.dirname, '..', '..')
  const text = readFileSync(join(root, 'salesforce-development', 'cordis.patch.yml'), 'utf8')
  assert.ok(!/[A-Za-z]:\\/.test(text), 'absolute Windows path leaked into patch')
  assert.match(text, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/sf-mcp-proxy\.bundled\.js/)
})

test('mcpRow accepts a plugin-root placeholder script', () => {
  const row = mcpRow('x', { type: 'stdio', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/a.js'] },
    { provider: 'p', root: '/tmp/plugin', config: {}, warn: () => {}, skipScriptCheck: true })
  assert.equal(row.config.args[0], '/tmp/plugin/scripts/a.js')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: FAIL —核心断言 `!abs` 失败（patch 中仍是 `C:\Users\...`）。

- [ ] **Step 3: 让展开先于校验，并生成占位路径**

`lib/mcp.js` 中把 `const args = …map(arg => expandValue(...))` 的展开结果用于后续校验（已是如此），关键改动是把 `script` 探测从 `declaration.args` 改为展开后的 `args`；若 `script` 不绝对则保留告警但不再因占位符告警。生成侧：在 `generate-preset.mjs` 构造 `mcpRowList` 时传入 `{ skipScriptCheck: true }`，并把 args 中的 `sourceDir` 绝对前缀替换为 `${CLAUDE_PLUGIN_ROOT}`：

```js
const portable = row => ({ ...row, config: { ...row.config,
  args: row.config.args.map(a => a.startsWith(sourceDir) ? '${CLAUDE_PLUGIN_ROOT}' + a.slice(sourceDir.length) : a) } })
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: PASS（4 tests）。

- [ ] **Step 5: 重新生成并逐个校验 patch 可解析**

Run: `node plugins/dsh/salesforce-development/tools/generate-preset.mjs; node plugins/dsh/tools/dsh-convert/generate.mjs; node --test plugins/dsh/lib/__tests__/ plugins/dsh/salesforce-development/__tests__/`
Expected: 全绿，且 patch 测试中"无盘符"断言通过。

- [ ] **Step 6: 提交**

```bash
git add plugins/dsh
git commit -m "fix(dsh): emit portable CLAUDE_PLUGIN_ROOT paths for MCP servers"
```

---

### Task 3: 生成 `plugin/` 上游快照

**Files:**
- Modify: `plugins/dsh/tools/dsh-convert/generate.mjs`（`renderBundle`，line 543-568）
- Modify: `plugins/dsh/salesforce-development/tools/generate-preset.mjs`
- Test: `plugins/dsh/lib/__tests__/publish.test.js`（追加）

**Interfaces:**
- Produces: 每个 bundle 的 `plugin/` 含 `plugin.json`、`skills/`、`commands/`、`agents/`（如有）、`.mcp.json`、`scripts/`、`bin/`（如有）；pilot 另含 `hooks/hooks.json`。Task 4 的 `pluginRoot()` 直接消费该约定。

- [ ] **Step 1: 写失败测试**

```js
test('packaged snapshot carries the resources the bundle reads', () => {
  const root = join(import.meta.dirname, '..', '..')
  const snapshot = join(root, 'salesforce-development', 'plugin')
  for (const entry of ['plugin.json', 'skills', '.mcp.json', 'scripts/sf-mcp-proxy.bundled.js']) {
    assert.ok(existsSync(join(snapshot, entry)), `plugin/${entry} missing`)
  }
  const other = join(root, 'integration', 'plugin')
  assert.ok(existsSync(join(other, 'skills')), 'generated bundle snapshot missing skills')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: FAIL —`plugin/plugin.json missing`。

- [ ] **Step 3: 在 `renderBundle` 中快照上游资源**

```js
const SNAPSHOT = ['plugin.json', '.mcp.json', 'skills', 'commands', 'agents', 'hooks', 'scripts', 'bin']
for (const entry of SNAPSHOT) {
  const from = join(pluginDir, entry)
  if (existsSync(from)) cpSync(from, join(dir, 'plugin', entry), { recursive: true, force: true })
}
```

pilot 用同样的清单，在 `generate-preset.mjs` 顶部调用一次快照函数。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: PASS。

- [ ] **Step 5: 全量重生成并核对大小**

Run: `node plugins/dsh/salesforce-development/tools/generate-preset.mjs; node plugins/dsh/tools/dsh-convert/generate.mjs; git status --short | Measure-Object`
Expected: 22 个 bundle 目录均有变更；`salesforce-development/plugin/scripts` 含 2.7MB 的 `sf-mcp-proxy.bundled.js`（spec §7 预期的体积代价）。

- [ ] **Step 6: 提交**

```bash
git add plugins/dsh
git commit -m "feat(dsh): snapshot upstream resources into each bundle"
```

---

### Task 4: 运行期从包自身位置解析资源

**Files:**
- Modify: `plugins/dsh/salesforce-development/index.js:48-71`
- Test: `plugins/dsh/salesforce-development/__tests__/bundle.test.js`（追加）

**Interfaces:**
- Consumes: Task 3 交付的 `plugin/` 目录。
- Produces: `repoRoot()` 保留（仓库内开发用）；新增 `export function pluginRoot()` 返回 `join(packageDir, 'plugin')`；`upstreamDir(configured)` 默认返回 `pluginRoot()`，`config.sourceDir` 仍可覆盖。

- [ ] **Step 1: 写失败测试**

```js
test('upstreamDir defaults to the packaged plugin snapshot', () => {
  const bundle = join(import.meta.dirname, '..')
  assert.equal(upstreamDir(), join(bundle, 'plugin'))
  assert.ok(existsSync(join(upstreamDir(), 'skills')), 'plugin/skills missing from bundle')
  assert.equal(upstreamDir('relative/dir'), resolve('relative/dir'))
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test plugins/dsh/salesforce-development/__tests__/bundle.test.js`
Expected: FAIL —`upstreamDir()` 返回 `…/plugins/builder/salesforce-development`。

- [ ] **Step 3: 改 `upstreamDir` 与 `repoRoot`**

```js
export function pluginRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), 'plugin')
}
export function upstreamDir(configured) {
  return typeof configured === 'string' && configured !== ''
    ? resolve(configured)
    : pluginRoot()
}
```

`repoRoot()` 与 `UPSTREAM` 保留，仅供生成脚本与仓库内调试引用；在注释中写明"npm 安装后不可用，勿用于运行期"。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test plugins/dsh/salesforce-development/__tests__/bundle.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add plugins/dsh/salesforce-development
git commit -m "feat(dsh): resolve upstream resources from the installed package"
```

---

### Task 5: GitHub Actions 发布流水线（tag → stage publish，OIDC）

**Files:**
- Create: `.github/workflows/release-dsh.yml`
- Test: `plugins/dsh/lib/__tests__/publish.test.js`（追加——只校验 workflow 结构与约束，不联网）

**Interfaces:**
- Consumes: Task 1 的 `private: false` 与 `files`；Task 6 的包校验脚本。
- Produces: tag `dsh-v<版本>` 触发 stage；`workflow_dispatch` 支持 `dry-run`。

- [ ] **Step 1: 写失败测试**

```js
test('release workflow stages with OIDC and no long-lived token', () => {
  const wf = readFileSync(join(import.meta.dirname, '..', '..', '..', '..', '.github', 'workflows', 'release-dsh.yml'), 'utf8')
  assert.match(wf, /id-token: write/)
  assert.match(wf, /npm stage publish --access public/)
  assert.match(wf, /actions\/checkout@v\d+/)
  assert.ok(!/NPM_TOKEN|npm_token/.test(wf), 'workflow must not use a token secret')
  assert.ok(!/npm publish(?!\s+--)/.test(wf), 'must stage, never publish directly')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: FAIL —文件不存在，`readFileSync` 抛 ENOENT。

- [ ] **Step 3: 写 workflow**

```yaml
name: Release DSH plugins
on:
  push:
    tags: ['dsh-v*']
  workflow_dispatch:
    inputs:
      dry-run:
        description: 'Only verify, do not stage'
        type: boolean
        default: true
permissions:
  contents: read
  id-token: write
jobs:
  stage:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 1
      - uses: actions/setup-node@v6
        with:
          node-version-file: .nvmrc
          registry-url: https://registry.npmjs.org
      - run: npm install -g npm@^11.15.0
      - run: node plugins/dsh/tools/dsh-convert/verify-publish.mjs
```

正文还需：tag 与 22 个 `package.json` 版本比对（不一致 `exit 1`）；逐个 `npm pack --dry-run --json` 检查无 `..`/`C:\`；`dry-run` 为 false 时对每个包执行 `npm stage publish --access public`，任一失败立即 `exit 1`（不吞错）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add .github/workflows/release-dsh.yml plugins/dsh/lib/__tests__/publish.test.js
git commit -m "ci: stage-publish dsh plugins to npm with OIDC"
```

---

### Task 6: 发布前校验脚本

**Files:**
- Create: `plugins/dsh/tools/dsh-convert/verify-publish.mjs`
- Test: `plugins/dsh/lib/__tests__/publish.test.js`（追加）

**Interfaces:**
- Produces: `export function verifyBundle(dir, { expectedVersion })` 返回 `{ ok, problems: string[] }`；CLI 模式任一处 `problems` 非空则 `process.exitCode = 1`。

- [ ] **Step 1: 写失败测试**

```js
test('verifyBundle flags a private or absolute-path package', () => {
  const bad = { private: true, files: ['../lib'], version: '0.1.0' }
  const result = verifyBundleFromObject(bad, { expectedVersion: '0.1.0' })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some(p => /private/.test(p)))
  assert.ok(result.problems.some(p => /\.\./.test(p)))
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: FAIL —`verifyBundleFromObject is not a function`。

- [ ] **Step 3: 实现校验**

`verify-publish.mjs` 导出 `verifyManifest(manifest, { expectedVersion })`（纯函数，供测试）与 `verifyBundle(dir, opts)`（读盘 + 调 `npm pack --dry-run --json`）。检查项：`private === false`；`files` 无 `..`；版本等于 `expectedVersion`；`npm pack` 输出中无 `[A-Za-z]:\\`、无 `plugins/builder`、无 `node_modules`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test plugins/dsh/lib/__tests__/publish.test.js`
Expected: PASS。

- [ ] **Step 5: 对真实 22 个包跑一遍**

Run: `node plugins/dsh/tools/dsh-convert/verify-publish.mjs`
Expected: `22 bundles verified` 且 exit code 0。

- [ ] **Step 6: 提交**

```bash
git add plugins/dsh/tools/dsh-convert/verify-publish.mjs plugins/dsh/lib/__tests__/publish.test.js
git commit -m "feat(dsh): verify publishable bundles before staging"
```

---

### Task 7: 首次 OIDC 绑定与文档

**Files:**
- Modify: `plugins/dsh/README.md`
- Create: `docs/dsh/2026-12-07-npm-release-runbook.md`

**Interfaces:**
- Consumes: Task 5 的 workflow 名与包名。

- [ ] **Step 1: 用 gh 查 OIDC 前置条件**

Run: `gh api repos/rockzhang-cit/sf-skills --jq .full_name`；`npm profile get --json`
Expected: 仓库存在；`tfa.mode` 为 `auth-and-writes`（已核实），故首次发布必须人工完成。

- [ ] **Step 2: 写 runbook**

内容：① 首次 `npm stage publish --access public` 由本机执行（凭本机 npm 登录 + OTP）；② `npm stage approve <stage-id>` 上线；③ 在 npmjs.com → 包设置 → Trusted publishing 填 `rockzhang-cit/sf-skills` + `release-dsh.yml` + `stage` 环境；④ 此后打 tag 即走 OIDC；⑤ 同步上游时勿覆盖 `.github/workflows/release-dsh.yml`。

- [ ] **Step 3: 更新 README**

在 `plugins/dsh/README.md` 增加"发布"一节，链接 runbook，写明 `npm stage publish` 与 `npm stage approve` 的区别与所需 npm/Node 版本。

- [ ] **Step 4: 提交**

```bash
git add plugins/dsh/README.md docs/dsh/2026-12-07-npm-release-runbook.md
git commit -m "docs(dsh): npm release runbook and OIDC setup"
```

---

### Task 8: 端到端验证（装包，不在仓库内运行）

**Files:** 无改动；仅验证。

- [ ] **Step 1: 打包并装到临时目录**

Run: `npm pack plugins/dsh/integration --pack-destination $env:TEMP; mkdir $env:TEMP\dsh-install; cd $env:TEMP\dsh-install; npm init -y; npm i $env:TEMP\dsh-sf-integration-*.tgz`

- [ ] **Step 2: 断言包内路径自洽**

Run: `node -e "import('$env:TEMP/dsh-install/node_modules/dsh-sf-integration/index.js').then(m=>console.log(m.upstreamDir()))"`
Expected: 输出 `…\node_modules\dsh-sf-integration\plugin`，且 `fs.existsSync(join(out,'skills'))` 为 true（不在 sf-skills 仓库内）。

- [ ] **Step 3: 全套测试与 smoke**

Run: `node --test plugins/dsh/lib/__tests__/ plugins/dsh/salesforce-development/__tests__/; node plugins/dsh/tools/dsh-convert/smoke.mjs`
Expected: 测试全绿；smoke 22 bundles / 0 errors / 0 warnings。

- [ ] **Step 4: 提交（如有测试修正）**

```bash
git commit -am "test(dsh): verify installed package resolves its own resources"
```
