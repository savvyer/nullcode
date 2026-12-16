/**
 * Sandboxed sessions (src/main/sandbox/): pi and everything it runs work in a Linux container of
 * the project's own, made with the Docker the user has installed.
 */

export interface SandboxStatus {
  /** `missing`: no `docker` command; `stopped`: the engine does not answer; `windows`: it runs Windows containers. */
  docker: 'ready' | 'missing' | 'stopped' | 'windows';
  /** The image is built; the first session otherwise waits for it. */
  image: boolean;
}

/** A port of this machine as a sandboxed program reaches it. */
export const HOST_ALIAS = 'host.docker.internal';

const LOOPBACK_URL = /\b(https?:\/\/(?:[^\s/"'@]*@)?)(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/"'\s]|$)/gi;

/** Points the loopback URLs in `text` at the host: inside a container loopback is the container. */
export function hostUrls(text: string): string {
  return text.replace(LOOPBACK_URL, `$1${HOST_ALIAS}`);
}

/** The port of a URL on this machine's loopback, or null for any other URL. */
export function loopbackPort(url: string): number | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const secure = u.protocol === 'https:' || u.protocol === 'wss:';
  if (!secure && u.protocol !== 'http:' && u.protocol !== 'ws:') return null;
  if (u.hostname !== 'localhost' && !u.hostname.endsWith('.localhost') && u.hostname !== '127.0.0.1' && u.hostname !== '[::1]') return null;
  return u.port ? Number(u.port) : secure ? 443 : 80;
}
