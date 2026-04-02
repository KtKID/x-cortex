'use strict';

/**
 * PreCompact Hook — Saves structured session snapshot before context compaction.
 *
 * Reads recent observations, aggregates them into a structured markdown snapshot,
 * and writes to session-state file for later injection by SessionStart hook.
 *
 * Exports run(raw) for zero-process-overhead direct require by run-hook.js.
 */

const path = require('path');
const fs = require('fs');
const { getConfig } = require('../lib/config');
const { detectProject } = require('../lib/project-detect');
const {
  readLastLines,
  readFile,
  writeFile,
  appendFile,
  ensureDir,
  getDateTimeString,
  getISOTimestamp,
  getSessionIdShort,
  log
} = require('../lib/utils');

/**
 * Parse a JSONL observation line safely.
 * @param {string} line
 * @returns {object|null}
 */
function parseObservation(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * Aggregate observations into structured categories.
 * @param {object[]} observations - Parsed observation objects
 * @returns {object} Aggregated data
 */
function aggregateObservations(observations) {
  const filesModified = new Map(); // filePath -> { edits: N, writes: N }
  const commands = [];
  const errors = [];
  const toolCounts = new Map();

  for (const obs of observations) {
    if (!obs || !obs.tool) continue;

    // Tool frequency
    toolCounts.set(obs.tool, (toolCounts.get(obs.tool) || 0) + 1);

    const inputStr = obs.input || '';
    const outputStr = obs.output || '';

    // Files modified (Edit/Write tools)
    if (obs.tool === 'Edit' || obs.tool === 'Write' || obs.tool === 'MultiEdit') {
      let filePath = '';
      try {
        const parsed = JSON.parse(inputStr);
        filePath = parsed.file_path || '';
      } catch {
        // Try to extract file_path from raw string
        const match = inputStr.match(/"file_path"\s*:\s*"([^"]+)"/);
        if (match) filePath = match[1];
      }
      if (filePath) {
        const entry = filesModified.get(filePath) || { edits: 0, writes: 0 };
        if (obs.tool === 'Write') entry.writes++;
        else entry.edits++;
        filesModified.set(filePath, entry);
      }
    }

    // Commands executed (Bash tool)
    if (obs.tool === 'Bash' && obs.event === 'tool_start') {
      let cmd = '';
      try {
        const parsed = JSON.parse(inputStr);
        cmd = parsed.command || '';
      } catch {
        const match = inputStr.match(/"command"\s*:\s*"([^"]{1,150})/);
        if (match) cmd = match[1];
      }
      if (cmd) {
        commands.push(cmd.slice(0, 120));
      }
    }

    // Errors (from tool_complete outputs containing error indicators)
    if (obs.event === 'tool_complete' && outputStr) {
      const errorIndicators = /\b(error|Error|ERROR|FAIL|failed|exception|Exception|ENOENT|EPERM|TypeError|SyntaxError|ReferenceError)\b/;
      if (errorIndicators.test(outputStr)) {
        const timestamp = obs.timestamp ? obs.timestamp.slice(11, 16) : '??:??';
        const snippet = outputStr.slice(0, 200).replace(/\n/g, ' ');
        errors.push(`[${timestamp}] ${obs.tool}: ${snippet}`);
      }
    }
  }

  return {
    filesModified,
    commands: [...new Set(commands)].slice(-20), // Dedupe, keep last 20
    errors: errors.slice(-15), // Keep last 15 errors
    toolCounts
  };
}

/**
 * Generate a structured markdown snapshot from aggregated data.
 * @param {object} agg - Result from aggregateObservations
 * @param {object} project - Project info from detectProject
 * @param {string} sessionId
 * @param {string|null} existingSnapshot - Previous snapshot content (to preserve decisions/failures)
 * @returns {string}
 */
function generateSnapshot(agg, project, sessionId, existingSnapshot) {
  const timestamp = getDateTimeString();
  const lines = [];

  lines.push(`## 压缩前快照 [${timestamp}]`);
  lines.push(`**项目**: ${project.name} (${project.id})`);
  lines.push(`**会话**: ${sessionId}`);
  lines.push('');

  // Files modified
  if (agg.filesModified.size > 0) {
    lines.push('### 修改的文件');
    for (const [filePath, counts] of agg.filesModified) {
      const parts = [];
      if (counts.edits > 0) parts.push(`Edit x${counts.edits}`);
      if (counts.writes > 0) parts.push(`Write x${counts.writes}`);
      lines.push(`- ${filePath} (${parts.join(', ')})`);
    }
    lines.push('');
  }

  // Commands
  if (agg.commands.length > 0) {
    lines.push('### 执行的命令');
    for (const cmd of agg.commands) {
      lines.push(`- \`${cmd}\``);
    }
    lines.push('');
  }

  // Errors
  if (agg.errors.length > 0) {
    lines.push('### 遇到的错误');
    for (const err of agg.errors) {
      lines.push(`- ${err}`);
    }
    lines.push('');
  }

  // Preserve "失败的尝试" section from previous snapshot
  if (existingSnapshot) {
    const failedSection = extractSection(existingSnapshot, '失败的尝试');
    if (failedSection) {
      lines.push('### 失败的尝试（不要重试）');
      lines.push(failedSection);
      lines.push('');
    }

    const decisionsSection = extractSection(existingSnapshot, '关键决策');
    if (decisionsSection) {
      lines.push('### 关键决策');
      lines.push(decisionsSection);
      lines.push('');
    }
  }

  // Tool usage stats
  if (agg.toolCounts.size > 0) {
    lines.push('### 工具使用统计');
    const sorted = [...agg.toolCounts.entries()].sort((a, b) => b[1] - a[1]);
    lines.push(sorted.map(([tool, count]) => `${tool}: ${count}`).join(', '));
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Extract content under a ### heading from markdown text.
 * @param {string} md
 * @param {string} heading - Heading text (without ###)
 * @returns {string|null}
 */
function extractSection(md, heading) {
  const regex = new RegExp(`###\\s+.*${escapeRegExp(heading)}.*\\n([\\s\\S]*?)(?=\\n###|\\n##|$)`, 'i');
  const match = md.match(regex);
  if (match && match[1]) {
    const content = match[1].trim();
    return content.length > 0 ? content : null;
  }
  return null;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Main hook entry point.
 * @param {string} raw - Raw JSON string from Claude Code hook
 * @returns {string} Pass-through raw input (PreCompact does not inject via stdout)
 */
function run(raw) {
  try {
    const config = getConfig();

    // Detect current project
    let cwd = process.cwd();
    try {
      const data = JSON.parse(raw);
      if (data.cwd) cwd = data.cwd;
    } catch { /* use process.cwd() */ }

    const { runGitCommand } = require('../lib/utils');
    const gitRoot = runGitCommand(['rev-parse', '--show-toplevel'], { cwd });
    if (gitRoot.success) cwd = gitRoot.output;

    const project = detectProject(cwd);
    const obsFile = path.join(project.dir, 'observations.jsonl');
    const sessionId = getSessionIdShort();
    const sessionStateDir = path.join(config.dataDir, 'session-state');
    const sessionStateFile = path.join(sessionStateDir, `${sessionId}.md`);
    const compactionLog = path.join(config.dataDir, 'compaction-log.txt');

    // Read recent observations
    const recentLines = readLastLines(obsFile, 200);
    const observations = recentLines
      .map(parseObservation)
      .filter(Boolean);

    if (observations.length === 0) {
      log('[PreCompact] No observations found, skipping snapshot');
      return raw;
    }

    // Aggregate
    const agg = aggregateObservations(observations);

    // Load existing snapshot (to preserve decisions/failures sections)
    const existingSnapshot = readFile(sessionStateFile);

    // Generate snapshot
    const snapshot = generateSnapshot(agg, project, sessionId, existingSnapshot);

    // Write session-state file
    ensureDir(sessionStateDir);
    writeFile(sessionStateFile, snapshot);

    // Append to compaction log
    const logLine = `[${getISOTimestamp()}] session=${sessionId} project=${project.name} files=${agg.filesModified.size} errors=${agg.errors.length} tools=${observations.length}\n`;
    appendFile(compactionLog, logLine);

    log(`[PreCompact] Snapshot saved: ${agg.filesModified.size} files, ${agg.errors.length} errors, ${observations.length} observations`);

    // Agent trigger (optional, async, default off)
    if (config.enableAgent) {
      try {
        const agentTrigger = require('../lib/agent-trigger');
        if (agentTrigger.shouldTrigger(config.agentSchedule, { event: 'compact' })) {
          agentTrigger.triggerAgent(sessionStateFile, obsFile, { async: true });
        }
      } catch {
        // agent-trigger may not exist yet (Stage 5)
      }
    }
  } catch (err) {
    log(`[PreCompact] Error: ${err.message}`);
  }

  return raw;
}

module.exports = { run, aggregateObservations, generateSnapshot, parseObservation, extractSection };
