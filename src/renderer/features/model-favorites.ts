import { signal } from '@preact/signals';
import { L } from '../i18n.ts';
import { favoriteModels, loadUsage, recordUse, type ModelUsage } from '../logic/favorites.ts';
import { store } from '../store.ts';
import type { Context } from '../kernel.ts';

const USAGE_KEY = 'nc.modelUsage.v1';

export function modelFavorites(ctx: Context): void {
  const agent = ctx.need('agent');
  const usage = signal<ModelUsage>(loadUsage(store.get<unknown>(USAGE_KEY, {}), Date.now()));
  ctx.provide('favorites', {
    version: usage,
    group(lookup, filter) {
      const models = favoriteModels(usage.value, lookup, Date.now(), filter);
      return models.length > 0 ? { key: 'favorites', name: L('Избранное', 'Favorites'), models } : null;
    },
  });
  // Counts a message only once pi took it, under the model the session runs.
  ctx.on('prompt/sent', ({ view }) => {
    const ref = agent.effectiveModel(view);
    if (!ref) return;
    usage.value = recordUse(usage.value, ref, Date.now());
    store.set(USAGE_KEY, usage.value);
  });
}
