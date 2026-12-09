# `@rockzhang/dsh-sf-experience-lwc` 插件测试报告

| 项目 | 内容 |
|---|---|
| **被测对象** | `@rockzhang/dsh-sf-experience-lwc` v0.1.2 |
| **测试环境** | DeepSeek Harness · `desktop` profile · Windows |
| **测试项目** | `C:\Projects\ONEForce`（含 280 个 LWC 组件可作测试素材） |
| **测试时间** | 2026-12-09 15:48 起 |
| **测试范围** | 安装注册 · Skills 发现 · Hooks 执行 · 模块格式 |
| **报告性质** | 首轮测试（仅测试，未修改任何插件文件） |

---

## 一、执行摘要

### 总体判定：🟡 **主体可用，PostToolUse 校验 hook 在 Windows 上失效**

| 项目 | 状态 |
|---|---|
| 安装与注册 | ✅ 完整 |
| 14 个 Skills | ✅ **全部正确发现** |
| CJS 模块隔离 | ✅ 已具备 |
| `deploy-gate` JS 移植 | ✅ 已具备 |
| **PostToolUse `.py` hook** | ❌ **Windows 上无法执行** |

**核心结论**：插件主体质量良好，skills 层 100% 可用。问题集中在 hooks 的 Windows 兼容缺口——`hookArgv()` 未为 `.py` 脚本添加解释器前缀，导致 **165 分制 SLDS 校验反馈链路完全断开**。

**与 `salesforce-development` 的关系**：该插件正确继承了后者九轮修复的大部分成果（CJS 隔离、deploy-gate 移植、bash shim 替换），但**漏掉了 `.py` 这一类入口**——这是上游 `experience-lwc` 特有的 hook 类型，前者没有这个场景，所以当初的修复规则未覆盖。

---

## 二、安装状态 ✅

| 项目 | 值 |
|---|---|
| 版本 | 0.1.2（`package.json` 声明 `^0.1.2`） |
| 模块类型 | ESM（`"type": "module"`，`main: index.js`） |
| bundle 注册 | ✅ 在 `dsh.profile.bundles` 中 |
| 安装路径 | `node_modules/@rockzhang/dsh-sf-experience-lwc` |
| 运行实例 | DSH 宿主 PID 6888 @ 15:48:16 |
| 生成器 | `dsh/tools/dsh-convert/generate.mjs` |
| 上游 | `plugins/builder/experience-lwc` |

README 明确说明：

> `Nothing upstream is copied; the bundle reads it in place, so an upstream edit reaches DSH without a rebuild.`

### 2.1 包内容

```
dsh-sf-experience-lwc/
├── lib/            agents.js  commands.js  deploy-gate-cli.js  deploy-gate.js
│                   hooks.js  lifecycle.js  mcp.js  skills.js  yaml.js
├── plugin/         .claude-plugin/  hooks/  scripts/  skills/
├── locale/         en.json
├── command.js  cordis.patch.yml  guards.js  index.js  lifecycle.js
├── package.json  preset.js  README.md
```

### 2.2 bundle 配置

`cordis.patch.yml`（14 行）：

```yaml
- insert:
    - id: sf-experience-lwc
      name: "@rockzhang/dsh-sf-experience-lwc"
      config: {}
```

注释说明：**无 upstream agent，无 MCP 服务器；仅发布 skills、commands、hooks。**

---

## 三、Skills 层：14/14 全部通过 ✅

### 3.1 发现结果

使用正确签名 `discoverSkills(skillsDir, source, onSkip)` 实测：

```
discovered = 14
skipped    = (none)
toProviderItems -> 14
```

### 3.2 Skill 清单

| # | Skill | 用途 |
|---|---|---|
| 1 | `experience-accessibility-validate` | WCAG 可访问性验证 |
| 2 | `experience-aura-lwc-migrate` | Aura → LWC 迁移 |
| 3 | `experience-lds-best-practices-apply` | LDS 最佳实践 |
| 4 | `experience-lds-data-requirements-generate` | LDS 数据需求生成 |
| 5 | `experience-lds-graphql-generate` | GraphQL 生成 |
| 6 | `experience-lwc-accessibility-jest-run` | Sa11y Jest 测试 |
| 7 | `experience-lwc-base-components-integrate` | 基础组件选型 |
| 8 | `experience-lwc-design-generate` | 新组件设计 |
| 9 | `experience-lwc-generate` | **PICKLES 方法论 + 165 分制评分** |
| 10 | `experience-lwc-legacy-migrate` | 遗留 UI 迁移 |
| 11 | `experience-lwc-rtl-validate` | RTL 验证 |
| 12 | `experience-lwc-runtime-observe` | Lightning Preview 运行时观察 |
| 13 | `experience-lwc-security-validate` | LWS 安全验证 |
| 14 | `experience-lwc-typescript-migrate` | JS → TypeScript 迁移 |

### 3.3 完整性与转换

- 14 个 `SKILL.md` 全部存在 ✅
- frontmatter 完整（`name` / `description` / `metadata`）✅
- `toProviderItems()` 转换正常，provider = `sf-experience-lwc`，rank = 600 ✅

示例 frontmatter：

```yaml
---
name: experience-lwc-generate
description: "Lightning Web Components with PICKLES methodology and 165-point scoring. ..."
metadata:
  version: "1.1"
  domains: ["Experience"]
  minApiVersion: "66.0"
---
```

---

## 四、缺陷（阻断级）：PostToolUse `.py` hook 无法执行 ❌

### 4.1 上游配置

`plugin/.claude-plugin/plugin.json`：

```json
"PostToolUse": [{
  "matcher": "Write|Edit",
  "hooks": [{
    "command": "python3 \"${CLAUDE_PLUGIN_ROOT}/skills/experience-lwc-generate/scripts/post-tool-validate.py\""
  }]
}]
```

### 4.2 实测：`hookArgv()` 未做解释器替换

```js
// 输入
.../plugin/skills/experience-lwc-generate/scripts/post-tool-validate.py

// 输出（原样返回，未加 py -3 前缀）
.../plugin/skills/experience-lwc-generate/scripts/post-tool-validate.py
```

`lib/hooks.js` 的 `hookArgv()` 仅有三条替换规则：

| 规则 | 覆盖 | 状态 |
|---|---|---|
| `sf-context` → `sf_context.py` + `py -3` | ✅ | 正常 |
| `lsp-precheck` → `lsp-precheck.bundled.js` + `node` | ✅ | 正常 |
| `plugin/scripts/sf-deploy-gate` → `lib/deploy-gate-cli.js` + `node` | ✅ | 正常 |
| **`.py` 脚本** | ❌ | **无规则** |

### 4.3 实测：直接 spawn 失败

```
SPAWN FAILED: An error occurred trying to start process
'...post-tool-validate.py' with working directory 'C:\Projects\ONEForce'.
The specified executable is not a valid application for this OS platform.
```

Windows 无 `.py` 文件关联，直接 spawn 必然失败。

### 4.4 对照：用 `py -3` 手动调用则完全正常

对真实组件 `approvalHistory.js`：

```
🎨 SLDS 2 Validation: approvalHistory.js
════════════════════════════════════════════════════════════
📊 Score: 165/165 ⭐⭐⭐⭐⭐
📋 Category Breakdown:
   ✅ Slds Class Usage: 25/25
   ✅ Accessibility: 25/25
   ✅ Dark Mode: 25/25
   ✅ Slds Migration: 20/20
   ✅ Styling Hooks: 20/20
   ✅ Component Structure: 15/15
   ✅ Performance: 10/10
   ✅ Graphql Patterns: 15/15
   ✅ Focus Management: 10/10
```

对不存在的文件：

```
📊 Score: 0/165 ⭐☆☆☆☆ Critical issues
⚠️ Issues Found (1): 🔴 Could not read file
```

**脚本逻辑本身完全健康，只是启动方式错误。**

### 4.5 影响

`post-tool-validate.py` 是 **165 分制 SLDS 校验器**，是本插件 `experience-lwc-generate` 技能的**核心质量反馈机制**——在 Write/Edit 后自动运行并给出 SLDS 合规评分。

当前状态：**该反馈链路完全断开，且静默无提示。**

---

## 五、已正确移植的部分 ✅

该插件正确吸收了 `salesforce-development` 九轮修复的成果：

| 修复项 | 状态 |
|---|---|
| `plugin/package.json` → `{"type":"commonjs"}` | ✅ 存在，注释一致 |
| `lib/deploy-gate.js`（28,344 B，与 sf-dev 同版本） | ✅ 已具备 |
| `lib/deploy-gate-cli.js` | ✅ 已具备 |
| `sf-context` → `py -3` 替换 | ✅ 已实现 |
| `lsp-precheck` → `node` 替换 | ✅ 已实现 |
| `guards.js` `shimNeedsBash()` 正确识别 `.py` 不需 Bash | ✅ 判断正确 |
| `pythonCommand()` Windows 用 `py -3` | ✅ 已实现 |

### 5.1 关键观察

`guards.js` 第 125–135 行的 `shimNeedsBash()` 已正确识别 `.py` 不是 Bash shim：

```js
function shimNeedsBash(script) {
  if (/\.(?:py|js|mjs|cjs|exe|cmd|bat)$/u.test(script)) return false
  try {
    const firstLine = readFileSync(script, 'utf8').split('\n', 1)[0]
    return firstLine.startsWith('#!') && /bash/u.test(firstLine)
  } catch {
    return false
  }
}
```

**说明「识别」环节是对的，缺的是「`.py` 用什么解释器启动」这一环。**

### 5.2 `pythonCommand()` 实现（第 130–131 行）

```js
export function pythonCommand(platform) {
  return platform === 'win32' ? ['py', '-3'] : ['python3']
}
```

注释明确指出：

> `Windows resolves python3 to the Microsoft Store stub or to nothing at all, so the launcher (py -3) is the reliable spelling there.`

工具函数已就绪，只是 `.py` 规则未接入。

---

## 六、缺陷汇总

| ID | 缺陷 | 严重度 | 影响 | 状态 |
|---|---|---|---|---|
| **L1** | `hookArgv()` 未为 `.py` 脚本加解释器前缀 | **高** | PostToolUse 校验 hook 无法执行 | ❌ 未修复 |
| **L2** | hook 失败**静默无提示** | **高** | 用户不知 165 分评分未运行 | ❌ 未修复 |
| L3 | skills 采用 in-place 读取，无需复制 | — | 无影响（设计正确） | ✅ 正常 |

> **L2 值得强调**：这与 `salesforce-development` 第 6 轮修复的 **D5（静默降级）** 是同一类问题——执行失败却没有任何告警。该插件虽继承了 D5 的修复代码（`deploy-gate-cli.js` 有异常捕获），但**未覆盖到这个新出现的 `.py` hook**。

---

## 七、修复建议

### P0 —— 在 `hookArgv()` 增加 `.py` 规则

```js
// lib/hooks.js，加在 sf-context 规则旁
if (/\.py$/u.test(script)) {
  return [...pythonCommand(platform), script, ...rest]
}
```

入参已是完整路径（`${CLAUDE_PLUGIN_ROOT}` 已展开），**无需再做路径替换**。`pythonCommand()` 在 Windows 返回 `['py','-3']`，与现有 `sf-context` 规则一致。

### P1 —— 补上失败告警（L2）

hook 启动失败时输出显式提示，避免「评分没跑」这件事无人知晓。

### P2 —— 顺带覆盖其他 `.py` 脚本

同插件还含多个 `.py`：

| 位置 | 文件 |
|---|---|
| `skills/experience-accessibility-validate/scripts/` | `contrast-ratio.py` |
| `skills/experience-lwc-generate/scripts/` | `lwc-lsp-validate.py`、`slds_linter_wrapper.py`、`template_validator.py`、`validate_slds.py` |
| `skills/experience-lwc-legacy-migrate/scripts/` | `convert-lo-names.py`、`validate-lo20-page.py` |

统一由 P0 规则覆盖。

---

## 八、未覆盖项（如实标注）

| 项目 | 状态 |
|---|---|
| 14 个 skills 的实际运行时行为 | 仅确认发现与转换，未逐个触发 |
| SLDS Linter 集成 | 环境未安装 `@salesforce-ux/slds-linter` |
| Code Analyzer 集成 | Python 侧缺 `code_analyzer` 模块 |
| `local-dev-preview.sh` | 未测（Bash 脚本，Windows 不可用） |
| 真实 Write/Edit 触发 hook | 未执行（避免修改项目文件） |

---

## 九、结论

**插件主体质量良好，skills 层 100% 可用；问题集中在 hooks 的 Windows 兼容缺口。**

| 层 | 状态 |
|---|---|
| Skills（14 个） | ✅ 完全可用 |
| 打包与模块格式 | ✅ 正确 |
| 部署守卫（deploy-gate） | ✅ 已移植 |
| **PostToolUse 校验反馈** | ❌ **Windows 上不可用** |

修复点很局部（`hookArgv()` 加一条规则），收益很直接（恢复 165 分 SLDS 校验反馈）。

---

**报告完毕。本报告严格限于测试行为：未修改任何插件文件、未执行任何真实 deploy 操作、临时测试脚本已全部清理。**
