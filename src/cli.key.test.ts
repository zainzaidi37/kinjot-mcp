import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_API_URL } from './config.js';
import { configFilePath } from './configFile.js';

const GOOD_KEY = `kj_live_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V'.slice(0, 43)}`;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function setupResponse(init: RequestInit): Response {
  const { action } = JSON.parse(String(init.body)) as { action: string };
  return jsonResponse(200, action === 'key_info' ? { access: 'read_create' } : { notes: [] });
}

function capture() {
  const lines: string[] = [];
  return { write: (s: string) => (lines.push(s), true), all: () => lines.join('') };
}

describe('runKey', () => {
  let dir: string;
  let prevConfigDir: string | undefined;
  let prevApiKey: string | undefined;
  let prevApiUrl: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kinjot-key-'));
    prevConfigDir = process.env.KINJOT_CONFIG_DIR;
    prevApiKey = process.env.KINJOT_API_KEY;
    prevApiUrl = process.env.KINJOT_API_URL;
    process.env.KINJOT_CONFIG_DIR = dir;
    delete process.env.KINJOT_API_KEY;
    delete process.env.KINJOT_API_URL;
  });

  afterEach(() => {
    if (prevConfigDir === undefined) delete process.env.KINJOT_CONFIG_DIR;
    else process.env.KINJOT_CONFIG_DIR = prevConfigDir;
    if (prevApiKey === undefined) delete process.env.KINJOT_API_KEY;
    else process.env.KINJOT_API_KEY = prevApiKey;
    if (prevApiUrl === undefined) delete process.env.KINJOT_API_URL;
    else process.env.KINJOT_API_URL = prevApiUrl;
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  it('happy path: validates the pasted key in one request, saves it, and prints success', async () => {
    process.env.KINJOT_API_KEY = `kj_live_${'B'.repeat(43)}`;
    const fetchMock = vi.fn(async (_url: string | URL | Request, init: RequestInit) =>
      setupResponse(init),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { runKey } = await import('./cli.js');
    const stdout = capture();
    const stderr = capture();

    await runKey({ readHidden: async () => GOOD_KEY, stdout, stderr, env: process.env });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe(DEFAULT_API_URL);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${GOOD_KEY}`);
    expect(existsSync(configFilePath(dir))).toBe(true);
    expect(JSON.parse(readFileSync(configFilePath(dir), 'utf8')).apiKey).toBe(GOOD_KEY);
    expect(JSON.parse(readFileSync(configFilePath(dir), 'utf8')).apiUrl).toBeUndefined();
    expect(stdout.all()).toMatch(/ok ✔/);
    expect(stdout.all()).toContain(
      'API key access: Read and create — can read and create notes; edits, appends and session autosave need a full-access key.',
    );
    expect(stdout.all()).toContain('mcpServers');
    // The key was saved under KINJOT_CONFIG_DIR, so the server must read it there.
    expect(stdout.all()).toContain(
      `claude mcp add --scope user kinjot -e KINJOT_CONFIG_DIR='${dir}' -- npx -y kinjot`,
    );
    expect(stdout.all()).toContain(
      `codex mcp add kinjot --env KINJOT_CONFIG_DIR='${dir}' -- npx -y kinjot`,
    );
    // The one-line commands come first; the JSON is the fallback for other clients.
    const output = stdout.all();
    expect(output.indexOf('claude mcp add')).toBeLessThan(output.indexOf('codex mcp add'));
    expect(output.indexOf('codex mcp add')).toBeLessThan(output.indexOf('mcpServers'));
  });

  it('refuses an API-rejected pasted key without replacing the saved account', async () => {
    const { saveStoredKey } = await import('./configFile.js');
    const previousKey = `kj_live_${'C'.repeat(43)}`;
    saveStoredKey(previousKey, dir);
    const before = readFileSync(configFilePath(dir), 'utf8');
    const fetchMock = vi.fn(async () => jsonResponse(401, { error: 'invalid API key' }));
    vi.stubGlobal('fetch', fetchMock);
    const { runKey } = await import('./cli.js');
    const stdout = capture();

    await expect(
      runKey({ readHidden: async () => GOOD_KEY, stdout, stderr: capture(), env: process.env }),
    ).rejects.toThrow('API key was rejected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(configFilePath(dir), 'utf8')).toBe(before);
    expect(stdout.all()).not.toContain('ok ✔');
  });

  it('K6: init-selfhost --api-url <ref> sends the key only to that project, never to the hosted endpoint', async () => {
    const ref = 'abcdefghijklmnopqrst';
    const projectUrl = `https://${ref}.supabase.co/functions/v1/mcp-api`;
    const fetchMock = vi.fn(async (_url: string | URL | Request, init: RequestInit) =>
      setupResponse(init),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { main, runInitSelfHost } = await import('./cli.js');
    const sent = () =>
      (fetchMock.mock.calls as unknown as [string, RequestInit][]).map(
        ([url, init]) =>
          [url, (JSON.parse(String(init.body)) as { action: string }).action] as const,
      );

    // A bare ref and the full `mcp-api` URL resolve to one endpoint.
    for (const apiUrl of [ref, projectUrl]) {
      fetchMock.mockClear();
      await runInitSelfHost({
        flags: new Map([
          ['api-url', apiUrl],
          ['key', GOOD_KEY],
        ]),
        env: process.env,
        stdout: capture(),
        stderr: capture(),
      });
      expect(sent()).toEqual([
        [projectUrl, 'list_recent_notes'],
        [projectUrl, 'key_info'],
      ]);
      expect(JSON.parse(readFileSync(configFilePath(dir), 'utf8')).apiUrl).toBe(projectUrl);
    }

    // The ref (or a bare origin) left in KINJOT_API_URL names the saved endpoint,
    // so a later command in that environment sends the saved key there and only there.
    for (const envUrl of [ref, `https://${ref.toUpperCase()}.supabase.co:443`]) {
      fetchMock.mockClear();
      process.env.KINJOT_API_URL = envUrl;
      await runInitSelfHost({
        flags: new Map([['key', GOOD_KEY]]),
        env: process.env,
        stdout: capture(),
        stderr: capture(),
      });
      const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const exitCode = process.exitCode;
      try {
        await main(['recent']);
        expect(errors).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(exitCode);
      } finally {
        process.exitCode = exitCode;
        logs.mockRestore();
        errors.mockRestore();
      }
      expect(sent()).toEqual([
        [projectUrl, 'list_recent_notes'],
        [projectUrl, 'key_info'],
        [projectUrl, 'list_recent_notes'],
      ]);
    }
    delete process.env.KINJOT_API_URL;

    // A malformed value is refused before any request, never sent to DEFAULT_API_URL.
    fetchMock.mockClear();
    for (const apiUrl of ['not a ref', 'ftp://x.example/functions/v1/mcp-api']) {
      await expect(
        runInitSelfHost({
          flags: new Map([
            ['api-url', apiUrl],
            ['key', GOOD_KEY],
          ]),
          env: process.env,
          stdout: capture(),
          stderr: capture(),
        }),
      ).rejects.toThrow(/^--api-url \(.*\) is not a Supabase project ref .*so nothing was sent\.$/);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // `kinjot init --api-url <origin>` checks the key against the URL its printed
    // env-only config resolves to, so the check covers what the server will send.
    const printed: string[] = [];
    const logs = vi
      .spyOn(console, 'log')
      .mockImplementation((line) => void printed.push(String(line)));
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await main(['init', '--api-url', 'https://proxy.example', '--key', GOOD_KEY]);
    } finally {
      logs.mockRestore();
      out.mockRestore();
    }
    const printedEnv = (
      JSON.parse(printed.find((line) => line.includes('mcpServers'))!) as {
        mcpServers: { kinjot: { env: Record<string, string> } };
      }
    ).mcpServers.kinjot.env;
    const { resolveConfig } = await import('./config.js');
    const serverUrl = resolveConfig(printedEnv, () => undefined).apiUrl;
    expect(serverUrl).toBe('https://proxy.example/functions/v1/mcp-api');
    expect(sent().map(([url]) => url)).toEqual([serverUrl, serverUrl]);

    // An environment key beside a malformed KINJOT_API_URL is refused, never sent
    // anywhere, least of all to DEFAULT_API_URL.
    fetchMock.mockClear();
    process.env.KINJOT_API_KEY = GOOD_KEY;
    process.env.KINJOT_API_URL = 'not a ref';
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitCode = process.exitCode;
    try {
      await main(['recent']);
      expect(process.exitCode).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('so nothing was sent'));
    } finally {
      process.exitCode = exitCode;
      errors.mockRestore();
      delete process.env.KINJOT_API_KEY;
      delete process.env.KINJOT_API_URL;
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
