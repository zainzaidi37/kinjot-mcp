// @generated — DO NOT EDIT.
//
// Vendored copy of packages/core/src/vault/random.ts, emitted by
// `pnpm --filter @kinjot/core emit:mcp-core` (plans/desktop-app.md §4.5).
// Edit the source module and re-run; CI fails on any difference.

import { subtle, type Bytes } from './bytes.js';

/**
 * Every random input the vault formats take: nonces, salts, the vault key, the
 * recovery key and the P-256 key pairs. Production code always uses
 * {@link SYSTEM_RANDOM}: no function of `packages/core/src/vault/index.ts`
 * takes a source. The test vectors pass their own through
 * `packages/core/src/vault/testing.ts` (`plans/encrypted-space-2026-12-18.md`
 * §5.2, "Nonces and ephemeral keys are injected through a test seam").
 */
export interface VaultRandom {
  /** `length` uniformly random bytes. */
  bytes(length: number): Bytes;
  /** A fresh vault key: 32 bytes as an extractable AES-256-GCM key, the form `wrapKey` takes. */
  vaultKey(): Promise<CryptoKey>;
  /** The capture key pair: extractable, because its private half is wrapped under `K_cw`. */
  captureKeyPair(): Promise<CryptoKeyPair>;
  /** A sealing key pair, used for one seal. */
  ephemeralKeyPair(): Promise<CryptoKeyPair>;
}

export const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;

export const SYSTEM_RANDOM: VaultRandom = /* @__PURE__ */ Object.freeze({
  bytes: (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length)),
  vaultKey: () => subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']),
  captureKeyPair: () => subtle().generateKey(P256, true, ['deriveBits']),
  ephemeralKeyPair: () => subtle().generateKey(P256, false, ['deriveBits']),
});
