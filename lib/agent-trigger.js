'use strict';

/**
 * Agent Trigger Framework — Controls when and how the Haiku analysis agent runs.
 *
 * Three trigger modes:
 *   - manual: Only via /analyze command (default, agent never auto-triggers)
 *   - on-compact: Async trigger during PreCompact
 *   - interval:Nm: Timer-based, every N minutes
 */

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { getConfig } = require('./config');
const { ensureDir, readFile, writeFile, log, isWindows } = require('./utils');

/**
 * Parse agent schedule string.
 * @param {string} schedule - "manual" | "on-compact" | "interval:5m"
 * @returns {{ mode: string, intervalMinutes?: number }}
 */
function parseSchedule(schedule) {
  if (!schedule || schedule === 'manual') return { mode: 'manual' };
  if (schedule === 'on-compact') return { mode: 'on-compact' };

  const match = schedule.match(/^interval:(\d+)m$/);
  if (match) {
    return { mode: 'interval', intervalMinutes: parseInt(match[1], 10) };
  }

  return { mode: 'manual' }; // Unknown → fallback to manual
}

/**
 * Check if agent should be triggered for a given event.
 * @param {string} schedule - Agent schedule string
 * @param {{ event: string }} context - Trigger context
 * @returns {boolean}
 */
function shouldTrigger(schedule, context) {
  const parsed = parseSchedule(schedule);

  switch (parsed.mode) {
    case 'manual':
      return false; // Never auto-trigger

    case 'on-compact':
      return context.event === 'compact';

    case 'interval': {
      const config = getConfig();
      const markerFile = path.join(config.dataDir, '.agent-last-trigger');
      try {
        if (fs.existsSync(markerFile)) {
          const stats = fs.statSync(markerFile);
          const ageMinutes = (Date.now() - stats.mtimeMs) / (1000 * 60);
          if (ageMinutes < parsed.intervalMinutes) return false;
        }
      } catch { /* proceed with trigger */ }
      return true;
    }

    default:
      return false;
  }
}

/**
 * Build the analysis prompt for the Haiku agent.
 * @param {string} snapshotPath - Path to session-state snapshot
 * @param {string} observationsPath - Path to observations.jsonl
 * @returns {string}
 */
function buildPrompt(snapshotPath, observationsPath) {
  return `You are analyzing a Claude Code session to extract key insights.

Read the session snapshot at "${snapshotPath}" and the recent observations at "${observationsPath}".

Analyze and produce a structured markdown summary with these sections:

## 语义分析快照

### 当前任务
Describe what the user is working on based on the tool usage patterns.

### 关键决策
List decisions made during this session and their rationale (inferred from the sequence of actions).

### 遇到的错误及解决方案
For each error observed, describe what caused it and how it was resolved (or if it remains unresolved).

### 失败的尝试（不要重试）
Identify approaches that were tried and abandoned. Explain why they failed.

### 调试技巧
Note any effective debugging patterns observed (e.g., specific grep patterns, file reading strategies).

### 可复用模式
Identify patterns that could be useful in future sessions or other projects.

Write the result directly to "${snapshotPath}" (overwrite the existing file).
Keep the summary concise — under 2000 characters.`;
}

/**
 * Trigger the Haiku analysis agent asynchronously.
 * @param {string} snapshotPath - Path to session-state file
 * @param {string} observationsPath - Path to observations.jsonl
 * @param {{ async?: boolean }} [opts]
 */
function triggerAgent(snapshotPath, observationsPath, opts) {
  const options = opts || {};

  try {
    const config = getConfig();
    const prompt = buildPrompt(snapshotPath, observationsPath);

    // Update trigger marker
    const markerFile = path.join(config.dataDir, '.agent-last-trigger');
    ensureDir(path.dirname(markerFile));
    writeFile(markerFile, new Date().toISOString());

    // Spawn claude CLI in non-interactive mode
    const args = ['--model', 'haiku', '--print', '-p', prompt, '--no-input'];

    const spawnOpts = {
      stdio: 'ignore',
      cwd: process.cwd(),
      timeout: 30000
    };

    if (options.async) {
      // Detached mode — don't block the hook
      spawnOpts.detached = true;
      if (isWindows) {
        spawnOpts.shell = true;
      }
    }

    const child = spawn('claude', args, spawnOpts);

    if (options.async && child.unref) {
      child.unref();
    }

    log(`[AgentTrigger] Launched Haiku analysis (async=${Boolean(options.async)})`);
  } catch (err) {
    log(`[AgentTrigger] Failed to trigger agent: ${err.message}`);
  }
}

module.exports = { shouldTrigger, triggerAgent, parseSchedule, buildPrompt };
