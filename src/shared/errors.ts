/**
 * Typed failures that cross the IPC boundary. Every bridge call resolves to a `Result`; the main
 * process never rejects a call for an expected failure, so the renderer can switch on `code`.
 */

/** Machine-readable failure kinds the UI can show specific states for. */
export type AppErrorCode =
  /** An IPC argument failed validation in the main process. */
  | 'invalid-argument'
  /** The referenced session, checkpoint, project, model or file is unknown. */
  | 'not-found'
  /** pi has no API key for the provider: show the "add your OpenCode key" state. */
  | 'no-api-key'
  /** pi rejected `set_model` (provider without auth, or an id pi does not know). */
  | 'model-not-found'
  /** The session is streaming and the command needs an idle agent. */
  | 'busy'
  /** The pi process exited (crash or stop) before answering. */
  | 'pi-exited'
  /** pi failed to start (spawn error, startup exit). */
  | 'pi-start-failed'
  /** A pi command failed with an error message that has no dedicated code. */
  | 'pi-error'
  /** No answer within the command's timeout. */
  | 'timeout'
  /** Windows without Git Bash: the agent cannot run shell commands. */
  | 'git-bash-missing'
  /** The session's git worktree could not be created (not a repository, no commits, git failed). */
  | 'worktree-failed'
  /** A bundled tool (fd, rg) is missing; run scripts/fetch-tools.mjs. */
  | 'tool-missing'
  /** A file exceeds the size limit for attachments, snapshots or listings. */
  | 'too-large'
  /** A file type that cannot be attached (binary, not an image). */
  | 'unsupported-file'
  /** A path resolves outside the project folder it must stay in. */
  | 'outside-project'
  /** The OS secret store cannot encrypt (no keyring); keys cannot be saved. */
  | 'encryption-unavailable'
  /** The OpenCode model list or the update check could not be fetched. */
  | 'network'
  /** A revert target changed after the checkpoint (pass `force` to overwrite). */
  | 'conflict'
  /** The user dismissed a system dialog. */
  | 'cancelled'
  /** Any other failure inside the main process. */
  | 'internal';

/** A failure with a stable code and a human-readable English message (for logs and fallbacks). */
export interface AppError {
  code: AppErrorCode;
  message: string;
  /** Extra data for some codes, e.g. `{ provider }` for `no-api-key`, `{ installUrl }` for `git-bash-missing`. */
  detail?: Record<string, string | number | boolean | null>;
}

/** Outcome of a bridge call. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: AppError };

/**
 * Builds a success result.
 * @param value The call's value.
 * @returns `{ ok: true, value }`.
 */
export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

/**
 * Builds a failure result.
 * @param code Failure kind.
 * @param message English description.
 * @param detail Optional structured data.
 * @returns `{ ok: false, error }`.
 */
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

/**
 * Message of a thrown value (`Error.message`, else its string form), for logs and `AppError` text.
 * @param error Anything a `catch` received.
 * @returns The message.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
