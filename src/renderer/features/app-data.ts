import { computed, signal } from '@preact/signals';
import { isAddedProvider, keyOwner, type AppSettings, type CatalogState, type SecretsStatus, type SystemInfo, type UpdateState } from '../../shared/api.ts';
import { call, onEvent } from '../bridge.ts';
import { locale } from '../i18n.ts';
import { providerList } from '../logic/models.ts';
import type { Context } from '../kernel.ts';
import type { AppService } from '../types.ts';

export function appData(ctx: Context): void {
  const settings = signal<AppSettings | null>(null);
  const secrets = signal<SecretsStatus | null>(null);
  const catalog = signal<CatalogState | null>(null);
  const updates = signal<UpdateState>({ step: 'idle', release: null, received: 0, total: 0, failed: null });
  const system = signal<SystemInfo | null>(null);
  /** Providers with a key (their own or a shared one), and the added ones, which need none. */
  const keyed = computed(() => {
    const owners = new Set((secrets.value?.providers ?? []).filter((p) => p.configured).map((p) => p.id));
    return new Set(providerList(catalog.value).filter((p) => isAddedProvider(p.id) || owners.has(keyOwner(p.id))).map((p) => p.id));
  });
  const hasKey = computed(() => keyed.value.size > 0);
  const byRef = computed(() => new Map((catalog.value?.models ?? []).map((m) => [m.ref, m])));
  const svc: AppService = {
    settings,
    secrets,
    catalog,
    updates,
    system,
    hasKey,
    keyed,
    async load() {
      const [s, k, m, i, u] = await Promise.all([call('settings.get'), call('secrets.status'), call('models.list'), call('system.info'), call('updates.state')]);
      if (s.ok) {
        settings.value = s.value;
        locale.value = s.value.language;
      }
      if (k.ok) secrets.value = k.value;
      if (m.ok) catalog.value = m.value;
      if (i.ok) system.value = i.value;
      if (u.ok) updates.value = u.value;
    },
    async setSettings(patch) {
      const r = await call('settings.set', patch);
      if (r.ok) settings.value = r.value;
    },
    async refreshSecrets() {
      const r = await call('secrets.status');
      if (r.ok) secrets.value = r.value;
    },
    async refreshModels() {
      const r = await call('models.refresh');
      if (r.ok) {
        catalog.value = r.value;
        return r.value.error;
      }
      return r.error;
    },
    model: (ref) => (ref ? byRef.value.get(ref) : undefined),
    keyFor: (provider) => keyed.value.has(provider),
  };
  ctx.provide('app', svc);
  onEvent('updates.state', (state) => { updates.value = state; });
  onEvent('catalog.updated', (state) => { catalog.value = state; });
}
