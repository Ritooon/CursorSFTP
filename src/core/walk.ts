import { promises as fs } from 'fs';
import * as path from 'path';

export interface WalkResult {
  /** Regular files, relative to the root, with `/` separators, sorted. */
  files: string[];
  /** Symbolic links that were skipped (they are never followed). */
  skippedLinks: string[];
}

export interface WalkOptions {
  isIgnored: (relPosix: string) => boolean;
  isCancelled?: () => boolean;
}

export class WalkCancelledError extends Error {
  constructor() {
    super('Parcours annulé');
    this.name = 'WalkCancelledError';
  }
}

/**
 * Lists the files under `root` that are not ignored. Ignored directories are not
 * entered at all, so large folders such as node_modules cost nothing. Symbolic links
 * are skipped so that nothing outside the workspace folder can be reached.
 */
export async function collectFiles(root: string, options: WalkOptions): Promise<WalkResult> {
  const files: string[] = [];
  const skippedLinks: string[] = [];
  const stack: string[] = [''];

  while (stack.length > 0) {
    if (options.isCancelled?.()) {
      throw new WalkCancelledError();
    }
    const relDir = stack.pop() as string;
    const absDir = relDir ? path.join(root, ...relDir.split('/')) : root;
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: string[] = [];
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (options.isIgnored(rel)) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        skippedLinks.push(rel);
      } else if (entry.isDirectory()) {
        subdirs.push(rel);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]);
    }
  }

  files.sort();
  return { files, skippedLinks };
}
