import type { Session, WebPreferences } from 'electron';

/** Web preferences of every window and view; each adds its own session, preload and throttling. */
export const HARDENED_PREFERENCES = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  navigateOnDragDrop: false,
  spellcheck: false,
} as const satisfies WebPreferences;

/** Refuses every permission, except the microphone to the pages `microphone` trusts. */
export function lockDownSession(ses: Session, microphone?: { pageUrl: (url: string) => boolean; askSystem: () => Promise<boolean> }): void {
  const trusted = (url: string | undefined) => microphone?.pageUrl(url ?? '') === true;
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const types = 'mediaTypes' in details ? details.mediaTypes : undefined;
    if (!microphone || permission !== 'media' || types?.join() !== 'audio' || !details.isMainFrame || !trusted(details.requestingUrl)) return callback(false);
    microphone.askSystem().then(callback, () => callback(false));
  });
  ses.setPermissionCheckHandler((_contents, permission, _origin, details) => permission === 'media' && details.mediaType === 'audio' && details.isMainFrame && trusted(details.requestingUrl));
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
}
