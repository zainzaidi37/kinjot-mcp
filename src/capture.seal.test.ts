import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { NotesApi } from './api.js';
import { captureId } from './core/vault/capture-wire.js';
import { toBase64url } from './core/vault/bytes.js';

// K2: what this package seals, a device opens. The package carries the sealing
// half alone, so the reader is `packages/core`'s, which the public mirror does
// not have (`.github/workflows/sync-mcp-mirror.yml`): this file runs only in
// the monorepo, and the gate probes the workspace root.
const MONOREPO = existsSync(
  fileURLToPath(new URL('../../../pnpm-workspace.yaml', import.meta.url)),
);
const CORE_VAULT = new URL('../../core/src/vault/index.ts', import.meta.url);

type OpenCapture = (input: {
  privateKey: CryptoKey;
  capturePublicKey: string;
  vaultId: string;
  captureId: string;
  payload: string;
}) => Promise<Record<string, unknown>>;

it.skipIf(!MONOREPO)(
  'a sealed save and a sealed append open with the reader of the space, every member kept',
  async () => {
    const { openCapture } = (await import(/* @vite-ignore */ CORE_VAULT.href)) as {
      openCapture: OpenCapture;
    };
    const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const publicKey = toBase64url(
      new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
    );
    const vaultId = '3b9a4c1e-6d2f-4e8a-9c71-5f0b2d8e6a14';
    const batchId = '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9';
    const noteId = '7d1f0c52-3a4b-4c6d-9e8f-0a1b2c3d4e5f';
    const capture = {
      space: 'encrypted',
      vault_id: vaultId,
      part: 3,
      keys: [{ id: 'k1', format: 1, public_key: publicKey }],
    };
    const sealed: Record<string, unknown>[] = [];
    const api = new NotesApi(
      { apiUrl: 'https://example.test', apiKey: `kj_live_${'C'.repeat(43)}` },
      (async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.action === 'vault_capture') sealed.push(body);
        return Response.json({ id: body.id, access: 'full', capture });
      }) as typeof fetch,
    );
    const text = 'Zeile eins\n\n– zwei 🌱';
    const shared = { batchId, title: 'Über', tags: ['#Infra', 'autosave'], folder: 'Sessions' };
    await api.saveNote({ ...shared, id: noteId.toUpperCase(), body: text, source: 'cli' });
    await api.appendNote({ ...shared, id: noteId, text, snapshot: false, source: 'cli' });

    expect(sealed).toHaveLength(2);
    const id = await captureId(vaultId, batchId);
    const parts = await Promise.all(
      sealed.map((body) => {
        expect(Object.keys(body).sort()).toEqual([
          'action',
          'client',
          'format',
          'id',
          'key_id',
          'payload',
          'seals',
          'vault_id',
        ]);
        expect(body).toMatchObject({ id, key_id: 'k1', format: 1 });
        return openCapture({
          privateKey: pair.privateKey,
          capturePublicKey: publicKey,
          vaultId,
          captureId: body.id as string,
          payload: body.payload as string,
        });
      }),
    );
    const part = {
      v: 1,
      note_id: noteId,
      title: 'Über',
      text,
      tags: ['infra', 'autosave'],
      folder: 'Sessions',
      source: 'cli',
      at: expect.stringMatching(/^\d{4}-.*Z$/) as string,
      client: expect.stringMatching(/^kinjot\//) as string,
    };
    expect(parts).toEqual([
      { ...part, op: 'create', snapshot: true },
      { ...part, op: 'append', snapshot: false },
    ]);
  },
);
