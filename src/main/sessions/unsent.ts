/**
 * What the user wrote and did not send (`<userData>/unsent.json`), by session id, '' for the empty
 * chat. The window defines and reads the content (src/renderer/unsent.ts). Written at every change,
 * so that a crash loses nothing: localStorage reaches the disk only seconds later.
 */
import { errorMessage } from '../../shared/errors.ts';
import { isThinkingLevel } from '../../shared/pi-types.ts';
import { isRecord, readJson, writeFileAtomic } from '../fs-util.ts';
import type { LaunchModel } from '../pi/launch.ts';

/** What starts a session again that has no file yet. */
export interface UnsavedSession { cwd: string; sessionDir: string; model: LaunchModel; name: string | null; parent: string | null }

export interface Unsent {
  content: Record<string, unknown>;
  session: UnsavedSession | null;
}

const isUnsaved = (v: unknown): v is UnsavedSession => isRecord(v) && typeof v['cwd'] === 'string' && typeof v['sessionDir'] === 'string'
  && isRecord(v['model']) && typeof v['model']['provider'] === 'string' && typeof v['model']['id'] === 'string' && isThinkingLevel(v['model']['level']);

export class UnsentStore {
  readonly #file: string;
  #entries = new Map<string, Unsent>();
  #changed = false;
  #writing: Promise<void> | null = null;

  constructor(file: string) {
    this.#file = file;
  }

  get entries(): ReadonlyMap<string, Unsent> {
    return this.#entries;
  }

  async load(): Promise<void> {
    const raw = await readJson(this.#file);
    if (!isRecord(raw)) return;
    for (const [id, v] of Object.entries(raw)) {
      if (isRecord(v) && isRecord(v['content'])) this.#entries.set(id, { content: v['content'], session: isUnsaved(v['session']) ? v['session'] : null });
    }
  }

  set(id: string, unsent: Unsent | null): void {
    if (unsent) this.#entries.set(id, unsent);
    else if (!this.#entries.delete(id)) return;
    this.#changed = true;
    this.#writing ??= this.#write().finally(() => { this.#writing = null; });
  }

  /** Resolves once the file has the last change. */
  async written(): Promise<void> {
    while (this.#writing) await this.#writing;
  }

  async #write(): Promise<void> {
    while (this.#changed) {
      this.#changed = false;
      try {
        await writeFileAtomic(this.#file, `${JSON.stringify(Object.fromEntries(this.#entries))}\n`);
      } catch (error) {
        console.error(`nullcode: unsent messages not saved: ${errorMessage(error)}`);
      }
    }
  }
}
