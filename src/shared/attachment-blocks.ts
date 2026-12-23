/**
 * Inline blocks before the typed text of a user message: attachments, put there by the main process,
 * and the slash commands it names, put there by pi-package/extensions/commands.ts
 * (the format pi's CLI uses for `@file` arguments, cli/file-processor.js). A `<file>` block is
 * empty for images, which travel as `ImageContent`.
 */

/** Every inline block with its trailing newline; for `String.replace` only (global, stateful). */
export const INLINE_BLOCKS = /<(file|chat|element|command)\b[^>]*>[\s\S]*?<\/\1>\n?/g;
export const typedText = (text: string): string => text.replace(INLINE_BLOCKS, ' ').replace(/\s+/g, ' ').trim();
const BLOCK_START = /^<(file|chat|element|command)\s([^>]*)>/;

export const escapeAttr = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
export const unescapeAttr = (value: string): string => value.replace(/&quot;/g, '"').replace(/&amp;/g, '&');

export function blockAttr(attrs: string, name: string): string {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? unescapeAttr(m[1]!) : '';
}

/** Text inside a block must not end it (INLINE_BLOCKS takes the first closing tag). */
const inside = (tag: Block['tag'], text: string): string => text.replace(new RegExp(`</(?=${tag})`, 'gi'), '<\\/');

/**
 * @param name Absolute path (a folder ends with the path separator).
 * @param body File text or folder listing; null for an image (an empty block).
 */
export function fileBlock(name: string, body: string | null): string {
  return body === null ? `<file name="${escapeAttr(name)}"></file>\n` : `<file name="${escapeAttr(name)}">\n${inside('file', body)}\n</file>\n`;
}

/**
 * @param body The user's note and what the page says about the element.
 * @param picture Its picture is one of the message's images (`ImageContent`).
 */
export function elementBlock(name: string, url: string, body: string, picture: boolean): string {
  return `<element name="${escapeAttr(name)}" url="${escapeAttr(url)}"${picture ? ' picture="1"' : ''}>\n${inside('element', body)}\n</element>\n`;
}

export function chatBlock(title: string, sessionId: string, text: string): string {
  return `<chat title="${escapeAttr(title)}" session="${escapeAttr(sessionId)}">\n${inside('chat', text)}\n</chat>\n`;
}

/** @param body The command's instructions. */
export function commandBlock(name: string, body: string): string {
  return `<command name="/${escapeAttr(name)}">\nThe message below uses the command /${name}. Its instructions:\n\n${inside('command', body)}\n</command>\n`;
}

export interface Block { tag: 'file' | 'chat' | 'element' | 'command'; attrs: string; body: string; /** The whole block as it stands in the message. */ raw: string }

/** Splits a message into its leading blocks and the typed text. */
export function splitBlocks(text: string): { blocks: Block[]; rest: string } {
  const blocks: Block[] = [];
  let rest = text;
  for (;;) {
    const m = BLOCK_START.exec(rest);
    if (!m) break;
    const tag = m[1] as Block['tag'];
    const close = `</${tag}>\n`;
    const afterOpen = rest.slice(m[0].length);
    let end: number;
    if (afterOpen.startsWith(close)) end = m[0].length + close.length;
    else {
      const at = afterOpen.indexOf(`\n${close}`);
      if (at < 0) break;
      end = m[0].length + at + 1 + close.length;
    }
    blocks.push({ tag, attrs: m[2]!, body: afterOpen.slice(0, Math.max(0, end - m[0].length - close.length)), raw: rest.slice(0, end) });
    rest = rest.slice(end);
  }
  return { blocks, rest };
}

/** The message as the main process sent it, before pi-package/extensions/commands.ts added the commands it names. */
export function withoutCommands(text: string): string {
  const { blocks, rest } = splitBlocks(text);
  return blocks.filter((b) => b.tag !== 'command').map((b) => b.raw).join('') + rest;
}
