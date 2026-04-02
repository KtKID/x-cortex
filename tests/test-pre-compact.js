#!/usr/bin/env node
'use strict';

/**
 * Tests for hooks/pre-compact.js
 *
 * Uses /private/tmp/claude/ for test data to stay within sandbox write-allow.
 */

const path = require('path');
const fs = require('fs');

const TEST_DATA_DIR = path.join('/private/tmp/claude', `x-cortex-precompact-${process.pid}`);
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

// --- Unit tests: aggregateObservations ---

const { aggregateObservations, generateSnapshot, parseObservation, extractSection } = require('../hooks/pre-compact');

// Test parseObservation
assert(parseObservation('{"tool":"Bash"}') !== null, 'parse valid JSON');
assert(parseObservation('not json') === null, 'parse invalid JSON returns null');

// Test aggregateObservations
const testObs = [
  { tool: 'Edit', event: 'tool_start', input: '{"file_path":"src/app.js","old_string":"a","new_string":"b"}' },
  { tool: 'Edit', event: 'tool_start', input: '{"file_path":"src/app.js","old_string":"c","new_string":"d"}' },
  { tool: 'Write', event: 'tool_start', input: '{"file_path":"lib/utils.js","content":"..."}' },
  { tool: 'Bash', event: 'tool_start', input: '{"command":"npm test"}' },
  { tool: 'Bash', event: 'tool_complete', output: 'TypeError: Cannot read property x of undefined' },
  { tool: 'Read', event: 'tool_start', input: '{}' },
  { tool: 'Read', event: 'tool_complete', output: 'file content' },
  { tool: 'Grep', event: 'tool_start', input: '{}' }
];

const agg = aggregateObservations(testObs);

assert(agg.filesModified.size === 2, 'files: 2 unique files');
assert(agg.filesModified.get('src/app.js').edits === 2, 'app.js: 2 edits');
assert(agg.filesModified.get('lib/utils.js').writes === 1, 'utils.js: 1 write');
assert(agg.commands.length === 1, '1 command');
assert(agg.commands[0] === 'npm test', 'command is npm test');
assert(agg.errors.length === 1, '1 error detected');
assert(agg.errors[0].includes('TypeError'), 'error contains TypeError');
assert(agg.toolCounts.get('Edit') === 2, 'Edit count = 2');
assert(agg.toolCounts.get('Bash') === 2, 'Bash count = 2');
assert(agg.toolCounts.get('Read') === 2, 'Read count = 2');
assert(agg.toolCounts.get('Grep') === 1, 'Grep count = 1');

// Test generateSnapshot
const project = { name: 'test-project', id: 'abc123' };
const snapshot = generateSnapshot(agg, project, 'test-sess', null);
assert(snapshot.includes('test-project'), 'snapshot has project name');
assert(snapshot.includes('src/app.js'), 'snapshot has modified file');
assert(snapshot.includes('npm test'), 'snapshot has command');
assert(snapshot.includes('TypeError'), 'snapshot has error');
assert(snapshot.includes('Edit: 2'), 'snapshot has tool stats');

// Test extractSection
const mdWithSections = `## Snapshot
### 失败的尝试（不要重试）
- Approach A failed because X
- Approach B failed because Y

### 关键决策
- Chose X over Y for reason Z

### 工具使用统计
Edit: 5, Bash: 3`;

assert(extractSection(mdWithSections, '失败的尝试').includes('Approach A'), 'extract failed section');
assert(extractSection(mdWithSections, '关键决策').includes('Chose X'), 'extract decisions section');
assert(extractSection(mdWithSections, '不存在的段落') === null, 'missing section returns null');

// Test snapshot preserves existing sections
const snapshotWithHistory = generateSnapshot(agg, project, 'test-sess', mdWithSections);
assert(snapshotWithHistory.includes('Approach A'), 'preserves failed attempts from history');
assert(snapshotWithHistory.includes('Chose X'), 'preserves decisions from history');

// --- E2E test: run() ---

// Prepare mock observations file
const { detectProject, _resetCacheForTesting } = require('../lib/project-detect');
_resetCacheForTesting();
resetConfig();
const testProject = detectProject('/Volumes/machub_app/proj/everything-claude-code');
const obsFile = path.join(testProject.dir, 'observations.jsonl');

// Write mock observations
const mockObs = testObs.map(o => Object.assign({}, o, {
  timestamp: '2026-04-01T00:30:00Z',
  session: 'e2e-session',
  project_id: testProject.id,
  project_name: testProject.name
}));
const { ensureDir } = require('../lib/utils');
ensureDir(path.dirname(obsFile));
fs.writeFileSync(obsFile, mockObs.map(o => JSON.stringify(o)).join('\n') + '\n');

// Run the hook
const { run } = require('../hooks/pre-compact');
const rawInput = JSON.stringify({ cwd: '/Volumes/machub_app/proj/everything-claude-code' });
const result = run(rawInput);

assert(result === rawInput, 'run() passes through raw input');

// Check session-state file was created
const sessionStateDir = path.join(TEST_DATA_DIR, 'session-state');
const stateFiles = fs.existsSync(sessionStateDir) ? fs.readdirSync(sessionStateDir) : [];
assert(stateFiles.length > 0, 'session-state file created');

if (stateFiles.length > 0) {
  const stateContent = fs.readFileSync(path.join(sessionStateDir, stateFiles[0]), 'utf8');
  assert(stateContent.includes('压缩前快照'), 'state file has snapshot header');
  assert(stateContent.includes('src/app.js'), 'state file has modified files');
  assert(stateContent.includes('npm test'), 'state file has commands');
}

// Check compaction log
const compactionLog = path.join(TEST_DATA_DIR, 'compaction-log.txt');
assert(fs.existsSync(compactionLog), 'compaction-log.txt created');
if (fs.existsSync(compactionLog)) {
  const logContent = fs.readFileSync(compactionLog, 'utf8');
  assert(logContent.includes('session='), 'log has session id');
  assert(logContent.includes('project='), 'log has project name');
}

// --- Cleanup & Summary ---
cleanup();
console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
