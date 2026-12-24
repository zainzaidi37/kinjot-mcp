import {
  captureId,
  meaningOfKeyInfo,
  meaningOfSealed,
  PART_VERSION,
  readCapture,
  SEALED_PAYLOAD_MAX_CHARS,
  sealRefusal,
  type CaptureReading,
  type EncryptedCapture,
  type Remembered,
  type Reply,
  type SaveOutcome,
  type SealRefusal,
  type Verdict,
} from './core/vault/capture-wire.js';
import type { CaptureMemory } from './capture-memory.js';
import { sealCapture } from './core/vault/seal.js';
import { CLIENT } from './version.js';

/**
 * Where a save goes, and how it ends
 * (`docs/contracts/encrypted-space-capture.md` §§4 to 6). Nothing here falls
 * back to a plain send: a plain one goes out only where what is remembered or
 * `key_info` says Regular.
 */

/**
 * A `key_info` that a save waits for: long enough for a slow connection where
 * nothing else limits the wait. A session plugin's own limit is shorter
 * (`integrations/shared/capture-support.mjs#callCli`), and a command it kills here
 * has sent no text.
 */
const ASK_DEADLINE_MS = 10_000;
const SEALED_DEADLINE_MS = 30_000;
const SEALED_RETRY_DEADLINE_MS = 15_000;

export const EDIT_NEEDS_FULL_ACCESS =
  'this API key can read and create notes but cannot change existing ones; editing and appending need a full-access key (Settings → Agent connections)';

export const CAPTURE_FAULT =
  'This machine was told to save to the Encrypted space, and the server now says otherwise without a later change. ' +
  "Nothing was sent. Choose again in Kinjot's settings where agents save, or run `kinjot where --forget` to follow the server.";

export const CAPTURE_UPDATE =
  'Kinjot has to be updated on this machine: this version cannot read where this account saves now. ' +
  'Nothing was sent. Run `npm i -g kinjot`, and restart an agent that runs the Kinjot MCP server.';

/** Told less, an agent looks for what it saved, finds nothing and saves it again. */
export function sealedReceipt(id: string): string {
  return `Saved to the Encrypted space, id ${id}. You cannot read, search or edit it. To add to it, append with this full id. Do not save it again.`;
}

export const ENCRYPTED_NOT_INCLUDED =
  'Notes in the Encrypted space are not included, and this account saves there: only its own devices can read them.';

export type Surface = 'cli' | 'mcp';

/** The exit code: the capture plugins act on nothing else, but for the words that `wentOutPlain` and `sendPart` in `integrations/shared/capture-support.mjs` look for. */
export function exitCodeOf(outcome: SaveOutcome, batchIdGiven: boolean): number {
  switch (outcome) {
    case 'stored':
      return 0;
    case 'refused':
      return 2;
    case 'access':
      return 4;
    case 'later':
      return batchIdGiven ? 6 : 1;
    case 'act':
      return 7;
  }
}

/** A save that stopped before, or instead of, a plain send. */
export class SaveStopped extends Error {
  readonly exitCode: number;
  constructor(
    readonly outcome: Exclude<SaveOutcome, 'stored'>,
    message: string,
    batchIdGiven: boolean,
  ) {
    super(message);
    this.name = 'SaveStopped';
    this.exitCode = exitCodeOf(outcome, batchIdGiven);
  }
}

/** The members of a part that the caller gives (§5). */
export interface PartInput {
  op: 'create' | 'append';
  noteId: string;
  title?: string;
  text: string;
  tags?: string[];
  folder?: string;
  snapshot: boolean;
}

export interface SealedSave {
  sealed: true;
  /** The note's full id: the only thing that can add to it again. */
  id: string;
}

export interface CaptureTransport {
  /** One request; null when there was no answer. */
  send(
    action: 'key_info' | 'vault_capture',
    params: Record<string, unknown>,
    deadlineMs: number,
  ): Promise<Reply | null>;
  /** Throws what a 401 throws on every other request. */
  rejectedKey(): Error;
}

/** What one plain send came to. A failure throws, as every plain request does. */
export type PlainResult<T> = { refused: CaptureReading } | { value: T; answer: unknown };

export interface SaveRequest<T> {
  /**
   * `mayRepeat` is asked before a second try of the same request: false once
   * another process has learned that captures go to the Encrypted space.
   */
  plain(mayRepeat: () => boolean): Promise<PlainResult<T>>;
  /**
   * Runs before the second look and the plain send. Throws when no text may go,
   * and answers false when that could not be asked.
   */
  beforePlain?(): Promise<boolean>;
  /** Runs before a sealed send, which may be stored even when this process never hears of it. */
  beforeSealed?(): void;
  part: PartInput;
  batchId: string;
  batchIdGiven: boolean;
  surface: Surface;
}

/** Follows one save from what is remembered through every answer. */
interface Trip {
  /** What a person or an agent does after `later`. */
  again: string;
  batchIdGiven: boolean;
  restarted: boolean;
}

type Destination = { kind: 'plain' } | { kind: 'sealed'; capture: EncryptedCapture };
type After = 'start' | 'refusal' | 'conflict';
type Next = Destination | { kind: 'ask'; after: After };

/** Nothing remembered now stands against a plain send. */
function sendsPlain({ mark, capture }: Remembered): boolean {
  return !mark && capture?.space !== 'encrypted';
}

const CHANGED =
  'Where this account saves was changing while this was being sent, and it is not known to be stored.';

export class CaptureSaver {
  constructor(
    private readonly memory: CaptureMemory,
    private readonly transport: CaptureTransport,
  ) {}

  /** One stored save, plain or sealed, or one {@link SaveStopped}. */
  async save<T>(request: SaveRequest<T>): Promise<T | SealedSave> {
    const { memory } = this;
    const { part, batchId, batchIdGiven } = request;
    const trip: Trip = { again: runAgain(request), batchIdGiven, restarted: false };
    // One refusal and one conflict are followed, so the loop ends.
    let refusals = 0;
    let conflicts = 0;
    let next = this.plan();
    for (;;) {
      const to = await this.destination(next, trip);
      if (to.kind === 'plain') {
        if (sendsPlain(memory.read()) && (await request.beforePlain?.()) === false)
          throw later(
            trip,
            'Kinjot could not be asked whether this note is in Regular. Nothing was stored.',
          );
        // The second look (§6), just before the text goes out.
        const asked = memory.read();
        if (asked.mark) throw later(trip, CHANGED);
        if (asked.capture?.space === 'encrypted') {
          next = { kind: 'sealed', capture: asked.capture };
          continue;
        }
        const result = await request.plain(() => sendsPlain(memory.read()));
        if ('value' in result) {
          memory.take(asked, { reading: readCapture(result.answer), from: 'save', access: null });
          return result.value;
        }
        const verdict = memory.take(asked, {
          reading: result.refused,
          from: 'refusal',
          access: null,
        });
        if (++refusals > 1) throw later(trip, CHANGED);
        next = this.follow(verdict, 'refusal', trip);
        continue;
      }

      const { access } = memory.read();
      if (part.op === 'append' && access !== null && access !== 'full')
        throw new SaveStopped('access', EDIT_NEEDS_FULL_ACCESS, batchIdGiven);
      const id = await captureId(to.capture.vaultId, batchId);
      const payload = await sealPart(to.capture, id, part, request.surface, trip);
      request.beforeSealed?.();
      const { meaning, asked } = await this.sendSealed(to.capture, id, payload);
      switch (meaning.kind) {
        case 'stored':
          memory.take(asked, { ...meaning, from: 'save' });
          return { sealed: true, id: part.noteId };
        case 'unknown':
          throw later(trip, 'Kinjot did not answer, so it is not known whether this was stored.');
        case 'ask-again':
          if (++conflicts > 1) throw later(trip, CHANGED, meaning.error);
          next = { kind: 'ask', after: 'conflict' };
          continue;
        case 'stopped':
          throw this.stoppedSealed(meaning.outcome, meaning.error, trip);
      }
    }
  }

  /**
   * For something that cannot be sealed: false when the account saves to the
   * Encrypted space. With `askWithinMs`, a remembered Regular is not enough, and
   * `key_info` has that long to answer.
   */
  async savesToRegular(askWithinMs?: number): Promise<boolean> {
    const trip: Trip = { again: 'Try again later.', batchIdGiven: false, restarted: false };
    const planned = this.plan();
    const next: Next =
      planned.kind === 'plain' && askWithinMs !== undefined
        ? { kind: 'ask', after: 'start' }
        : planned;
    const { kind } = await this.destination(next, trip, askWithinMs);
    const { capture, mark } = this.memory.read();
    if (mark) throw later(trip, CHANGED);
    return kind === 'plain' && capture?.space !== 'encrypted';
  }

  private plan(): Next {
    const plan = this.memory.plan();
    if (plan === 'plain') return { kind: 'plain' };
    const { capture } = this.memory.read();
    return plan === 'sealed' && capture?.space === 'encrypted'
      ? { kind: 'sealed', capture }
      : { kind: 'ask', after: 'start' };
  }

  /** Asks `key_info` while `next` says to: twice at most, since only one answer may be stale. */
  private async destination(
    next: Next,
    trip: Trip,
    deadlineMs = ASK_DEADLINE_MS,
  ): Promise<Destination> {
    while (next.kind === 'ask') {
      const asked = this.memory.read();
      const meaning = meaningOfKeyInfo(await this.transport.send('key_info', {}, deadlineMs));
      if (meaning.kind === 'bad-key') throw this.badKey(trip);
      if (meaning.kind === 'no-answer')
        throw later(
          trip,
          'Kinjot could not be asked where this account saves. Nothing was stored.',
          meaning.error,
        );
      const verdict = this.memory.take(asked, { ...meaning, from: 'key_info' });
      next = this.follow(verdict, next.after, trip);
    }
    return next;
  }

  private follow(verdict: Verdict, after: After, trip: Trip): Next {
    switch (verdict) {
      case 'encrypted': {
        const { capture } = this.memory.read();
        if (capture?.space !== 'encrypted') throw later(trip, CHANGED);
        return { kind: 'sealed', capture };
      }
      case 'regular':
      case 'regular-once':
        if (after === 'refusal') throw later(trip, CHANGED);
        return { kind: 'plain' };
      case 'stale':
        if (trip.restarted) throw later(trip, CHANGED);
        trip.restarted = true;
        return this.plan();
      case 'nothing':
        return { kind: 'ask', after };
      case 'wait':
        throw later(
          trip,
          'Kinjot is not taking saves from agents at the moment. Nothing was stored.',
        );
      case 'update':
        throw new SaveStopped('act', CAPTURE_UPDATE, trip.batchIdGiven);
      case 'fault':
        throw new SaveStopped('act', CAPTURE_FAULT, trip.batchIdGiven);
    }
  }

  /** One request, and one more with the same bytes when nobody knows whether the first landed. */
  private async sendSealed(capture: EncryptedCapture, id: string, payload: string) {
    const params = {
      id,
      vault_id: capture.vaultId,
      key_id: capture.key.id,
      format: capture.key.format,
      payload,
    };
    const send = async (deadlineMs: number) => {
      const asked = this.memory.read();
      const reply = await this.transport.send('vault_capture', params, deadlineMs);
      return { asked, meaning: meaningOfSealed(reply, id) };
    };
    const first = await send(SEALED_DEADLINE_MS);
    return first.meaning.kind === 'unknown' ? send(SEALED_RETRY_DEADLINE_MS) : first;
  }

  private stoppedSealed(
    outcome: Exclude<SaveOutcome, 'stored'>,
    error: string | undefined,
    trip: Trip,
  ): Error {
    switch (outcome) {
      case 'act':
        return this.badKey(trip, true);
      case 'access':
        return new SaveStopped('access', error ?? EDIT_NEEDS_FULL_ACCESS, trip.batchIdGiven);
      case 'refused':
        return new SaveStopped(
          'refused',
          `Kinjot refused this${error ? `: ${error.replace(/\.$/, '')}` : ''}. It was not stored, and sending it again will not help.`,
          trip.batchIdGiven,
        );
      case 'later':
        return later(trip, 'Kinjot did not store this.', error);
    }
  }

  /** §4: with Encrypted remembered, nothing goes out until a person acts. */
  private badKey(trip: Trip, sealed = false): Error {
    const error = this.transport.rejectedKey();
    return sealed || this.memory.read().capture?.space === 'encrypted'
      ? new SaveStopped('act', `Nothing was stored. ${error.message}`, trip.batchIdGiven)
      : error;
  }
}

/** The words for what `sealRefusal` names (§5). */
const REFUSED: Record<SealRefusal, string> = {
  empty_text: 'There is no text to save, and no title. Nothing was sent.',
  nul: 'The text contains a NUL character. Nothing was sent.',
  malformed_unicode: 'The text contains malformed Unicode. Nothing was sent.',
  payload_too_large: `This is too large for the Encrypted space: sealed, it is over ${SEALED_PAYLOAD_MAX_CHARS.toLocaleString('en-US')} characters. Nothing was sent. Save it in smaller pieces.`,
};

async function sealPart(
  capture: EncryptedCapture,
  id: string,
  input: PartInput,
  source: Surface,
  trip: Trip,
): Promise<string> {
  const part = {
    v: Math.min(capture.part, PART_VERSION) as 1,
    op: input.op,
    note_id: input.noteId.toLowerCase(),
    ...(input.title === undefined ? {} : { title: input.title }),
    text: input.text,
    ...(input.tags === undefined ? {} : { tags: input.tags }),
    ...(input.folder === undefined ? {} : { folder: input.folder }),
    snapshot: input.snapshot,
    source,
    at: new Date().toISOString(),
    client: CLIENT,
  };
  const refusal = sealRefusal(part);
  if (refusal) throw new SaveStopped('refused', REFUSED[refusal], trip.batchIdGiven);
  try {
    return await sealCapture({
      capturePublicKey: capture.key.publicKey,
      vaultId: capture.vaultId,
      captureId: id,
      part,
    });
  } catch {
    // Never a plain send instead: the text stays with the caller.
    throw later(trip, 'This could not be sealed for the Encrypted space. Nothing was sent.');
  }
}

function later(trip: Trip, why: string, error?: string): SaveStopped {
  const said = error ? ` The server said: ${error.replace(/\.$/, '')}.` : '';
  return new SaveStopped('later', `${why}${said} ${trip.again}`, trip.batchIdGiven);
}

function runAgain({ surface, batchId, batchIdGiven }: SaveRequest<unknown>): string {
  if (surface === 'mcp')
    return 'Call this again with the same arguments within ten minutes: it is stored at most once.';
  return batchIdGiven
    ? 'Run the same command again with the same --batch-id: it is stored at most once.'
    : `Run the same command again with --batch-id ${batchId}: it is stored at most once.`;
}
