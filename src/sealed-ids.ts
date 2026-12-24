import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountFilePath } from './capture-memory.js';
import type { Config } from './config.js';
import { isUuidShapeAnyCase } from './uuid.js';

const FILE_VERSION = 1;
const MAX_IDS = 500;

/**
 * The ids of the notes this machine created sealed, the newest ones, so that a
 * read or an edit of one is answered with no request
 * (`docs/contracts/encrypted-space-capture.md` §6). An id that is missing here
 * costs one question that carries the id, except where a plain append asks none:
 * for an account remembered to have no Encrypted space, only this list stops it.
 * This class keeps them as long as the object lasts.
 */
export class SealedIds {
  private kept: readonly string[] = [];

  /** Oldest first; null when they cannot be changed. */
  protected load(): readonly string[] | null {
    return this.kept;
  }

  protected store(ids: readonly string[]): void {
    this.kept = ids;
  }

  /** Whether a full id or a prefix, dashed or not, names one of them. */
  includes(reference: string): boolean {
    const hex = reference.trim().replaceAll('-', '').toLowerCase();
    if (!/^[0-9a-f]{8,32}$/.test(hex)) return false;
    return (this.load() ?? []).some((id) => id.replaceAll('-', '').startsWith(hex));
  }

  add(id: string): void {
    const ids = this.load();
    if (ids === null || ids.at(-1) === id) return;
    this.store([...ids.filter((other) => other !== id), id].slice(-MAX_IDS));
  }

  delete(id: string): void {
    const ids = this.load();
    if (ids?.includes(id)) this.store(ids.filter((other) => other !== id));
  }
}

/** One file for each API address and key, read every time, because other processes write it. */
export class FileSealedIds extends SealedIds {
  private readonly path: string;

  constructor(
    private readonly dir: string,
    config: Config,
  ) {
    super();
    this.path = accountFilePath(dir, 'sealed', config);
  }

  protected override load(): readonly string[] | null {
    try {
      const { v, ids } = JSON.parse(readFileSync(this.path, 'utf8')) as {
        v?: unknown;
        ids?: unknown;
      };
      // A newer Kinjot's file may hold what this version would lose.
      if (typeof v === 'number' && v > FILE_VERSION) return null;
      return Array.isArray(ids) ? ids.filter(isUuidShapeAnyCase) : [];
    } catch {
      return [];
    }
  }

  protected override store(ids: readonly string[]): void {
    const temporary = join(
      this.dir,
      `.sealed.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      if (ids.length === 0) {
        rmSync(this.path, { force: true });
        return;
      }
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify({ v: FILE_VERSION, ids })}\n`, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.path);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The folder is not writable, so there is nothing to remove.
      }
    }
  }
}
