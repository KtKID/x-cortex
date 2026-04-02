---
name: x-learn
description: |
  从项目 observations 和错误记录中提炼经验，写入 Claude memory。
  手动触发，用当前会话 Claude 分析，零额外成本。
  当用户输入 "x-learn"、"/x-learn"、"提炼经验"、"总结教训"、
  "learn from errors"、"提取模式"、"沉淀经验" 时触发。
  需要 x-cortex 已安装并产生 observations 数据。
---

# x-learn — 经验提炼与 Memory 写入

从项目积累的 observations（工具调用记录）和 error 日志中提炼有价值的经验模式，写入 Claude 内置 memory 系统，使后续会话自动受益。

## 执行流程

严格按以下步骤执行，不可跳步。

---

### 步骤 1：采集数据

#### 1a. 定位 observations.jsonl

按以下顺序定位当前项目的 observations 文件：

1. 读取 `~/.claude/x-cortex-data/projects.json`，查找当前项目的 `projectId`（基于 git remote URL 的 SHA256 前 12 位）
2. 如果找不到 projects.json，尝试手动计算：
   - 运行 `git remote get-url origin` 获取远程 URL
   - 路径为 `~/.claude/x-cortex-data/projects/<hash>/observations.jsonl`
3. 如果仍然找不到，提示用户确认 x-cortex 是否已安装并运行过

**读取范围**：文件末尾最近 200 条记录（使用 `tail -200` 或 Read 工具的 offset 参数）。

#### 1b. 读取错误日志（可选）

检查 `~/.claude/brain/errors/` 目录：
- 如果目录存在，读取最近 7 天的 `YYYY-MM-DD-errors.md` 文件
- 如果目录不存在，跳过此数据源，仅使用 observations

#### 1c. 数据不足判断

如果 observations 不足 20 条且无错误日志：
```
⚠️ 数据量不足（observations < 20 条，无错误日志）。
建议在更多开发活动后再运行 /x-learn。
```
停止执行。

---

### 步骤 2：读取现有 Memory

读取当前项目的 memory 索引，避免写入重复经验：

1. 找到当前项目的 memory 目录（通常在 `~/.claude/projects/<project-path-hash>/memory/`）
2. 读取 `MEMORY.md` 索引文件
3. 对于索引中的每个条目，读取对应 memory 文件的 description 字段
4. 汇总为"已有经验列表"，在分析时排除

如果 MEMORY.md 不存在或为空，说明尚无记忆，正常继续。

---

### 步骤 3：分析与提炼

基于采集的数据，从以下维度提炼有价值的经验：

#### 提取维度

1. **重复错误模式**
   - 同一类错误出现 2 次以上
   - 示例：sandbox 权限被拒、特定 API 调用方式错误、配置路径错误
   - → memory type: `feedback`

2. **成功的解决方案**
   - 非显而易见的修复方法
   - 示例：特定库的 workaround、环境配置技巧、调试路径
   - → memory type: `feedback`

3. **项目特有经验**
   - 代码无法直接推导的项目背景知识
   - 示例：为什么选择某个方案、某个模块的隐含约束、团队约定
   - → memory type: `project`

4. **外部资源指针**
   - 有用的文档、工具、配置位置
   - 示例：某个 API 的文档地址、调试工具的用法
   - → memory type: `reference`

#### 过滤规则（必须严格遵守）

以下内容**不应**提取为 memory：

- **代码可推导的信息**：函数签名、文件路径、项目结构（这些读代码就知道）
- **琐碎修复**：拼写错误、简单语法错误、import 路径修正
- **一次性问题**：特定时刻的网络故障、临时环境问题
- **已有 memory 中已覆盖的内容**：不要重复写入
- **Git 历史可查的信息**：谁改了什么、什么时候改的
- **过于宽泛的建议**：如"写代码要小心"、"注意测试"

#### 质量标准

每条提取的经验必须满足：
- **具体**：能定位到具体场景（什么条件下触发、什么表现）
- **可操作**：下次遇到时知道该怎么做
- **非显而易见**：不读这条 memory 的话，大概率会再踩坑

---

### 步骤 4：向用户汇报提炼结果

在写入之前，先向用户展示提炼结果：

```markdown
## 经验提炼结果

从 N 条 observations 和 M 个错误记录中提炼出 K 条经验：

### 1. [经验标题]
- **类型**：feedback / project / reference
- **内容摘要**：[一句话]
- **来源**：[从哪些 observations/errors 中提取]

### 2. [经验标题]
...

---

确认写入 memory？（如需调整，请说明）
```

使用 AskUserQuestion 等待用户确认。

如果用户要求调整（增删改某条），按用户指示修改后再次展示。

---

### 步骤 5：写入 Memory

用户确认后，逐条写入：

#### 5a. 写入 memory 文件

每条经验创建一个独立文件，路径在 memory 目录下，文件名语义化（英文小写 + 连字符）：

```markdown
---
name: [经验名称]
description: [一行描述，用于未来判断是否相关，要具体]
type: [feedback / project / reference]
---

[经验正文]

**Why:** [为什么这条经验重要，背景原因]
**How to apply:** [什么场景下应用这条经验，怎么做]
```

- `feedback` 类型：正文以规则开头，然后 Why + How to apply
- `project` 类型：正文以事实/决策开头，然后 Why + How to apply
- `reference` 类型：正文以资源指针开头，然后说明何时使用

#### 5b. 更新 MEMORY.md 索引

在 MEMORY.md 中追加每条新经验的索引行：

```markdown
- [经验标题](文件名.md) — 一句话 hook（< 150 字符）
```

#### 5c. 输出结果

```
✅ 已写入 K 条经验到 memory：
- [经验1标题] → memory/文件名1.md
- [经验2标题] → memory/文件名2.md
...
```

---

## 注意事项

- 宁缺毋滥：只提取真正有价值的经验，不凑数量
- 每次运行通常产出 1-5 条经验，超过 5 条时审视是否有低质量条目
- 如果分析后没有发现值得提取的经验，直接告知用户"当前数据中未发现需要沉淀的新经验"
- 不要修改 observations.jsonl 或 brain/errors/ 中的原始数据
- 如果 x-cortex 未安装或无数据，提示用户先安装 x-cortex 并使用一段时间
