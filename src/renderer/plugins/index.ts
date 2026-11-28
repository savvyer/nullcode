/** Every plugin in load order (dependencies first). */
import type { PluginDef } from '../kernel.ts';
import { agentLoop } from './agent.ts';
import { appData } from './app-data.ts';
import { attachments, checkpoints, compaction, credentials, diffPanel, extensionDialogs, messageCopy, piSettings, projectTrust, sessionForks, sessionSearch, toolCards } from './features.ts';
import { sessionLog } from './sessions.ts';
import { commandsPlugin, i18nPlugin, pluginManager, settingsPlugin, uiShell } from './shell.ts';

export const PLUGINS: PluginDef[] = [
  appData,
  sessionLog,
  uiShell,
  settingsPlugin,
  i18nPlugin,
  commandsPlugin,
  agentLoop,
  pluginManager,
  credentials,
  piSettings,
  compaction,
  checkpoints,
  projectTrust,
  extensionDialogs,
  toolCards,
  diffPanel,
  sessionSearch,
  sessionForks,
  messageCopy,
  attachments,
];
