# x-cortex v0.1.0

> Claude Code 会话黑匣子 — 全量观测 + 压缩保护

记录每次工具调用，在上下文压缩前生成结构化快照，新会话启动时自动注入——确保压缩后不丢失决策、错误和进度。

## 与 Auto Memory 的关系

Claude Code 内置了 [Auto Memory](https://code.claude.com/docs/en/memory)（v2.1.59+），会自动将 Claude 认为有价值的经验写入 `~/.claude/projects/<project>/memory/`。**建议开启 Auto Memory 来沉淀经验和模式。**

x-cortex 解决的是 Auto Memory 覆盖不到的问题：

| | Auto Memory | x-cortex |
|---|---|---|
| **记录什么** | Claude 认为值得记住的高层总结 | 每一次工具调用的原始数据 |
| **压缩保护** | CLAUDE.md 在 compact 后重新加载，但会话临时状态会丢 | PreCompact hook 在压缩前保存完整状态快照 |
| **会话恢复** | MEMORY.md 加载已有经验 | SessionStart 注入上次快照（文件列表、错误、命令、决策） |
| **可回溯** | 无原始数据，只有总结 | observations.jsonl 保留全量记录，可事后分析 |

**简单说**：Auto Memory 是 Claude 的"笔记本"，x-cortex 是"行车记录仪"。两者互补，建议同时使用。

## 安装

**前提**：Node.js >= 18、Claude Code CLI、Git

### 安装

```bash
# 1. 克隆或复制项目到 plugins 目录
git clone https://github.com/KtKID/x-cortex.git ~/.claude/plugins/x-cortex
# 或本地开发：cp -r /path/to/x-cortex ~/.claude/plugins/x-cortex

# 2. 进入插件目录，注册本地 marketplace
cd ~/.claude/plugins/x-cortex
claude plugin marketplace add ./.claude-plugin/marketplace.json

# 3. 安装插件
claude plugin install x-cortex@x-cortex --scope user
```

### 验证安装

```bash
# 验证插件结构
claude plugin validate ~/.claude/plugins/x-cortex

# 重载插件（在 Claude Code 会话内）
/reload-plugins
# 应看到：x-cortex 出现在 plugins 列表，5 hooks 注册
```

零外部依赖，无需 `npm install`。

---

## 插件做了什么

4 个 hooks 注册在 `hooks/hooks.json` 中，覆盖会话的三个关键阶段：

```
 工作中                     上下文压缩前                 新会话启动
   │                            │                          │
   ▼                            ▼                          ▼
 PreToolUse ──┐           PreCompact                  SessionStart
 PostToolUse ─┤           从 observations             从 session-state
   │          │           提取结构化快照               读取快照注入上下文
   ▼          ▼                 │                          │
 observations.jsonl        session-state/             Claude 上下文
 (工具调用记录)             <session>.md              (additionalContext)
```

### Hook 1 & 2：PreToolUse + PostToolUse → observe.js

**什么时候触发**：每次 Claude 调用任何工具的前后各一次

**做了什么**：
- 提取 tool_name、input（调用前）或 output（调用后）、session_id、cwd
- 通过 `git remote get-url origin` 的 SHA256 hash 识别当前项目（跨机器一致）
- 敏感信息脱敏：API key、token、password → `[REDACTED]`
- input/output 超 5000 字符截断
- 追加一行 JSON 到项目专属的 observations.jsonl

**5 层安全过滤**（任一命中则跳过）：
1. 非 CLI/SDK 入口（自动化会话）→ 跳过
2. `XCORTEX_HOOK_PROFILE=minimal` → 跳过
3. `XCORTEX_SKIP_OBSERVE=1` → 跳过
4. 有 agent_id（子 agent）→ 跳过
5. cwd 含 `observer-sessions` 等路径 → 跳过

**hooks.json 注册**：

```json
"PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/lib/run-hook.js\" \"pre:observe\" ...", "async": true, "timeout": 10 }] }]
"PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/lib/run-hook.js\" \"post:observe\" ...", "async": true, "timeout": 10 }] }]
```

`async: true` — 不阻塞工具执行，后台写入。

**写入文件**：

```
~/.claude/x-cortex-data/projects/<项目hash>/observations.jsonl
```

每行格式：
```json
{"timestamp":"2026-04-01T08:30:00Z","event":"tool_start","tool":"Edit","session":"abc123","project_id":"1d329d7393df","project_name":"my-project","input":"{\"file_path\":\"src/app.js\",...}"}
```

**文件管理**：超 10MB 自动归档到 `observations.archive/`，超 30 天自动清理。

---

### Hook 3：PreCompact → pre-compact.js

**什么时候触发**：Claude Code 上下文压缩前（自动触发，不可手动控制）

**做了什么**：
1. 从 observations.jsonl 读取最近 200 条（逐块反向读取，不全量加载大文件）
2. 纯文本聚合（不调用 LLM）：
   - 修改的文件列表 + 编辑次数
   - 执行的 Bash 命令
   - 包含 Error/FAIL/TypeError 等的错误输出
   - 工具调用频次统计
3. 如果已有历史快照，继承"失败的尝试"和"关键决策"段落
4. 写入 session-state 文件 + compaction-log

**hooks.json 注册**：

```json
"PreCompact": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/lib/run-hook.js\" \"pre:compact\" ..." }] }]
```

同步执行（没有 `async`），确保压缩前完成写入。

**写入文件**：

```
~/.claude/x-cortex-data/session-state/<session-id>.md     ← 结构化快照
~/.claude/x-cortex-data/compaction-log.txt                ← 历史记录（追加）
```

快照内容示例：

```markdown
## 压缩前快照 [2026-04-01 14:30:05]
**项目**: my-project (1d329d7393df)
**会话**: abc123de

### 修改的文件
- src/hooks/observe.js (Edit x3, Write x1)
- lib/utils.js (Edit x2)

### 执行的命令
- `npm test`
- `git diff --cached`

### 遇到的错误
- [14:15] Bash: TypeError: Cannot read property 'id' of undefined

### 失败的尝试（不要重试）
- 尝试用 localStorage 存 JWT，SSR hydration 不兼容

### 关键决策
- 选择 httpOnly cookie，XSS 安全性更好

### 工具使用统计
Edit: 12, Read: 8, Bash: 5, Grep: 3
```

---

### Hook 4：SessionStart → session-start.js

**什么时候触发**：新会话启动、`/clear`、压缩后恢复（matcher: `startup|clear|compact`）

**做了什么**：
1. 检测当前项目
2. 在 `session-state/` 中查找最近 7 天内的 `.md` 文件，取最新的
3. 智能截断（上限 2000 字符）：优先保留错误、失败、决策段落
4. 添加时间标注 `[以下上下文来自上次会话快照，生成于 ...]`
5. 通过 `hookSpecificOutput.additionalContext` 注入到 Claude 上下文

**hooks.json 注册**：

```json
"SessionStart": [{ "matcher": "startup|clear|compact", "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/lib/run-hook.js\" \"session:start\" ...", "async": false }] }]
```

`async: false` — 必须同步等待，stdout 的 JSON 才能被 Claude Code 解析注入。

**不生成新文件**，只读取 session-state 并通过 stdout 注入。

---

## 已知限制（v0.1.0）

| 限制 | 说明 | 计划 |
|------|------|------|
| 会话结束不保存 | 关闭会话时不触发快照。如果未发生过压缩，session-state 为空 | 后续版本加 Stop/SessionEnd hook |
| 快照是文本拼接 | PreCompact 做的是工具调用统计，不理解语义（决策原因等） | `/analyze` 可手动触发 Agent 语义分析 |
| 不跨项目共享 | 每个 git 项目的 observations 独立，不会自动提升为全局经验 | P2 计划：instinct promote 机制 |

---

## /analyze 指令（可选 Agent 分析）

**默认关闭**。需要 `XCORTEX_ENABLE_AGENT=1`。

调用 Haiku 模型对 observations 做语义分析，生成决策推理、错误根因、调试技巧、可复用模式。

```bash
# 启用
export XCORTEX_ENABLE_AGENT=1

# 手动触发
/analyze

# 或配置为压缩时自动触发
export XCORTEX_AGENT_SCHEDULE=on-compact

# 或定时触发
export XCORTEX_AGENT_SCHEDULE=interval:5m
```

| XCORTEX_AGENT_SCHEDULE | 行为 |
|------------------------|------|
| `manual`（默认） | 仅 `/analyze` 手动触发 |
| `on-compact` | PreCompact 时异步触发（不阻塞） |
| `interval:Nm` | 每 N 分钟触发一次 |

---

## 经验提炼

**推荐使用 Claude Code 内置的 [Auto Memory](https://code.claude.com/docs/en/memory)** 来自动沉淀经验——它会在你纠正 Claude 或表达偏好时自动学习，无需手动操作。使用 `/memory` 命令可以查看和管理已保存的经验。

如果你需要从 observations.jsonl 的原始数据中手动提炼模式，x-cortex 附带了 `/x-learn` skill 作为可选工具：

```bash
# 在 Claude Code 会话中使用
/x-learn
```

它会读取最近 200 条 observations + 近 7 天的错误记录，用当前会话 Claude 分析后写入 memory。详见 `skills/x-learn/SKILL.md`。

> 注意：大多数场景下 Auto Memory 已经足够，/x-learn 适合需要从大量原始数据中批量提炼的场景。

---

## 生成文件总览

所有数据在 `~/.claude/x-cortex-data/`（可通过 `XCORTEX_DATA_DIR` 覆盖）：

```
~/.claude/x-cortex-data/
├── projects.json                            # 项目注册表
├── compaction-log.txt                       # 压缩历史（追加）
├── .agent-last-trigger                      # Agent 上次触发时间
│
├── session-state/                           # 会话快照
│   └── <session-id>.md                      #   PreCompact 生成，SessionStart 读取
│
├── projects/
│   └── <12位hash>/                          # 按 git remote hash 隔离
│       ├── project.json                     #   项目元数据
│       ├── observations.jsonl               #   工具调用记录（observe 写入）
│       ├── .last-purge                      #   清理标记
│       └── observations.archive/            #   超 10MB 的归档文件
│
└── global/                                  # 非 git 目录的 fallback
    └── observations.jsonl
```

---

## 配置

环境变量优先，其次 `config.json`，最后 `config.default.json`。

| 变量 | 默认 | 说明 |
|------|------|------|
| `XCORTEX_DATA_DIR` | `~/.claude/x-cortex-data` | 数据根目录 |
| `XCORTEX_ENABLE_AGENT` | `0` | 启用 Haiku Agent（`1` 开启） |
| `XCORTEX_AGENT_SCHEDULE` | `manual` | `manual` / `on-compact` / `interval:Nm` |
| `XCORTEX_HOOK_PROFILE` | `standard` | `minimal` / `standard` / `strict` |
| `XCORTEX_DISABLED_HOOKS` | — | 逗号分隔黑名单，如 `pre:observe,post:observe` |
| `XCORTEX_MAX_OBS_FILE_MB` | `10` | observations 归档阈值 |
| `XCORTEX_OBS_RETENTION_DAYS` | `30` | 归档保留天数 |
| `XCORTEX_SESSION_MAX_AGE_DAYS` | `7` | 快照最大有效天数 |
| `XCORTEX_OBS_TRUNCATE_CHARS` | `5000` | 单条 observation 截断长度 |
| `XCORTEX_SKIP_OBSERVE` | `0` | `1` 临时跳过当前会话观察 |

---

## 插件目录结构

```
~/.claude/plugins/x-cortex/
├── .claude-plugin/
│   ├── plugin.json              # 插件清单（Claude Code 发现插件的标志）
│   └── marketplace.json         # 本地 marketplace 定义
├── package.json                 # npm 元信息
├── config.default.json          # 默认配置
├── README.md
│
├── hooks/                       # Hook 注册 + 实现
│   ├── hooks.json               #   4 个 hook 的注册配置
│   ├── observe.js               #   PreToolUse + PostToolUse 观察
│   ├── pre-compact.js           #   PreCompact 快照生成
│   └── session-start.js         #   SessionStart 快照注入
│
├── lib/                         # 核心库
│   ├── run-hook.js              #   Hook wrapper（stdin → require().run() → stdout）
│   ├── config.js                #   配置加载
│   ├── utils.js                 #   工具函数（20+ 函数）
│   ├── project-detect.js        #   Git 项目检测
│   ├── hook-flags.js            #   Hook 启用/禁用
│   └── agent-trigger.js         #   Agent 触发框架
│
├── commands/
│   └── analyze.md               #   /analyze 指令
│
├── skills/
│   └── x-learn/
│       └── SKILL.md             #   /x-learn 经验提炼指令
│
└── tests/                       # 121 个断言，5 个测试套件
    ├── test-observe.js
    ├── test-pre-compact.js
    ├── test-session-start.js
    ├── test-agent-trigger.js
    └── test-integration.js
```

---

## 运行测试

```bash
cd ~/.claude/plugins/x-cortex

node tests/test-observe.js && \
node tests/test-pre-compact.js && \
node tests/test-session-start.js && \
node tests/test-agent-trigger.js && \
node tests/test-integration.js
```

测试使用 `XCORTEX_DATA_DIR` 重定向到临时目录，不影响真实数据。

---

## 安全

- **脱敏**：API key/token/password 写入前正则替换为 `[REDACTED]`
- **过滤**：5 层过滤排除自动化/子 agent 会话
- **隔离**：每个 git 项目独立 observations 目录
- **零依赖**：全部 Node.js 内建模块，无供应链风险
- **路径防护**：run-hook.js 阻止加载插件目录外的脚本
- **原子写入**：registry 用 tmp+rename，Windows 跨驱动器自动 fallback

---

## 技术

- 纯 Node.js CommonJS，零外部依赖
- `module.exports.run()` 导出，run-hook.js 直接 `require()` 加载（零进程开销）
- macOS + Windows 跨平台（`process.platform` 分支）
- `readLastLines()` 64KB 逐块反向读取（不全量加载大文件）
- 项目 ID = `crypto.createHash('sha256')` 前 12 位

## License

MIT
