---
description: Analyze current session observations and generate an enhanced semantic summary of decisions, errors, patterns, and workarounds.
---

# /analyze — Session Analysis

Analyze the current project's observation data and session state to produce a semantic summary. This command triggers the Haiku analysis agent manually.

## When to Use

- After a long session, before closing
- After solving a complex problem, to capture the pattern
- When you want a deeper analysis than the automatic lightweight snapshot provides
- Before a context compaction, to ensure key insights are preserved

## Process

1. Read the current project's `observations.jsonl` (recent tool use data)
2. Read the current session-state snapshot (if exists)
3. Analyze patterns: decisions made, errors encountered, debugging techniques used, failed approaches
4. Generate a structured semantic summary
5. Write the enhanced summary to the session-state file

## Output Format

The analysis produces a markdown file at `<XCORTEX_DATA_DIR>/session-state/<session-id>.md` with these sections:

- **当前任务** — What the user is working on
- **关键决策** — Decisions and their rationale
- **遇到的错误及解决方案** — Errors and how they were resolved
- **失败的尝试（不要重试）** — Approaches that were tried and abandoned
- **调试技巧** — Effective debugging patterns observed
- **可复用模式** — Patterns useful for future sessions

## Configuration

This command requires `XCORTEX_ENABLE_AGENT=1` to be set. The analysis uses the Haiku model for cost efficiency.

## Notes

- The analysis overwrites the lightweight snapshot with a richer version
- Runs asynchronously — results appear in the session-state file shortly after
- Safe to run multiple times; each run produces a fresh analysis
