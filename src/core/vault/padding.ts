// @generated — DO NOT EDIT.
//
// Vendored copy of packages/core/src/vault/padding.ts, emitted by
// `pnpm --filter @kinjot/core emit:mcp-core` (plans/desktop-app.md §4.5).
// Edit the source module and re-run; CI fails on any difference.

import { concat, readU32, u32, VaultCryptoError, type Bytes } from './bytes.js';

/**
 * The padded length for a framed plaintext of `length` bytes: 512 or 1024,
 * then Padmé rounding, which keeps at most `floor(log2(log2 n)) + 1`
 * significant bits and so adds under 6.25% above 1,024
 * (`docs/contracts/encrypted-space-format.md`, "Padding").
 *
 * The writer's choice alone: {@link unframe} reads a plaintext of any length,
 * so an item written when the smallest size was 256 still opens. At 512 a
 * top-level folder with a short name keeps its size when it is deleted, pinned
 * or nested, so the size does not tell the server which of them happened.
 */
export function paddedLength(length: number): number {
  if (!Number.isInteger(length) || length < 0 || length > 0x7fffffff)
    throw new VaultCryptoError('size', 'length out of range');
  if (length <= 512) return 512;
  if (length <= 1024) return 1024;
  const exponent = 31 - Math.clz32(length);
  const significant = 31 - Math.clz32(exponent) + 1;
  const step = 2 ** (exponent - significant);
  return Math.ceil(length / step) * step;
}

/** `len:u32 | json | zero padding up to paddedLength(len + 4)`. */
export function frame(json: Bytes): Bytes {
  const framed = concat(u32(json.length), json);
  const out = new Uint8Array(paddedLength(framed.length));
  out.set(framed, 0);
  return out;
}

/** The longest json whose {@link frame} is within `room` bytes. */
export function longestFramed(room: number): number {
  const prefix = u32(0).length;
  let fits = 0;
  let tooLong = room;
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2);
    if (paddedLength(prefix + middle) <= room) fits = middle;
    else tooLong = middle;
  }
  return fits;
}

/** The json bytes of a framed plaintext; the padding is authenticated, so only its length is read. */
export function unframe(plaintext: Uint8Array): Bytes {
  if (plaintext.length < 4) throw new VaultCryptoError('payload', 'short plaintext');
  const length = readU32(plaintext, 0);
  if (length > plaintext.length - 4) throw new VaultCryptoError('payload', 'length past the end');
  return plaintext.slice(4, 4 + length);
}
