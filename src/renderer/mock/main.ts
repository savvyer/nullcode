/**
 * Entry of the browser mock mode (scripts/mock.mjs): the mock bridge first, then the real renderer.
 * ES modules evaluate their imports in order, so `window.nullcode` exists when the app starts.
 */
import './install.ts';
import '../index.ts';
