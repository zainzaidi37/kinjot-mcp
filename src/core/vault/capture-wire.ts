// @generated — DO NOT EDIT.
//
// Vendored copy of packages/core/src/vault/capture-wire.ts, emitted by
// `pnpm --filter @kinjot/core emit:mcp-core` (plans/desktop-app.md §4.5).
// Edit the source module and re-run; CI fails on any difference.

import { API_KEY_ACCESS_LEVELS, type ApiKeyAccess } from '../api-key.js';
import { concat, fromBase64url, subtle, utf8, uuidBytes, uuidFromBytes } from './bytes.js';
import type { Bytes } from './bytes.js';
import { paddedLength } from './padding.js';
import type { VaultCapturePart } from './part.js';

/**
 * The client's half of the capture wire, as pure functions
 * (`docs/contracts/encrypted-space-capture.md` §§1 and 3 to 6; the section
 * numbers below are that page's). A published client cannot be made to update,
 * so what these answer is permanent, and there is one source for them.
 * `packages/core/scripts/emit-mcp-vendor.mjs` copies this file into the `kinjot`
 * package, whose `packages/mcp/src/capture.test.ts` tests it. It must also run in
 * a browser extension's service worker (`plans/encrypted-space-2026-12-18.md`
 * §12, PR 8), so it imports nothing of Node's.
 */

/** The seal formats this client writes, rising (§3, `seals`). */
export const SEAL_FORMATS = [1] as const;
/** The highest part version this client writes (§1, `part`). */
export const PART_VERSION = 1;
/** §3: the client refuses a longer payload before it sends. */
export const SEALED_PAYLOAD_MAX_CHARS = 3_145_728;
/** §6: how long a remembered Regular is good. A server may rely on it. */
export const REGULAR_GOOD_MS = 24 * 60 * 60 * 1000;

export interface CaptureKey {
  id: string;
  format: number;
  publicKey: string;
}
export interface RegularCapture {
  space: 'regular';
  ask: boolean;
  since: number;
}
export interface EncryptedCapture {
  space: 'encrypted';
  vaultId: string;
  part: number;
  since: number;
  /** As received: an entry this version cannot read may be the next version's. */
  keys: readonly unknown[];
  /** The entry this version seals to. */
  key: CaptureKey;
}
export type Capture = RegularCapture | EncryptedCapture;

/**
 * §1's four readings. `unreadable` is the page's "not understood": it must
 * never become `missing`, which reads as Regular.
 */
export type CaptureReading =
  | { kind: 'missing' }
  | { kind: 'unreadable' }
  | { kind: 'wait' }
  | { kind: 'understood'; capture: Capture };

const UNREADABLE: CaptureReading = { kind: 'unreadable' };
const LOWER_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const POINT_BYTES = 65;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWhole(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

/** P-256's prime and the `b` of `y² = x³ − 3x + b` (SP 800-186 section 3.2.1.3). */
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

function coordinate(bytes: Uint8Array): bigint {
  let hex = '0x';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return BigInt(hex);
}

/**
 * Whether these are an uncompressed P-256 point: 65 bytes, `0x04`, both
 * coordinates reduced, and on the curve. A synchronous check, which WebCrypto
 * has none of, over public bytes, so its time may depend on them.
 */
function isPoint(bytes: Uint8Array): boolean {
  if (bytes.length !== POINT_BYTES || bytes[0] !== 0x04) return false;
  const x = coordinate(bytes.subarray(1, 33));
  const y = coordinate(bytes.subarray(33));
  return x < P && y < P && (y * y - (x * x * x - 3n * x + B)) % P === 0n;
}

/** A public key of format 1: a point, in its one base64url spelling. */
function isPublicKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return isPoint(fromBase64url(value, POINT_BYTES));
  } catch {
    return false;
  }
}

function readKey(entry: unknown): CaptureKey | null {
  if (!isRecord(entry)) return null;
  const { id, format, public_key: publicKey } = entry;
  if (typeof id !== 'string' || id === '' || Array.from(id).length > 64) return null;
  if (!(SEAL_FORMATS as readonly unknown[]).includes(format)) return null;
  if (!isPublicKey(publicKey)) return null;
  return { id, format: format as number, publicKey };
}

/** The entry with the highest format this client knows, the first of them if there are several. */
function chooseKey(entries: readonly unknown[]): CaptureKey | null {
  let chosen: CaptureKey | null = null;
  for (const entry of entries) {
    const key = readKey(entry);
    if (key && (chosen === null || key.format > chosen.format)) chosen = key;
  }
  return chosen;
}

/** Reads the value of a `capture` member that is there. */
export function readCaptureValue(value: unknown): CaptureReading {
  if (!isRecord(value)) return UNREADABLE;
  const since = Object.hasOwn(value, 'since') ? value.since : 0;
  if (!isWhole(since, 0)) return UNREADABLE;
  switch (value.space) {
    case 'wait':
      return { kind: 'wait' };
    case 'regular': {
      const ask = Object.hasOwn(value, 'ask') ? value.ask : false;
      if (typeof ask !== 'boolean') return UNREADABLE;
      return { kind: 'understood', capture: { space: 'regular', ask, since } };
    }
    case 'encrypted': {
      const { vault_id: vaultId, keys } = value;
      const part = Object.hasOwn(value, 'part') ? value.part : 1;
      if (typeof vaultId !== 'string' || !LOWER_CASE_UUID.test(vaultId)) return UNREADABLE;
      if (!isWhole(part, 1) || !Array.isArray(keys)) return UNREADABLE;
      const key = chooseKey(keys);
      if (key === null) return UNREADABLE;
      return {
        kind: 'understood',
        capture: { space: 'encrypted', vaultId, part, since, keys, key },
      };
    }
    default:
      return UNREADABLE;
  }
}

/** Reads the `capture` member of an answer's body. */
export function readCapture(body: unknown): CaptureReading {
  if (!isRecord(body) || !Object.hasOwn(body, 'capture')) return { kind: 'missing' };
  return readCaptureValue(body.capture);
}

/** The object `readCaptureValue` reads back as `capture`. */
export function captureValue(capture: Capture): Record<string, unknown> {
  return capture.space === 'regular'
    ? { space: 'regular', ask: capture.ask, since: capture.since }
    : {
        space: 'encrypted',
        vault_id: capture.vaultId,
        part: capture.part,
        since: capture.since,
        keys: capture.keys,
      };
}

// ---------- §6, what the client remembers ----------

export interface Remembered {
  /** The last `capture` that was taken. */
  capture: Capture | null;
  /** The last answer was not understood. */
  mark: boolean;
  /** The key's level. */
  access: ApiKeyAccess | null;
  /** When `key_info` last gave `capture`; null when only another answer has. */
  at: number | null;
}

export const NOTHING_REMEMBERED: Remembered = Object.freeze({
  capture: null,
  mark: false,
  access: null,
  at: null,
});

const FILE_VERSION = 1;

export function rememberedText(remembered: Remembered): string {
  return JSON.stringify({
    v: FILE_VERSION,
    capture: remembered.capture && captureValue(remembered.capture),
    mark: remembered.mark,
    access: remembered.access,
    at: remembered.at,
  });
}

/** Anything this version did not write, or cannot read, is nothing remembered. */
export function parseRemembered(text: string): Remembered {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return NOTHING_REMEMBERED;
  }
  if (!isRecord(value) || value.v !== FILE_VERSION) return NOTHING_REMEMBERED;
  const { mark, at } = value;
  if (typeof mark !== 'boolean') return NOTHING_REMEMBERED;
  if (at !== null && !(typeof at === 'number' && Number.isFinite(at))) return NOTHING_REMEMBERED;
  let capture: Capture | null = null;
  if (value.capture !== null) {
    const reading = readCaptureValue(value.capture);
    if (reading.kind !== 'understood') return NOTHING_REMEMBERED;
    capture = reading.capture;
  }
  return { capture, mark, access: readAccess(value.access), at };
}

function readAccess(value: unknown): ApiKeyAccess | null {
  return API_KEY_ACCESS_LEVELS.find((level) => level === value) ?? null;
}

/** What a save does with what is remembered, before any answer. */
export function planFrom(remembered: Remembered, now: number): 'ask' | 'plain' | 'sealed' {
  const { capture, mark, at } = remembered;
  if (capture === null || mark) return 'ask';
  if (capture.space === 'encrypted') return 'sealed';
  const good = !capture.ask && at !== null && at <= now && now - at < REGULAR_GOOD_MS;
  return good ? 'plain' : 'ask';
}

/**
 * - `regular`, `encrypted`: taken, and what this save follows.
 * - `regular-once`: rule 3, an older Regular: for this save, not remembered.
 * - `wait`: send nothing now. `update`: not understood. `fault`: rule 2.
 * - `stale`: rule 1, start again from the file.
 * - `nothing`: a missing `capture` on any answer but `key_info`'s.
 */
export type Verdict =
  'regular' | 'regular-once' | 'encrypted' | 'wait' | 'update' | 'fault' | 'stale' | 'nothing';

export interface Answer {
  reading: CaptureReading;
  /** Which answer carried it: only `key_info` starts the 24 hours. */
  from: 'key_info' | 'save' | 'refusal';
  access: ApiKeyAccess | null;
}

/**
 * §6's rules. `asked` is what the file held when the question was sent and
 * `file` what it holds now, which another process may have written. `keep` is
 * what to write, or null to leave the file as it is.
 */
export function takeAnswer(
  asked: Remembered,
  file: Remembered,
  { reading, from, access: answered }: Answer,
  now: number,
): { verdict: Verdict; keep: Remembered | null } {
  const { capture: held, mark } = file;
  const access = answered ?? file.access;
  const leave = (verdict: Verdict) => ({ verdict, keep: null });
  const take = (verdict: Verdict, capture: Capture) => ({
    verdict,
    keep: {
      capture,
      mark: false,
      access,
      at: from === 'key_info' ? now : held?.space === capture.space ? file.at : null,
    },
  });

  switch (reading.kind) {
    case 'missing':
      if (from !== 'key_info')
        return { verdict: 'nothing', keep: access === file.access ? null : { ...file, access } };
      if (mark || held?.space === 'encrypted') return leave('fault');
      return take('regular', held ?? { space: 'regular', ask: false, since: 0 });
    case 'wait':
      return leave('wait');
    case 'unreadable':
      return { verdict: 'update', keep: { ...file, mark: true, access } };
    case 'understood':
      break;
  }

  const { capture } = reading;
  const floor = held?.since ?? 0;
  // Rule 1.
  if (capture.since < floor && rememberedText(asked) !== rememberedText(file))
    return leave('stale');
  // Rule 2.
  if (held?.space === 'encrypted') {
    if (capture.space === 'regular')
      return capture.since > floor ? take('regular', capture) : leave('fault');
    if (capture.vaultId !== held.vaultId && capture.since < floor) return leave('fault');
    return take('encrypted', { ...capture, since: Math.max(capture.since, floor) });
  }
  // Rule 3.
  if (capture.space === 'encrypted')
    return take('encrypted', { ...capture, since: Math.max(capture.since, floor) });
  return capture.since < floor ? leave('regular-once') : take('regular', capture);
}

// ---------- §3, ids ----------

async function sha256(...parts: readonly Uint8Array[]): Promise<Bytes> {
  return new Uint8Array(await subtle().digest('SHA-256', concat(...parts)));
}

/** The capture's id: the same batch for the same space is the same capture on every try. */
export async function captureId(vaultId: string, batchId: string): Promise<string> {
  const bytes = await sha256(
    utf8('kinjot/capture-id/v1'),
    Uint8Array.of(0),
    uuidBytes(vaultId),
    uuidBytes(batchId),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return uuidFromBytes(bytes);
}

/**
 * The fingerprint of the key a save is sealed to, worked out from the point and
 * never taken from the server's `id` (§6): the digits Settings shows, in the
 * groups `apps/web/src/data/vault/vault-key-management.ts#fingerprintOfCapturePublicKey`
 * shows them in.
 */
export async function keyFingerprint(key: CaptureKey): Promise<string> {
  const digest = await sha256(fromBase64url(key.publicKey, POINT_BYTES));
  const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0'));
  return hex.join('').match(/.{4}/g)!.join(' ');
}

// ---------- §5, before it is sealed ----------

/** What a sealed payload holds besides the padded plaintext: the format byte, `enc` and the tag. */
const SEAL_BYTES = 1 + POINT_BYTES + 16;

/** Half of a surrogate pair: text that has no UTF-8. */
const LONE_SURROGATE = /\p{Surrogate}/u;

export type SealRefusal = 'empty_text' | 'nul' | 'malformed_unicode' | 'payload_too_large';

/**
 * What only the server could refuse of a save it can read, so the client looks
 * before it seals: the first thing wrong with `part`, or null. The size is the
 * one `packages/core/src/vault/seal.ts#sealCapture` gives this very part,
 * against {@link SEALED_PAYLOAD_MAX_CHARS}. The words are the caller's.
 */
export function sealRefusal(part: VaultCapturePart): SealRefusal | null {
  // A title is enough for a new note, as it is for one in Regular.
  const says = part.op === 'create' ? `${part.title ?? ''}${part.text}` : part.text;
  if (says.trim() === '') return 'empty_text';
  const texts = [part.text, part.title ?? '', part.folder ?? '', ...(part.tags ?? [])];
  if (texts.some((text) => text.includes('\0'))) return 'nul';
  if (texts.some((text) => LONE_SURROGATE.test(text))) return 'malformed_unicode';
  const framed = 4 + utf8(JSON.stringify(part)).length;
  const chars = Math.ceil(((SEAL_BYTES + paddedLength(framed)) * 4) / 3);
  return chars > SEALED_PAYLOAD_MAX_CHARS ? 'payload_too_large' : null;
}

// ---------- §4, what an answer means ----------

export interface Reply {
  status: number;
  /** The parsed JSON, or undefined when the body is not JSON. */
  body: unknown;
}

export type KeyInfoMeaning =
  | { kind: 'answer'; reading: CaptureReading; access: ApiKeyAccess | null }
  | { kind: 'bad-key' }
  | { kind: 'no-answer'; error?: string };

/** `reply` is null when there was none. */
export function meaningOfKeyInfo(reply: Reply | null): KeyInfoMeaning {
  if (reply?.status === 401) return { kind: 'bad-key' };
  if (reply?.status === 200 && isRecord(reply.body) && typeof reply.body.access === 'string')
    return {
      kind: 'answer',
      reading: readCapture(reply.body),
      access: readAccess(reply.body.access),
    };
  return { kind: 'no-answer', error: serverWords(reply) };
}

/** The refusal of a plain save whose account saves to the Encrypted space, or null. */
export function sealedCaptureRequired(reply: Reply): CaptureReading | null {
  const { status, body } = reply;
  return status === 403 &&
    isRecord(body) &&
    body.code === 'key_access' &&
    body.reason === 'sealed_capture_required'
    ? readCapture(body)
    : null;
}

export type SealedMeaning =
  | { kind: 'stored'; recovered: boolean; reading: CaptureReading; access: ApiKeyAccess | null }
  /** Ask `key_info` again and follow it, once. */
  | { kind: 'ask-again'; error?: string }
  /** Not known whether it was stored: one more try with the same id. */
  | { kind: 'unknown' }
  | { kind: 'stopped'; outcome: Exclude<SaveOutcome, 'stored'>; error?: string };

const FINAL_REFUSALS: ReadonlyArray<readonly [status: number, code: string]> = [
  [409, 'id_conflict'],
  [409, 'owner_mismatch'],
  [413, 'payload_too_large'],
  [400, 'invalid_request'],
];

/** §4's table for `vault_capture`, the capture `id`. */
export function meaningOfSealed(reply: Reply | null, id: string): SealedMeaning {
  if (reply === null) return { kind: 'unknown' };
  const { status, body } = reply;
  const code = isRecord(body) && typeof body.code === 'string' ? body.code : undefined;
  const error = serverWords(reply);
  if (status >= 200 && status < 300) {
    return isRecord(body) && body.id === id
      ? {
          kind: 'stored',
          recovered: body.recovered === true,
          reading: readCapture(body),
          access: readAccess(body.access),
        }
      : { kind: 'unknown' };
  }
  if (status < 400 || status >= 500) return { kind: 'unknown' };
  if (status === 401) return { kind: 'stopped', outcome: 'act' };
  if (FINAL_REFUSALS.some(([at, name]) => at === status && name === code))
    return { kind: 'stopped', outcome: 'refused', error };
  if (status === 403 && code === 'key_access' && sealedCaptureRequired(reply) === null)
    return { kind: 'stopped', outcome: 'access', error };
  if (status === 409 && code !== undefined) return { kind: 'ask-again', error };
  return { kind: 'stopped', outcome: 'later', error };
}

/** The server's own words for a refusal, when it sent any. */
export function serverWords(reply: Reply | null): string | undefined {
  return reply !== null && isRecord(reply.body) && typeof reply.body.error === 'string'
    ? reply.body.error
    : undefined;
}

/**
 * How a save that was not a plain send ended.
 *
 * - `refused`: this one is refused for good.
 * - `access`: the key's level does not allow it.
 * - `later`: nobody has to act, and the same batch again is stored at most once.
 * - `act`: nothing was sent, and nothing will be until a person acts.
 */
export type SaveOutcome = 'stored' | 'refused' | 'access' | 'later' | 'act';
