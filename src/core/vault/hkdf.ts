// @generated — DO NOT EDIT.
//
// Vendored copy of packages/core/src/vault/hkdf.ts, emitted by
// `pnpm --filter @kinjot/core emit:mcp-core` (plans/desktop-app.md §4.5).
// Edit the source module and re-run; CI fails on any difference.

import { utf8, type Bytes } from './bytes.js';

/** WebCrypto's HKDF-SHA-256 parameters; a text `info` is its UTF-8 bytes. */
export function hkdfParams(salt: BufferSource, info: string | Bytes): HkdfParams {
  return {
    name: 'HKDF',
    hash: 'SHA-256',
    salt,
    info: typeof info === 'string' ? utf8(info) : info,
  };
}
