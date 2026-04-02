#!/usr/bin/env node
'use strict';

/**
 * Tests for lib/agent-trigger.js
 *
 * NOTE: Does NOT actually spawn claude CLI — only tests shouldTrigger logic
 * and prompt generation. triggerAgent is tested structurally (build prompt, check marker).
 */

const path = require('path');
const fs = require('fs');

const TEST_DATA_DIR = path.join('/private/tmp/claude', `x-cortex-agent-${process.pid}`);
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

const { shouldTrigger, parseSchedule, buildPrompt } = require('../lib/agent-trigger');

// --- parseSchedule ---
assert(parseSchedule('manual').mode === 'manual', 'parse manual');
assert(parseSchedule('on-compact').mode === 'on-compact', 'parse on-compact');
assert(parseSchedule('interval:5m').mode === 'interval', 'parse interval mode');
assert(parseSchedule('interval:5m').intervalMinutes === 5, 'parse interval minutes');
assert(parseSchedule('interval:30m').intervalMinutes === 30, 'parse 30m interval');
assert(parseSchedule('unknown-thing').mode === 'manual', 'unknown falls back to manual');
assert(parseSchedule(null).mode === 'manual', 'null falls back to manual');
assert(parseSchedule('').mode === 'manual', 'empty falls back to manual');

// --- shouldTrigger ---

// manual mode: never auto-triggers
assert(shouldTrigger('manual', { event: 'compact' }) === false, 'manual: no trigger on compact');
assert(shouldTrigger('manual', { event: 'timer' }) === false, 'manual: no trigger on timer');

// on-compact mode
assert(shouldTrigger('on-compact', { event: 'compact' }) === true, 'on-compact: triggers on compact');
assert(shouldTrigger('on-compact', { event: 'timer' }) === false, 'on-compact: no trigger on timer');

// interval mode — first call should trigger (no marker file yet)
assert(shouldTrigger('interval:5m', { event: 'timer' }) === true, 'interval: first call triggers');

// interval mode — create a recent marker, should not trigger
const { ensureDir, writeFile } = require('../lib/utils');
const markerFile = path.join(TEST_DATA_DIR, '.agent-last-trigger');
ensureDir(path.dirname(markerFile));
writeFile(markerFile, new Date().toISOString());
// Need to reset config cache since data dir changed
resetConfig();
assert(shouldTrigger('interval:5m', { event: 'timer' }) === false, 'interval: recent marker blocks trigger');

// --- buildPrompt ---
const prompt = buildPrompt('/tmp/snapshot.md', '/tmp/obs.jsonl');
assert(prompt.includes('/tmp/snapshot.md'), 'prompt has snapshot path');
assert(prompt.includes('/tmp/obs.jsonl'), 'prompt has observations path');
assert(prompt.includes('语义分析快照'), 'prompt has Chinese section header');
assert(prompt.includes('关键决策'), 'prompt asks for decisions');
assert(prompt.includes('失败的尝试'), 'prompt asks for failed attempts');
assert(prompt.includes('可复用模式'), 'prompt asks for reusable patterns');

// --- Cleanup & Summary ---
cleanup();
console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
