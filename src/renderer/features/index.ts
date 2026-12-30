import type { Feature } from '../kernel.ts';
import { agentLoop } from './agent.ts';
import { agentSettings } from './agent-settings.ts';
import { appData } from './app-data.ts';
import { attachments } from './attachments.ts';
import { browser } from './browser.ts';
import { changes } from './changes.ts';
import { mcp } from './mcp.ts';
import { messageActions } from './message-actions.ts';
import { modelFavorites } from './model-favorites.ts';
import { panels } from './panels.ts';
import { projectTrust } from './project-trust.ts';
import { providers } from './providers.ts';
import { seen } from './seen.ts';
import { sessionSidebar } from './session-sidebar.ts';
import { sessionLog } from './sessions.ts';
import { commands, i18n, settings, uiShell } from './shell.ts';
import { subagents } from './subagents.ts';
import { processes } from './processes.ts';
import { background } from './background.ts';
import { tasks } from './tasks.ts';
import { transcriptCards } from './transcript-cards.ts';
import { voice } from './voice.ts';
import { worktrees } from './worktrees.ts';
import { sandbox } from './sandbox.ts';

/** Load order: a feature comes after the services and registries it needs. */
export const FEATURES: Feature[] = [
  appData,
  sessionLog,
  seen,
  uiShell,
  settings,
  i18n,
  commands,
  agentLoop,
  providers,
  mcp,
  agentSettings,
  transcriptCards,
  changes,
  projectTrust,
  subagents,
  tasks,
  processes,
  background,
  browser,
  worktrees,
  sandbox,
  sessionSidebar,
  messageActions,
  attachments,
  voice,
  modelFavorites,
  panels,
];
