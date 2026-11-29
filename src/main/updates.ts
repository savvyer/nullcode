/**
 * Update check: one request to GitHub's "latest release" endpoint, made only when the user presses
 * "Check for updates" in Settings (no check at start, no polling). Nothing is downloaded or
 * installed: the UI opens the release page and the user replaces the app by hand.
 */
import { RELEASES_REPO, type UpdateCheck } from '../shared/api.ts';
import { AppFailure, errorMessage } from '../shared/errors.ts';
import { isRecord } from './fs-util.ts';
import { fetchJson, type FetchLike } from './http.ts';

/** GitHub's latest published release (drafts and prereleases excluded); public, no credentials. */
export const LATEST_RELEASE_URL = `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`;
const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;

export interface UpdateCheckOptions {
  fetch: FetchLike;
  /** package.json `version` of the running app. */
  currentVersion: string;
  platform: string;
  arch: string;
}

/**
 * Compares two `major.minor.patch` versions.
 * @returns Negative, 0 or positive like a sort comparator; null when either is not plain semver.
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = VERSION.exec(a);
  const pb = VERSION.exec(b);
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Asks GitHub for the latest release and compares it with the running version.
 * @throws AppFailure `network` when the request fails or the answer is not a release of nullcode.
 */
export async function checkForUpdate(o: UpdateCheckOptions): Promise<UpdateCheck> {
  let body: unknown;
  try {
    body = await fetchJson(o.fetch, LATEST_RELEASE_URL, { accept: 'application/vnd.github+json', headers: { 'x-github-api-version': '2022-11-28' }, maxBytes: 2 * 1024 * 1024 });
  } catch (error) {
    throw new AppFailure('network', errorMessage(error));
  }
  if (!isRecord(body) || typeof body['tag_name'] !== 'string') throw new AppFailure('network', 'unexpected release: no tag_name');
  const latest = body['tag_name'].replace(/^v/, '');
  const order = compareVersions(latest, o.currentVersion);
  if (order === null) throw new AppFailure('network', `unexpected release: cannot compare ${JSON.stringify(body['tag_name'])} with ${o.currentVersion}`);
  // Archives are named `nullcode-<version>-<platform>-<arch>.<ext>` (scripts/package.mjs); the
  // release's own list decides which targets exist.
  const base = `nullcode-${latest}-${o.platform}-${o.arch}`;
  const archives = [`${base}.zip`, `${base}.tar.gz`];
  const assets = Array.isArray(body['assets']) ? body['assets'] : [];
  const asset = assets.flatMap((a) => (isRecord(a) && typeof a['name'] === 'string' && archives.includes(a['name']) ? [a['name']] : []))[0] ?? null;
  return {
    latest,
    newer: order > 0,
    publishedAt: typeof body['published_at'] === 'string' ? body['published_at'] : null,
    asset,
  };
}
