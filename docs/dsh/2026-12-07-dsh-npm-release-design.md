# DSH 插件发布到 npm（stage publish + OIDC）设计

## 1. 意图与动机

`plugins/dsh` 下 22 个 bundle 目前只能通过本地 `link:` 安装（`profiles/desktop/node_modules/dsh-sf-salesforce-development` 是指向工作区的 junction），别人无法安装。目标：打 tag 即发布到 `rockzhang-cit` 账号下的公开 npm registry，CI 用 OIDC（trusted publishing）免 secret，用 `npm stage publish` 把上线动作交给人工 2FA 审批。

## 2. 目标 / 非目标

**目标**
- tag `dsh-v<版本>` 触发，22 个包整批 stage，不直接上线。
- CI 不持有任何长期 npm token。
- 发布出去的 tarball 自包含：不含本机绝对路径，不依赖 `plugins/builder` 或仓库布局。

**非目标**
- 不改上游 `plugins/builder/**`。
- 不做版本自增（版本以 `package.json` 为准，tag 必须匹配）。
- 不发布到 GitHub Packages 或重命名 `@salesforce/*` 包。

**反目标（判定失败）**
- tarball 里出现 `C:\` 路径、`../lib` 引用或 `plugins/builder`。
- CI 以"直接上线"方式发布（绕过审批）。

## 3. 现状事实（已核实）

| 事实 | 位置 | 影响 |
|---|---|---|
| 22 个 `package.json` 全是 `"private": true` | `plugins/dsh/*/package.json` | 必须改 false 才能发布 |
| **22 个** index.js 全部 `import '../lib/*.js'`，但 21 个 bundle 自身没有 `lib/` | `plugins/dsh/*/index.js`；共享 `plugins/dsh/lib/` 有 7 个 .js | 发布后 import 全断（不只是 pilot） |
| `salesforce-development` 的 `"files": ["../lib", …]` 指向包外 | `salesforce-development/package.json` | npm 静默丢弃 `..`，即使补齐也无用 |
| 只有 `salesforce-development` 的 patch 含 3 处绝对路径（3 个 MCP `command.args`） | `salesforce-development/cordis.patch.yml` L125/L134/L143 | 其余 21 个无此问题 |
| 上游 `.mcp.json` 用可移植的 `${CLAUDE_PLUGIN_ROOT}` | `plugins/builder/salesforce-development/.mcp.json` | 是转换器展开成了绝对路径，属于转换缺陷 |
| `upstreamDir()` 假定 `<repo>/plugins/dsh/<bundle>/index.js` 上溯四层到仓库根 | `salesforce-development/index.js` L58-71 | npm 安装后布局不成立，安装即失败 |
| hooks/MCP 已在运行期展开 `${CLAUDE_PLUGIN_ROOT}` | `lib/lifecycle.js` L43-78、`lib/mcp.js` L30-38 | 解析设施已具备，只需源头传相对值 |
| 本机 Node v26.14.0 / npm 12.2.3 | — | 满足 stage 要求；CI 需显式固定 |
| stage 需 npm CLI ≥ 11.15、Node ≥ 22.14；新包先出 `0.0.0-stage` 占位版 | [npm staged publishing](https://docs.npmjs.com/staged-publishing) | 首次发布会出现占位版本，属预期 |

## 4. 方案（用户已选 A）

**A. 生成期改写成自包含包（已选）**
- 生成器输出相对 root 的引用，资源随 tarball 发布，运行期按包自身位置解析。
- 优点：与上游 `${CLAUDE_PLUGIN_ROOT}` 语义一致，包真正可独立安装。

备选及否决理由：
- **B. 发布前在 tarball 里打补丁**：`./scripts` 相对包而非 cwd，仍需 `import.meta.url` 解析，绕回 A 的解析逻辑，且补丁脚本本身脆弱。
- **C. 不发布、只走本地 link**：与"发到公开 npm"的决定冲突。

## 5. 设计

### 5.1 包内布局（22 个统一）

```
dsh-sf-<slug>/
  package.json        private:false, files 显式列举
  index.js            import 走 ./lib
  presets.js          或 preset.js（仅 salesforce-development）
  cordis.patch.yml    无绝对路径
  lib/                内联的共享运行时代码
  plugin/             上游资源：skills/ commands/ agents/ scripts/ bin/ .mcp.json plugin.json
  locale/ icon.svg
```

`plugin/` 是新增的"上游快照"。生成时从 `plugins/builder/<slug>/` 复制所需子目录；不复制则安装后读不到 skills 与 hooks。

### 5.2 路径解析改为包内相对

- `upstreamDir()`：默认从"上溯仓库根 + `plugins/builder`"改为 `join(packageDir, 'plugin')`，其中 `packageDir = dirname(fileURLToPath(import.meta.url))`。保留 `config.sourceDir` 覆盖，仓库内开发时仍可指向 `plugins/builder`。
- `generate.mjs` 的 MCP 渲染：不再调用 `realpath` 展开，而是输出 `${CLAUDE_PLUGIN_ROOT}/scripts/...` 占位；`lib/mcp.js` 已能展开，只需把 root 传成 `packageDir/plugin`。
- `lib/hooks.js` 的 guard 脚本定位同理，root 用包内 `plugin/`。

### 5.3 package.json

- `private` → `false`；新增 `engines: { node: ">=22.14.0" }`。
- `files` 改为显式列举 `["lib", "plugin", "cordis.patch.yml", "index.js", "presets.js", "locale", "icon.svg"]`（按实际存在的文件逐个列出，不写通配）。
- `repository`、`homepage`、`bugs` 指向 fork，避免 npm 上误导。

### 5.4 GitHub Actions

新建 `.github/workflows/release-dsh.yml`：
- 触发：`push` tag `dsh-v*`，加 `workflow_dispatch`（dry-run 输入）。
- `actions/checkout@v6`（当前最新 major），`fetch-depth: 1`。
- `node-version-file: .nvmrc`（v22.22.1）并显式 `npm install -g npm@^11.15` 或改用满足版本的 node；**CI 固定版本，避免 stage 子命令缺失**。
- `permissions: { contents: read, id-token: write }` —— OIDC 必需。
- 步骤：校验 tag 与 22 个版本一致 → `npm pack --dry-run` 逐个检查 → `npm stage publish --access public` 逐个 → 汇总 stage-id 写入 job summary。
- 不加 `NPM_TOKEN`；失败即整个 job 红，不静默跳过。

### 5.5 首次发布的 OIDC 绑定

trusted publishing 需要包在 npmjs.com 上先存在并绑定 GitHub 仓库/工作流，而**新包首次发布无法用 OIDC 绑定**。因此第一次由维护者手动 `npm publish --access public`（或 `npm stage publish`）建立包，再在 npm 设置里加 trusted publisher（repo `rockzhang-cit/sf-skills`，workflow `release-dsh.yml`）。此后全部走 OIDC。这一步写进 README，不自动化。

## 6. 验证计划

1. 本地 `node --test plugins/dsh/lib/__tests__/ plugins/dsh/salesforce-development/__tests__/` 全绿。
2. `npm pack --dry-run --json` 对 22 个包检查：无 `..`、无 `C:\`、`lib/` 与 `plugin/` 文件数符合预期。
3. 在临时目录 `npm i <tarball>` 后以本地 dsh 加载，确认 skills/preset/commands 可用、`upstreamDir()` 解析成功。
4. `smoke.mjs` 仍是 22 bundle / 0 warning。

## 7. 风险

- **OIDC 首次绑定**必须人工完成，流水线首跑前 npm 上必须有包。
- **stage 审批**是人工的，发起后包不会立刻可装；这是刻意的安全属性。
- **仓库是 forcedotcom/sf-skills 的 fork**：trusted publisher 要绑定到 fork 仓库；若之后同步上游，注意不要覆盖 workflow 文件。
- 内联 `plugin/` 会让 tarball 变大（`sf-mcp-proxy.bundled.js` 2.7MB、`sf_context.py` 808KB），仅 `salesforce-development` 明显。

## 8. 留给实施者

- `npm stage publish` 的确切开关（`--access`、`--provenance`）以 CI 实际 npm 版本 `--help` 为准。
- 22 个 bundle 的 `lib/` 内联：共享 7 个文件按需复制进每个包（已验证 21 个内容一致，pilot 走同一份共享 lib，无需分叉）。
- 是否加 `dist-tag`（例如 `--tag next` 供预发布）。
