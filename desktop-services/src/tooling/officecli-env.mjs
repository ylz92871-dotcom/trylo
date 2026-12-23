/**
 * Child-process environment for every OfficeCLI invocation.
 *
 * The shipped OfficeCLI can update itself and install skills/MCP entries from
 * an ambient network. Trylo pins the binary and owns installation, so every
 * spawned process forces both self-mutating switches off. Keeping this in one
 * seam means a new call site cannot silently omit one of the flags.
 */

export const OFFICECLI_SKIP_UPDATE = 'OFFICECLI_SKIP_UPDATE';
export const OFFICECLI_NO_AUTO_INSTALL = 'OFFICECLI_NO_AUTO_INSTALL';

export const OFFICECLI_GUARD_ENV = Object.freeze({
  [OFFICECLI_SKIP_UPDATE]: '1',
  [OFFICECLI_NO_AUTO_INSTALL]: '1',
});

/**
 * Compose the environment for an OfficeCLI child process.
 *
 * Guards are written last so neither the ambient process nor a caller
 * override can re-enable self-update or auto-install. `extra` remains
 * useful for command-specific switches (resident flush, JSON mode, cwd-local
 * temp roots).
 */
export function officeCliChildEnv(baseEnv = process.env, extra = {}) {
  const env = { ...(baseEnv || {}), ...(extra || {}) };
  Object.assign(env, OFFICECLI_GUARD_ENV);
  return env;
}

/** True when both guards are present with the forced value. */
export function hasOfficeCliGuards(env = process.env) {
  return Object.keys(OFFICECLI_GUARD_ENV).every(key => String(env?.[key] ?? '') === '1');
}
