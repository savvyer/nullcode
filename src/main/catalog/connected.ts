import { modelRef, parseModelRef, PROVIDERS, type ModelInfo } from '../../shared/api.ts';

/** `preferred` while its provider is connected, else a model of one that is; `preferred` again when none is. */
export function connectedModel(preferred: string, models: readonly ModelInfo[], connected: (provider: string) => boolean): string {
  if (connected(parseModelRef(preferred).provider)) return preferred;
  const hosted = PROVIDERS.find((p) => connected(p.id));
  return hosted ? modelRef(hosted.id, hosted.defaultModel) : models.find((m) => connected(m.provider))?.ref ?? preferred;
}
