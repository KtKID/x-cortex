'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

// Platform detection
const isWindows = process.platform === 'win32';
const isMacOS = process.platform === 'darwin';
const isLinux = process.platform === 'linux';

/**
 * Ensure a directory exists (create recursively if not).
 * @param {string} dirPath
 * @returns {string} The directory path
 */
function ensureDir(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
  } catch (err) {
    if (err.code !== 'EEXIST') {
      throw new Error(`Failed to create directory '${dirPath}': ${err.message}`);
    }
  }
  return dirPath;
}

/**
 * Read a text file safely. Returns null on any error.
 * @param {string} filePath
 * @returns {string|null}
 */
function readFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Write a text file (creates parent directories as needed).
 * @param {string} filePath
 * @param {string} content
 */
function writeFile(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, 'utf8');
}

/**
 * Append to a text file (creates parent directories as needed).
 * @param {string} filePath
 * @param {string} content
 */
function appendFile(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, content, 'utf8');
}

/**
 * Atomic write: write to tmp file then rename. Falls back to direct write on Windows
 * cross-drive failures.
 * @param {string} filePath
 * @param {string} content
 */
function atomicWriteFile(filePath, content) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Fallback: direct write (Windows cross-drive rename can fail)
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

/**
 * Find files matching a glob pattern in a directory.
 * @param {string} dir - Directory to search
 * @param {string} pattern - Glob pattern (e.g., "*.md", "*.jsonl")
 * @param {object} [options]
 * @param {number} [options.maxAge] - Max age in days
 * @param {boolean} [options.recursive] - Search subdirectories
 * @returns {Array<{path: string, mtime: number}>} Sorted newest-first
 */
function findFiles(dir, pattern, options = {}) {
  if (!dir || !pattern) return [];
  const { maxAge = null, recursive = false } = options;
  const results = [];

  if (!fs.existsSync(dir)) return results;

  const regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  const regex = new RegExp(`^${regexPattern}$`);

  function searchDir(currentDir) {
    try {
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isFile() && regex.test(entry.name)) {
          try {
            const stats = fs.statSync(fullPath);
            if (maxAge !== null) {
              const ageInDays = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60 * 24);
              if (ageInDays <= maxAge) {
                results.push({ path: fullPath, mtime: stats.mtimeMs });
              }
            } else {
              results.push({ path: fullPath, mtime: stats.mtimeMs });
            }
          } catch { /* file deleted between readdir and stat */ }
        } else if (entry.isDirectory() && recursive) {
          searchDir(fullPath);
        }
      }
    } catch { /* permission errors */ }
  }

  searchDir(dir);
  results.sort((a, b) => b.mtime - a.mtime);
  return results;
}

/**
 * Read the last N lines of a file without loading the entire file.
 * Uses a reverse-read approach with a 64KB buffer.
 * @param {string} filePath
 * @param {number} n - Number of lines to read
 * @returns {string[]} Array of lines (most recent last)
 */
function readLastLines(filePath, n) {
  if (!n || n <= 0) return [];

  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize === 0) return [];

    const CHUNK_SIZE = 64 * 1024;
    let position = fileSize;
    let trailing = '';
    const lines = [];

    while (position > 0 && lines.length < n) {
      const readSize = Math.min(CHUNK_SIZE, position);
      position -= readSize;
      const buffer = Buffer.alloc(readSize);
      fs.readSync(fd, buffer, 0, readSize, position);

      const chunk = buffer.toString('utf8') + trailing;
      const parts = chunk.split('\n');

      // The first part may be a partial line (save for next iteration)
      trailing = parts.shift() || '';

      // Add complete lines (in reverse order from file end)
      for (let i = parts.length - 1; i >= 0 && lines.length < n; i--) {
        if (parts[i].length > 0) {
          lines.unshift(parts[i]);
        }
      }
    }

    // Don't forget the very first line of the file
    if (trailing.length > 0 && lines.length < n) {
      lines.unshift(trailing);
    }

    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// Date/time helpers

function getDateString() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function getTimeString() {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

function getDateTimeString() {
  const now = new Date();
  const d = getDateString();
  const seconds = String(now.getSeconds()).padStart(2, '0');
  return `${d} ${getTimeString()}:${seconds}`;
}

function getISOTimestamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Get short session ID from CLAUDE_SESSION_ID env var.
 * @param {string} [fallback='default']
 * @returns {string}
 */
function getSessionIdShort(fallback) {
  const sessionId = process.env.CLAUDE_SESSION_ID;
  if (sessionId && sessionId.length > 0) {
    // Take last 8 chars, sanitize
    const raw = sessionId.slice(-8);
    const sanitized = raw.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
    if (sanitized.length > 0) return sanitized;
  }
  return fallback || 'default';
}

/**
 * Get project name from git repo or current directory.
 * @returns {string|null}
 */
function getProjectName() {
  const result = runGitCommand(['rev-parse', '--show-toplevel']);
  if (result.success) return path.basename(result.output);
  return path.basename(process.cwd()) || null;
}

/**
 * Run a git command safely using spawnSync (no shell injection).
 * @param {string[]} args - Git arguments
 * @param {object} [options] - spawnSync options
 * @returns {{success: boolean, output: string}}
 */
function runGitCommand(args, options = {}) {
  try {
    const result = spawnSync('git', args, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000,
      ...options
    });
    if (result.status === 0) {
      return { success: true, output: (result.stdout || '').trim() };
    }
    return { success: false, output: (result.stderr || result.stdout || '').trim() };
  } catch (err) {
    return { success: false, output: err.message };
  }
}

/**
 * Strip ANSI escape codes from a string.
 * @param {string} str
 * @returns {string}
 */
function stripAnsi(str) {
  if (typeof str !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

/**
 * Log to stderr (visible to user in Claude Code).
 * @param {string} message
 */
function log(message) {
  process.stderr.write(`${message}\n`);
}

/**
 * Get file size in megabytes. Returns 0 if file doesn't exist.
 * @param {string} filePath
 * @returns {number}
 */
function getFileSizeMB(filePath) {
  try {
    const stats = fs.statSync(filePath);
    return stats.size / (1024 * 1024);
  } catch {
    return 0;
  }
}

module.exports = {
  isWindows,
  isMacOS,
  isLinux,
  ensureDir,
  readFile,
  writeFile,
  appendFile,
  atomicWriteFile,
  findFiles,
  readLastLines,
  getDateString,
  getTimeString,
  getDateTimeString,
  getISOTimestamp,
  getSessionIdShort,
  getProjectName,
  runGitCommand,
  stripAnsi,
  log,
  getFileSizeMB
};
