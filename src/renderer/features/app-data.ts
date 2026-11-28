/**
 * Core feature `app-data`: app settings, key status, the model catalog and system facts, loaded
 * at startup and kept current (`catalog.updated`). Owns the UI locale's source of truth
 * (`settings.language`).
 */
import { computed, effect, signal } from '@preact/signals';
import { keyOwner, modelRef, parseModelRef, PROVIDERS, type AppSettings, type CatalogState, type SecretsStatus, type SystemInfo } from '../../shared/api.ts';
import { call, onEvent } from '../bridge.ts';
import { locale, T } from '../i18n.ts';
import type { FeatureDef } from '../kernel.ts';
import type { AppService } from '../types.ts';
import { G } from './groups.ts';

export const appData: FeatureDef = {
  id: 'app-data',
  name: T('Данные приложения', 'App data'),
  group: G.core,
  required: true,
  desc: T('Настройки, состояние ключей, список моделей и сведения о системе из основного процесса.', 'Settings, key status, the model list and system facts from the main process.'),
  apply(ctx) {
    const settings = signal<AppSettings | null>(null);
    const secrets = signal<SecretsStatus | null>(null);
    const catalog = signal<CatalogState | null>(null);
    const system = signal<SystemInfo | null>(null);
    /** Providers whose key (their own or a shared one) passes `has`. */
    const providersWith = (has: (owner: SecretsStatus['providers'][number]) => boolean) => {
      const owners = new Set((secrets.value?.providers ?? []).filter(has).map((p) => p.id));
      return new Set(PROVIDERS.filter((p) => owners.has(keyOwner(p.id))).map((p) => p.id));
    };
    const keyed = computed(() => providersWith((p) => p.configured || p.fromEnvironment));
    const hasKey = computed(() => keyed.value.size > 0);
    const byRef = computed(() => new Map((catalog.value?.models ?? []).map((m) => [m.ref, m])));
    const svc: AppService = {
      settings,
      secrets,
      catalog,
      system,
      hasKey,
      keyed,
      async load() {
        const [s, k, m, i] = await Promise.all([call('settings.get'), call('secrets.status'), call('models.list'), call('system.info')]);
        if (s.ok) {
          settings.value = s.value;
          locale.value = s.value.language;
        }
        if (k.ok) secrets.value = k.value;
        if (m.ok) catalog.value = m.value;
        if (i.ok) system.value = i.value;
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
    ctx.effect(() => onEvent('catalog.updated', (state) => { catalog.value = state; }));
    // When the default model's provider has no key but another provider has a saved one (also after
    // a removal), the default becomes that provider's pi default, so the next message works without
    // a trip to the model picker. A key only in the environment (HF_TOKEN set for other tools) never
    // picks the provider by itself.
    ctx.effect(() => effect(() => {
      const current = settings.value?.defaultModel;
      const models = byRef.value;
      const saved = providersWith((p) => p.configured);
      if (!current || saved.size === 0 || keyed.value.has(parseModelRef(current).provider)) return;
      const ref = PROVIDERS.filter((p) => saved.has(p.id)).map((p) => modelRef(p.id, p.defaultModel)).find((r) => models.has(r));
      if (ref) void svc.setSettings({ defaultModel: ref });
    }));
  },
};
