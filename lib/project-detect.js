'use strict';

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { getConfig } = require('./config');
const { ensureDir, atomicWriteFile, readFile, runGitCommand, log } = require('./utils');

// In-process cache keyed by resolved cwd
const _cache = new Map();

/**
 * Detect the current project from git context.
 *
 * Detection priority:
 *   1. CLAUDE_PROJECT_DIR env var
 *   2. git rev-parse --show-toplevel (from cwd)
 *   3. "global" fallback
 *
 * @param {string} [cwd] - Working directory to detect from. Defaults to process.cwd().
 * @returns {{ id: string, name: string, root: string, remote: string, dir: string }}
 */
function detectProject(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());

  // Check cache
  if (_cache.has(resolvedCwd)) {
    return _cache.get(resolvedCwd);
  }

  const config = getConfig();
  const projectsDir = path.join(config.dataDir, 'projects');
  const registryFile = path.join(config.dataDir, 'projects.json');

  let projectRoot = '';
  let sourceHint = '';

  // 1. Try CLAUDE_PROJECT_DIR env var
  const envDir = process.env.CLAUDE_PROJECT_DIR;
  if (envDir && fs.existsSync(envDir)) {
    projectRoot = path.resolve(envDir);
    sourceHint = 'env';
  }

  // 2. Try git repo root from cwd
  if (!projectRoot) {
    const result = runGitCommand(['rev-parse', '--show-toplevel'], { cwd: resolvedCwd });
    if (result.success && result.output) {
      projectRoot = result.output;
      sourceHint = 'git';
    }
  }

  // 3. Global fallback
  if (!projectRoot) {
    const globalDir = path.join(config.dataDir, 'global');
    ensureDir(globalDir);
    const result = {
      id: 'global',
      name: 'global',
      root: '',
      remote: '',
      dir: globalDir
    };
    _cache.set(resolvedCwd, result);
    return result;
  }

  // Derive project name
  const projectName = path.basename(projectRoot);

  // Get git remote URL (for portable cross-machine project ID)
  let remoteUrl = '';
  if (sourceHint === 'git' || fs.existsSync(path.join(projectRoot, '.git'))) {
    const remoteResult = runGitCommand(['remote', 'get-url', 'origin'], { cwd: projectRoot });
    if (remoteResult.success) {
      remoteUrl = remoteResult.output;
    }
  }

  // Strip embedded credentials from remote URL (e.g., https://token@github.com/...)
  let cleanRemote = remoteUrl;
  if (cleanRemote) {
    cleanRemote = cleanRemote.replace(/:\/\/[^@]+@/, '://');
  }

  // Compute project ID: SHA256 hash of remote URL (or path as fallback), first 12 chars
  const hashInput = cleanRemote || projectRoot;
  const projectId = crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, 12);

  // Ensure project directory structure
  const projectDir = path.join(projectsDir, projectId);
  ensureDir(projectDir);
  ensureDir(path.join(projectDir, 'observations.archive'));

  // Update project registry
  updateProjectRegistry(registryFile, projectDir, {
    id: projectId,
    name: projectName,
    root: projectRoot,
    remote: remoteUrl
  });

  const result = {
    id: projectId,
    name: projectName,
    root: projectRoot,
    remote: remoteUrl,
    dir: projectDir
  };

  _cache.set(resolvedCwd, result);
  return result;
}

/**
 * Update the projects.json registry and per-project project.json.
 */
function updateProjectRegistry(registryFile, projectDir, metadata) {
  try {
    // Read existing registry
    let registry = {};
    const content = readFile(registryFile);
    if (content) {
      try { registry = JSON.parse(content); } catch { /* start fresh */ }
    }

    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const existing = registry[metadata.id] || {};

    const entry = {
      id: metadata.id,
      name: metadata.name,
      root: metadata.root,
      remote: metadata.remote,
      created_at: existing.created_at || now,
      last_seen: now
    };

    registry[metadata.id] = entry;

    // Write registry (atomic)
    ensureDir(path.dirname(registryFile));
    atomicWriteFile(registryFile, JSON.stringify(registry, null, 2) + '\n');

    // Write per-project metadata
    const projectFile = path.join(projectDir, 'project.json');
    atomicWriteFile(projectFile, JSON.stringify(entry, null, 2) + '\n');
  } catch (err) {
    log(`[ProjectDetect] Registry update failed: ${err.message}`);
  }
}

/**
 * Clear the in-process cache (for testing).
 */
function _resetCacheForTesting() {
  _cache.clear();
}

module.exports = { detectProject, _resetCacheForTesting };
