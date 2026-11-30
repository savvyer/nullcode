/** No `electron` import, so tests can load this module. */
import path from 'node:path';
import { APP_HOST, APP_ORIGIN, APP_SCHEME } from '../shared/ipc.ts';
import { isPathInside } from './fs-util.ts';

/**
 * Content Security Policy of the renderer: local scripts and styles only, no network, no frames.
 * `style-src 'self'` still allows styles set through the CSSOM (Preact `style` props).
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function isAppUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not an absolute URL (empty sender URL, garbage): never trusted.
    return false;
  }
  return parsed.protocol === `${APP_SCHEME}:` && parsed.host === APP_HOST && `${parsed.protocol}//${parsed.host}` === APP_ORIGIN;
}

export function resolveAppFile(url: string, rootDir: string): string | null {
  return isAppUrl(url) ? confinedFile(rootDir, new URL(url).pathname) : null;
}

/** @param pathname URL path, still percent-encoded (`/` is `index.html`). */
export function confinedFile(rootDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Malformed percent-encoding: reject the request.
    return null;
  }
  if (decoded.includes('\0')) return null;
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const root = path.resolve(rootDir);
  const file = path.resolve(root, relative);
  return isPathInside(root, file) ? file : null;
}

/** MIME types of the files the renderer build contains. */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export function mimeType(file: string): string {
  return MIME_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}
