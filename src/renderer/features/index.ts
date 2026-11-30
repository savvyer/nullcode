/** Every feature in load order (dependencies first). */
import type { FeatureDef } from '../kernel.ts';
import { agentLoop } from './agent.ts';
import { appData } from './app-data.ts';
import { attachments, checkpoints, compaction, credentials, diffPanel, extensionDialogs, messageCopy, modelFavorites, piSettings, projectTrust, sessionForks, sessionSearch, subagentsFeature, tasksFeature, toolCards, unreadSessions, worktrees } from './optional.ts';
import { sessionLog } from './sessions.ts';
import { commandsFeature, i18nFeature, featureManager, settingsFeature, themeFeature, uiShell } from './shell.ts';

export const FEATURES: FeatureDef[] = [
  appData,
  sessionLog,
  uiShell,
  settingsFeature,
  i18nFeature,
  themeFeature,
  commandsFeature,
  agentLoop,
  featureManager,
  credentials,
  piSettings,
  compaction,
  checkpoints,
  projectTrust,
  extensionDialogs,
  toolCards,
  diffPanel,
  subagentsFeature,
  tasksFeature,
  worktrees,
  sessionSearch,
  sessionForks,
  messageCopy,
  attachments,
  modelFavorites,
  unreadSessions,
];
