import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  NOTHING_REMEMBERED,
  parseRemembered,
  planFrom,
  readCapture,
  rememberedText,
  takeAnswer,
  type Answer,
  type Remembered,
  type Verdict,
} from './core/vault/capture-wire.js';
import type { Config } from './config.js';

/**
 * What this machine remembers about where one key's captures go
 * (`docs/contracts/encrypted-space-capture.md` §6). Every read goes to the
 * file, because other processes write it.
 */
export interface CaptureMemory {
  read(): Remembered;
  /** What a save does first, from what is remembered now. */
  plan(): 'ask' | 'plain' | 'sealed';
  /** Applies one answer to what is remembered now, and writes what that keeps. */
  take(asked: Remembered, answer: Answer): Verdict;
  /** The person's word that this machine follows whatever the server says next. */
  forget(): void;
}

/**
 * Whether a later version of Kinjot wrote this. It may hold something that this
 * version cannot read and must not lose, so a save never writes over it.
 */
function isFromNewer(text: string | null): boolean {
  try {
    const { v } = JSON.parse(text ?? '') as { v?: unknown };
    return typeof v === 'number' && v > FILE_VERSION;
  } catch {
    return false;
  }
}
const { v: FILE_VERSION } = JSON.parse(rememberedText(NOTHING_REMEMBERED)) as { v: number };

/**
 * What a file's text says. Of a later version's file one member is read: every
 * version writes `capture` in the form of §1. Encrypted there is remembered, so
 * that a restored server gets no plain text from an older version either.
 * Anything else in it is nothing remembered.
 */
function fromFile(text: string | null): Remembered {
  if (!isFromNewer(text)) return parseRemembered(text ?? '');
  const reading = readCapture(JSON.parse(text ?? ''));
  return reading.kind === 'understood' && reading.capture.space === 'encrypted'
    ? { ...NOTHING_REMEMBERED, capture: reading.capture }
    : NOTHING_REMEMBERED;
}

/** One file for each API address and key. The name is a hash, and no secret is inside. */
export function accountFilePath(dir: string, kind: 'capture' | 'sealed', config: Config): string {
  const hash = createHash('sha256')
    .update(`${config.apiUrl}\0${config.apiKey}`)
    .digest('hex')
    .slice(0, 32);
  return join(dir, `${kind}-${hash}.json`);
}

export function captureFilePath(dir: string, config: Config): string {
  return accountFilePath(dir, 'capture', config);
}

/** An answer that was taken and could not be written. */
interface Unwritten {
  remembered: Remembered;
  /** The file's text when that failed, or null for no file. */
  over: string | null;
}

/**
 * By file path. A long-lived MCP server builds one `FileCaptureMemory` for each
 * call, so they live outside it.
 */
const UNWRITTEN = new Map<string, Unwritten>();

/**
 * The file is what counts, and it is read every time. An answer this process
 * could not write stands in for it only while the file is still the one that
 * answer was taken over. Once another process has written, the unwritten answer
 * is a floor under the file (`above`), and once somebody has deleted the file
 * (`kinjot where --forget`), nothing. A newer Kinjot's file is one this process
 * cannot write (`isFromNewer`).
 */
export class FileCaptureMemory implements CaptureMemory {
  private readonly path: string;

  constructor(
    private readonly dir: string,
    config: Config,
    private readonly now: () => number = Date.now,
  ) {
    this.path = captureFilePath(dir, config);
  }

  read(): Remembered {
    return this.look().remembered;
  }

  plan(): 'ask' | 'plain' | 'sealed' {
    const plan = planFrom(this.read(), this.now());
    return plan === 'plain' && !this.lasting() ? 'ask' : plan;
  }

  take(asked: Remembered, answer: Answer): Verdict {
    const { remembered, text } = this.look();
    const { verdict, keep } = takeAnswer(asked, remembered, answer, this.now());
    // What could not be written before is tried again with every answer.
    if (keep || UNWRITTEN.has(this.path)) this.write(keep ?? remembered, text);
    return verdict;
  }

  forget(): void {
    try {
      rmSync(this.path, { force: true });
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      throw new Error(`Nothing was forgotten: ${this.path} could not be deleted (${code}).`, {
        cause: error,
      });
    }
    UNWRITTEN.delete(this.path);
  }

  /** Whether a newer Kinjot on this machine keeps the file, and what this version reads there. */
  keptByNewer(): 'encrypted' | 'nothing' | null {
    const text = this.text();
    if (!isFromNewer(text)) return null;
    return fromFile(text).capture === null ? 'nothing' : 'encrypted';
  }

  /** What is remembered now, and the text of the file it was worked out from. */
  private look(): { remembered: Remembered; text: string | null } {
    const text = this.text();
    const file = fromFile(text);
    const unwritten = UNWRITTEN.get(this.path);
    if (!unwritten) return { remembered: file, text };
    if (text === unwritten.over) return { remembered: unwritten.remembered, text };
    if (text === null) {
      UNWRITTEN.delete(this.path);
      return { remembered: file, text };
    }
    return { remembered: above(unwritten, file, this.now()), text };
  }

  /** Null when there is no file; a file that cannot be read has no text. */
  private text(): string | null {
    try {
      return readFileSync(this.path, 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : '';
    }
  }

  /** False when the next answer could not be written: then every plain save asks first. */
  private lasting(): boolean {
    if (UNWRITTEN.has(this.path)) return false;
    try {
      accessSync(this.dir, constants.W_OK);
      accessSync(this.path, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private write(next: Remembered, over: string | null): void {
    const temporary = join(
      this.dir,
      `.capture.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${rememberedText(next)}\n`, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      if (this.keptByNewer()) throw new Error('a newer Kinjot keeps this file');
      renameSync(temporary, this.path);
      UNWRITTEN.delete(this.path);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The folder is not writable, so there is nothing to remove.
      }
      const emptied = over !== null && this.emptyRegular(over);
      UNWRITTEN.set(this.path, { remembered: next, over: emptied ? '' : over });
    }
  }

  /**
   * A Regular left in the file would be good for the next process, which has not
   * seen the answer that could not be written. Emptied, it is nothing remembered,
   * and unlike a deleted file it does not say that somebody forgot it. That works
   * on a full disk and in a folder that takes no new file. Encrypted and the mark
   * stay, and so does whatever another process wrote after `over`: the
   * descriptor names the file that was read, not one renamed over it since.
   */
  private emptyRegular(over: string): boolean {
    const { capture, mark } = parseRemembered(over);
    if (capture?.space !== 'regular' || mark) return false;
    let file: number | undefined;
    try {
      file = openSync(this.path, 'r+');
      if (readFileSync(file, 'utf8') !== over) return false;
      ftruncateSync(file);
      return true;
    } catch {
      return false;
    } finally {
      if (file !== undefined) closeSync(file);
    }
  }
}

/**
 * What another process has written since, over what this one could not write:
 * §6's rules, with the file as the later answer to a question asked over what
 * the file held before. So a file with the lower `since` is a late answer (rule
 * 1), and Encrypted gives way only to a Regular that was set later (rule 2). A
 * mark on either side stays, and makes the next save ask.
 */
function above({ remembered, over }: Unwritten, file: Remembered, now: number): Remembered {
  const mark = remembered.mark || file.mark;
  if (file.capture === null) return { ...remembered, mark };
  const answer: Answer = {
    reading: { kind: 'understood', capture: file.capture },
    from: 'save',
    access: file.access,
  };
  const { keep } = takeAnswer(fromFile(over), remembered, answer, now);
  return { ...(keep ?? remembered), mark };
}

/** For a caller with no config folder: it lasts as long as the object, and every plain save asks. */
export class ProcessCaptureMemory implements CaptureMemory {
  private remembered = NOTHING_REMEMBERED;

  read(): Remembered {
    return this.remembered;
  }

  plan(): 'ask' | 'plain' | 'sealed' {
    return planFrom(this.remembered, Date.now()) === 'sealed' ? 'sealed' : 'ask';
  }

  take(asked: Remembered, answer: Answer): Verdict {
    const { verdict, keep } = takeAnswer(asked, this.remembered, answer, Date.now());
    if (keep) this.remembered = keep;
    return verdict;
  }

  forget(): void {
    this.remembered = NOTHING_REMEMBERED;
  }
}
