// Configuration comes from environment variables (so the same values work in
// an MCP server entry's "env" block and a shell) or the stored key file
// written by `kinjot key` (see configFile.ts). The API key is the only
// secret; it is a user-scoped key from the web app's settings page — the
// Supabase service-role key must never appear anywhere in this package.

import { configDir, configFilePath, loadStoredConfig } from './configFile.js';
import { API_KEY_PATTERN, EXTENSION_API_URL } from './core/index.js';

const LEGACY_DEFAULT_API_URL = 'https://opzbxxrjiiktduivkdwm.supabase.co/functions/v1/mcp-api';

// Hosted Edge Functions run beside the us-east-1 database (CLAUDE.md). The
// region is selected by query parameter; custom endpoints keep their URL. The
// value is defined once, as core's `EXTENSION_API_URL` (vendored), which the
// browser extension uses too.
export const DEFAULT_API_URL = EXTENSION_API_URL;

/** Old saved/default endpoints still mean production, including in CLI setup. */
export function normalizeDefaultApiUrl(url: string): string {
  return url === LEGACY_DEFAULT_API_URL ? DEFAULT_API_URL : url;
}

export { API_KEY_PATTERN };

const MCP_API_PATH = '/functions/v1/mcp-api';

/**
 * A Supabase project ref, or an http(s) URL without credentials (a bare origin
 * gains the `mcp-api` path), as the URL a key is sent to. Anything else throws.
 */
function selfHostApiUrl(project: string): string {
  const value = project.trim();
  if (/^[a-z0-9]{20}$/.test(value)) {
    return `https://${value}.supabase.co${MCP_API_PATH}`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('enter a Supabase project ref or an http(s) project URL');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new Error('enter an http(s) project URL without embedded credentials');
  }
  if (url.pathname === '' || url.pathname === '/') url.pathname = MCP_API_PATH;
  return url.toString();
}

/**
 * Canonical form: what `kinjot init-selfhost`, and `kinjot init` and `kinjot key`
 * with `--api-url`, check and save; what `resolveConfig` compares a
 * `KINJOT_API_URL` and a saved URL in; and what an environment key is sent to.
 * A ref, a bare origin, an uppercase host or `:443` all name one endpoint. A
 * stored key is still sent to its URL exactly as saved (`resolveConfig`).
 */
export function canonicalApiUrl(value: string): string {
  return normalizeDefaultApiUrl(selfHostApiUrl(value));
}

/**
 * `canonicalApiUrl` for a value the user supplied as `source` (`KINJOT_API_URL`
 * or `--api-url`); a malformed value refuses, naming `source`, and never falls
 * back to `DEFAULT_API_URL`.
 */
export function canonicalApiUrlFrom(source: string, raw: string): string {
  try {
    return canonicalApiUrl(raw);
  } catch (error) {
    throw new Error(
      `${source} (${raw}) is not a Supabase project ref or an http(s) URL without ` +
        `credentials (${(error as Error).message}), so nothing was sent.`,
      { cause: error },
    );
  }
}

export interface Config {
  apiUrl: string;
  apiKey: string;
}

interface StoredAccountConfig {
  apiKey?: string;
  apiUrl?: string;
}

function defaultLoadStored(): StoredAccountConfig {
  return loadStoredConfig(configDir());
}

export function resolveConfig(
  env: Record<string, string | undefined> = process.env,
  loadStored: () => StoredAccountConfig | string | undefined = defaultLoadStored,
): Config {
  const explicitApiUrl = env.KINJOT_API_URL?.trim() || undefined;
  const envKey = env.KINJOT_API_KEY?.trim() ?? '';

  if (envKey !== '') {
    // No fallback to a stored key here: silently using a different key than
    // the one the user thinks they set could write to the wrong account.
    if (!API_KEY_PATTERN.test(envKey)) {
      throw new Error(
        'KINJOT_API_KEY does not look like a Kinjot key (expected kj_live_ + 43 characters). ' +
          'It overrides any stored key, so the stored key (if any) will not be used until this is fixed or unset.',
      );
    }
    return {
      apiUrl:
        explicitApiUrl === undefined
          ? DEFAULT_API_URL
          : canonicalApiUrlFrom('KINJOT_API_URL', explicitApiUrl),
      apiKey: envKey,
    };
  }

  const loaded = loadStored();
  const stored = typeof loaded === 'string' ? { apiKey: loaded } : loaded;
  if (stored?.apiKey === undefined) {
    const dir = loadStored === defaultLoadStored ? configDir() : configDir(env);
    throw new Error(
      `No API key found. Checked ${configFilePath(dir)}. Run \`kinjot key\` to set one up, or set KINJOT_API_KEY.`,
    );
  }
  if (!API_KEY_PATTERN.test(stored.apiKey)) {
    throw new Error(
      `The key stored in ${configFilePath(configDir(env))} does not look like a Kinjot key. Run \`kinjot key\` to set a new one.`,
    );
  }
  // A stored key belongs to the endpoint stored with it: a version-2 pair's
  // `apiUrl`, or `DEFAULT_API_URL` for a version-1 hosted key
  // (`saveStoredKey`). An environment URL must not redirect it (#1883): a
  // self-host `KINJOT_API_URL` left in an MCP client's env would otherwise send
  // a later hosted key to the self-host operator. A version-1 key beside a
  // custom URL (a BYO key saved before version 2 existed) looks the same as
  // that state, so it is refused too.
  // Both sides are compared in canonical form, but the key still goes to the
  // URL exactly as saved; a saved URL `canonicalApiUrl` refuses compares as itself.
  const storedApiUrl = normalizeDefaultApiUrl(stored.apiUrl ?? DEFAULT_API_URL);
  let comparableStoredUrl = storedApiUrl;
  try {
    comparableStoredUrl = canonicalApiUrl(storedApiUrl);
  } catch {
    // Compared verbatim: a canonical env value is always an http(s) URL without
    // credentials, so it never equals a saved value `canonicalApiUrl` refuses.
  }
  if (
    explicitApiUrl !== undefined &&
    canonicalApiUrlFrom('KINJOT_API_URL', explicitApiUrl) !== comparableStoredUrl
  ) {
    throw new Error(
      `KINJOT_API_URL (${explicitApiUrl}) differs from the endpoint saved with the key in ` +
        `${configFilePath(configDir(env))} (${storedApiUrl}). A saved key is only ever sent to ` +
        'the endpoint it was saved with, so nothing was sent. Either save the key and this ' +
        'endpoint together again (`kinjot init-selfhost`, or `kinjot key --api-url <url>`), ' +
        'or set KINJOT_API_KEY beside KINJOT_API_URL so both come from the environment ' +
        '(or unset KINJOT_API_URL to use the saved endpoint).',
    );
  }
  return { apiUrl: storedApiUrl, apiKey: stored.apiKey };
}
