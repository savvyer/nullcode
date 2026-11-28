/**
 * Renderer-local preferences in localStorage (panel widths, feature toggles, collapsed branches).
 * Storage may be unavailable; reads then return the default and writes are dropped.
 */
export const store = {
  /**
   * Reads a JSON value.
   * @param key Storage key.
   * @param fallback Value when missing or unreadable.
   * @returns The stored value or the fallback.
   */
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      // Storage disabled or corrupt value: use the default.
      return fallback;
    }
  },
  /**
   * Writes a JSON value.
   * @param key Storage key.
   * @param value Any JSON value.
   */
  set(key: string, value: unknown): void {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage disabled or full: keep the value in memory only.
    }
  },
};
