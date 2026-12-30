/**
 * Every bridge call resolves to a `Result`; the main process never rejects a call for an expected
 * failure, so the renderer can switch on `code`.
 */

export type AppErrorCode =
  | 'invalid-argument'
  | 'not-found'
  | 'no-api-key'
  /** pi rejected `set_model` (provider without auth, or an id pi does not know). */
  | 'model-not-found'
  /** The session is streaming and the command needs an idle agent. */
  | 'busy'
  /** The folder a session works in is not there. */
  | 'folder-missing'
  | 'pi-exited'
  | 'pi-start-failed'
  /** A pi command failed with an error message that has no dedicated code. */
  | 'pi-error'
  /** A model request failed. */
  | 'provider-error'
  /** The provider refused the key. */
  | 'provider-auth'
  | 'timeout'
  | 'git-bash-missing'
  | 'worktree-failed'
  /** No Docker to run a sandboxed session with. */
  | 'docker-unavailable'
  | 'sandbox-failed'
  /** The project's git data names other folders than the sandbox was made for; a reset allows them. */
  | 'sandbox-moved'
  /** Access to GitHub was asked for, but `gh` is missing or not logged in. */
  | 'github-login'
  /** A bundled tool (fd, rg) or the speech model is missing; run scripts/fetch-tools.mjs. */
  | 'tool-missing'
  | 'too-large'
  | 'unsupported-file'
  | 'outside-project'
  | 'encryption-unavailable'
  | 'network'
  /** Others changed a revert target since the checkpoint (pass `force` to overwrite). */
  | 'conflict'
  /** The user dismissed a system dialog. */
  | 'cancelled'
  | 'internal';

/** A failure with a stable code and a human-readable English message (for logs and fallbacks). */
export interface AppError {
  code: AppErrorCode;
  message: string;
  /** Extra data for some codes, e.g. `{ provider }` for `no-api-key`, `{ installUrl }` for `git-bash-missing`. */
  detail?: Record<string, string | number | boolean | null>;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: AppError };

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function fail<T = never>(code: AppErrorCode, message: string, detail?: AppError['detail']): Result<T> {
  return { ok: false, error: detail ? { code, message, detail } : { code, message } };
}

/** An exception that carries an `AppError`; thrown inside the main process and turned into a `Result` at the IPC edge. */
export class AppFailure extends Error {
  readonly error: AppError;
  constructor(code: AppErrorCode, message: string, detail?: AppError['detail']) {
    super(message);
    this.name = 'AppFailure';
    this.error = detail ? { code, message, detail } : { code, message };
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
