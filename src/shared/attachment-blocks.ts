/**
 * Inline attachment blocks that the main process puts before the typed text of a user message
 * (the format pi's CLI uses for `@file` arguments, cli/file-processor.js): `<file name="...">` with
 * the file text or a folder listing (empty for images, which travel as `ImageContent`), and
 * `<chat title="..." session="...">` with another session's transcript. Attribute values are
 * escaped with `escapeAttr`, and `<element name="..." url="...">` with an element picked in the built-in
 * browser (src/main/browser/service.ts). Producer: src/main/files.ts; readers: session titles
 * (src/main/sessions/parse.ts, src/shared/titles.ts) and the transcript chips of the renderer.
 */

/** Every inline block with its trailing newline; for `String.replace` only (global, stateful). */
export const INLINE_BLOCKS = /<(file|chat|element)\b[^>]*>[\s\S]*?<\/\1>\n?/g;
/** The typed text of a user message: inline blocks removed, whitespace collapsed. */
export const typedText = (text: string): string => text.replace(INLINE_BLOCKS, ' ').replace(/\s+/g, ' ').trim();
/** Opening tag of a block at the start of a text: tag name and raw attributes. */
export const BLOCK_START = /^<(file|chat|element)\s([^>]*)>/;

/** Escapes an attribute value (`&` and `"`). */
export const escapeAttr = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
/** Reverses `escapeAttr`. */
export const unescapeAttr = (value: string): string => value.replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/**
 * Reads one attribute of a `BLOCK_START` match.
 * @param attrs Raw attribute text.
 * @param name Attribute name.
 * @returns The unescaped value, or '' when absent.
 */
export function blockAttr(attrs: string, name: string): string {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? unescapeAttr(m[1]!) : '';
}

/**
 * A `<file>` block.
 * @param name Absolute path (a folder ends with the path separator).
 * @param body File text or folder listing; null for an image (an empty block).
 * @returns The block with its trailing newline.
 */
export function fileBlock(name: string, body: string | null): string {
  return body === null ? `<file name="${escapeAttr(name)}"></file>\n` : `<file name="${escapeAttr(name)}">\n${body}\n</file>\n`;
}

/**
 * An `<element>` block: an element picked in the built-in browser.
 * @param name Its label (`button.login-btn`).
 * @param url The page.
 * @param body The user's note and what the page says about the element.
 * @param picture Its picture is one of the message's images (`ImageContent`).
 * @returns The block with its trailing newline.
 */
export function elementBlock(name: string, url: string, body: string, picture: boolean): string {
  return `<element name="${escapeAttr(name)}" url="${escapeAttr(url)}"${picture ? ' picture="1"' : ''}>\n${body}\n</element>\n`;
}

/**
 * A `<chat>` block.
 * @param title Session title.
 * @param sessionId Session id.
 * @param text Transcript text.
 * @returns The block with its trailing newline.
 */
export function chatBlock(title: string, sessionId: string, text: string): string {
  return `<chat title="${escapeAttr(title)}" session="${escapeAttr(sessionId)}">\n${text}\n</chat>\n`;
}
