/**
 * The host's folders keep their paths inside a container, so what pi writes into transcripts and
 * git into worktrees is right on both sides. Windows has no such paths: `C:\\a` is `/c/a` there.
 */

export function guestPath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return p;
  const drive = /^([a-zA-Z]):[\\/]?(.*)$/s.exec(p);
  return drive ? `/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, '/')}` : p.replace(/\\/g, '/');
}

/** The host's form of a container path; a path of the container's own file system stays as it is. */
export function hostPath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return p;
  const drive = /^\/([a-z])(?:\/(.*))?$/s.exec(p);
  return drive ? `${drive[1]!.toUpperCase()}:\\${(drive[2] ?? '').replace(/\//g, '\\')}` : p;
}
