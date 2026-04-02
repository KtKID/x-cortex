'use strict';

/**
 * Hook enable/disable controls for x-cortex.
 *
 * Controls:
 * - XCORTEX_HOOK_PROFILE=minimal|standard|strict (default: standard)
 * - XCORTEX_DISABLED_HOOKS=comma,separated,hook,ids
 */

const VALID_PROFILES = new Set(['minimal', 'standard', 'strict']);

function normalizeId(value) {
  return String(value || '').trim().toLowerCase();
}

function getHookProfile() {
  const raw = String(process.env.XCORTEX_HOOK_PROFILE || 'standard').trim().toLowerCase();
  return VALID_PROFILES.has(raw) ? raw : 'standard';
}

function getDisabledHookIds() {
  const raw = String(process.env.XCORTEX_DISABLED_HOOKS || '');
  if (!raw.trim()) return new Set();

  return new Set(
    raw
      .split(',')
      .map(v => normalizeId(v))
      .filter(Boolean)
  );
}

function parseProfiles(rawProfiles, fallback) {
  const defaultFallback = fallback || ['standard', 'strict'];
  if (!rawProfiles) return [...defaultFallback];

  if (Array.isArray(rawProfiles)) {
    const parsed = rawProfiles
      .map(v => String(v || '').trim().toLowerCase())
      .filter(v => VALID_PROFILES.has(v));
    return parsed.length > 0 ? parsed : [...defaultFallback];
  }

  const parsed = String(rawProfiles)
    .split(',')
    .map(v => v.trim().toLowerCase())
    .filter(v => VALID_PROFILES.has(v));

  return parsed.length > 0 ? parsed : [...defaultFallback];
}

/**
 * Check if a hook is enabled given current profile and disabled list.
 * @param {string} hookId
 * @param {object} [options]
 * @param {string|string[]} [options.profiles] - Allowed profiles (default: standard,strict)
 * @returns {boolean}
 */
function isHookEnabled(hookId, options) {
  const opts = options || {};
  const id = normalizeId(hookId);
  if (!id) return true;

  const disabled = getDisabledHookIds();
  if (disabled.has(id)) return false;

  const profile = getHookProfile();
  const allowedProfiles = parseProfiles(opts.profiles);
  return allowedProfiles.includes(profile);
}

module.exports = {
  VALID_PROFILES,
  normalizeId,
  getHookProfile,
  getDisabledHookIds,
  parseProfiles,
  isHookEnabled
};
