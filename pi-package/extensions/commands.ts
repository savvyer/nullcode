/**
 * Slash commands (prompt templates and skills) anywhere in the user's message. pi expands only a
 * command that starts the message, and puts its text in place of what was typed. Here each command
 * becomes a block before the typed text, like an attachment (src/shared/attachment-blocks.ts): the
 * model gets the instructions, and the chat, the queue and the title keep the message as typed.
 */
import { readFile } from 'node:fs/promises';
import { stripFrontmatter, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { commandBlock, splitBlocks } from '../../src/shared/attachment-blocks.ts';
import { fillTemplate, mentionedCommands } from '../../src/shared/commands.ts';
import { errorMessage } from '../../src/shared/errors.ts';
import { projectFiles } from '../../src/main/project-files.ts';
import { requireEnv } from './env.ts';

export default function commands(pi: ExtensionAPI): void {
  pi.on('input', async (event, ctx) => {
    if (event.source === 'extension') return { action: 'continue' };
    const { blocks: before, rest: typed } = splitBlocks(event.text);
    // A queued message that is sent again has its commands already.
    if (!typed.includes('/') || before.some((b) => b.tag === 'command')) return { action: 'continue' };
    const files = projectFiles(ctx.cwd, requireEnv('PI_CODING_AGENT_DIR'));
    const known = new Map(pi.getCommands().filter((c) => c.source === 'prompt' || (c.source === 'skill' && files.skill(c.sourceInfo.path))).map((c) => [c.name, c]));
    let blocks = '';
    for (const { name, args } of mentionedCommands(typed, known)) {
      const { source, sourceInfo } = known.get(name)!;
      try {
        const body = stripFrontmatter(await readFile(sourceInfo.path, 'utf8')).trim();
        blocks += commandBlock(name, source === 'skill' ? `Skill file: ${sourceInfo.path}. References are relative to its folder.\n\n${body}` : fillTemplate(body, args));
      } catch (error) {
        ctx.ui.notify(`/${name}: ${errorMessage(error)}`, 'error');
      }
    }
    if (!blocks) return { action: 'continue' };
    return { action: 'transform', text: event.text.slice(0, event.text.length - typed.length) + blocks + typed };
  });
}
