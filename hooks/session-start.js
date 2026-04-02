'use strict';

/**
 * SessionStart Hook — Loads previous session snapshot on new session start.
 *
 * Finds the most recent session-state file for the current project,
 * reads it, and injects it into Claude's context via hookSpecificOutput.
 *
 * This hook reads stdin and writes to stdout (async pipeline), unlike
 * observe.js and pre-compact.js which use the synchronous run() pattern.
 * SessionStart hooks require stdout output for hookSpecificOutput injection.
 */

const path = require('path');
const fs = require('fs');
const { getConfig } = require('../lib/config');
const { detectProject } = require('../lib/project-detect');
const {
  findFiles,
  readFile,
  log
} = require('../lib/utils');

const MAX_CONTEXT_CHARS = 2000;

/**
 * Find the most recent session-state file for the current project.
 * @param {string} sessionStateDir
 * @param {number} maxAgeDays
 * @returns {{path: string, mtime: number}|null}
 */
function findLatestSessionState(sessionStateDir, maxAgeDays) {
  const files = findFiles(sessionStateDir, '*.md', { maxAge: maxAgeDays });
  return files.length > 0 ? files[0] : null;
}

/**
 * Truncate session state content if it exceeds maxChars.
 * Preserves the most important sections (snapshot header, errors, failed attempts).
 * @param {string} content
 * @param {number} maxChars
 * @returns {string}
 */
function truncateContent(content, maxChars) {
  if (content.length <= maxChars) return content;

  // Try to keep the most important sections
  const sections = content.split(/\n(?=### )/);
  let result = '';

  // Always keep the header (first section)
  if (sections.length > 0) {
    result = sections[0];
  }

  // Priority sections to include
  const priorityKeywords = ['错误', '失败', '决策', 'error', 'Error', 'failed'];

  for (let i = 1; i < sections.length; i++) {
    const section = sections[i];
    const isPriority = priorityKeywords.some(kw => section.includes(kw));

    if (isPriority && (result.length + section.length + 1) <= maxChars) {
      result += '\n' + section;
    }
  }

  // If still under budget, add remaining sections
  for (let i = 1; i < sections.length; i++) {
    const section = sections[i];
    if (!result.includes(section) && (result.length + section.length + 1) <= maxChars) {
      result += '\n' + section;
    }
  }

  if (result.length > maxChars) {
    result = result.slice(0, maxChars) + '\n\n...[truncated]';
  }

  return result;
}

/**
 * Build the additional context string to inject.
 * @param {string} stateContent - Session state file content
 * @param {string} stateFilePath - Path to the file (for timestamp info)
 * @param {object} project - Project info
 * @returns {string}
 */
function buildAdditionalContext(stateContent, stateFilePath, project) {
  const parts = [];

  // Add time annotation
  try {
    const stats = fs.statSync(stateFilePath);
    const mtime = new Date(stats.mtimeMs).toISOString().slice(0, 19).replace('T', ' ');
    parts.push(`[以下上下文来自上次会话快照，生成于 ${mtime}]`);
  } catch {
    parts.push('[以下上下文来自上次会话快照]');
  }

  // Truncate if needed
  const truncated = truncateContent(stateContent, MAX_CONTEXT_CHARS);
  parts.push(truncated);

  // Add project info
  parts.push(`\nProject: ${project.name} (${project.id})`);

  return parts.join('\n');
}

/**
 * Main hook entry point for SessionStart.
 * Uses run() export pattern for compatibility with run-hook.js.
 *
 * @param {string} raw - Raw JSON string from Claude Code hook
 * @returns {string|object} hookSpecificOutput JSON or passthrough
 */
function run(raw) {
  try {
    const config = getConfig();

    // Detect project
    let cwd = process.cwd();
    try {
      const data = JSON.parse(raw);
      if (data.cwd) cwd = data.cwd;
    } catch { /* use process.cwd() */ }

    const { runGitCommand } = require('../lib/utils');
    const gitRoot = runGitCommand(['rev-parse', '--show-toplevel'], { cwd });
    if (gitRoot.success) cwd = gitRoot.output;

    const project = detectProject(cwd);
    const sessionStateDir = path.join(config.dataDir, 'session-state');

    // Find latest session state
    const latestState = findLatestSessionState(sessionStateDir, config.sessionStateMaxAgeDays);

    if (!latestState) {
      log('[SessionStart] No recent session state found');
      return raw;
    }

    // Read content
    const content = readFile(latestState.path);
    if (!content || content.trim().length === 0) {
      log('[SessionStart] Session state file is empty');
      return raw;
    }

    // Build context
    const additionalContext = buildAdditionalContext(content, latestState.path, project);

    log(`[SessionStart] Loaded session state from ${path.basename(latestState.path)} (${content.length} chars)`);

    // Return hookSpecificOutput for injection
    return {
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext
        }
      }),
      exitCode: 0
    };
  } catch (err) {
    log(`[SessionStart] Error: ${err.message}`);
    return raw;
  }
}

module.exports = { run, findLatestSessionState, truncateContent, buildAdditionalContext };
