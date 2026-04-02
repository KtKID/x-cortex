#!/usr/bin/env node
'use strict';

/**
 * Integration test: full lifecycle observe → compact → session-start.
 *
 * Simulates the complete flow:
 * 1. Multiple tool calls trigger observations
 * 2. PreCompact generates a snapshot
 * 3. SessionStart loads the snapshot
 *
 * Uses /private/tmp/claude/ for sandbox safety.
 */

const path = require('path');
const fs = require('fs');

const TEST_DATA_DIR = path.join('/private/tmp/claude', `x-cortex-integ-${process.pid}`);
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

function requireFresh(mod) {
  delete require.cache[require.resolve(mod)];
  return require(mod);
}

console.log('=== Integration Test: observe → compact → session-start ===\n');

// --- Phase 1: Simulate tool calls via observe hook ---

console.log('Phase 1: Observing tool calls...');
process.argv[2] = 'pre:observe';

const toolCalls = [
  { tool_name: 'Read', tool_input: { file_path: '/src/app.js' }, event: 'pre' },
  { tool_name: 'Edit', tool_input: { file_path: '/src/app.js', old_string: 'a', new_string: 'b' }, event: 'pre' },
  { tool_name: 'Edit', tool_input: { file_path: '/src/app.js', old_string: 'c', new_string: 'd' }, event: 'pre' },
  { tool_name: 'Write', tool_input: { file_path: '/lib/new-util.js', content: 'module.exports = {}' }, event: 'pre' },
  { tool_name: 'Bash', tool_input: { command: 'npm test' }, event: 'pre' },
  { tool_name: 'Bash', tool_input: { command: 'git status' }, event: 'pre' },
  { tool_name: 'Grep', tool_input: { pattern: 'TODO' }, event: 'pre' },
];

const postResults = [
  { tool_name: 'Read', tool_output: 'file content here', event: 'post' },
  { tool_name: 'Edit', tool_output: 'ok', event: 'post' },
  { tool_name: 'Edit', tool_output: 'ok', event: 'post' },
  { tool_name: 'Write', tool_output: 'ok', event: 'post' },
  { tool_name: 'Bash', tool_output: 'FAIL: 2 tests failed\nTypeError: x is not a function', event: 'post' },
  { tool_name: 'Bash', tool_output: 'On branch main\nnothing to commit', event: 'post' },
  { tool_name: 'Grep', tool_output: 'src/app.js:42:// TODO fix this', event: 'post' },
];

const CWD = '/Volumes/machub_app/proj/everything-claude-code';

// Pre-tool observations
for (const tc of toolCalls) {
  process.argv[2] = 'pre:observe';
  const observe = requireFresh('../hooks/observe');
  observe.run(JSON.stringify({
    ...tc,
    session_id: 'integ-test-session',
    cwd: CWD
  }));
}

// Post-tool observations
for (const tc of postResults) {
  process.argv[2] = 'post:observe';
  const observe = requireFresh('../hooks/observe');
  observe.run(JSON.stringify({
    ...tc,
    session_id: 'integ-test-session',
    cwd: CWD
  }));
}

// Verify observations file
const { detectProject, _resetCacheForTesting } = require('../lib/project-detect');
_resetCacheForTesting();
resetConfig();
const project = detectProject(CWD);
const obsFile = path.join(project.dir, 'observations.jsonl');

assert(fs.existsSync(obsFile), 'P1: observations.jsonl exists');
const obsLines = fs.readFileSync(obsFile, 'utf8').trim().split('\n');
assert(obsLines.length === 14, `P1: 14 observations recorded (got ${obsLines.length})`);

// Check no secrets leaked (there shouldn't be any in this test, but verify scrubbing works)
const obsContent = fs.readFileSync(obsFile, 'utf8');
assert(!obsContent.includes('sk-proj-'), 'P1: no secret patterns in observations');

console.log(`  ✓ ${obsLines.length} observations recorded\n`);

// --- Phase 2: PreCompact generates snapshot ---

console.log('Phase 2: PreCompact snapshot...');
_resetCacheForTesting();
resetConfig();

const preCompact = requireFresh('../hooks/pre-compact');
const compactResult = preCompact.run(JSON.stringify({ cwd: CWD }));

assert(typeof compactResult === 'string', 'P2: pre-compact returns string');

const sessionStateDir = path.join(TEST_DATA_DIR, 'session-state');
const stateFiles = fs.existsSync(sessionStateDir) ? fs.readdirSync(sessionStateDir) : [];
assert(stateFiles.length > 0, 'P2: session-state file created');

let snapshotContent = '';
if (stateFiles.length > 0) {
  snapshotContent = fs.readFileSync(path.join(sessionStateDir, stateFiles[0]), 'utf8');
  assert(snapshotContent.includes('压缩前快照'), 'P2: has snapshot header');
  assert(snapshotContent.includes('/src/app.js'), 'P2: has modified file');
  assert(snapshotContent.includes('npm test'), 'P2: has command');
  assert(snapshotContent.includes('TypeError') || snapshotContent.includes('FAIL'), 'P2: has error');
  assert(snapshotContent.includes('Edit:'), 'P2: has tool stats');
}

// Check compaction log
const compactionLog = path.join(TEST_DATA_DIR, 'compaction-log.txt');
assert(fs.existsSync(compactionLog), 'P2: compaction-log.txt exists');

console.log(`  ✓ Snapshot: ${snapshotContent.length} chars\n`);

// --- Phase 3: SessionStart loads snapshot ---

console.log('Phase 3: SessionStart injection...');
_resetCacheForTesting();
resetConfig();

const sessionStart = requireFresh('../hooks/session-start');
const startResult = sessionStart.run(JSON.stringify({ cwd: CWD }));

assert(typeof startResult === 'object', 'P3: returns object');
assert(typeof startResult.stdout === 'string', 'P3: has stdout');
assert(startResult.exitCode === 0, 'P3: exitCode 0');

if (typeof startResult.stdout === 'string') {
  const parsed = JSON.parse(startResult.stdout);
  const ctx = parsed.hookSpecificOutput;
  assert(ctx !== undefined, 'P3: has hookSpecificOutput');
  assert(ctx.hookEventName === 'SessionStart', 'P3: hookEventName correct');
  assert(typeof ctx.additionalContext === 'string', 'P3: has additionalContext');
  assert(ctx.additionalContext.includes('上次会话快照'), 'P3: has time annotation');
  assert(ctx.additionalContext.includes('压缩前快照'), 'P3: has snapshot content');
  assert(ctx.additionalContext.includes('/src/app.js') || ctx.additionalContext.includes('app.js'), 'P3: has file info');
  console.log(`  ✓ Injected ${ctx.additionalContext.length} chars of context\n`);
}

// --- Phase 4: Verify agent-trigger framework ---

console.log('Phase 4: Agent trigger checks...');
resetConfig();
const { shouldTrigger, parseSchedule } = require('../lib/agent-trigger');

assert(parseSchedule('manual').mode === 'manual', 'P4: manual mode');
assert(shouldTrigger('manual', { event: 'compact' }) === false, 'P4: manual never triggers');
assert(shouldTrigger('on-compact', { event: 'compact' }) === true, 'P4: on-compact triggers');
console.log('  ✓ Agent trigger logic verified\n');

// --- Summary ---
cleanup();
console.log('━'.repeat(50));
console.log(`Integration test: ${passed} passed, ${failed} failed`);
if (failed === 0) {
  console.log('✓ Full lifecycle: observe → compact → session-start PASSED');
}
process.exit(failed > 0 ? 1 : 0);
