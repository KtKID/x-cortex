#!/usr/bin/env node
'use strict';

/**
 * Tests for hooks/observe.js
 *
 * Uses /private/tmp/claude/ for test data to stay within sandbox write-allow.
 * Sets XCORTEX_DATA_DIR env before loading modules so all writes go to tmp.
 */

const path = require('path');
const fs = require('fs');

// --- Sandbox-safe setup: redirect data dir to tmp ---
const TEST_DATA_DIR = path.join('/private/tmp/claude', `x-cortex-test-${process.pid}`);
process.env.XCORTEX_DATA_DIR = TEST_DATA_DIR;

// Ensure clean state — reset config cache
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
  try {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  } catch { /* best effort */ }
}

// --- Unit tests ---

const { scrubSecrets, truncate, shouldSkip } = require('../hooks/observe');

// scrubSecrets
assert(scrubSecrets('api_key="sk-proj-abc123def456"').includes('[REDACTED]'), 'scrub api_key');
assert(scrubSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9').includes('[REDACTED]'), 'scrub auth bearer');
assert(scrubSecrets('password: mySecretPass123').includes('[REDACTED]'), 'scrub password');
assert(scrubSecrets('no secrets here') === 'no secrets here', 'no secrets unchanged');

// truncate
assert(truncate('short', 100) === 'short', 'truncate short');
assert(truncate('a'.repeat(200), 50).includes('[truncated]'), 'truncate long');
assert(truncate({ key: 'val' }, 100) === '{"key":"val"}', 'truncate object');
assert(truncate(null, 100) === '', 'truncate null');

// shouldSkip
const stdConfig = { hookProfile: 'standard' };
assert(shouldSkip({}, stdConfig) === false, 'normal not skipped');
assert(shouldSkip({ agent_id: 'abc' }, stdConfig) === true, 'subagent skipped');
assert(shouldSkip({}, { hookProfile: 'minimal' }) === true, 'minimal skipped');
assert(shouldSkip({ cwd: '/home/user/observer-sessions/x' }, stdConfig) === true, 'observer path skipped');

// --- E2E tests ---

// PreToolUse
process.argv[2] = 'pre:observe';
delete require.cache[require.resolve('../hooks/observe')];
const { run } = require('../hooks/observe');

const preInput = JSON.stringify({
  tool_name: 'Bash',
  tool_input: { command: 'ls -la' },
  session_id: 'test-session-e2e',
  cwd: '/Volumes/machub_app/proj/everything-claude-code'
});

const preResult = run(preInput);
assert(preResult === preInput, 'pre passthrough');

const { detectProject, _resetCacheForTesting } = require('../lib/project-detect');
_resetCacheForTesting();
const project = detectProject('/Volumes/machub_app/proj/everything-claude-code');
const obsFile = path.join(project.dir, 'observations.jsonl');

assert(fs.existsSync(obsFile), 'observations file created');

if (fs.existsSync(obsFile)) {
  const lines = fs.readFileSync(obsFile, 'utf8').trim().split('\n');
  const lastPre = JSON.parse(lines[lines.length - 1]);
  assert(lastPre.event === 'tool_start', 'pre event is tool_start');
  assert(lastPre.tool === 'Bash', 'pre tool is Bash');
  assert(typeof lastPre.input === 'string', 'pre has input');
  assert(typeof lastPre.timestamp === 'string', 'pre has timestamp');
  assert(lastPre.project_name === 'everything-claude-code', 'pre project_name');

  // PostToolUse
  process.argv[2] = 'post:observe';
  delete require.cache[require.resolve('../hooks/observe')];
  const observePost = require('../hooks/observe');

  const postInput = JSON.stringify({
    tool_name: 'Bash',
    tool_output: 'total 42\ndrwxr-xr-x  5 user  staff  160 Mar 31 14:00 .',
    session_id: 'test-session-e2e',
    cwd: '/Volumes/machub_app/proj/everything-claude-code'
  });

  observePost.run(postInput);

  const lines2 = fs.readFileSync(obsFile, 'utf8').trim().split('\n');
  const lastPost = JSON.parse(lines2[lines2.length - 1]);
  assert(lastPost.event === 'tool_complete', 'post event is tool_complete');
  assert(typeof lastPost.output === 'string', 'post has output');
  assert(lastPost.input === undefined, 'post has no input');

  // Secret scrubbing in context
  process.argv[2] = 'pre:observe';
  delete require.cache[require.resolve('../hooks/observe')];
  const observeSecret = require('../hooks/observe');

  const secretInput = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'curl -H "Authorization: Bearer sk-abc123defghijk"' },
    session_id: 'test-session-e2e',
    cwd: '/Volumes/machub_app/proj/everything-claude-code'
  });

  observeSecret.run(secretInput);

  const lines3 = fs.readFileSync(obsFile, 'utf8').trim().split('\n');
  const lastSecret = JSON.parse(lines3[lines3.length - 1]);
  assert(lastSecret.input.includes('[REDACTED]'), 'secret is scrubbed in observation');
  assert(!lastSecret.input.includes('sk-abc123defghijk'), 'secret value not present');

  // Verify registry was created
  const registryFile = path.join(TEST_DATA_DIR, 'projects.json');
  assert(fs.existsSync(registryFile), 'projects.json registry created');
  if (fs.existsSync(registryFile)) {
    const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    assert(typeof registry[project.id] === 'object', 'project in registry');
    assert(registry[project.id].name === 'everything-claude-code', 'registry project name');
  }
}

// --- Cleanup & Summary ---
cleanup();
console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('Some tests failed!');
}
process.exit(failed > 0 ? 1 : 0);
