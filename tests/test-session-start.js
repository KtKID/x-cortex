#!/usr/bin/env node
'use strict';

/**
 * Tests for hooks/session-start.js
 *
 * Uses /private/tmp/claude/ for test data to stay within sandbox.
 */

const path = require('path');
const fs = require('fs');

const TEST_DATA_DIR = path.join('/private/tmp/claude', `x-cortex-sessstart-${process.pid}`);
process.env.XCORTEX_DATA_DIR = TEST_DATA_DIR;

const { _resetForTesting: resetConfig } = require('../lib/config');
resetConfig();

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error('FAIL:', msg);
  }
}

function cleanup() {
  try { fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch { /* */ }
}

const { ensureDir, writeFile } = require('../lib/utils');

// --- Unit tests ---

const { findLatestSessionState, truncateContent, buildAdditionalContext } = require('../hooks/session-start');

// findLatestSessionState — empty dir
const emptyDir = path.join(TEST_DATA_DIR, 'empty-sessions');
ensureDir(emptyDir);
assert(findLatestSessionState(emptyDir, 7) === null, 'empty dir returns null');

// findLatestSessionState — with files
const sessDir = path.join(TEST_DATA_DIR, 'session-state');
ensureDir(sessDir);
writeFile(path.join(sessDir, 'old.md'), 'old snapshot');
// Touch the file to make it recent
writeFile(path.join(sessDir, 'recent.md'), 'recent snapshot');
const latest = findLatestSessionState(sessDir, 7);
assert(latest !== null, 'finds session state file');
assert(latest.path.endsWith('.md'), 'found file is .md');

// truncateContent — short content
assert(truncateContent('short', 2000) === 'short', 'short content unchanged');

// truncateContent — long content
const longContent = '## Header\nSome intro\n\n'
  + '### 遇到的错误\n- Error 1\n- Error 2\n\n'
  + '### 修改的文件\n- file1.js\n- file2.js\n- file3.js\n\n'
  + '### 失败的尝试（不要重试）\n- Failed approach A\n\n'
  + '### 关键决策\n- Decision X\n\n'
  + '### 工具使用统计\n' + 'x'.repeat(2000);

const truncated = truncateContent(longContent, 500);
assert(truncated.length <= 520, 'truncated within limit (with tolerance)'); // allow [truncated] suffix
assert(truncated.includes('Header'), 'preserves header');
// Priority sections should be preferred
assert(truncated.includes('错误') || truncated.includes('失败'), 'preserves priority sections');

// buildAdditionalContext
const fakeStatePath = path.join(sessDir, 'recent.md');
const project = { name: 'test-proj', id: 'abc123' };
const ctx = buildAdditionalContext('## Snapshot content', fakeStatePath, project);
assert(ctx.includes('上次会话快照'), 'context has time annotation');
assert(ctx.includes('Snapshot content'), 'context has snapshot content');
assert(ctx.includes('test-proj'), 'context has project name');

// --- E2E test: run() ---

// Prepare a session-state file
writeFile(path.join(sessDir, 'test-e2e.md'), [
  '## 压缩前快照 [2026-04-01 00:30]',
  '**项目**: test-proj (abc123)',
  '',
  '### 修改的文件',
  '- src/app.js (Edit x3)',
  '',
  '### 遇到的错误',
  '- [00:15] Bash: TypeError something broke',
  '',
  '### 失败的尝试（不要重试）',
  '- Tried X, failed because Y',
  ''
].join('\n'));

const { _resetCacheForTesting } = require('../lib/project-detect');
_resetCacheForTesting();
resetConfig();

const { run } = require('../hooks/session-start');
const rawInput = JSON.stringify({ cwd: '/Volumes/machub_app/proj/everything-claude-code' });
const result = run(rawInput);

// Result should be an object with stdout (hookSpecificOutput)
assert(typeof result === 'object', 'run() returns object');
assert(typeof result.stdout === 'string', 'result has stdout');
assert(result.exitCode === 0, 'result exitCode is 0');

if (typeof result.stdout === 'string') {
  const parsed = JSON.parse(result.stdout);
  assert(parsed.hookSpecificOutput !== undefined, 'has hookSpecificOutput');
  assert(parsed.hookSpecificOutput.hookEventName === 'SessionStart', 'hookEventName is SessionStart');
  assert(typeof parsed.hookSpecificOutput.additionalContext === 'string', 'has additionalContext');
  assert(parsed.hookSpecificOutput.additionalContext.includes('压缩前快照'), 'context has snapshot');
  assert(parsed.hookSpecificOutput.additionalContext.includes('上次会话快照'), 'context has time annotation');
}

// Test with no session-state files (clean data dir)
_resetCacheForTesting();
resetConfig();
cleanup();
process.env.XCORTEX_DATA_DIR = TEST_DATA_DIR;
resetConfig();

delete require.cache[require.resolve('../hooks/session-start')];
const { run: runEmpty } = require('../hooks/session-start');
const emptyResult = runEmpty(rawInput);
assert(typeof emptyResult === 'string', 'no state: returns raw string passthrough');
assert(emptyResult === rawInput, 'no state: passthrough matches input');

// --- Cleanup & Summary ---
cleanup();
console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
