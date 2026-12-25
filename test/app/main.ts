/**
 * Entry of a test build (scripts/build.mjs `test`): the release app plus these modes.
 * - `NULLCODE_SMOKE=1`: keep the window off the screen, wait for the renderer ready signal, check the
 *   security posture and a few real bridge calls from inside the page, print one line and exit
 *   (0 ok, 1 failure). The startup model list fetch is skipped, so smoke runs stay offline.
 * - `NULLCODE_E2E=<keyless|turn|real>` with `NULLCODE_E2E_PROJECT=<folder>`: drive the window
 *   through a scenario (test/app/e2e.ts, run by scripts/e2e.ts), print one line and exit 0/1.
 *   Requires `NULLCODE_USER_DATA`, so it never runs on the real profile; offline like smoke mode.
 */
import { app, clipboard } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { KEY_OWNERS } from '../../src/shared/api.ts';
import { defaultMode, OUT_DIR, startApp, type RunMode } from '../../src/main/app.ts';
import { appResources } from '../../src/main/paths.ts';
import { utilityLauncher } from '../../src/main/pi/utility.ts';
import { e2eTimeoutMs, runE2e, type E2eScenario } from './e2e.ts';
import { checkLaunchLifecycle } from './lifecycle-check.ts';
import { runSmokeChecks, SMOKE_TIMEOUT_MS, type AppFacts } from './smoke.ts';

const E2E_SCENARIOS: readonly E2eScenario[] = ['keyless', 'turn', 'sandbox', 'real'];
const systemClipboard = { read: () => clipboard.readText(), write: (text: string) => clipboard.writeText(text) };

function appFacts(): AppFacts {
  return { name: app.getName(), version: app.getVersion(), platform: process.platform, versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node } };
}

function resolveRunMode(env: NodeJS.ProcessEnv): RunMode {
  const base = defaultMode(env);
  const offlineCheck = { mockKeychain: process.platform === 'darwin', singleInstance: false, background: true, quitWithLastWindow: true, fetchCatalogAtStart: false, shellEnv: false };
  if (env['NULLCODE_E2E']) {
    const scenario = E2E_SCENARIOS.find((s) => s === env['NULLCODE_E2E']);
    const project = env['NULLCODE_E2E_PROJECT'] ?? '';
    if (!scenario || !base.userData || !path.isAbsolute(project)) {
      console.error(`e2e: FAIL NULLCODE_E2E must be one of ${E2E_SCENARIOS.join(', ')}, with NULLCODE_USER_DATA and an absolute NULLCODE_E2E_PROJECT`);
      process.exit(1);
    }
    let started = false;
    return {
      ...base,
      ...offlineCheck,
      // The seeded catalog cache points a model at a local fake server.
      allowLoopbackHttp: true,
      pickFolder: async () => project,
      fixedKeys: Object.fromEntries(KEY_OWNERS.flatMap((p) => (env[p.env] ? [[p.id, env[p.env]!]] : []))),
      check: {
        label: 'e2e',
        deadlineMs: e2eTimeoutMs(scenario),
        deadlineMessage: `not finished after ${e2eTimeoutMs(scenario)} ms`,
        echoErrorsAfterReady: true,
        run: (contents) => {
          // A step may load the window again, which signals ready once more.
          if (started) return new Promise<never>(() => {});
          started = true;
          return runE2e(contents, { scenario, project, clipboard: systemClipboard, log: (line) => console.log(line) });
        },
      },
    };
  }
  if (env['NULLCODE_SMOKE'] === '1') {
    return {
      ...base,
      ...offlineCheck,
      // Smoke runs must not touch the real profile.
      userData: base.userData ?? { dir: path.join(os.tmpdir(), 'nullcode-smoke'), wipe: true },
      check: {
        label: 'smoke',
        deadlineMs: SMOKE_TIMEOUT_MS,
        deadlineMessage: `renderer not ready after ${SMOKE_TIMEOUT_MS} ms`,
        echoErrorsAfterReady: false,
        run: async (contents, payload, backend) => {
          const launcher = utilityLauncher(appResources({ outDir: OUT_DIR, resourcesDir: process.resourcesPath }).piBridge);
          const [page, launch] = await Promise.all([
            runSmokeChecks(contents, payload, appFacts(), { keyConfigured: (await backend?.hasKey()) ?? false, clipboard: systemClipboard, piProcesses: () => app.getAppMetrics().filter((m) => m.type === 'Utility' && m.name === 'pi').length }),
            checkLaunchLifecycle(launcher, app.getPath('userData')),
          ]);
          return `${page}; ${launch}`;
        },
      },
    };
  }
  return base;
}

startApp(resolveRunMode(process.env));
