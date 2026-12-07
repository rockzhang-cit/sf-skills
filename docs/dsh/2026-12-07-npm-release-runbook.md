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

## 此后：打 tag 即发布

发布流程固化为“打 tag → CI 校验 → CI stage → 人工审批”：

1. 把 22 个 `package.json` 的 `version` 改成同一个版本（`verify-publish.mjs` 会强制一致）。
   上游每个 Claude 插件各有版本号，转换时**不继承**，一律取 `generate.mjs` 的 `BUNDLE_VERSION`：
   22 个 bundle 是一族包，版本错配正是 DSH 加载时要防的问题，而一次 tag 会同时发布全部 22 个。
2. 提交并打 tag：

   ```powershell
   git tag dsh-v0.2.0
   git push rockzhang dsh-v0.2.0
   ```

3. `.github/workflows/release-dsh.yml` 在 tag `dsh-v*` 上运行：
   - `node plugins/dsh/tools/dsh-convert/verify-publish.mjs`（`RELEASE_TAG` 校验版本一致）
   - 逐个 `npm stage publish --access public`，stage id 写进 Job Summary
4. 到 Actions 页面按 Summary 里的 id 审批：

   ```powershell
   npm stage list              # 看队列
   npm stage approve <id>
   npm stage reject <id>       # 或撤回
   ```

手动触发（`workflow_dispatch`）默认 `dry-run: true`，只跑校验不 stage，用于演练。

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
  再 `node plugins/dsh/tools/dsh-convert/generate.mjs`。
