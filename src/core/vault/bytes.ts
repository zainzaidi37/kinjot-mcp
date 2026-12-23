// @generated — DO NOT EDIT.
//
// Vendored copy of packages/core/src/vault/bytes.ts, emitted by
// `pnpm --filter @kinjot/core emit:mcp-core` (plans/desktop-app.md §4.5).
// Edit the source module and re-run; CI fails on any difference.

/**
 * Byte helpers for the vault formats (`plans/encrypted-space-2026-12-18.md`
 * §5.2). Every multi-byte integer in those layouts is big-endian; the plan
 * fixes the widths (`epoch:u16`, `len:u32`) and this module fixes the order.
 */

export type Bytes = Uint8Array<ArrayBuffer>;

/** A vault format refusal. `code` is closed; the message is for logs only. */
export type VaultCryptoErrorCode =
  'format' | 'version' | 'epoch' | 'decrypt' | 'commitment' | 'payload' | 'password' | 'size';

export class VaultCryptoError extends Error {
  readonly code: VaultCryptoErrorCode;
  constructor(code: VaultCryptoErrorCode, message: string) {
    super(message);
    this.name = 'VaultCryptoError';
    this.code = code;
  }
}

const encoder = /* @__PURE__ */ new TextEncoder();

export function utf8(text: string): Bytes {
  return encoder.encode(text) as Bytes;
}

/** Strict UTF-8: a malformed sequence is a payload error, never a replacement character. */
export function fromUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new VaultCryptoError('payload', 'not UTF-8');
  }
}

export function concat(...parts: readonly Uint8Array[]): Bytes {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function u16(value: number): Bytes {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff)
    throw new VaultCryptoError('epoch', 'not a u16');
  return new Uint8Array([value >>> 8, value & 0xff]);
}

export function u32(value: number): Bytes {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw new VaultCryptoError('size', 'not a u32');
  return new Uint8Array([value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

export function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

export function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) >>> 0) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The 16 bytes of a UUID in its canonical text form (any version). */
export function uuidBytes(uuid: string): Bytes {
  if (typeof uuid !== 'string' || !UUID_PATTERN.test(uuid))
    throw new VaultCryptoError('format', 'not a UUID');
  const hex = uuid.replace(/-/g, '');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function uuidFromBytes(bytes: Uint8Array): string {
  const hex = Array.from(bytes.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** The character code of each 6-bit value. */
const ENCODE = /* @__PURE__ */ (() => {
  const table = new Uint8Array(64);
  for (let i = 0; i < 64; i++) table[i] = ALPHABET.charCodeAt(i);
  return table;
})();

/** The 6-bit value of each character code of the alphabet; read only after {@link BASE64URL_PATTERN} passed. */
const DECODE = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128);
  for (let i = 0; i < 64; i++) table[ALPHABET.charCodeAt(i)] = i;
  return table;
})();

const ascii = /* @__PURE__ */ new TextDecoder();

/** Base64url without padding (RFC 4648 section 5), the one spelling {@link fromBase64url} accepts. */
export function toBase64url(bytes: Uint8Array): string {
  const length = bytes.length;
  const whole = length - (length % 3);
  const out = new Uint8Array(Math.ceil((length * 4) / 3));
  let o = 0;
  for (let i = 0; i < whole; i += 3) {
    const group = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out[o++] = ENCODE[group >> 18] ?? 0;
    out[o++] = ENCODE[(group >> 12) & 63] ?? 0;
    out[o++] = ENCODE[(group >> 6) & 63] ?? 0;
    out[o++] = ENCODE[group & 63] ?? 0;
  }
  if (length - whole === 1) {
    const group = bytes[whole] ?? 0;
    out[o] = ENCODE[group >> 2] ?? 0;
    out[o + 1] = ENCODE[(group & 3) << 4] ?? 0;
  } else if (length - whole === 2) {
    const group = ((bytes[whole] ?? 0) << 8) | (bytes[whole + 1] ?? 0);
    out[o] = ENCODE[group >> 10] ?? 0;
    out[o + 1] = ENCODE[(group >> 4) & 63] ?? 0;
    out[o + 2] = ENCODE[(group & 15) << 2] ?? 0;
  }
  return ascii.decode(out);
}

/**
 * `Uint8Array.fromBase64` of ECMAScript 2026, which Node 24 and Safari before
 * 18.2 lack: the script decoder in `fromBase64url` stands behind it. It is read
 * at each call, not once at load, so a decoder installed or removed after this
 * module loads (a polyfill, a test's stub) is the one that runs.
 */
type EngineBase64 = {
  fromBase64?: (text: string, options: { alphabet: 'base64url' }) => Uint8Array<ArrayBuffer>;
};

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

function notCanonical(): VaultCryptoError {
  return new VaultCryptoError('format', 'not canonical base64url');
}

/**
 * Strict base64url without padding: the alphabet, a length bound checked before
 * any decode, and the canonical spelling only, so no second spelling of the
 * same bytes exists. With the alphabet fixed and padding refused, the only
 * second spellings left are a length no byte count encodes (4n + 1) and a last
 * character whose spare bits are set (4 of them after 4n + 2 characters, 2
 * after 4n + 3; RFC 4648 section 3.5), and both are refused here, before either
 * decoder runs: `Uint8Array.fromBase64`, at its default `lastChunkHandling:
 * 'loose'`, accepts the second and drops the bits.
 */
export function fromBase64url(value: string, maxBytes: number): Bytes {
  if (
    typeof value !== 'string' ||
    value.length > Math.ceil((maxBytes * 4) / 3) ||
    !BASE64URL_PATTERN.test(value)
  )
    throw notCanonical();
  const length = value.length;
  const tail = length & 3;
  if (tail === 1) throw notCanonical();
  const spare = tail === 2 ? 0x0f : tail === 3 ? 0x03 : 0;
  if (spare !== 0 && ((DECODE[value.charCodeAt(length - 1)] ?? 0) & spare) !== 0)
    throw notCanonical();
  const whole = length - tail;
  const size = (whole >> 2) * 3 + (tail === 0 ? 0 : tail - 1);

  const engine = (Uint8Array as EngineBase64).fromBase64;
  if (typeof engine === 'function') {
    let decoded: Uint8Array<ArrayBuffer>;
    try {
      decoded = engine.call(Uint8Array, value, { alphabet: 'base64url' });
    } catch {
      throw notCanonical();
    }
    if (decoded.length !== size) throw notCanonical();
    return decoded;
  }

  const bytes = new Uint8Array(size);
  let o = 0;
  for (let i = 0; i < whole; i += 4) {
    const a = DECODE[value.charCodeAt(i)] ?? 0;
    const b = DECODE[value.charCodeAt(i + 1)] ?? 0;
    const c = DECODE[value.charCodeAt(i + 2)] ?? 0;
    const d = DECODE[value.charCodeAt(i + 3)] ?? 0;
    bytes[o++] = (a << 2) | (b >> 4);
    bytes[o++] = ((b & 15) << 4) | (c >> 2);
    bytes[o++] = ((c & 3) << 6) | d;
  }
  if (tail !== 0) {
    const a = DECODE[value.charCodeAt(whole)] ?? 0;
    const b = DECODE[value.charCodeAt(whole + 1)] ?? 0;
    bytes[o] = (a << 2) | (b >> 4);
    if (tail === 3)
      bytes[o + 1] = ((b & 15) << 4) | ((DECODE[value.charCodeAt(whole + 2)] ?? 0) >> 2);
  }
  return bytes;
}

/** Compares in time that depends on the lengths only. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function subtle(): SubtleCrypto {
  return globalThis.crypto.subtle;
}
