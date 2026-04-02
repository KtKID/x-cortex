'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

let _cached = null;

/**
 * Resolve ~ to home directory
 */
function expandHome(p) {
  if (typeof p !== 'string') return p;
  if (p.startsWith('~/') || p === '~') {
    return path.join(os.homedir(), p.slice(1));
  }
  return p;
}

/**
 * Load config from file (config.json next to config.default.json, then config.default.json)
 */
function loadFileConfig() {
  const pluginRoot = path.resolve(__dirname, '..');
  const candidates = [
    path.join(pluginRoot, 'config.json'),
    path.join(pluginRoot, 'config.default.json')
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return JSON.parse(fs.readFileSync(candidate, 'utf8'));
      }
    } catch {
      // Skip malformed config files
    }
  }
  return {};
}

/**
 * Parse a boolean-like env var.
 * Truthy: "1", "true", "yes", "on"
 * Everything else (including undefined): false
 */
function envBool(key) {
  const val = process.env[key];
  if (!val) return undefined;
  return ['1', 'true', 'yes', 'on'].includes(val.trim().toLowerCase());
}

/**
 * Parse an integer env var, return undefined if not set or invalid.
 */
function envInt(key) {
  const val = process.env[key];
  if (!val) return undefined;
  const n = parseInt(val.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Get the plugin root directory.
 */
function getPluginRoot() {
  if (process.env.XCORTEX_ROOT && process.env.XCORTEX_ROOT.trim()) {
    return path.resolve(process.env.XCORTEX_ROOT.trim());
  }
  return path.resolve(__dirname, '..');
}

/**
 * Get configuration. Environment variables take precedence over file config.
 * Result is frozen (immutable) and cached for the process lifetime.
 *
 * @returns {Readonly<object>}
 */
function getConfig() {
  if (_cached) return _cached;

  const file = loadFileConfig();
  const pluginRoot = getPluginRoot();

  const config = {
    root: pluginRoot,

    dataDir: expandHome(
      process.env.XCORTEX_DATA_DIR || file.dataDir || '~/.claude/x-cortex-data'
    ),

    enableAgent: envBool('XCORTEX_ENABLE_AGENT') ?? file.enableAgent ?? false,

    agentSchedule: (process.env.XCORTEX_AGENT_SCHEDULE || file.agentSchedule || 'manual').trim(),

    logLevel: (process.env.XCORTEX_LOG_LEVEL || file.logLevel || 'info').trim().toLowerCase(),

    maxObservationFileMB: envInt('XCORTEX_MAX_OBS_FILE_MB') ?? file.maxObservationFileMB ?? 10,

    observationRetentionDays: envInt('XCORTEX_OBS_RETENTION_DAYS') ?? file.observationRetentionDays ?? 30,

    sessionStateMaxAgeDays: envInt('XCORTEX_SESSION_MAX_AGE_DAYS') ?? file.sessionStateMaxAgeDays ?? 7,

    observationTruncateChars: envInt('XCORTEX_OBS_TRUNCATE_CHARS') ?? file.observationTruncateChars ?? 5000,

    hookProfile: (process.env.XCORTEX_HOOK_PROFILE || file.hookProfile || 'standard').trim().toLowerCase()
  };

  _cached = Object.freeze(config);
  return _cached;
}

/**
 * Reset cached config (for testing only).
 */
function _resetForTesting() {
  _cached = null;
}

module.exports = { getConfig, getPluginRoot, expandHome, _resetForTesting };
