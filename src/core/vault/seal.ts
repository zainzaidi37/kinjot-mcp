// @generated — DO NOT EDIT.
//
// Vendored copy of packages/core/src/vault/seal.ts, emitted by
// `pnpm --filter @kinjot/core emit:mcp-core` (plans/desktop-app.md §4.5).
// Edit the source module and re-run; CI fails on any difference.

import {
  concat,
  fromBase64url,
  subtle,
  toBase64url,
  u16,
  utf8,
  uuidBytes,
  VaultCryptoError,
  type Bytes,
} from './bytes.js';
import { hkdfParams } from './hkdf.js';
import { frame } from './padding.js';
import { VAULT_PAYLOAD_MAX_CHARS, VaultCapturePartSchema, type VaultCapturePart } from './part.js';
import { P256, SYSTEM_RANDOM, type VaultRandom } from './random.js';

/**
 * The sealing half of the sealed capture, version 1
 * (`docs/contracts/encrypted-space-format.md`, "Sealed capture"). It needs no
 * key of the space, so `packages/core/scripts/emit-mcp-vendor.mjs` copies this
 * file and what it imports into the published `kinjot` package. The opening
 * half and the key pair are `packages/core/src/vault/capture.ts`, which is not
 * copied.
 *
 *   info       = "kinjot/vault/v1/capture" | 0x00 | vault_id:16 | capture_id:16
 *   enc, ct    = SealBase(capture public, info, aad = "", plaintext)
 *   payload    = base64url( 0x01 | enc:65 | ct )
 */
export const VAULT_CAPTURE_VERSION = 1;
const CAPTURE_LABEL = 'kinjot/vault/v1/capture';
/** An uncompressed P-256 point, which is also the length of `enc` ("Nenc", RFC 9180 section 7.1). */
export const POINT_BYTES = 65;
const NONCE_BYTES = 12;

/**
 * HPKE (RFC 9180) as the sealed capture uses it: base mode, single shot
 * (section 6.1), one suite, DHKEM(P-256, HKDF-SHA256) / HKDF-SHA256 /
 * AES-256-GCM. The names in quotes are the RFC's.
 *
 *   dh            = ECDH(ephemeral, recipient)
 *   shared_secret = ExtractAndExpand(dh, enc:65 | recipient public:65)       section 4.1
 *   key, nonce    = KeySchedule(mode 0, shared_secret, info, no PSK)         section 5.1
 *   ciphertext    = AES-256-GCM(key, base_nonce, plaintext, aad)             section 5.2, sequence number 0
 *
 * WebCrypto's HKDF is Extract and then Expand in one call, so "eae_prk",
 * "secret" and the AES key never reach script. `dh` and "shared_secret" have
 * to, and each is zeroed when the next key holds it.
 */
const MODE_BASE = 0;
const KEM_ID = 0x0010;
const KDF_ID = 0x0001;
const AEAD_ID = 0x0002;

const HASH_BYTES = 32;
const KEY_BYTES = 32;
export const NOTHING: Bytes = /* @__PURE__ */ new Uint8Array(0);

const kemSuiteId = () => concat(utf8('KEM'), u16(KEM_ID));
const suiteId = () => concat(utf8('HPKE'), u16(KEM_ID), u16(KDF_ID), u16(AEAD_ID));

/** "labeled_ikm" of LabeledExtract (section 4). */
function labeledIkm(suite: Bytes, label: string, ikm: Bytes): Bytes {
  return concat(utf8('HPKE-v1'), suite, utf8(label), ikm);
}

/** "labeled_info" of LabeledExpand (section 4). */
function labeledInfo(length: number, suite: Bytes, label: string, info: Bytes): Bytes {
  return concat(u16(length), utf8('HPKE-v1'), suite, utf8(label), info);
}

/**
 * "DeserializePublicKey" with the validation of section 7.1.4: exactly 65
 * bytes, `0x04` first, and on the curve, which WebCrypto's import checks.
 */
export async function importPoint(bytes: Bytes): Promise<CryptoKey> {
  if (bytes.length !== POINT_BYTES || bytes[0] !== 0x04)
    throw new VaultCryptoError('format', 'not an uncompressed P-256 point');
  try {
    return await subtle().importKey('raw', bytes, P256, false, []);
  } catch {
    throw new VaultCryptoError('format', 'not a P-256 point');
  }
}

/** "SerializePublicKey". */
export async function exportPoint(publicKey: CryptoKey): Promise<Bytes> {
  return new Uint8Array(await subtle().exportKey('raw', publicKey));
}

/** The shared part of "Encap" and "Decap": the ECDH, then "ExtractAndExpand". */
export async function sharedSecret(
  privateKey: CryptoKey,
  peer: CryptoKey,
  enc: Bytes,
  recipient: Bytes,
): Promise<Bytes> {
  const dh = new Uint8Array(
    await subtle().deriveBits({ name: 'ECDH', public: peer }, privateKey, 256),
  );
  const ikm = labeledIkm(kemSuiteId(), 'eae_prk', dh);
  dh.fill(0);
  let extract: CryptoKey;
  try {
    extract = await subtle().importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  } finally {
    ikm.fill(0);
  }
  const info = labeledInfo(HASH_BYTES, kemSuiteId(), 'shared_secret', concat(enc, recipient));
  return new Uint8Array(
    await subtle().deriveBits(hkdfParams(NOTHING, info), extract, HASH_BYTES * 8),
  );
}

/** LabeledExtract with an empty salt, over a public value: HMAC under 32 zero bytes (RFC 5869 section 2.2). */
async function publicHash(label: string, value: Bytes): Promise<Bytes> {
  const key = await subtle().importKey(
    'raw',
    new Uint8Array(HASH_BYTES),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await subtle().sign('HMAC', key, labeledIkm(suiteId(), label, value)));
}

/** "KeySchedule" in base mode, without the exporter secret. Zeroes `shared`. */
export async function keySchedule(
  shared: Bytes,
  info: Bytes,
  usage: 'encrypt' | 'decrypt',
): Promise<{ key: CryptoKey; nonce: Bytes }> {
  try {
    const context = concat(
      new Uint8Array([MODE_BASE]),
      await publicHash('psk_id_hash', NOTHING),
      await publicHash('info_hash', info),
    );
    // "secret" = LabeledExtract(shared_secret, "secret", psk): the empty PSK is
    // the input key here and the shared secret is the salt.
    const extract = await subtle().importKey(
      'raw',
      labeledIkm(suiteId(), 'secret', NOTHING),
      'HKDF',
      false,
      ['deriveBits', 'deriveKey'],
    );
    const expand = (label: string, length: number) =>
      hkdfParams(shared, labeledInfo(length, suiteId(), label, context));
    const key = await subtle().deriveKey(
      expand('key', KEY_BYTES),
      extract,
      { name: 'AES-GCM', length: KEY_BYTES * 8 },
      false,
      [usage],
    );
    const nonce = new Uint8Array(
      await subtle().deriveBits(expand('base_nonce', NONCE_BYTES), extract, NONCE_BYTES * 8),
    );
    return { key, nonce };
  } finally {
    shared.fill(0);
  }
}

/** What both sides give besides their keys: the recipient's public point, "info" and "aad". */
export interface HpkeInput {
  recipient: Bytes;
  info: Bytes;
  aad: Bytes;
}

/**
 * "SealBase". `ephemeral` is a pair made for this one call: a second message
 * under it and the same `info` would repeat the AES-GCM key and nonce. It
 * is exported, as `packages/core/src/vault/capture.ts#openBase` is, for the
 * published vector, which has an `aad`; a capture has none.
 */
export async function sealBase(
  input: HpkeInput & { plaintext: Bytes },
  ephemeral: CryptoKeyPair,
): Promise<{ enc: Bytes; ciphertext: Bytes }> {
  const recipientKey = await importPoint(input.recipient);
  const enc = await exportPoint(ephemeral.publicKey);
  const shared = await sharedSecret(ephemeral.privateKey, recipientKey, enc, input.recipient);
  const { key, nonce } = await keySchedule(shared, input.info, 'encrypt');
  const ciphertext = await subtle().encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: input.aad },
    key,
    input.plaintext,
  );
  return { enc, ciphertext: new Uint8Array(ciphertext) };
}

/** Names the vault and the capture, so the seal has no additional data. */
export function captureInfo(vaultId: string, captureId: string): Bytes {
  return concat(utf8(CAPTURE_LABEL), new Uint8Array([0]), uuidBytes(vaultId), uuidBytes(captureId));
}

/** Seals one part to the vault's capture public key. Needs no vault key. */
export function sealCapture(input: SealCaptureInput): Promise<string> {
  return sealCaptureWith(input, SYSTEM_RANDOM);
}

export interface SealCaptureInput {
  capturePublicKey: string;
  vaultId: string;
  captureId: string;
  part: VaultCapturePart;
}

/** {@link sealCapture} with its random source as a parameter, for `packages/core/src/vault/testing.ts` only. */
export async function sealCaptureWith(
  input: SealCaptureInput,
  random: VaultRandom,
): Promise<string> {
  const parsed = VaultCapturePartSchema.safeParse(input.part);
  if (!parsed.success) throw new VaultCryptoError('payload', 'part fails its schema');
  const { enc, ciphertext } = await sealBase(
    {
      recipient: fromBase64url(input.capturePublicKey, POINT_BYTES),
      info: captureInfo(input.vaultId, input.captureId),
      aad: NOTHING,
      plaintext: frame(utf8(JSON.stringify(parsed.data))),
    },
    await random.ephemeralKeyPair(),
  );
  const payload = toBase64url(concat(new Uint8Array([VAULT_CAPTURE_VERSION]), enc, ciphertext));
  if (payload.length > VAULT_PAYLOAD_MAX_CHARS)
    throw new VaultCryptoError('size', 'capture too large');
  return payload;
}
