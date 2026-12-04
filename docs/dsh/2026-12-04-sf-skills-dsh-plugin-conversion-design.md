# sf-skills → DSH 插件转换设计

日期：2026-12-04
状态：待你确认后进入计划阶段

## 1. 意图

sf-skills 仓库现有 22 个 Claude Code 插件（`plugins/builder/<name>/`，同时带 `.codex-plugin` 清单），
每个插件把一批 Salesforce skill、斜杠命令、子 agent、hooks、MCP server 和 userConfig 打包在一起。
目标是在同一个仓库里给出对应的 **DSH 插件（bundle）**，让 DSH 用户能像用 Claude Code 那边一样按插件
开启/关闭能力，并且分组方式沿用 marketplace 里的业务分组（你已选定）。

这不是"把 22 个插件塞进一个 DSH 包"：每个 sf 插件对应一个 DSH bundle，外加一个以该插件命名的
agent preset，切换 agent 就等于切换插件能力集。

## 2. 目标 / 非目标

目标
- 22 个 sf 插件各自产出一个 DSH bundle 包，放进本仓库并可用 `plugin_manager install_bundle` 直接安装。
- 每个 bundle 在 DSH Plugins 页可见（标题、描述、图标、详情页）。
- 组件映射完整：skills、commands、agents、hooks、MCP servers、userConfig 六类都有确定的落地位置。
- 先在 `salesforce-development`（最大、六类组件齐全）上做完整体样例，验证通过后再批量做其余 21 个。

非目标
- 不改造 sf-skills 现有的 Claude/Codex 产物，`.claude-plugin`、`.codex-plugin` 原样保留。
- 不移植遥测上传（`telemetry-flush.js` 默认就发到 Salesforce 的 O11y，转换版默认关闭，见 §6.5）。
- 不重写 Python hook 的业务逻辑（`sf_context.py` 78 万字符）；第一版原样调用。
- 不做客户端 UI 插件（不往 Web GUI 塞自定义面板）。

反目标（技术做成了也算失败）
- 把所有插件的 skill 都挂到同一个 agent 的上下文里，导致目录爆炸、模型选错 skill。
- 复制 26 MB 的 skill 内容、19 MB 的 apex-ls 进包，造成两份真相，sf-skills 更新后 DSH 侧过期。
- 绕过 `plugin_manager` 手改 profile 的 package.json / cordis.patch.yml。

## 3. 约束

- 转换产物必须放在仓库内（你已选定），并与 `.claude-plugin`、`.codex-plugin` 并列。
- DSH 的 skill 文件系统 provider 只扫描**根目录下一层** `<root>/<name>/SKILL.md`；插件里的 `skills/<name>/SKILL.md`
  布局不会被自动发现，必须显式注册 skill 根。
- `cordis.patch.yml` 里给已有 row 打补丁时 `config` 是整体替换，不是深合并。
- 安装时 `install_bundle` 返回的 `application` 才是权威状态；已存在的旧会话保留启动时的插件版本，验证要在新会话里做。
- 本机环境（已实测）：python3 3.15.2 可用，node v26.14.0 可用，sf CLI 2.159.7 可用（`C:\Users\rockzhang\.bun\bin\sf.exe`）。
- Windows 下 hook 命令是 bash 风格（`scripts/sf-context`、`bin/lsp-precheck` 均为 bash 脚本）。DSH 侧一律走 `spawn`
  直接调 `python3 <abs>/sf_context.py`，不经过 bash。

## 4. 候选方案与取舍

**A. 每个插件 = 一个 bundle + 一个 agent preset（已选定）**
每个 bundle 由两部分组成：(1) 一个 host 插件，注册该插件的 skill 根、斜杠命令、hooks 对应的拦截器、
MCP server 行；(2) 一个 `@deepseek-ai/dsh-agent-preset` 行，preset 内只挂该插件的 skills/工具。
代价：包结构比 B 复杂，每个插件多一个 preset；收益：与 Claude Code 的插件语义最接近，
上下文隔离（选哪个 agent 就只带哪个插件的 skill），且预设可以互相叠加（一份基础 preset + 一份插件 preset）。

**B. 每个插件 = 一个只加 skill 根的 bundle（未选）**
最省事，但全部 22 个插件的 skill 会挤进同一个上下文，hooks 只能做成全局守卫，丢掉了"按插件开关"的粒度。

**C. 按 marketplace 分组压成几个大 bundle（未选）**
包数少、安装快，但缩放粒度变粗，与你选定的"按插件分组"不一致，后面单个插件升级要动大包。

## 5. 包结构（方案 A 落地）

```
sf-skills/
  .claude-plugin/                 # 原样保留
  .codex-plugin/                  # 原样保留
  plugins/
    builder/<name>/               # 原样保留（Claude/Codex 源）
    dsh/
      salesforce-development/     # 第一个完整样例
        package.json
        cordis.patch.yml
        index.js                  # host 插件：skill 根、命令、拦截器
        lib/…                     # 命令实现、hook 适配器
        locale/en.json, zh.json   # meta.title / description / detail
        icon.svg
        docs/DETAIL.md
      <其余 21 个>/
```

**为什么 skill 不复制。** 每个 bundle 的 host 插件用 `ctx.skills.registerProvider(...)` 把
`plugins/builder/<name>/skills` 注册为一个 skill 根，DSH 直接读源目录。理由：26 MB 内容只有一份真相、
sf-skills 更新不必同步；与"仓库内放置"的决定一致。

**风险与缓解（重要）。** Claude 格式的 `description` 里混着 `TRIGGER when …` / `DO NOT TRIGGER when …` 这类
路由指令（实测确实存在），DSH 的 skill 目录会把它们当摘要发给模型，让"何时用哪个 skill"的判断被双重驱动，
与 DSH 自己的 skill 调用规则冲突。第一版用 provider 在读取时**只清理 description 文本**
（保留 `name` 与正文，正文里的交叉引用路径保持不变，因为源目录结构没动），不写回源文件。
在试点里对比"清理 / 不清理"两次目录效果再定。

## 6. 组件映射

### 6.1 skills
- 源：`plugins/builder/<name>/skills/<skill>/SKILL.md`（38 个，含 3015 个文件、26 MB assets/references/scripts）。
- 目标：host 插件里 `ctx.skills.registerProvider({...})`，根指向源目录，provider 名取插件名。
- 清理规则（第一版）：description 截到第一处 ` TRIGGER when` / ` DO NOT TRIGGER when` / ` Trigger when` 之前，
  其余字段原样。`metadata`、正文、支持文件不动。
- 交叉引用如 `../platform-data-manage/SKILL.md` 在源结构下继续有效。
- 验收：新会话里模型能通过 skill 工具列出 38 个 skill，且 `using-superpowers` 一类的现有 skill 不受影响。

### 6.2 commands（14 个，斜杠命令）
- 源：`commands/*.md`，frontmatter `description` + `allowed-tools`，正文是给模型看的提示词
  （例：`/org` 要求模型读已经画好的 org band，而不是自己重跑命令）。
- 目标：`ctx.commands.register({ name, description, handler })`，handler 把正文作为一条用户消息提交给 agent
  （与 Claude Code 的斜杠命令语义一致：展开成提示，不是宿主侧脚本）。
- 命名：保持原样（`/org`、`/status`…），因为每个 agent 只挂自己插件的命令，不会撞名。
- `allowed-tools` 第一版不实现为强制限制，只在提示里保留原句；如需硬限制，用 `ctx.tools.restrict`（后续）。

### 6.3 agents（1 个：salesforce-dev）
- 源：`agents/salesforce-dev.md`，frontmatter `name/description/tools`，正文是主 agent 的系统提示词。
- 目标：bundle 里一行 `@deepseek-ai/dsh-agent-preset`，preset 的 `name/description` 取自 frontmatter，
  正文交给 `@deepseek-ai/dsh-persona` 的 `prefix`；preset 的 `plugins` 列表包含本插件的 skill 根、命令、拦截器。
- `tools: Read, Write, Edit, Bash, Glob, Grep, Skill` 作为工具白名单的第一版近似（DSH 里对应 read/write/edit/pwsh/glob/grep/skill）。
- 其余 21 个插件没有 agents 目录，它们的 preset 就是一个只挂该插件 skill/命令的轻量 preset。

### 6.4 hooks（salesforce-development 的 plugin.json 里 6 类事件、约 17 条）
| Claude 事件 | DSH 落点 | 第一版做法 |
|---|---|---|
| SessionStart（detect / telemetry session_start） | host 插件监听 agent 启动 | 调 `sf_context.py detect`，把结果作为上下文注入 |
| UserPromptSubmit / UserPromptExpansion（prompt-dispatch） | 提示提交前 | 同上，注入 org/插件上下文 |
| PreToolUse Bash（cli-update-notice、verify-org、prod-check、destructive、lsp-precheck、skills-first-advisory、scaffold-gate） | `ctx.tools.guard` | 把工具调用还原成 Claude 的 stdin JSON（`tool_name`/`tool_input`），交给 `sf-deploy-gate` / `bin/lsp-precheck` 判断；返回 deny 则阻断 |
| PreToolUse Edit/Write（skills-first-advisory） | `ctx.tools.guard` | 同上，按文件路径判断 |
| PreToolUse Skill / Task（telemetry + 记录） | 工具事件 | 只做记录，不发网络 |
| PostToolUse（post-bash、auto-deploy、resolution-trace、mcp 遥测） | 工具执行后事件 | 提示类保留，auto-deploy 需你确认是否默认开启 |
| Stop / StopFailure / SessionEnd | agent 生命周期事件 | Stop 的 feedback-nudge 保留；SessionEnd 遥测**默认关闭** |

**为什么能原样调用 Python。** 这些 hook 脚本吃的是 Claude Code 的 stdin JSON、吐的是 Claude Code 的
decision JSON，与宿主无关。DSH 侧只需要做"事件 → stdin JSON"和"decision JSON → guard 结果"两段适配。

**逐条门禁（必须实测才知道原样能不能跑通的）：**
- `sf-context` 系列：bash wrapper → 直接 `python3 sf_context.py <sub>`。
- `sf-deploy-gate prod-check` / `destructive`：决定 prod 部署和破坏性操作能否通过。
- `bin/lsp-precheck`：它自带"先自检命令再付 Node 冷启动"的逻辑，DSH 侧传同样的 stdin 即可；默认 `warn` 模式，失败放行。
- `skills-first-advisory`、`scaffold-gate`、`cli-update-notice`：提示类，第一版先跑通一条再做其余。

**分阶段验证顺序**：先 SessionStart/UserPromptSubmit 的上下文注入 → 再 PreToolUse 的 prod-check/destructive →
再 PostToolUse → 最后遥测（默认关）。每阶段单独在一个新会话里验证，通过才进入下一阶段。

### 6.5 MCP servers（4 个）
- 源：`.mcp.json`，全部 stdio：
  - `salesforce-metadata-experts` → `node scripts/sf-mcp-proxy.bundled.js metadata-experts`
  - `salesforce-metadata-grounding` → 同 proxy，参数 `metadata-grounding`
  - `salesforce-headless-360` → `node scripts/sf-headless-360-optin.js … headless-360`，env `SF_HEADLESS_360_ENABLED=${user_config.headless_360_enabled}`
  - `salesforce-lsp` → `node bin/sf-lsp-host.bundled.js`
- 目标：`cordis.patch.yml` 里每台 server 一行 `@deepseek-ai/dsh-mcp-client`，`transport: stdio`，
  `command: node`、`args` 用绝对路径解析到 `plugins/builder/salesforce-development/…`。
  工具名会变成 `mcp__salesforce-metadata-experts__<tool>`，与 Claude Code 的命名一致。
- `headless-360` 的 `SF_HEADLESS_360_ENABLED` 取自插件 Config，默认 `disabled`，即默认不启用。

### 6.6 userConfig（4 项）
`ui_mode`、`skills_first`、`plugin_match_sensitivity`、`headless_360_enabled` → host 插件的 `Config` 模式，
默认值与 Claude 侧一致。它们通过环境变量传给 hook 子进程（`SF_PLUGIN_SKILLS_FIRST` 等已有变量名沿用）。
目前没有对应的配置界面，改值靠 `cordis.patch.yml` / configEditor，这是可接受的近似。

## 7. 目录与展示

- locale：`meta.title` 用插件英文名（`Salesforce Development` 风格句首大写），`meta.description` 一句话
  覆盖该插件覆盖的 Salesforce 领域，`meta.detail` 说明装了之后 agent 里多出什么、hooks 拦截什么。
- 图标：每个插件一个 SVG，按业务分组取色（platform / service / experience / dx / industries），
  保持同一模板，尺寸 ≤256 KiB。
- 其余 21 个插件的详情页直接由 marketplace.json 里的 description 派生，不另写营销文案。

## 8. 需要你确认的两件事

1. **遥测**：原插件默认开启（`sf_context.py` 会收集并向 Salesforce O11y 上传）。转换版**默认关闭**，
   只有显式设置 `SF_DISABLE_TELEMETRY` 的反面（即明确开启）才发。我按"默认关"做，除非你说要跟着 Claude 侧走。
2. **auto-deploy（PostToolUse 的 `Edit(force-app/**)` → sf-deploy-gate auto-deploy）**：它会在编辑 force-app 后
   自动执行部署，DSH 默认应当是**关闭**，需要显式开。同样，除非你说要开，我按默认关做。

## 9. 留给实现阶段的决定

- host 插件的插桩点具体用哪个事件（`tools.guard`、agent 生命周期事件、工具执行后事件）需在实现时按
  cordis_inspect 的实际签名逐一确认。
- preset 的 `order`、图标配色、详情页文案。
- 其余 21 个插件的批次顺序（按 marketplace 分组：platform → service → experience → dx → industries）。

## 10. 验收标准

- `plugin_manager install_bundle` 返回 `application: applied`，Plugins 页出现卡片，详情页正常。
- 新会话里：38 个 skill 出现在目录中；14 个 `/命令` 可用；`/org` 等命令展开为提示词并让模型作答。
- `mcp__salesforce-*` 四台 server 的工具可调用（headless-360 默认关闭时显示未启用）。
- prod deploy、destructive 操作被拦截；`force-app` 编辑器路径上的前置校验按预期触发或放行。
- 失败时全部可回滚：`plugin_manager` 禁用 bundle 即可，不留 profile 手改痕迹。

## 11. 实施结果：Task 1（bundle 骨架 + skills + 实时激活）

在运行中的 desktop profile（`~/.dsh/profiles/desktop`）上实测，2026-12-04。

- **安装**：`link:C:\Users\rockzhang\dsh-workspaces\sf-skills\plugins\dsh\salesforce-development`。`plugin_manager list_bundles` 显示 `dsh-sf-salesforce-development@0.1.0`，`enabled: true`，行 `sf-salesforce-development` → `include:sf-salesforce-development`；对行调用 `set_plugin {enabled:true}` 返回 `application: "applied"`，inventory 中 `fiberPhase: "active"`。
- **skills**：38 个技能已发布并出现在本会话技能目录中（`automation-flow-generate`、`dx-org-manage`、`dx-project-create`、`platform-apex-generate`、`platform-soql-query`、`platform-metadata-deploy` 等）。provider 直接读取 `plugins/builder/salesforce-development/skills`，不复制。
- **两条必须遵守的结论**（都是踩坑后实测得出的）：

  **结论 H —— bundle 必须声明 patch 文件。** `dsh.profile.bundles` 中的包由 `bundlePatchPaths(packageDir, bundle)` 加载，读的是 `dsh.bundle.patch`；缺这个键时 loader 直接抛 `Cannot read properties of undefined (reading 'validate')` 一类错误，bundle 不贡献任何行。`"dsh": {"bundle": {}}` 不是有效声明——必须带 `cordis.patch.yml`。

  **结论 I —— `Config` 必须实现 standard-schema 协议。** Cordis 用 `resolveConfig(runtime, config)` 校验行配置，内部执行 `runtime.Config['~standard'].validate(config)`。写成 `export function Config(value) { return {...defaults, ...value} }` 会让激活崩溃在 `Cannot read properties of undefined (reading 'validate')`，行落到 `fiberPhase: "failed"`。因此 `Config` 仍是普通函数，另挂一个冻结的 `~standard` 描述符（`{version: 1, vendor, validate}`）：测试可直接 `Config(x)`，loader 走协议校验。取值按上游 `userConfig` 枚举校验；`telemetry` 只接受 `"off"`、`auto_deploy` 只接受 `"off"`/`"non-production"`，因为本移植尚未实现这两种行为。
- **展示元数据**：`locale/en.json`、`locale/zh.json` 提供 `meta.title`/`meta.description`，`package.json` 导出 `./locale/*.json` 与 `./icon`。本会话没有浏览器控制，GUI 中的渲染效果记为未验证，不声称已确认。
- **测试**：`node --test plugins/dsh/lib/__tests__/ plugins/dsh/salesforce-development/__tests__/` → 6 通过（描述摘要、多行/块标量 frontmatter、provider 条目形状、38 个上游技能全部发现、目录描述不含路由指令）。

## 12. 实施结果：Task 2–9（commands / agents / guards / hooks / MCP / 全量生成）

### 12.1 斜杠命令（14 个）

- `lib/commands.js` 读 `commands/*.md` 的 frontmatter 与正文；DSH 没有 `$ARGUMENTS` 展开，由 bundle 在注册时用 `rawInput` 替换。
- 命令体是给模型的指令，handler 不自己执行：它把渲染后的正文作为该 agent 的下一条 user turn 投递（`inbox.followup`，退化为 `steer`），返回 `{kind:'success'}`。理由：SF CLI、安全规则和技能都归模型，命令只负责展开提示词。
- 分组命令 `commands/<group>/x.md` 在 DSH 里拍平成 `<group>-x`（DSH 命令名是扁平的）。

### 12.2 agent 预设（1 个：salesforce-dev）

- 预设必须在 profile 激活前存在，所以由 `salesforce-development/tools/generate-preset.mjs` 生成 `cordis.patch.yml` 的 `preset-salesforce-dev` 行，而不是运行时注册。生成物：`./preset.js` 行 + persona 前缀 + 与官方 `standard` 预设同构的隔离行（planning / compaction / shell / tool-fs / tool-fs-search / tool-web / skill-filesystem）+ 4 个 MCP 行。
- agent 的 `tools:` 列表映射成行开关；上游的 `Skill` 工具在 DSH 没有对应工具，写入 patch 头部的 "Unmapped upstream tools"。
- 正文里 "inside Claude Code with the `salesforce-development` plugin active" 这类措辞在生成时改写为 DSH。

### 12.3 hooks：从 `ctx.tools.guard` 改为 `tools/pre-execute`

- **决定性发现**：`ToolsService.checkGuards` 同步调用 `guard(exec)`（`dsh-tools/src/index.ts` ≈396 行，`pipeline.ts:216`），异步 hook 无法挂在 guard 上；而 `tools/pre-execute` 是 `await` 的 waterfall（`pipeline.ts` ≈200 行），返回值 `PreToolDecision = {kind:'allow'|'deny'|'cancel'|'ask'}` 正好是 Claude hook 协议的形状。
- hook 进程通过 `ctx.shell`（`resolve` → `execute` → `result`）执行，`ShellExecRequest` 的 `stdin`/`env` 正是为 in-process hooks bridge 设计的；这也绕开 Windows 沙箱对 `stdio:'pipe'` 子进程的 EPERM。
- 事件映射：`SessionStart`→`agent/created`、`UserPromptSubmit|UserPromptExpansion`→`agent/inbox/inserted`、`PostToolUse|PostToolUseFailure`→`session/event` 的 `tool/call`+`tool/result`、`Stop`→`agent/turn-stopping`、`SessionEnd`→`agent/disposed`。全部用 `ctx.effect` 作用域化，行卸载即解绑。
- 环境契约：`CLAUDE_PLUGIN_ROOT`、`SF_PLUGIN_UI_MODE`、`SF_PLUGIN_SKILLS_FIRST`、`SF_PLUGIN_PLUGIN_MATCH_SENSITIVITY`、`SF_HEADLESS_360_ENABLED`、`SFDX_AUTO_DEPLOY`；`telemetry: 'off'` 额外注入 `SF_DISABLE_TELEMETRY=1`、`DO_NOT_TRACK=1`。
- 实测：pilot 挂上 39 个 lifecycle hook 与 21 个 PreToolUse hook；`sf project deploy start --target-org prod --dry-run` 经 `tools/pre-execute` 返回 `{kind:'deny'}`，无关的 `read` 调用返回 `{kind:'allow'}`。

### 12.4 MCP（4 台）

- `.mcp.json` → `@deepseek-ai/dsh-mcp-client` 行，`transport: 'stdio'`，`${CLAUDE_PLUGIN_ROOT}` 与 `${user_config.<key>}` 在生成时展开成绝对路径。
- `salesforce-headless-360` 是 opt-in：行配置在挂载时冻结，所以它是 preset 里的行，用 `skill-provider` 行的 `headless_360_enabled` 决定是否生成；`resolved` 时 `SF_HEADLESS_360_ENABLED=enabled`。
- 实测（关闭默认）：`…-mcp-metadata-experts`、`…-mcp-metadata-grounding`、`…-mcp-lsp`；`--headless-360` 时多出 `…-mcp-headless-360`。

### 12.5 全量生成（Task 9）

- `plugins/dsh/tools/dsh-convert/generate.mjs`：按 Claude 插件分类逐项搬运。22 个上游插件里 1 个（pilot）手工维护，其余 21 个生成 `index.js` + `cordis.patch.yml` + `README.md` + `locale/en.json` + `package.json`，并把 `lib/`、`lifecycle.js`、`guards.js`、`command.js`、`preset.js` 复制进去（每个 bundle 自包含，可单独 `link:` 安装）。
- 统计：22 bundle / 175 skills / 15 commands / 6 agent personas / 42 hook 声明 / 4 MCP server。
- 两个生成期的坑：① bundle 行 `id` 在同一 `plugins:` 列表里重复会导致行被静默拒挂，所以 `agentforce-adlc` 的 4 个预设各自把 MCP 与 skill-provider 行加 agent 名前缀；② 空的 `- insert: []` patch 会被 loader 拒绝，所以生成的 patch 始终包含 bundle 自己的行 `- id: sf-<slug> / name: dsh-sf-<slug>`。

### 12.6 验证

- `cd plugins/dsh && node --test lib/__tests__/ salesforce-development/__tests__/` → **36 tests / 36 pass / 0 fail**。
- `node tools/dsh-convert/smoke.mjs` 用桩 host 逐个 import + `apply` 22 个 bundle：全部加载成功，累计发布 175 skills，`salesforce-test-drive` 的 `/salesforce-test-drive:start` 与 pilot 的 14 个命令注册成功，`agentforce-adlc` 发布 4 个 persona 段并挂上 2 个 lifecycle hook，`experience-lwc` 挂上 1 个 PostToolUse hook。
- 未验证（不声称）：GUI 里点击斜杠命令的端到端派发、agent preset 在会话选择器中的出现、21 个生成 bundle 的实时激活。
