'use strict';

/**
 * Observation Hook — Captures tool use events for experience preservation.
 *
 * Registered for both PreToolUse and PostToolUse via hooks.json.
 * Distinguishes pre/post via XCORTEX_HOOK_PHASE env var set by hooks.json.
 *
 * Exports run(raw) for zero-process-overhead direct require by run-hook.js.
 */

const path = require('path');
const fs = require('fs');
const { getConfig } = require('../lib/config');
const { detectProject } = require('../lib/project-detect');
const {
  ensureDir,
  appendFile,
  getISOTimestamp,
  getFileSizeMB,
  getDateString,
  log
} = require('../lib/utils');

// Secret scrubbing regex — matches common secret patterns and redacts the value
// eslint-disable-next-line no-useless-escape
const SECRET_RE = /(?:api[_-]?key|token|secret|password|authorization|credentials?|auth)(["'\s:=]+)(?:[A-Za-z]+\s+)?([A-Za-z0-9_\-\/.+=]{8,})/gi;

// Paths that indicate automated/observer sessions (skip observation)
const DEFAULT_SKIP_PATHS = ['observer-sessions', '.claude-mem', '.observer-tmp'];

/**
 * Scrub secrets from a string.
 * @param {string} val
 * @returns {string}
 */
function scrubSecrets(val) {
  if (typeof val !== 'string') return val;
  return val.replace(SECRET_RE, (match, sep) => {
    // match includes the key word; sep is the separator; we replace the value portion
    const keyEnd = match.indexOf(sep);
    const key = match.slice(0, keyEnd);
    return `${key}${sep}[REDACTED]`;
  });
}

/**
 * Truncate a string to maxLen characters.
 * @param {*} val
 * @param {number} maxLen
 * @returns {string}
 */
function truncate(val, maxLen) {
  if (val == null) return '';
  const str = typeof val === 'string' ? val : JSON.stringify(val);
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + '...[truncated]';
}

/**
 * 5-layer safety filter. Returns true if this observation should be SKIPPED.
 * @param {object} data - Parsed hook input
 * @param {object} config
 * @returns {boolean}
 */
function shouldSkip(data, config) {
  // Layer 1: entrypoint — only interactive terminal sessions
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT || 'cli';
  if (entrypoint !== 'cli' && entrypoint !== 'sdk-ts') return true;

  // Layer 2: minimal hook profile suppresses observations
  if (config.hookProfile === 'minimal') return true;

  // Layer 3: cooperative skip env var
  if (process.env.XCORTEX_SKIP_OBSERVE === '1') return true;

  // Layer 4: subagent sessions are automated
  if (data.agent_id) return true;

  // Layer 5: known automated-session path exclusions
  const cwd = data.cwd || '';
  if (cwd) {
    const skipPaths = (process.env.XCORTEX_OBSERVE_SKIP_PATHS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const allSkipPaths = skipPaths.length > 0 ? skipPaths : DEFAULT_SKIP_PATHS;
    for (const pattern of allSkipPaths) {
      if (cwd.includes(pattern)) return true;
    }
  }

  return false;
}

/**
 * Archive observations file if it exceeds the size threshold.
 * @param {string} obsFile - Path to observations.jsonl
 * @param {string} archiveDir - Path to archive directory
 * @param {number} maxMB - Max file size in MB
 */
function archiveIfNeeded(obsFile, archiveDir, maxMB) {
  const sizeMB = getFileSizeMB(obsFile);
  if (sizeMB < maxMB) return;

  ensureDir(archiveDir);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const archiveName = `observations-${timestamp}-${process.pid}.jsonl`;
  const archivePath = path.join(archiveDir, archiveName);

  try {
    fs.renameSync(obsFile, archivePath);
  } catch {
    // Cross-drive rename can fail on Windows — copy + truncate fallback
    try {
      fs.copyFileSync(obsFile, archivePath);
      fs.writeFileSync(obsFile, '', 'utf8');
    } catch (err) {
      log(`[Observe] Archive failed: ${err.message}`);
    }
  }
}

/**
 * Purge archived observation files older than retentionDays.
 * Runs at most once per day (uses a marker file).
 * @param {string} projectDir
 * @param {number} retentionDays
 */
function purgeOldArchives(projectDir, retentionDays) {
  const markerFile = path.join(projectDir, '.last-purge');
  const archiveDir = path.join(projectDir, 'observations.archive');

  // Check if we already purged today
  try {
    if (fs.existsSync(markerFile)) {
      const stats = fs.statSync(markerFile);
      const ageHours = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60);
      if (ageHours < 24) return;
    }
  } catch { /* proceed with purge */ }

  // Scan and delete old archives
  try {
    if (!fs.existsSync(archiveDir)) return;
    const entries = fs.readdirSync(archiveDir);
    const maxAgeMs = retentionDays * 24 * 60 * 60 * 1000;
    const now = Date.now();

    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue;
      const fullPath = path.join(archiveDir, entry);
      try {
        const stats = fs.statSync(fullPath);
        if (now - stats.mtimeMs > maxAgeMs) {
          fs.unlinkSync(fullPath);
        }
      } catch { /* skip */ }
    }
  } catch { /* ignore */ }

  // Update marker
  try {
    ensureDir(path.dirname(markerFile));
    fs.writeFileSync(markerFile, getDateString(), 'utf8');
  } catch { /* ignore */ }
}

/**
 * Main hook entry point. Called by run-hook.js with raw stdin JSON.
 * @param {string} raw - Raw JSON string from Claude Code hook
 * @returns {string} Pass-through raw input
 */
function run(raw) {
  try {
    const config = getConfig();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return raw; // Unparseable input — pass through silently
    }

    // Safety filter
    if (shouldSkip(data, config)) return raw;

    // Determine hook phase from env var (set via hooks.json command args)
    // The hookId passed to run-hook.js starts with "pre:" or "post:"
    const hookId = process.argv[2] || '';
    const isPreHook = hookId.startsWith('pre:');
    const event = isPreHook ? 'tool_start' : 'tool_complete';

    // Resolve project from cwd
    let cwd = data.cwd || process.cwd();
    // Resolve to git root if possible
    const { runGitCommand } = require('../lib/utils');
    const gitRoot = runGitCommand(['rev-parse', '--show-toplevel'], { cwd });
    if (gitRoot.success) cwd = gitRoot.output;

    const project = detectProject(cwd);
    const obsFile = path.join(project.dir, 'observations.jsonl');
    const archiveDir = path.join(project.dir, 'observations.archive');
    const truncateChars = config.observationTruncateChars;

    // Archive if needed (before writing)
    archiveIfNeeded(obsFile, archiveDir, config.maxObservationFileMB);

    // Purge old archives (at most once per day)
    purgeOldArchives(project.dir, config.observationRetentionDays);

    // Extract fields
    const toolName = data.tool_name || data.tool || 'unknown';
    const toolInput = data.tool_input || data.input || {};
    const toolOutput = data.tool_response ?? data.tool_output ?? data.output ?? '';
    const sessionId = data.session_id || 'unknown';

    // Build observation
    const observation = {
      timestamp: getISOTimestamp(),
      event,
      tool: toolName,
      session: sessionId,
      project_id: project.id,
      project_name: project.name
    };

    // Add input or output depending on phase
    if (isPreHook) {
      const inputStr = typeof toolInput === 'object'
        ? JSON.stringify(toolInput)
        : String(toolInput);
      observation.input = scrubSecrets(truncate(inputStr, truncateChars));
    } else {
      const outputStr = typeof toolOutput === 'object'
        ? JSON.stringify(toolOutput)
        : String(toolOutput);
      observation.output = scrubSecrets(truncate(outputStr, truncateChars));
    }

    // Write observation
    appendFile(obsFile, JSON.stringify(observation) + '\n');
  } catch (err) {
    // Never block tool execution on observation errors
    log(`[Observe] Error: ${err.message}`);
  }

  return raw;
}

module.exports = { run, scrubSecrets, truncate, shouldSkip };
