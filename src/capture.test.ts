import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveBackend } from './backend.js';
import { captureFilePath, FileCaptureMemory } from './capture-memory.js';
import { CaptureSaver, exitCodeOf } from './capture-save.js';
import {
  meaningOfKeyInfo,
  meaningOfSealed,
  parseRemembered,
  planFrom,
  readCapture,
  readCaptureValue,
  rememberedText,
  SEALED_PAYLOAD_MAX_CHARS,
  sealRefusal,
  takeAnswer,
  type Answer,
  type Remembered,
  type Verdict,
} from './core/vault/capture-wire.js';
import { main } from './cli.js';
import { toBase64url } from './core/vault/bytes.js';
import { sealCapture } from './core/vault/seal.js';
import { buildServer } from './server.js';

/**
 * The client's half of the capture wire (`docs/contracts/encrypted-space-capture.md`).
 * A published client runs for years and cannot be told to update, so these
 * rows are permanent.
 */

const KEY = `kj_live_${'C'.repeat(43)}`;
const API_URL = 'https://example.test/functions/v1/mcp-api';
const VAULT = '3b9a4c1e-6d2f-4e8a-9c71-5f0b2d8e6a14';
const OTHER_VAULT = 'c0a8012e-7b1d-4f5a-8e21-9d3c4b5a6f70';
const NOTE = '7d1f0c52-3a4b-4c6d-9e8f-0a1b2c3d4e5f';
const BATCH = '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9';
const NOW = 1_798_000_000_000;
const HOUR = 60 * 60 * 1000;

async function capturePublicKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  return toBase64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
}
const PUBLIC_KEY = await capturePublicKey();

const entry = { id: 'k1', format: 1, public_key: PUBLIC_KEY };
const encrypted = (since: number, vaultId = VAULT, keys: unknown[] = [entry]) => ({
  space: 'encrypted',
  vault_id: vaultId,
  part: 1,
  since,
  keys,
});
const regular = (since: number, ask = false) => ({ space: 'regular', ask, since });

type Body = Record<string, unknown> & { action: string };
type Answered = { status: number; body?: unknown } | 'unreachable';

/** A server that speaks the wire, recording every request as it was sent. */
class Wire {
  readonly sent: string[] = [];
  /** What `key_info` answers under `capture`; undefined leaves the member out. */
  capture: unknown;
  /** What a plain save meets: stored, or refused with this under `capture`. */
  refuses = false;
  answer: Partial<Record<string, (body: Body) => Answered>> = {};

  readonly fetch = async (_url: unknown, init: RequestInit): Promise<Response> => {
    expect(init.redirect).toBe('error');
    this.sent.push(String(init.body));
    const body = JSON.parse(String(init.body)) as Body;
    expect(body.client).toMatch(/^kinjot\//);
    const answered = (this.answer[body.action] ?? ((asked: Body) => this.usual(asked)))(body);
    if (answered === 'unreachable') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answered.body ?? {}), { status: answered.status });
  };

  usual(body: Body): Answered {
    const capture = this.capture === undefined ? {} : { capture: this.capture };
    switch (body.action) {
      case 'key_info':
        return { status: 200, body: { access: 'full', ...capture } };
      case 'vault_capture':
        return { status: 200, body: { id: body.id, access: 'full', ...capture } };
      case 'image_upload':
      case 'save_note':
      case 'append_note':
        return this.refuses
          ? {
              status: 403,
              body: {
                error: 'update Kinjot',
                code: 'key_access',
                reason: 'sealed_capture_required',
                ...capture,
              },
            }
          : {
              status: 200,
              body: {
                note: { id: body.id, title: 'A note', created_at: 'now', updated_at: 'now' },
              },
            };
      default:
        return { status: 400, body: { error: 'unknown action' } };
    }
  }

  get actions(): string[] {
    return this.sent.map((text) => (JSON.parse(text) as Body).action);
  }
}

/** A 1 × 1 PNG. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const SECRETS = ['Zebra title', 'quokka body', 'narwhal', 'Ocelot folder', NOTE];
const plainRequests = (wire: Wire) =>
  wire.sent.filter((text) => SECRETS.some((secret) => text.includes(secret)));

describe('the capture wire', () => {
  let dir: string;
  let wire: Wire;
  const env = () => ({
    KINJOT_MODE: 'account',
    KINJOT_CONFIG_DIR: dir,
    KINJOT_API_URL: API_URL,
    KINJOT_API_KEY: KEY,
  });
  const file = () => captureFilePath(dir, { apiUrl: API_URL, apiKey: KEY });
  const remember = (value: Partial<Remembered> & { capture: Remembered['capture'] }) =>
    writeFileSync(
      file(),
      rememberedText({ mark: false, access: 'full', at: Date.now(), ...value }),
    );
  const understood = (value: unknown): Remembered['capture'] => {
    const reading = readCaptureValue(value);
    if (reading.kind !== 'understood') throw new Error(reading.kind);
    return reading.capture;
  };
  const remembered = () => parseRemembered(readFileSync(file(), 'utf8'));
  const cli = async (argv: string[]): Promise<{ code: number; words: string }> => {
    const words: unknown[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line) => void words.push(line));
    const error = vi.spyOn(console, 'error').mockImplementation((line) => void words.push(line));
    process.exitCode = 0;
    try {
      await main(argv);
      return { code: Number(process.exitCode), words: words.join('\n') };
    } finally {
      process.exitCode = 0;
      log.mockRestore();
      error.mockRestore();
    }
  };
  type Tool = {
    handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[] }>;
  };
  const tools = () =>
    (
      buildServer(serveBackend(env()), 'test', { repoTag: null }) as unknown as {
        _registeredTools: Record<string, Tool>;
      }
    )._registeredTools;

  const add = ['add', 'Zebra title', '--body', 'quokka body', '--tags', 'narwhal'];
  const saves: Record<string, () => Promise<unknown>> = {
    'kinjot add': () => cli([...add, '--folder', 'Ocelot folder', '--id', NOTE]),
    'kinjot append': () =>
      cli(['append', NOTE, '--text', 'quokka body', '--title', 'Zebra title', '--tags', 'narwhal']),
    jot: () =>
      tools().jot!.handler(
        { title: 'Zebra title', body: 'quokka body', tags: ['narwhal'], folder: 'Ocelot folder' },
        {},
      ),
    append_to_jot: () => tools().append_to_jot!.handler({ id: NOTE, text: 'quokka body' }, {}),
    'kinjot upload-image': () => cli(['upload-image', `${dir}.png`]),
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kinjot-capture-'));
    writeFileSync(`${dir}.png`, PIXEL);
    wire = new Wire();
    for (const [name, value] of Object.entries(env())) vi.stubEnv(name, value);
    vi.stubGlobal('fetch', wire.fetch);
    const stdin = Object.assign(Readable.from([]), { isTTY: true });
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${dir}.png`);
  });

  it.each(Object.keys(saves))(
    'K1: %s sends nothing readable to an account that saves to its Encrypted space',
    async (name) => {
      const save = saves[name]!;
      // An image cannot be sealed, so nothing is asked for in its place.
      const sealed = name === 'kinjot upload-image' ? [] : ['vault_capture'];
      wire.capture = encrypted(5);
      wire.refuses = true;
      const reset = () => {
        rmSync(file(), { force: true });
        wire.sent.length = 0;
      };

      // Encrypted remembered: one sealed request.
      remember({ capture: understood(encrypted(5)) });
      await save();
      expect([plainRequests(wire), wire.actions]).toEqual([[], sealed]);

      // Nothing remembered: the question, then only sealed requests.
      reset();
      await save();
      await save();
      expect([plainRequests(wire), wire.actions]).toEqual([[], ['key_info', ...sealed, ...sealed]]);

      // Regular remembered: one plain request, refused, then the sealed one in the same call.
      reset();
      remember({ capture: understood(regular(0)) });
      await save();
      await save();
      expect(wire.actions.slice(1)).toEqual([...sealed, ...sealed]);
      expect(plainRequests(wire)).toHaveLength(sealed.length);

      // An answer that carried `ask`: the question comes first, so none.
      reset();
      remember({ capture: understood(regular(0, true)) });
      await save();
      expect([plainRequests(wire), wire.actions]).toEqual([[], ['key_info', ...sealed]]);

      // A folder that takes no file: what was learned lasts only in this process, so the
      // question comes before every save that is not sealed.
      reset();
      remember({ capture: understood(regular(0)) });
      chmodSync(dir, 0o500);
      await save();
      expect([plainRequests(wire), wire.actions]).toEqual([[], ['key_info', ...sealed]]);
      chmodSync(dir, 0o700);

      // One answer could not be written, another process then learned of the switch, and the
      // server was restored to before it: the file is what counts.
      for (const restored of [regular(0), undefined]) {
        reset();
        Object.assign(wire, { capture: regular(0), refuses: false });
        chmodSync(dir, 0o500);
        await save();
        chmodSync(dir, 0o700);
        remember({ capture: understood(encrypted(5)) });
        wire.sent.length = 0;
        wire.capture = restored;
        await save();
        expect([plainRequests(wire), wire.actions]).toEqual([[], sealed]);
        expect(remembered().capture).toMatchObject({ space: 'encrypted', since: 5 });
      }

      // The mark beside a later Regular than the server's: rule 3 takes the answer for this
      // save, and the mark stops it.
      reset();
      wire.capture = regular(5);
      remember({ capture: understood(regular(10)), mark: true });
      await save();
      expect([plainRequests(wire), wire.actions]).toEqual([[], ['key_info']]);
      wire.refuses = true;

      // A `capture` this version cannot read, and no answer at all: nothing.
      for (const unread of [
        { capture: { space: 'team', since: 9 } },
        { capture: null },
        { capture: encrypted(5, VAULT, [{ id: 'k2', format: 2, public_key: 'x' }]) },
        { capture: { ...encrypted(5), part: '2' } },
        { answer: { key_info: () => 'unreachable' as const } },
        { answer: { key_info: () => ({ status: 503 }) } },
        { answer: { key_info: () => ({ status: 200, body: '<html>' }) } },
      ]) {
        reset();
        Object.assign(wire, { answer: {} }, unread);
        await save();
        await save();
        expect([plainRequests(wire), wire.actions]).toEqual([[], ['key_info', 'key_info']]);
      }

      // A key that cannot be sealed to is no reason to send the text as it is.
      reset();
      Object.assign(wire, { answer: {}, capture: encrypted(5) });
      vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValue(new Error('no'));
      await save();
      expect([plainRequests(wire), wire.actions]).toEqual([[], ['key_info']]);
    },
  );

  it('K2: a capture is missing, not understood, "wait" or understood, and nothing else', () => {
    const later = { id: 'k2', format: 2, public_key: { kty: 'AKP' } };
    const offCurve = `${PUBLIC_KEY.slice(0, 40)}AAAA${PUBLIC_KEY.slice(44)}`;
    const kind = (capture: unknown) => readCapture({ access: 'full', capture }).kind;
    expect(readCapture({ access: 'full' }).kind).toBe('missing');
    expect(kind({ space: 'wait' })).toBe('wait');
    for (const capture of [
      regular(0),
      { space: 'regular' },
      { ...regular(3, true), later: 1 },
      encrypted(3),
      encrypted(3, VAULT, [later, 'x', null, { id: '', format: 1, public_key: PUBLIC_KEY }, entry]),
      { space: 'encrypted', vault_id: VAULT, keys: [entry] },
    ])
      expect(kind(capture), JSON.stringify(capture)).toBe('understood');
    for (const capture of [
      null,
      'regular',
      [regular(0)],
      {},
      { space: 'team' },
      { space: 'regular', ask: 'yes' },
      { space: 'regular', ask: null },
      regular(-1),
      regular(1.5),
      { space: 'regular', since: '5' },
      { space: 'regular', since: null },
      encrypted(3, VAULT.toUpperCase()),
      encrypted(3, VAULT, [later]),
      encrypted(3, VAULT, []),
      encrypted(3, VAULT, [{ ...entry, public_key: offCurve }]),
      // On the curve once its x is reduced by the prime: a second spelling of another point.
      encrypted(3, VAULT, [
        {
          ...entry,
          public_key:
            'BP____8AAAABAAAAAAAAAAAAAAAA________________ZkhceA4vg9ckM71dhKBrtlQcKvMdrocXKL-FahdPk_Q',
        },
      ]),
      encrypted(3, VAULT, [{ ...entry, public_key: `${PUBLIC_KEY}A` }]),
      encrypted(3, VAULT, [{ ...entry, id: 'x'.repeat(65) }]),
      { ...encrypted(3), keys: entry },
      { ...encrypted(3), part: 0 },
      { ...encrypted(3), part: null },
    ])
      expect(kind(capture), JSON.stringify(capture)).toBe('unreadable');
    // The first of the highest format this version knows.
    const reading = readCapture({
      capture: encrypted(3, VAULT, [later, entry, { ...entry, id: 'k9' }]),
    });
    expect(reading).toMatchObject({ capture: { key: { id: 'k1', format: 1 } } });
  });

  it('K2: what is remembered changes only by the rules of section 6', () => {
    const memory = (value: unknown, more: Partial<Remembered> = {}): Remembered => ({
      capture: value === null ? null : understood(value),
      mark: false,
      access: 'full',
      at: NOW - HOUR,
      ...more,
    });
    const nothing = memory(null, { access: null, at: null });
    type Row = [
      name: string,
      file: Remembered,
      answer: unknown,
      verdict: Verdict,
      /** What is remembered after it; 'same' when the file is left as it is. */
      keeps: 'same' | Partial<{ since: number; space: string; mark: boolean; at: number | null }>,
      more?: Partial<{ from: Answer['from']; asked: Remembered }>,
    ];
    const MISSING = Symbol('missing');
    const regular5 = memory(regular(5));
    const encrypted5 = memory(encrypted(5));
    const marked = memory(encrypted(5), { mark: true });
    const rows: Row[] = [
      ['first answer', nothing, regular(0), 'regular', { space: 'regular', at: NOW }],
      ['first answer', nothing, encrypted(5), 'encrypted', { space: 'encrypted', since: 5 }],
      ['an old server', nothing, MISSING, 'regular', { space: 'regular', since: 0, at: NOW }],
      ['an old server again', regular5, MISSING, 'regular', { since: 5, at: NOW }],
      ['the switch', regular5, encrypted(6), 'encrypted', { space: 'encrypted', since: 6 }],
      // Rule 2.
      ['the switch back', encrypted5, regular(6), 'regular', { space: 'regular', since: 6 }],
      ['no later change', encrypted5, regular(5), 'fault', 'same'],
      ['a restored server', encrypted5, regular(0), 'fault', 'same'],
      ['a rolled-back server', encrypted5, MISSING, 'fault', 'same'],
      ['a reset', encrypted5, encrypted(5, OTHER_VAULT), 'encrypted', { since: 5 }],
      ['the older space back', encrypted5, encrypted(4, OTHER_VAULT), 'fault', 'same'],
      ['the same space, restored', encrypted5, encrypted(4), 'encrypted', { since: 5 }],
      // Rule 3.
      ['an older Regular', regular5, regular(4), 'regular-once', 'same'],
      ['an older Encrypted', regular5, encrypted(4), 'encrypted', { since: 5 }],
      // "wait" and the mark.
      ['wait', encrypted5, { space: 'wait' }, 'wait', 'same'],
      ['not understood', encrypted5, { space: 'team' }, 'update', { since: 5, mark: true }],
      ['not understood, first', nothing, null, 'update', { mark: true }],
      ['the mark, a restore', marked, regular(5), 'fault', 'same'],
      ['the mark, an old server', memory(null, { mark: true }), MISSING, 'fault', 'same'],
      ['the mark goes', marked, encrypted(5), 'encrypted', { mark: false }],
      // Rule 1: another process has written since the question.
      ['a late answer', encrypted5, regular(4), 'stale', 'same', { asked: regular5 }],
      ['a late answer', regular5, regular(4), 'stale', 'same', { asked: nothing }],
      ['a newer answer', regular5, encrypted(6), 'encrypted', { since: 6 }, { asked: nothing }],
      // Only `key_info` starts the 24 hours, and a save's silence says nothing.
      ['a save, silent', regular5, MISSING, 'nothing', 'same', { from: 'save' }],
      ['a save', regular5, regular(5), 'regular', { at: NOW - HOUR }, { from: 'save' }],
      ['a save, back', encrypted5, regular(6), 'regular', { at: null }, { from: 'save' }],
      ['a refusal', regular5, regular(6), 'regular', { at: NOW - HOUR }, { from: 'refusal' }],
    ];
    for (const [name, before, answer, verdict, keeps, { from = 'key_info', asked } = {}] of rows) {
      const reading = readCapture(answer === MISSING ? {} : { capture: answer });
      const taken = takeAnswer(asked ?? before, before, { reading, from, access: 'full' }, NOW);
      const label = `${name}: ${JSON.stringify(answer) ?? 'missing'}`;
      expect(taken.verdict, label).toBe(verdict);
      if (keeps === 'same') expect(taken.keep, label).toBeNull();
      else {
        const { capture, mark, at } = taken.keep!;
        expect({ space: capture?.space, since: capture?.since, mark, at }, label).toMatchObject(
          keeps,
        );
        // What is written is read back as it was.
        expect(parseRemembered(rememberedText(taken.keep!))).toEqual(taken.keep);
      }
    }

    const plans: Array<[string, Remembered, ReturnType<typeof planFrom>]> = [
      ['nothing', nothing, 'ask'],
      ['a good Regular', regular5, 'plain'],
      ['just under 24 hours', memory(regular(5), { at: NOW - 24 * HOUR + 1 }), 'plain'],
      ['24 hours', memory(regular(5), { at: NOW - 24 * HOUR }), 'ask'],
      ['a clock set back', memory(regular(5), { at: NOW + 1 }), 'ask'],
      ['only a save gave it', memory(regular(5), { at: null }), 'ask'],
      ['ask', memory(regular(5, true)), 'ask'],
      ['the mark', memory(regular(5), { mark: true }), 'ask'],
      ['Encrypted, however old', memory(encrypted(5), { at: 0 }), 'sealed'],
      ['Encrypted and the mark', marked, 'ask'],
    ];
    for (const [name, value, plan] of plans) expect(planFrom(value, NOW), name).toBe(plan);
    for (const text of ['', '{', '[]', '{"v":2}', rememberedText(regular5).replace('regular', 'x')])
      expect(planFrom(parseRemembered(text), NOW), text).toBe('ask');
  });

  it('K2: the file is one key’s, private, written whole, and shared by two processes', async () => {
    const config = { apiUrl: API_URL, apiKey: KEY };
    // What a process could not write lives in its module, so another one has its own.
    vi.resetModules();
    const another = await import('./capture-memory.js');
    const one = new FileCaptureMemory(dir, config);
    const two = new another.FileCaptureMemory(dir, config);
    const other = new FileCaptureMemory(dir, { ...config, apiKey: `kj_live_${'D'.repeat(43)}` });
    const answer = (capture: unknown): Answer => ({
      reading: readCapture({ capture }),
      from: 'key_info',
      access: 'full',
    });
    const [askedOne, askedTwo] = [one.read(), two.read()];
    expect(one.take(askedOne, answer(encrypted(5)))).toBe('encrypted');
    // Asked before the switch, answered after the other process learned of it.
    expect(two.take(askedTwo, answer(regular(0)))).toBe('stale');
    expect([one.plan(), two.plan(), other.plan()]).toEqual(['sealed', 'sealed', 'ask']);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual([expect.stringMatching(/^capture-[0-9a-f]{32}\.json$/)]);
    expect(readFileSync(file(), 'utf8')).not.toContain(KEY.slice(8));
    two.forget();
    expect(one.plan()).toBe('ask');

    // One process cannot write for a while. The other's file counts, and what the first could
    // not write is a floor under it.
    const failing = (memory: FileCaptureMemory, capture: unknown) => {
      chmodSync(dir, 0o500);
      const verdict = memory.take(memory.read(), answer(capture));
      chmodSync(dir, 0o700);
      return verdict;
    };
    remember({ capture: understood(regular(0)) });
    expect([failing(one, encrypted(5)), one.plan()]).toEqual(['encrypted', 'sealed']);
    // The older Regular is not left there for a process that has not seen the answer.
    expect([two.plan(), readFileSync(file(), 'utf8')]).toEqual(['ask', '']);
    const over = (capture: unknown, mark = false) => {
      remember({ capture: understood(capture), mark });
      return [one.read().capture?.space, one.read().capture?.since, one.plan()];
    };
    expect(over(regular(5))).toEqual(['encrypted', 5, 'sealed']);
    expect(over(regular(6))).toEqual(['regular', 6, 'ask']);
    expect(over(encrypted(7))).toEqual(['encrypted', 7, 'sealed']);
    expect(over(encrypted(5), true)).toEqual(['encrypted', 5, 'ask']);
    // It is written with the next answer.
    expect(over(regular(4))).toEqual(['encrypted', 5, 'sealed']);
    expect(one.take(one.read(), answer(regular(0)))).toBe('fault');
    expect(remembered().capture).toMatchObject({ space: 'encrypted', since: 5 });

    // For ever: the switch back is followed over a file that still says Encrypted.
    expect([failing(one, regular(6)), one.plan()]).toEqual(['regular', 'ask']);
    expect([one.read().capture?.space, two.plan()]).toEqual(['regular', 'sealed']);

    // A question from before that switch, answered late and written by another process: the
    // floor has the higher `since`, so the person's Regular stands.
    remember({ capture: understood(encrypted(5)), at: 1 });
    expect([one.read().capture?.space, one.plan()]).toEqual(['regular', 'ask']);
    expect(one.take(one.read(), answer(regular(6)))).toBe('regular');
    expect(remembered().capture).toMatchObject({ space: 'regular', since: 6 });

    // The person's word in another process reaches one that could not write.
    expect([failing(one, encrypted(7)), one.plan()]).toEqual(['encrypted', 'sealed']);
    two.forget();
    expect([one.plan(), one.read().capture]).toEqual(['ask', null]);

    // A later version's file is never written over, emptied or deleted by a save. This one
    // keeps its answers to itself, and the person can still delete it.
    const newer = `${JSON.stringify({ v: 2, capture: regular(9), mark: false })}\n`;
    for (const capture of [regular(5), encrypted(6), { space: 'team' }]) {
      writeFileSync(file(), newer);
      one.take(one.read(), answer(capture));
      expect([readFileSync(file(), 'utf8'), one.keptByNewer()]).toEqual([newer, 'nothing']);
      expect(readdirSync(dir)).toHaveLength(1);
    }
    expect([one.read().capture?.space, one.read().mark, two.plan()]).toEqual([
      'encrypted',
      true,
      'ask',
    ]);
    expect((await cli(['where'])).words).toContain('finds no Encrypted space there');
    const forgotten = await cli(['where', '--forget']);
    expect(forgotten.words).toContain(`Forgotten for the key kj_live_CCCCCCCC… at ${API_URL}.`);
    expect([readdirSync(dir), one.read().capture]).toEqual([[], null]);

    // One member of such a file is read: `capture`, and only when it says Encrypted.
    const later = (capture: unknown) => {
      const text = `${JSON.stringify({ v: 2, capture, mark: 'later', more: [1] })}\n`;
      rmSync(file(), { force: true });
      one.read();
      writeFileSync(file(), text);
      wire.sent.length = 0;
      return text;
    };
    const save = async () => {
      const { code } = await cli([...add, '--batch-id', BATCH]);
      return [code, plainRequests(wire).length, wire.actions];
    };
    // A restored server: the space is gone, or only the choice is.
    let before = later(encrypted(5));
    wire.capture = regular(0);
    wire.answer.vault_capture = () => ({ status: 409, body: { code: 'space_reset' } });
    expect(await save()).toEqual([7, 0, ['vault_capture', 'key_info']]);
    delete wire.answer.vault_capture;
    wire.sent.length = 0;
    expect(await save()).toEqual([0, 0, ['vault_capture']]);
    const { words } = await cli(['where']);
    expect(words).toContain('saves:  Encrypted space (remembered)');
    expect(words).toContain('follows the Encrypted space named there');
    expect([readFileSync(file(), 'utf8'), two.plan()]).toEqual([before, 'sealed']);
    // The person switched back: taken, in this process alone.
    before = later(encrypted(5));
    wire.capture = regular(9);
    expect(one.take(one.read(), answer(regular(9)))).toBe('regular');
    expect(await save()).toEqual([0, 1, ['key_info', 'save_note']]);
    expect([readFileSync(file(), 'utf8'), two.plan()]).toEqual([before, 'sealed']);
    // Anything else there is nothing remembered: the question comes first.
    for (const capture of [encrypted(5, VAULT, [{ id: 'k2', format: 2 }]), regular(5), undefined]) {
      before = later(capture);
      expect(await save()).toEqual([0, 1, ['key_info', 'save_note']]);
      expect(readFileSync(file(), 'utf8')).toBe(before);
    }
    expect(readdirSync(dir)).toHaveLength(1);
    one.forget();

    remember({ capture: understood(encrypted(5)) });
    chmodSync(dir, 0o500);
    const kept = await cli(['where', '--forget']);
    chmodSync(dir, 0o700);
    expect(kept.words).toContain(`Nothing was forgotten: ${file()} could not be deleted (EACCES).`);
    expect([kept.code, one.plan()]).toEqual([1, 'sealed']);
  });

  it('K1: a plain save is not tried again once another process learned of the switch', async () => {
    remember({ capture: understood(regular(0)) });
    wire.answer.save_note = () => {
      remember({ capture: understood(encrypted(5)) });
      return 'unreachable';
    };
    const failed = await cli([...add, '--batch-id', BATCH]);
    // It may be stored, so it is neither sealed nor called safe to repeat.
    expect([failed.code, wire.actions]).toEqual([1, ['save_note']]);

    // Nor is it sealed when the second try is refused.
    wire.sent.length = 0;
    remember({ capture: understood(regular(0)) });
    Object.assign(wire, { capture: encrypted(5), refuses: true });
    let tries = 0;
    wire.answer.save_note = (body) => (tries++ === 0 ? 'unreachable' : wire.usual(body));
    const refused = await cli([...add, '--batch-id', BATCH]);
    expect([refused.code, wire.actions]).toEqual([1, ['save_note', 'save_note']]);

    // The file is looked at once more between the decision and the send.
    const asks: string[] = [];
    const switched: Remembered = {
      capture: understood(encrypted(5)),
      mark: false,
      access: 'full',
      at: null,
    };
    const saver = new CaptureSaver(
      { plan: () => 'plain', read: () => switched, take: () => 'encrypted', forget: () => {} },
      {
        send: async (action, { id }) => {
          asks.push(action);
          return { status: 200, body: { id, access: 'full' } };
        },
        rejectedKey: () => new Error('401'),
      },
    );
    const stored = await saver.save({
      plain: async () => {
        asks.push('plain');
        return { value: 'plain', answer: {} };
      },
      part: { op: 'create', noteId: NOTE, text: 'quokka body', snapshot: true },
      batchId: BATCH,
      batchIdGiven: true,
      surface: 'cli',
    });
    expect([stored, asks]).toEqual([{ sealed: true, id: NOTE }, ['vault_capture']]);
  });

  it('K2: what a sealed save could never tell the server is refused before it is sealed', async () => {
    const part = (more: object) => ({
      v: 1 as const,
      op: 'create' as const,
      note_id: NOTE,
      text: 'text',
      source: 'cli',
      at: '2026-12-23T07:00:00.000Z',
      ...more,
    });
    const half = String.fromCharCode(0xd83c);
    expect(sealRefusal(part({ title: '🌱', folder: '', tags: ['é'] }))).toBeNull();
    // Regular takes a note that is only a title, so this does. An append has no title to add.
    for (const [refusal, more] of [
      [null, { title: 'Buy milk', text: '' }],
      ['empty_text', { title: ' ', text: ' \n\t' }],
      ['empty_text', { text: '' }],
      ['empty_text', { op: 'append', title: 'The session', text: ' ' }],
    ] as const)
      expect(sealRefusal(part(more)), JSON.stringify(more)).toBe(refusal);
    for (const [found, bad] of [
      ['nul', 'a\0b'],
      ['malformed_unicode', `a${half}b`],
    ])
      for (const more of [{ text: bad }, { title: bad }, { folder: bad }, { tags: ['ok', bad] }])
        expect(sealRefusal(part(more)), Object.keys(more)[0]).toBe(found);

    // The size it names is the size the seal gives, to the character.
    const sized = (length: number) => part({ text: '"'.repeat(length) });
    let [fits, over] = [1, SEALED_PAYLOAD_MAX_CHARS];
    while (over - fits > 1) {
      const middle = Math.floor((fits + over) / 2);
      if (sealRefusal(sized(middle)) === null) fits = middle;
      else over = middle;
    }
    expect(sealRefusal(sized(over))).toBe('payload_too_large');
    const sealed = (length: number) =>
      sealCapture({
        capturePublicKey: PUBLIC_KEY,
        vaultId: VAULT,
        captureId: BATCH,
        part: sized(length),
      });
    expect((await sealed(fits)).length).toBeLessThanOrEqual(SEALED_PAYLOAD_MAX_CHARS);
    expect((await sealed(over)).length).toBeGreaterThan(SEALED_PAYLOAD_MAX_CHARS);

    remember({ capture: understood(encrypted(5)) });
    const refused = await cli(['add', ' ', '--body', ' ', '--batch-id', BATCH]);
    expect([refused.code, wire.actions]).toEqual([2, []]);
    const titled = await cli(['add', 'Buy milk', '--batch-id', BATCH]);
    expect([titled.code, wire.actions]).toEqual([0, ['vault_capture']]);
  });

  it('K2: each refusal of a sealed save has its exit code', async () => {
    const id = VAULT;
    const refusal = (status: number, code?: string, more = {}) => ({
      status,
      body: { error: 'words', ...(code ? { code } : {}), ...more },
    });
    const code = (reply: Parameters<typeof meaningOfSealed>[0], batchIdGiven = true) => {
      const meaning = meaningOfSealed(reply, id);
      return meaning.kind === 'stopped' ? exitCodeOf(meaning.outcome, batchIdGiven) : meaning.kind;
    };
    expect([
      code({ status: 200, body: { id, access: 'full' } }),
      code({ status: 200, body: null }),
      code({ status: 200, body: { id: OTHER_VAULT } }),
      code(null),
      code(refusal(302)),
      code(refusal(503)),
    ]).toEqual(['stored', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
    expect([
      code(refusal(409, 'space_reset')),
      code(refusal(409, 'capture_key_refused')),
      code(refusal(409, 'a_later_rule')),
    ]).toEqual(['ask-again', 'ask-again', 'ask-again']);
    expect([
      code(refusal(409, 'id_conflict')),
      code(refusal(409, 'owner_mismatch')),
      code(refusal(413, 'payload_too_large')),
      code(refusal(400, 'invalid_request')),
    ]).toEqual([2, 2, 2, 2]);
    expect(code(refusal(403, 'key_access'))).toBe(4);
    expect([code({ status: 401, body: null }), code(refusal(401, 'invalid_key'))]).toEqual([7, 7]);
    const kept = [
      refusal(429, 'capture_backlog'),
      { status: 403, body: null },
      { status: 409, body: null },
      refusal(400),
      refusal(404, 'not_found'),
      refusal(413),
      refusal(403, 'key_access', { reason: 'sealed_capture_required' }),
    ];
    expect(kept.map((reply) => code(reply))).toEqual(kept.map(() => 6));
    expect(kept.map((reply) => code(reply, false))).toEqual(kept.map(() => 1));

    const asked = (reply: Parameters<typeof meaningOfKeyInfo>[0]) => meaningOfKeyInfo(reply).kind;
    expect(asked({ status: 401, body: null })).toBe('bad-key');
    for (const reply of [
      null,
      { status: 307, body: null },
      { status: 404, body: { access: 'full' } },
      { status: 200, body: null },
      { status: 200, body: { capture: regular(0) } },
    ])
      expect(asked(reply)).toBe('no-answer');
    expect(asked({ status: 200, body: { access: 'full' } })).toBe('answer');

    // The server's words end as it ends them, and the sentence goes on.
    remember({ capture: understood(encrypted(5)) });
    wire.answer.vault_capture = () => ({
      status: 409,
      body: { code: 'id_conflict', error: 'This id is taken.' },
    });
    const final = await cli([...add, '--batch-id', BATCH]);
    expect(final.code).toBe(2);
    expect(final.words).toContain('refused this: This id is taken. It was not stored');
    delete wire.answer.vault_capture;
    wire.sent.length = 0;

    // No history copy is promised for a sealed append, so it is never the 5 of a plain one.
    remember({ capture: understood(encrypted(5)) });
    const appended = await cli([
      'append',
      NOTE,
      '--text',
      'x',
      '--no-snapshot',
      '--batch-id',
      BATCH,
    ]);
    expect([appended.code, wire.actions]).toEqual([0, ['vault_capture']]);
  });

  it('K2: a save that is not known to be stored is the same capture on the next try', async () => {
    remember({ capture: understood(encrypted(5)) });
    wire.capture = encrypted(5);
    wire.answer.vault_capture = () => ({ status: 502 });
    const ids = () =>
      wire.sent.map((text) => JSON.parse(text) as Body).map(({ id }) => id as string);

    const command = [...add, '--batch-id', BATCH];
    const failed = await cli(command);
    expect(failed.code).toBe(6);
    expect(failed.words).toContain('Run the same command again with the same --batch-id');
    // The page's own vector, so every version of the client derives this id.
    expect(ids()).toEqual(Array(2).fill('9334360e-30d5-809a-b8ee-5470a1cb05dd'));
    delete wire.answer.vault_capture;
    const stored = await cli(command);
    expect([stored.code, new Set(ids()).size]).toEqual([0, 1]);
    // The words name the note the first try may have stored.
    expect(stored.words).toContain(`Saved to the Encrypted space, id ${BATCH}.`);

    // Without a batch id the same end is today's 1, and the words give one.
    wire.sent.length = 0;
    wire.answer.vault_capture = () => ({ status: 502 });
    const unnamed = await cli(add);
    expect(unnamed.code).toBe(1);
    const given = /--batch-id ([0-9a-f-]{36})/.exec(unnamed.words)![1]!;
    await cli([...add, '--batch-id', given]);
    expect(new Set(ids()).size).toBe(1);

    // The MCP server keeps it for ten minutes, for the same tool and arguments.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      wire.sent.length = 0;
      const { jot } = tools();
      const args = { title: 'Zebra title', body: 'quokka body' };
      const first = await jot!.handler(args, {});
      expect(first.content[0]!.text).toContain('Call this again with the same arguments');
      vi.setSystemTime(Date.now() + 9 * 60 * 1000);
      await jot!.handler(args, {});
      expect(new Set(ids()).size).toBe(1);
      await jot!.handler({ ...args, body: 'another' }, {});
      expect(new Set(ids()).size).toBe(2);
      vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      await jot!.handler(args, {});
      expect(new Set(ids()).size).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('K1: a restored server stores no plain text of a machine that saw the choice', async () => {
    remember({ capture: understood(encrypted(5)) });
    const before = remembered();
    // The space is gone, and so is the choice: 409, then an honest "Regular".
    wire.answer.vault_capture = () => ({ status: 409, body: { code: 'space_reset' } });
    wire.capture = regular(0);
    const failed = await cli([...add, '--batch-id', BATCH]);
    expect(failed.code).toBe(7);
    expect(failed.words).toContain('kinjot where --forget');
    expect([plainRequests(wire), remembered()]).toEqual([[], before]);
    await cli(['where', '--forget']);
    expect((await cli([...add, '--batch-id', BATCH])).code).toBe(0);
    expect(plainRequests(wire)).toHaveLength(1);
  });
});
