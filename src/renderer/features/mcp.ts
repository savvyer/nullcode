import { T } from '../i18n.ts';
import { McpSettings } from '../ui/mcp.ts';
import type { Context } from '../kernel.ts';

export function mcp(ctx: Context): void {
  ctx.register('ui.settings', 'mcp', { order: 16, label: T('MCP', 'MCP'), component: McpSettings });
}
