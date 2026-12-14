# DSH 插件发布 Runbook

把 `plugins/dsh` 下的 22 个 DSH 插件发布到 npm（`@rockzhang/` 作用域）。

## 为什么用 stage publish

`npm stage publish` 不会让包立刻可安装：它把 tarball 放进一个待审队列，由维护者执行
`npm stage approve <stage-id>`（需要 2FA）后才对 `npm install` 可见。这样 CI 不需要持有
能直接发布的长期凭据，一次错误的 tag 也不会直接污染 registry。

需要 npm CLI ≥ 11.15.0、Node ≥ 22.14.0（Action 里显式安装 `npm@^11.15.0`）。

## 首次发布（必须手工做一次）

npm 的 Trusted Publishing 只能绑定**已存在**的包，所以第一个版本必须由本机执行：

```powershell
cd plugins/dsh/integration          # 对每个 bundle 重复，或写个循环
npm login                            # 账号 rockzhang，2FA 为 auth-and-writes
npm stage publish --access public
```

然后到 npmjs.com → 该包 → Settings → Trusted publishing，填写：

| 字段 | 值 |
| --- | --- |
| Publisher | GitHub Actions |
| Organization or user | `rockzhang-cit`（与 `repository.url` 大小写逐字节一致） |
| Repository | `sf-skills` |
| Workflow filename | `release-dsh.yml`（只写文件名，不含路径） |
| Environment | 留空 |
| Allowed actions | **Allow stage publish**（对应 `npm stage publish`） |

> **Allowed actions 必须选 stage publish，不是 npm publish。** 我们的 workflow 跑的是
> `npm stage publish`；只勾 “Allow npm publish” 会让 OIDC 换来的凭据没有 staging 权限。
> 两个开关相互独立，CLI 对应 `--allow-stage-publish` 与 `--allow-publish`。

也可以用 CLI 批量配置（`npm@>=11.15.0`，每个包需一次 2FA）：

```powershell
npm trust github @rockzhang/dsh-sf-integration `
  --file release-dsh.yml --repo rockzhang-cit/sf-skills `
  --allow-stage-publish --yes
```

再执行 `npm stage approve <stage-id>` 上线首个版本。**22 个包都要各自绑定一次**——
`npm trust` 与网页表单都是按包配置的，一次 workflow 运行可以发布全部 22 个包。

### 配置前必查：repository 字段

Trusted Publishing 会把 `package.json` 的 `repository.url` 与 OIDC 声明里的 GitHub 仓库
**逐字节比对**（含 owner 大小写），不一致会在 tarball 上传后以 E422 失败。生成器统一写入
`git+https://github.com/rockzhang-cit/sf-skills.git`，`publish.test.js` 会校验 22 个包全部一致。

## 此后：一条命令发布

发布流程固化为「一条命令 → 打 tag → CI 校验 → CI stage → 人工审批」：

```powershell
cd plugins/dsh
node tools/release.mjs 0.4.0        # 改版本 + 同步 pilot lib + 重新生成 + 全量测试 + 打包校验
```

`tools/release.mjs` 按顺序执行，每一步都是因为漏掉它发过坏版本：

| 步骤 | 脚本 | 漏掉会怎样 |
| --- | --- | --- |
| 统一版本 | `tools/release-version.mjs` | 22 个 `package.json` 与 `BUNDLE_VERSION` 不同步，下一次 `generate.mjs` 把改动覆盖回去 |
| 同步 pilot 运行时 | `tools/sync-lib.mjs` | pilot 的 `lib/` 副本停在旧内容；`generate.mjs` 对 pilot 提前返回，不会复制它 |
| 重新生成 | `tools/dsh-convert/generate.mjs` | 每个 bundle 的 `plugin/` 快照和 `lib/` 副本停在旧内容，tarball 与版本号不符 |
| 重生成 pilot patch | `salesforce-development/tools/generate-preset.mjs` | 预置行与上游 agent 定义不一致 |
| 共享测试 | `node --test lib/__tests__/` | `snapshot-fresh` 会在打包前抓出快照漂移 |
| pilot 测试 | `node --test salesforce-development/__tests__/` | 同上 |
| 打包校验 | `tools/release-pack.mjs` | **唯一读 tarball 而非工作区的检查** |

只校验、不重写受版本控制的文件：

```powershell
node tools/release.mjs --check
```

`--check` 跳过版本写入、`sync-lib` 与两个生成器，所以过期的快照或 `lib/` 副本会被测试**报出来**，而不是被修好。`release-pack` 仍会清理被忽略的 `__pycache__`（`.gitignore` 覆盖的构建产物，不属于工作区改动）。

### 为什么必须读 tarball

`0.3.2-local` 就是这么发出去的：工作区里修复已经在了，但 bundle 自己的
`lib/` 副本是旧的，装完仍然带着死循环。`release-pack.mjs` 解开每个 `.tgz`
并断言上一版修复过的标记仍然在：

- `lib/hooks.js` 导出 `toolResponse`（`'list' object has no attribute 'get'`）
- `lifecycle.js` 用 `kind: 'injected'` 投递（hook 自我循环）
- 投递走 `agent.inject` / `agent.followup`，不是 `agent.inbox`
- `index.js` 的 `inject` 里有 `agents`（少一个名字整行插件不激活）
- 不含 `__pycache__`、`__tests__`

`cleanBytecode()` 会在打包前删掉这些目录：`.gitignore` 管不到 `npm pack`。

### 然后是 tag

1. 提交并打 tag：

   ```powershell
   git add -A
   git commit -m "chore(dsh): release 0.4.0"
   git tag dsh-v0.4.0
   git push origin dsh-v0.4.0
   ```

2. `.github/workflows/release-dsh.yml` 在 tag `dsh-v*` 上运行：
   - `node plugins/dsh/tools/dsh-convert/verify-publish.mjs`（`RELEASE_TAG` 校验版本一致）
   - 逐个 `npm stage publish --access public`，stage id 写进 Job Summary
3. 到 Actions 页面按 Summary 里的 id 审批：

   ```powershell
   npm stage list              # 看队列
   npm stage approve <id>
   npm stage reject <id>       # 或撤回
   ```

4. 装回本机（`plugin_manager` 是唯一受支持的路径）：

   ```
   plugin_manager install_bundle { target: "@rockzhang/dsh-sf-<slug>@0.4.0" }
   ```

手动触发（`workflow_dispatch`）默认 `dry-run: true`，只跑校验不 stage，用于演练。

### 失败重试

workflow 是 **每个 bundle 一个 matrix job**（`fail-fast: false`），不是一个大循环。
某个包失败时：

- 在 Actions 页对该 run 选 **Re-run failed jobs**：只重跑失败的 matrix 项，已成功的不再
  `npm stage publish`（避免重复 stage）；
- 或手动 `Run workflow`，把 `bundle` 输入填成单个 slug（如 `commerce-b2b`），只发这一个包；
  `bundle` 留空则发全部 22 个。

`max-parallel: 4` 是刻意压低并发，减少 npm registry 与 Sigstore tlog 的限流/500。

## 什么时候会失败

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `version ... does not match the tag` | 包版本与 tag 不一致 | 统一版本后重新打 tag |
| `tarball ships no plugin/skills/` | `files` 漏了 `plugin` | 重新跑生成器 |
| `ENEEDAUTH` / `npm error 404` | 包还没创建，或 OIDC 未绑定 | 按“首次发布”手工做一次 |
| `npm error 403 ... two-factor` | 用了长期 token 直接 publish | 必须走 `npm stage publish` |

## 注意事项

- **同步上游时不要覆盖 `.github/workflows/release-dsh.yml`**：它不在 `plugins/builder` 里，
  但如果将来上游添加了同名 workflow，rebase 时要保留本分支版本。
- 22 个包共用同一版本号；`dsh-sf-salesforce-development` 的 tarball 约 12.7MB（含 50MB 解包内容的
  skill assets 与 ApexLS 服务端），发布时留意 npm 的 100MB 压缩上限。
- 每次改动 `plugins/builder/**` 后都要重跑生成器：`node plugins/dsh/salesforce-development/tools/generate-preset.mjs`
  再 `node plugins/dsh/tools/dsh-convert/generate.mjs`（`release.mjs` 已包含这两步）。

## 发布脚本清单

| 脚本 | 作用 |
| --- | --- |
| `plugins/dsh/tools/release.mjs` | 上面那一条命令；`--check` 只校验 |
| `plugins/dsh/tools/release-version.mjs` | 把版本写进 `BUNDLE_VERSION` 与 22 个 `package.json`；无参则报告 |
| `plugins/dsh/tools/release-pack.mjs` | 打包并解包校验；`--plugin <slug>` 只打一个，`--out <dir>` 保留 tarball |
| `plugins/dsh/tools/dsh-convert/verify-publish.mjs` | CI 侧的 manifest/文件清单校验 |
| `plugins/dsh/tools/dsh-convert/generate.mjs` | 从 `plugins/builder/**` 重新生成 21 个 bundle 与全部快照 |
| `plugins/dsh/tools/sync-lib.mjs` | 把共享 `lib/` 同步进 pilot（生成器负责其余 21 个） |
