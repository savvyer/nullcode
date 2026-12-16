/**
 * What the app loads from pi's packages, checked on pi 1.10.0: its self-contained bundle, the model
 * data the catalog reads (src/main/backend.ts), and the modules the bundle loads from outside
 * itself: jiti (extensions), quickjs-wasi's wasm (codemode), photon (image resizing). The bundle's
 * other outside imports are optional (Bedrock, WebSocket speedups). `null` copies the whole package.
 */
export const PI_RUNTIME: ReadonlyArray<readonly [pkg: string, paths: readonly string[] | null]> = [
  ['@earendil-works/pi-coding-agent', ['package.json', 'dist/bundle']],
  ['@earendil-works/pi-ai', ['package.json', 'dist/providers/data']],
  ['jiti', null],
  ['quickjs-wasi', null],
  ['@silvia-odwyer/photon-node', null],
];

/** Files of those packages nothing loads. */
export const PI_RUNTIME_SKIPPED = { dirs: ['node_modules', '.bin'], files: /\.(map|d\.ts|d\.mts|d\.cts)$/ } as const;
