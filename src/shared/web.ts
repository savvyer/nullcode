/** Web tools of pi-extensions/web.ts: names shared by the launcher and the renderer. */

/** Environment variable that turns the web tools on (`1`); set by the app from the Agent setting `webTools`. */
export const WEB_ENV = 'NULLCODE_WEB';
export const WEB_SEARCH_TOOL = 'web_search';
export const WEB_FETCH_TOOL = 'web_fetch';
export const WEB_TOOLS: readonly string[] = [WEB_SEARCH_TOOL, WEB_FETCH_TOOL];

/** Opening line of the wrapper around everything the web tools return (pi-extensions/web.ts `wrapUntrusted`). */
export const UNTRUSTED_NOTE = 'Untrusted content from the web';

/** The text inside a web tool's wrapper, for display; other text unchanged. */
export function unwrapWeb(text: string): string {
  if (!text.startsWith(UNTRUSTED_NOTE)) return text;
  return text.replace(/^[^\n]*\n<(web-content-[0-9a-f]+)>\n([\s\S]*)\n<\/\1>$/, '$2');
}
