#!/usr/bin/env node
'use strict';

/**
 * Lightweight hook wrapper for x-cortex.
 *
 * Usage (from hooks.json):
 *   node "<PLUGIN_ROOT>/lib/run-hook.js" <hookId> <scriptRelativePath> [profilesCsv]
 *
 * Flow:
 *   1. Read stdin (Claude Code hook JSON)
 *   2. Check if hook is enabled (profile + disabled list)
 *   3. require(script).run(raw) — zero process spawn overhead
 *   4. Emit result to stdout
 */

const fs = require('fs');
const path = require('path');
const { isHookEnabled } = require('./hook-flags');

const MAX_STDIN = 1024 * 1024; // 1MB

function readStdinRaw() {
  return new Promise(resolve => {
    let raw = '';
    let truncated = false;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      if (raw.length < MAX_STDIN) {
        const remaining = MAX_STDIN - raw.length;
        raw += chunk.substring(0, remaining);
        if (chunk.length > remaining) truncated = true;
      } else {
        truncated = true;
      }
    });
    process.stdin.on('end', () => resolve({ raw, truncated }));
    process.stdin.on('error', () => resolve({ raw, truncated }));
  });
}

function emitHookResult(raw, output) {
  if (typeof output === 'string' || Buffer.isBuffer(output)) {
    process.stdout.write(String(output));
    return 0;
  }

  if (output && typeof output === 'object') {
    if (output.stderr) {
      const stderr = output.stderr.endsWith('\n') ? output.stderr : `${output.stderr}\n`;
      process.stderr.write(stderr);
    }

    if (Object.prototype.hasOwnProperty.call(output, 'stdout')) {
      process.stdout.write(String(output.stdout ?? ''));
    } else if (!Number.isInteger(output.exitCode) || output.exitCode === 0) {
      process.stdout.write(raw);
    }

    return Number.isInteger(output.exitCode) ? output.exitCode : 0;
  }

  // Default: pass through raw input
  process.stdout.write(raw);
  return 0;
}

function getPluginRoot() {
  if (process.env.XCORTEX_ROOT && process.env.XCORTEX_ROOT.trim()) {
    return path.resolve(process.env.XCORTEX_ROOT.trim());
  }
  return path.resolve(__dirname, '..');
}

async function main() {
  const [, , hookId, relScriptPath, profilesCsv] = process.argv;
  const { raw, truncated } = await readStdinRaw();

  if (!hookId || !relScriptPath) {
    process.stdout.write(raw);
    process.exit(0);
  }

  if (!isHookEnabled(hookId, { profiles: profilesCsv })) {
    process.stdout.write(raw);
    process.exit(0);
  }

  const pluginRoot = getPluginRoot();
  const resolvedRoot = path.resolve(pluginRoot);
  const scriptPath = path.resolve(pluginRoot, relScriptPath);

  // Prevent path traversal outside the plugin root
  if (!scriptPath.startsWith(resolvedRoot + path.sep) && scriptPath !== resolvedRoot) {
    process.stderr.write(`[x-cortex] Path traversal rejected for ${hookId}: ${scriptPath}\n`);
    process.stdout.write(raw);
    process.exit(0);
  }

  if (!fs.existsSync(scriptPath)) {
    process.stderr.write(`[x-cortex] Script not found for ${hookId}: ${scriptPath}\n`);
    process.stdout.write(raw);
    process.exit(0);
  }

  // Direct require() — no child process spawn
  let hookModule;
  try {
    hookModule = require(scriptPath);
  } catch (err) {
    process.stderr.write(`[x-cortex] require() failed for ${hookId}: ${err.message}\n`);
    process.stdout.write(raw);
    process.exit(0);
  }

  if (hookModule && typeof hookModule.run === 'function') {
    try {
      const output = hookModule.run(raw, { truncated, maxStdin: MAX_STDIN });
      process.exit(emitHookResult(raw, output));
    } catch (err) {
      process.stderr.write(`[x-cortex] run() error for ${hookId}: ${err.message}\n`);
      process.stdout.write(raw);
    }
    process.exit(0);
  }

  // No run() export — pass through
  process.stderr.write(`[x-cortex] No run() export in ${hookId}, passing through\n`);
  process.stdout.write(raw);
  process.exit(0);
}

main().catch(err => {
  process.stderr.write(`[x-cortex] run-hook error: ${err.message}\n`);
  process.exit(0);
});
