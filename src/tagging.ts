import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { normalizeTags } from './core/index.js';

// Re-exported from `packages/core/src/tags.ts`, which the browser extension
// shares, so this module's importers are unchanged.
export { isReservedTag, normalizeTag, normalizeTags } from './core/index.js';

function gitFileRepoName(dir: string, marker: string): string | null {
  // The marker can be replaced between `lstatSync` and `openSync`.
  const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return null;
    const data = Buffer.alloc(stat.size);
    if (readSync(fd, data) !== data.length) return null;

    const target = /^gitdir: (.+)\r?\n?$/.exec(data.toString())?.[1];
    if (!target?.trim() || target.includes('\0')) return null;

    // Inspect the path only. A submodule's gitdir belongs to its superproject.
    const parent = dirname(resolve(dir, target));
    const gitDir = dirname(parent);
    return basename(parent) === 'worktrees' && basename(gitDir) === '.git'
      ? basename(dirname(gitDir))
      : basename(dir);
  } finally {
    closeSync(fd);
  }
}

/** Always check the start directory. The ceiling only limits ascent to a parent. */
export function detectRepoTag(startDir?: string, ceiling?: string): string | null {
  try {
    let dir = resolve(startDir ?? process.cwd());
    const ceilingDir = ceiling === undefined ? undefined : resolve(ceiling);
    for (;;) {
      const marker = join(dir, '.git');
      const entry = lstatSync(marker, { throwIfNoEntry: false });
      if (entry) {
        if (!entry.isDirectory() && !entry.isFile()) return null;
        const name = entry.isDirectory() ? basename(dir) : gitFileRepoName(dir, marker);
        if (name === null) return null;
        return normalizeTags([name])[0] ?? null;
      }
      const parent = dirname(dir);
      if (parent === dir || parent === ceilingDir) return null;
      dir = parent;
    }
  } catch {
    // Detection is optional at startup, even if the working directory is gone.
    return null;
  }
}
