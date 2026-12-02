import * as path from 'path';

/** The subset of `path` used here, so tests can pass `path.win32` or `path.posix`. */
export type PathApi = Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;

/**
 * Returns the path of `filePath` relative to `rootPath`, with `/` separators,
 * or `undefined` when the file is the root itself or lies outside of it.
 */
export function toRelativePosix(rootPath: string, filePath: string, api: PathApi = path): string | undefined {
  const rel = api.relative(rootPath, filePath);
  if (!rel || api.isAbsolute(rel)) {
    return undefined;
  }
  const segments = rel.split(api.sep);
  if (segments[0] === '..') {
    return undefined;
  }
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return undefined;
  }
  return segments.join('/');
}

/** Joins the remote root and a relative POSIX path, refusing anything that would escape the root. */
export function toRemotePath(remoteRoot: string, relPosix: string): string {
  const segments = relPosix.split('/');
  if (!relPosix || relPosix.startsWith('/') || segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\\'))) {
    throw new Error(`Chemin relatif invalide : « ${relPosix} »`);
  }
  return remoteRoot === '/' ? `/${relPosix}` : `${remoteRoot}/${relPosix}`;
}

/**
 * Lists the remote directories that must exist before writing a file, from the
 * shallowest to the deepest: the ancestors of the remote root, the root itself,
 * then the sub-folders of the file below the root.
 */
export function remoteParentDirs(remoteRoot: string, relPosix: string): string[] {
  const rootSegments = remoteRoot.split('/').filter((s) => s.length > 0);
  const segments = [...rootSegments, ...relPosix.split('/').slice(0, -1)];
  const dirs: string[] = [];
  let current = '';
  for (const segment of segments) {
    current = `${current}/${segment}`;
    dirs.push(current);
  }
  return dirs;
}
