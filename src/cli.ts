import {
  ApiError,
  KEY_INFO_DEADLINE_MS,
  NotesApi,
  NotInRegularError,
  OPEN_TASK_DUE_FILTERS,
  formatOpenTasks,
  inboxContextMetadata,
  localDate,
  type ApiErrorKind,
  type RecallMatch,
  type SearchHit,
  type SearchResult,
} from './api.js';
import { accountApi, LocalUnavailableError, resolveBackend, type JotBackend } from './backend.js';
import {
  API_KEY_PATTERN,
  DEFAULT_API_URL,
  canonicalApiUrl,
  canonicalApiUrlFrom,
  normalizeDefaultApiUrl,
  resolveConfig,
} from './config.js';
import {
  configDir,
  loadStoredConfig,
  saveStoredAccount,
  saveStoredKey,
  saveStoredMode,
  type KinjotMode,
} from './configFile.js';
import { openLocalLibrary } from './local/library.js';
import { pointerExists, pointerPath } from './local/pointer.js';
import { resolveMode } from './mode.js';
import { readHiddenLine, withoutPasteMarkers, type ReadHiddenLineOptions } from './prompt.js';
import {
  noteHandle,
  NotifyNoteError,
  parseNotifyNote,
  resolveNotifyNote,
  savedNoteIdentity,
} from './handle.js';
import { isUuidShapeAnyCase } from './uuid.js';
import { appendTextUsageError } from './append-text.js';
import { gitContext } from './git-context.js';
import { cachedMuteState, refreshMute } from './inbox-cache.js';
import { FileCaptureMemory } from './capture-memory.js';
import { apiKeyPrefix } from './core/index.js';
import {
  CAPTURE_FAULT,
  CAPTURE_UPDATE,
  ENCRYPTED_NOT_INCLUDED,
  SaveStopped,
  sealedReceipt,
} from './capture-save.js';
import { keyFingerprint, type Remembered, type Verdict } from './core/vault/capture-wire.js';
import { VERSION } from './version.js';

export { VERSION };

export const HELP = `Kinjot — jot and find notes from the terminal

For terminal use anywhere: npm i -g kinjot, then kinjot key
(on a self-hosted Kinjot: kinjot init-selfhost instead of kinjot key)
Installed, every command also answers to the short name kj (kj search <query>).

Usage:
  kinjot add <title> [--body <text>] [--tags a,b] [--folder <name>] [--id <uuid>]
             [--batch-id <uuid>] (body is read from stdin when piped)
  kinjot search <query>
  kinjot recall <query>          semantic search by meaning (Pro on kinjot.com;
                                 self-hosted: the operator's AI provider keys)
  kinjot get <label|id-prefix|uuid> [--json]
  kinjot append <label|id-prefix|uuid> [--text <text>] [--no-snapshot]
                [--batch-id <uuid>] [--title <text>] [--tags a,b] [--folder <name>]
                                 (text is read from stdin when piped)
  kinjot upload-image <path> [--alt <text>] [--json]
  kinjot recent [n]
  kinjot tasks [--folder <name>] [--tag <name>] [--due overdue|today|week]
               [--limit <n>] [--json]
                                 unchecked tasks from your notes, grouped by note
  kinjot notify <title> --kind question|blocker|handoff|done|waiting
                [--detail <text>] [--pr <url>] [--note <label>] [--cwd <dir>]
                [--session <id>] [--agent <name>] [--id <uuid>]
                [--input-json] [--json] [--no-cache]
                (detail is read from stdin when piped; --input-json reads title and detail from stdin)
  kinjot inbox [--all] [--kind handoff|question|blocker|done|any] [--cwd <dir>] [--json]
  kinjot inbox resolve <id> [--note <text>]
  kinjot                         run the MCP server on stdio (for MCP configs)
  kinjot init --key kj_live_... [--api-url <url>]
                                 validate a key and print the MCP config block
  kinjot init-selfhost [--api-url <ref|url>] [--key kj_live_...]
                                 connect to your own Supabase project
  kinjot key [--api-url <url>]
                                 store your API key for this machine (input hidden)
  kinjot use local|account       choose where jots are written on this machine
  kinjot where                   show which library jots go to, and why; for an
                                 account, whether agents save to Regular or to
                                 the Encrypted space, and the fingerprint of the
                                 key it seals to (it always asks Kinjot now)
  kinjot where --forget          drop what this machine remembers about that and
                                 follow whatever Kinjot says next
  kinjot help                    print this help (also --help, -h)
  kinjot --version               print the installed version (also -v, version)

Search, recall, recent and tasks leave out notes tagged autosave; get reads one by label.

When your account saves to its Encrypted space, add and an append to a full id
are sealed on this machine before they are sent. Nothing here can read, search
or edit such a note; append with its full id to add to it. An append to a label
or an id prefix goes to that Regular note. --batch-id names one save on every
try, so running the same command again stores it at most once. append's --title,
--tags and --folder count only when the append is sealed; an append to a Regular
note leaves its title, tags and folder alone.

Environment:
  KINJOT_API_KEY   API key from the web app (Settings → Agent connections);
                   overrides any key stored by \`kinjot key\`
  KINJOT_API_URL   the API endpoint paired with KINJOT_API_KEY (defaults to
                   production); init-selfhost reads it as your project's
                   endpoint; key and init refuse it unless --api-url is passed
  KINJOT_MODE      local|account for a single command; overrides \`kinjot use\`

A key stored by \`kinjot key\` lives in ~/.kinjot/config.json (or
KINJOT_CONFIG_DIR if set) and is used automatically when KINJOT_API_KEY is
unset. A saved key is only ever sent to the endpoint it was saved with: a
KINJOT_API_URL that names a different endpoint is refused, not used.

Local mode writes to the Kinjot desktop app's local library instead of your
account. It needs the desktop app (which creates that library), and only
\`kinjot add\` and the MCP jot tool work there — search, recall, get, recent, tasks
and Inbox live in the app.

Exit codes: 0 done; 1 ambiguous request failure (network, timeout, 5xx, 401, 429,
a repeated --id: note_id_conflict);
2 usage or definite Inbox refusal; 3 note or Inbox item not found;
4 unavailable for this library (including recall on a deployment with no AI provider keys:
ai_configuration_missing), old backend, or key access; 5 append done but a history copy was
kept despite --no-snapshot; 6 (add and append with --batch-id) not stored, or not known to
be: run the same command again later, nobody has to act; 7 nothing was sent, and nothing will
be until a person acts: update Kinjot here, choose again where agents save, or replace the key.
`;

class UsageError extends Error {}

const VALUELESS_FLAGS = new Set([
  '--no-snapshot',
  '--json',
  '--all',
  '--no-cache',
  '--input-json',
  '--forget',
]);
// `note_id_conflict` (a repeated `kinjot add --id`) stays out, so it exits 1:
// `integrations/shared/capture-support.mjs#addNote` and its session capture
// read exit 1, never 2, as a save that may have landed and read the note back.
const DEFINITE_INBOX_REFUSALS: ReadonlySet<ApiErrorKind> = new Set([
  'invalid_id',
  'invalid_kind',
  'invalid_source',
  'invalid_context',
  'invalid_title',
  'invalid_session',
  'invalid_request',
  'inbox_access_off',
  'id_conflict',
  'inbox_ambiguous_id',
]);

function parseFlags(argv: string[]): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      if (VALUELESS_FLAGS.has(arg)) {
        flags.set(arg.slice(2), 'true');
        continue;
      }
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`flag ${arg} needs a value`);
      }
      flags.set(arg.slice(2), value);
      i++;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

/**
 * Quote an environment value for the copy-pasteable POSIX shell commands
 * below. Keep identical to `apps/web/src/lib/mcp-setup-command.ts`'s
 * `commandArgument`.
 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function selectedApiUrl(flags: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv): string {
  const apiUrlFlag = flags.get('api-url');
  const apiUrl =
    apiUrlFlag === undefined ? env.KINJOT_API_URL?.trim() || DEFAULT_API_URL : apiUrlFlag.trim();
  if (apiUrl === '') throw new Error('--api-url needs a non-empty URL');
  return normalizeDefaultApiUrl(apiUrl);
}

/**
 * The endpoint `kinjot key` and `kinjot init` send a pasted key to: `--api-url`
 * in `canonicalApiUrl` form (the URL the printed or saved config later resolves
 * to), or `DEFAULT_API_URL`. A `KINJOT_API_URL` left in the shell by a self-host
 * setup must not choose it, or a hosted key would be sent to that operator and
 * saved as a pair with its endpoint, which `resolveConfig` then accepts (#1883).
 * So a non-default one without `--api-url` is refused before any request.
 */
function pastedKeyApiUrl(
  command: 'key' | 'init',
  flags: ReadonlyMap<string, string>,
  env: NodeJS.ProcessEnv,
): string {
  if (flags.has('api-url')) return canonicalApiUrlFrom('--api-url', selectedApiUrl(flags, env));
  const envApiUrl = env.KINJOT_API_URL?.trim() || undefined;
  if (envApiUrl !== undefined && normalizeDefaultApiUrl(envApiUrl) !== DEFAULT_API_URL) {
    throw new Error(
      `KINJOT_API_URL (${envApiUrl}) is set in your environment, but \`kinjot ${command}\` ` +
        'only sends a key to an endpoint named with --api-url, so nothing was sent' +
        (command === 'key' ? ' or saved' : '') +
        '. Either pass `--api-url <url>` (or run `kinjot init-selfhost`) to save a key for ' +
        'that endpoint, or unset KINJOT_API_URL to save a hosted key.',
    );
  }
  return DEFAULT_API_URL;
}

function rejectUnknownFlags(flags: ReadonlyMap<string, string>, allowed: readonly string[]): void {
  for (const flag of flags.keys()) {
    if (!allowed.includes(flag)) throw new UsageError(`unknown flag --${flag}`);
  }
}

/** Escape characters that terminals can interpret, without changing JSON.parse's result. */
export function terminalSafeJson(value: unknown): string {
  return JSON.stringify(value).replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** `--batch-id`, or undefined without one. */
function batchIdFlag(flags: ReadonlyMap<string, string>): string | undefined {
  const batchId = flags.get('batch-id');
  if (batchId !== undefined && !isUuidShapeAnyCase(batchId)) {
    throw new UsageError('--batch-id must be a UUID in 8-4-4-4-12 hexadecimal form');
  }
  return batchId;
}

function tagsFlag(flags: ReadonlyMap<string, string>): string[] | undefined {
  return flags
    .get('tags')
    ?.split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/**
 * A read command's backend. It cannot see encrypted notes, so it says so where
 * captures go there: on stderr, which no `--json` reader parses, and before
 * the answer, so a "note not found" follows it.
 */
function readingBackend(): JotBackend {
  const { backend } = resolveBackend(process.env);
  if (backend.savesToEncrypted()) console.error(ENCRYPTED_NOT_INCLUDED);
  return backend;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Sanitize one-line fields (titles, tags, ids, handles and errors). Strip
 * controls except tab so untrusted text can't inject output lines or terminal
 * commands (cursor games, fake output, OSC sequences).
 */
export function terminalSafe(text: string): string {
  // C0 controls except \t, plus DEL and C1 controls (covers ESC/CSI/OSC).
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, '');
}

/** Sanitize multi-line bodies/details: keep LF and tab, fold CRLF, strip other controls. */
export function terminalSafeBody(text: string): string {
  return text.replace(/\r\n/g, '\n').split('\n').map(terminalSafe).join('\n');
}

function printHit(hit: SearchHit): void {
  const tags = hit.tags.map(terminalSafe).join(', ') || 'none';
  console.log(
    `${noteHandle(hit)}  ${hit.updated_at.slice(0, 10)}  ${terminalSafe(hit.title) || '(untitled)'}  [${tags}]  (${hit.id})`,
  );
}

function printSearch({ notes, total }: SearchResult, query: string): void {
  if (total === 0) {
    console.log(`No jots matched "${query}".`);
    return;
  }
  notes.forEach(printHit);
  if (total > notes.length) {
    console.log(`Showing ${notes.length} of ${total} matches — refine the query for others.`);
  }
  console.log(`Read one with: kinjot get <label|id-prefix|uuid>`);
}

// Recall candidates lead with the same handle as other listings and keep the
// full UUID. Titles, gists and saved passages go through terminalSafe.
export function formatRecallHit(match: RecallMatch): string {
  const gist = match.gist ? ` — ${terminalSafe(match.gist)}` : '';
  const passage = match.passage ? `\n  ${terminalSafe(match.passage)}` : '';
  return `${noteHandle(match)}  [${match.similarity.toFixed(2)}]  ${terminalSafe(match.title) || '(untitled)'}  (${match.id})${gist}${passage}`;
}

function printRecall(matches: RecallMatch[], query: string): void {
  if (matches.length === 0) {
    console.log(`No jots matched "${query}" by meaning.`);
    return;
  }
  matches.forEach((match) => console.log(formatRecallHit(match)));
  console.log(`Read one with: kinjot get <label|id-prefix|uuid>`);
}

const ACCESS_LABELS = {
  read: 'Read only',
  read_create: 'Read and create',
  full: 'Full access',
} as const;

const ACCESS_LINES = {
  read: 'API key access: Read only — can read notes; cannot create or edit.',
  read_create:
    'API key access: Read and create — can read and create notes; edits, appends and session autosave need a full-access key.',
  full: 'API key access: Full access — can read, create, edit and append notes.',
} as const;

async function printKeyAccess(api: NotesApi, write: (line: string) => void): Promise<void> {
  try {
    write(`${ACCESS_LINES[await api.keyInfo(KEY_INFO_DEADLINE_MS)]}\n`);
  } catch {
    // The key was already validated; the level hint must not interrupt setup.
  }
}

const MCP_RESTART_PROMPT =
  'Restart your MCP client, then ask your agent "Show me my three most recent Kinjot notes."';

async function runInit(flags: Map<string, string>, env: NodeJS.ProcessEnv): Promise<void> {
  rejectUnknownFlags(flags, ['key', 'api-url']);
  const apiUrl = pastedKeyApiUrl('init', flags, env);
  // A `KINJOT_API_KEY` left in the shell is usually a hosted key, so a
  // non-default `--api-url` takes the key only from `--key`, or the hosted key
  // would be sent to that operator and printed into its setup lines (#1904).
  const envKey = apiUrl === DEFAULT_API_URL ? env.KINJOT_API_KEY : undefined;
  if (!flags.has('key') && envKey === undefined && env.KINJOT_API_KEY?.trim()) {
    throw new Error(
      `KINJOT_API_KEY is set in your environment, but \`kinjot init\` only sends a key to ` +
        `an endpoint named with --api-url (${apiUrl}) when it is passed with --key, so nothing ` +
        'was sent. Either pass `--key <key>` for that endpoint, or drop --api-url to check the ' +
        'hosted key.',
    );
  }
  const key = flags.get('key') ?? envKey ?? '';
  if (!API_KEY_PATTERN.test(key)) {
    throw new Error(
      key === ''
        ? 'pass your API key: npx kinjot init --key kj_live_... (create one in Settings → Agent connections)'
        : 'that key does not look like a Kinjot key (expected kj_live_ + 43 characters)',
    );
  }
  const api = accountApi({ apiUrl, apiKey: key }, env);

  process.stdout.write('Checking the key against the API… ');
  await api.listRecentNotes(1);
  console.log('ok ✔\n');
  await printKeyAccess(api, (line) => console.log(line.trimEnd()));

  const envBlock: Record<string, string> = { KINJOT_API_KEY: key };
  if (apiUrl !== DEFAULT_API_URL) envBlock.KINJOT_API_URL = apiUrl;
  const mcpConfig = {
    mcpServers: {
      kinjot: { command: 'npx', args: ['-y', 'kinjot'], env: envBlock },
    },
  };

  const claudeApiUrl = apiUrl === DEFAULT_API_URL ? '' : ` -e KINJOT_API_URL=${shellQuote(apiUrl)}`;
  const codexApiUrl =
    apiUrl === DEFAULT_API_URL ? '' : ` --env KINJOT_API_URL=${shellQuote(apiUrl)}`;
  console.log('With the Claude Code CLI:\n');
  console.log(
    `claude mcp add --scope user kinjot -e KINJOT_API_KEY=${key}${claudeApiUrl} -- npx -y kinjot`,
  );
  console.log('\nWith the Codex CLI:\n');
  console.log(`codex mcp add kinjot --env KINJOT_API_KEY=${key}${codexApiUrl} -- npx -y kinjot`);
  console.log(
    '\nFor other MCP clients, add this JSON to your private user config. It contains your API key. Never share or commit it.\n',
  );
  console.log(JSON.stringify(mcpConfig, null, 2));
  console.log(
    apiUrl === DEFAULT_API_URL
      ? '\nTip: `kinjot key` stores the key once for all terminals and MCP configs — no env block needed.'
      : '\nTip: `kinjot key --api-url <url>` stores the validated key and custom endpoint together.',
  );
  console.log(`\n${MCP_RESTART_PROMPT}`);
}

export interface RunSelfHostDeps extends RunKeyDeps {
  readProject?: () => Promise<string>;
}

async function readPipedLines(input: ReadHiddenLineOptions['input']): Promise<string[]> {
  return new Promise((resolve, reject) => {
    let body = '';
    input.on('data', (chunk: Buffer | string) => {
      body += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    input.on('end', () => resolve(body.split(/\r?\n/)));
    input.on('error', reject);
  });
}

interface TtySetupAnswers {
  project?: string;
  key?: string;
}

function readTtySetup(
  input: ReadHiddenLineOptions['input'],
  output: ReadHiddenLineOptions['output'],
  needProject: boolean,
  needKey: boolean,
): Promise<TtySetupAnswers> {
  return new Promise((resolve, reject) => {
    const answers: TtySetupAnswers = {};
    let phase: 'project' | 'key' = needProject ? 'project' : 'key';
    let buffer = '';
    let settled = false;
    let previousWasCarriageReturn = false;

    const cleanup = () => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      input.setRawMode?.(false);
      input.pause?.();
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      output.write('\n');
      resolve(answers);
    };
    const completeLine = () => {
      if (phase === 'project') {
        answers.project = withoutPasteMarkers(buffer);
        buffer = '';
        output.write('\n');
        if (needKey) {
          phase = 'key';
          output.write('Paste your Kinjot API key (input hidden): ');
        } else {
          finish();
        }
      } else {
        answers.key = withoutPasteMarkers(buffer).replace(/[^A-Za-z0-9_]/g, '');
        finish();
      }
    };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const ch of text) {
        if (settled) return;
        if (ch === '\n' && previousWasCarriageReturn) {
          previousWasCarriageReturn = false;
          continue;
        }
        previousWasCarriageReturn = ch === '\r';
        if (ch === '\x03') {
          settled = true;
          cleanup();
          output.write('\n');
          reject(new Error('input cancelled'));
          return;
        }
        if (ch === '\r' || ch === '\n' || ch === '\x04') {
          completeLine();
          continue;
        }
        if (ch === '\x7f' || ch === '\x08') {
          buffer = withoutPasteMarkers(buffer);
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            if (phase === 'project') output.write('\b \b');
          }
          continue;
        }
        buffer += ch;
        if (phase === 'project') output.write(ch);
      }
    };
    const onEnd = () => {
      if (buffer !== '') completeLine();
      if (!settled) finish();
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      output.write('\n');
      reject(error);
    };

    output.write(
      needProject ? 'Supabase project ref or URL: ' : 'Paste your Kinjot API key (input hidden): ',
    );
    input.setRawMode?.(true);
    input.resume?.();
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
  });
}

export async function runInitSelfHost(deps: RunSelfHostDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  const flags = deps.flags ?? new Map();
  const stdout = deps.stdout ?? process.stdout;
  rejectUnknownFlags(flags, ['key', 'api-url']);

  const input = deps.input ?? (process.stdin as unknown as ReadHiddenLineOptions['input']);
  const isTTY = deps.isTTY ?? Boolean((input as unknown as { isTTY?: boolean }).isTTY);
  const needsProjectInput =
    !flags.has('api-url') && !env.KINJOT_API_URL?.trim() && !deps.readProject;
  // A `KINJOT_API_KEY` left in the shell is usually a hosted key, and sending it
  // to the endpoint this command sets up leaks it to that operator (#1904), so
  // the key comes only from `--key`, the hidden prompt or piped stdin.
  const suppliedKey = flags.get('key');
  if (!suppliedKey && env.KINJOT_API_KEY?.trim()) {
    (deps.stderr ?? process.stderr).write(
      'KINJOT_API_KEY is set in your environment, but `kinjot init-selfhost` never sends it to a self-host project. Pass `--key <key>` or paste the key at the prompt.\n',
    );
  }
  const needsKeyInput = !suppliedKey && !deps.readHidden;
  let piped: string[] | undefined;
  if (
    !isTTY &&
    ((!flags.has('api-url') && !env.KINJOT_API_URL?.trim() && !deps.readProject) ||
      (!flags.has('key') && !deps.readHidden))
  ) {
    piped = await readPipedLines(input);
  }
  const ttyAnswers =
    isTTY && (needsProjectInput || needsKeyInput)
      ? await readTtySetup(input, deps.output ?? stdout, needsProjectInput, needsKeyInput)
      : undefined;

  let apiUrl: string;
  if (flags.has('api-url') || env.KINJOT_API_URL?.trim()) {
    // The same ref-or-URL check as the prompted answer, so a bare project ref
    // or a malformed value never reaches `fetch` verbatim.
    apiUrl = canonicalApiUrlFrom(
      flags.has('api-url') ? '--api-url' : 'KINJOT_API_URL',
      selectedApiUrl(flags, env),
    );
  } else {
    const project = deps.readProject
      ? await deps.readProject()
      : isTTY
        ? (ttyAnswers?.project ?? '')
        : (piped?.shift() ?? '');
    if (project.trim() === '') throw new Error('a Supabase project ref or URL is required');
    apiUrl = canonicalApiUrl(project);
  }

  const key =
    suppliedKey ||
    (deps.readHidden
      ? await deps.readHidden()
      : isTTY
        ? (ttyAnswers?.key ?? '')
        : (stdout.write('Paste your Kinjot API key (input hidden): \n'), piped?.shift() ?? ''));
  if (!API_KEY_PATTERN.test(key)) {
    throw new Error(
      'that does not look like a Kinjot key (expected kj_live_ + 43 characters) — nothing was saved.',
    );
  }

  const api = accountApi({ apiUrl, apiKey: key }, env);
  stdout.write('Checking the key against the API… ');
  await api.listRecentNotes(1);
  stdout.write('ok ✔\n');
  await printKeyAccess(api, (line) => stdout.write(line));
  saveStoredAccount(key, apiUrl, configDir(env));
  stdout.write('Saved — Kinjot will use this self-hosted project automatically.\n\n');
  if (env.KINJOT_API_KEY?.trim() || env.KINJOT_API_URL?.trim()) {
    (deps.stderr ?? process.stderr).write(
      'warning: KINJOT_API_KEY or KINJOT_API_URL is set in your environment; KINJOT_API_KEY overrides the saved self-host key and endpoint, and a KINJOT_API_URL that differs from the saved endpoint is refused.\n',
    );
  }
  stdout.write(
    'The key is saved on this machine and the MCP server reads it here; for a client on another machine, run npx kinjot init-selfhost there.\n\n',
  );
  printStoredMcpSetup(stdout, { configDir: env.KINJOT_CONFIG_DIR?.trim() || undefined });
}

/**
 * `kinjot use local|account` — §5.4's persisted rung.
 *
 * Writes `mode` into the existing config. Mode-only and hosted configs remain
 * v1; an existing fail-closed endpoint/key pair remains v2.
 */
function runUse(positional: string[], env: NodeJS.ProcessEnv): void {
  const wanted = positional[0];
  if (wanted !== 'local' && wanted !== 'account') {
    throw new UsageError('usage: kinjot use local|account');
  }
  const mode: KinjotMode = wanted;
  const dir = configDir(env);
  saveStoredMode(mode, dir);
  console.log(
    mode === 'local'
      ? "Saved — jots from this machine now go to the desktop app's local library. Run `kinjot where` to see which file."
      : 'Saved — jots from this machine now go to your Kinjot account.',
  );
  if (mode === 'local' && !pointerExists(dir)) {
    // The choice is recorded either way — the pointer appears on the next
    // desktop launch — but saying "Saved" alone would read as "working".
    console.log(
      'Note: no local library exists here yet — run the Kinjot desktop app once to create it.',
    );
  }
}

function whereText(value: string): string {
  return terminalSafe(value)
    .replace(/[\t\p{Bidi_Control}\u2028\u2029]/gu, '')
    .replace(/kj_live_[\w-]{43}/g, '[redacted]')
    .replace(/(https?:\/\/)[^/?#]+@/gi, '$1[redacted]@');
}

const KEPT_BY_NEWER = {
  encrypted:
    'A newer Kinjot on this machine keeps what is remembered, and this version cannot change it. It follows the Encrypted space named there until the newer one writes again. Update this one with `npm i -g kinjot`.',
  nothing:
    'A newer Kinjot on this machine keeps what is remembered, and this version finds no Encrypted space there that it can read. It asks before every save. Update this one with `npm i -g kinjot`.',
};

/**
 * Where this machine's saves go. Without a verdict there was no answer, and
 * what is printed is what the machine remembers.
 */
async function printDestination(
  remembered: Remembered,
  verdict: Verdict | undefined,
  keptByNewer: keyof typeof KEPT_BY_NEWER | null,
): Promise<void> {
  const { capture } = remembered;
  const current = verdict === 'regular' || verdict === 'encrypted';
  const from = current ? '' : ' (remembered)';
  if (verdict === 'regular-once') {
    console.log('saves:  Regular');
  } else if (capture === null) {
    console.log('saves:  unknown; nothing is remembered on this machine');
  } else if (capture.space === 'regular') {
    console.log(`saves:  Regular${from}`);
  } else {
    console.log(`saves:  Encrypted space${from}`);
    console.log(`seals:  ${await keyFingerprint(capture.key)} (compare it with Settings)`);
  }
  if (keptByNewer) console.log(`note:   ${KEPT_BY_NEWER[keptByNewer]}`);
  if (verdict === undefined) console.log('note:   Kinjot did not answer where this account saves.');
  if (verdict === 'wait') console.log('note:   Kinjot is not taking saves from agents right now.');
  if (verdict === 'update') console.log(`note:   ${CAPTURE_UPDATE}`);
  if (verdict === 'fault') console.log(`note:   ${CAPTURE_FAULT}`);
}

/** `kinjot where --forget`: this machine follows whatever the server says next. */
function runWhereForget(env: NodeJS.ProcessEnv): void {
  const config = resolveConfig(env, () => loadStoredConfig(configDir(env)));
  new FileCaptureMemory(configDir(env), config).forget();
  console.log(
    whereText(
      `Forgotten for the key ${apiKeyPrefix(config.apiKey)}… at ${config.apiUrl}. ` +
        'This machine follows whatever Kinjot says next about where its account saves. ' +
        'If an agent with this key still refuses to save, run this once more. If that does not help, restart the agent.',
    ),
  );
}

/**
 * `kinjot where` — required by §5.4, because mode selection that cannot be
 * inspected gets mis-diagnosed as data loss.
 *
 * It prints the resolved target *and* the rung that decided, and it reports
 * problems instead of raising them: this is the command someone runs when
 * something is already wrong, so an ambiguous machine and a dangling library
 * both have to print their explanation rather than a stack of one line.
 */
export async function runWhere(env: NodeJS.ProcessEnv): Promise<void> {
  let resolution;
  try {
    resolution = resolveMode(env);
  } catch (error) {
    console.log(`mode:   unresolved`);
    console.log(`why:    ${whereText(error instanceof Error ? error.message : String(error))}`);
    process.exitCode = 1;
    return;
  }

  console.log(`mode:   ${resolution.mode}`);
  console.log(`why:    ${whereText(resolution.why)}`);
  console.log(`config: ${whereText(configDir(env))}`);

  if (resolution.mode === 'account') {
    let config;
    try {
      config = resolveConfig(env, () => loadStoredConfig(configDir(env)));
    } catch (error) {
      console.log(`target: unavailable`);
      console.log(`error:  ${whereText(error instanceof Error ? error.message : String(error))}`);
      process.exitCode = 1;
      return;
    }

    console.log(`target: ${whereText(config.apiUrl)}`);
    const memory = new FileCaptureMemory(configDir(env), config);
    let verdict: Verdict | undefined;
    try {
      const answer = await new NotesApi(config, undefined, { memory }).askWhere(
        KEY_INFO_DEADLINE_MS,
      );
      const info = answer.details;
      verdict = answer.verdict;
      console.log(`account: ${whereText(info.account ?? '').trim() || 'unavailable'}`);
      console.log(
        `key:    ${whereText(info.name ?? '').trim() || 'unavailable'}, ${ACCESS_LABELS[info.access]}`,
      );
      console.log(`plan:   ${info.pro === undefined ? 'unavailable' : info.pro ? 'Pro' : 'Free'}`);
    } catch (error) {
      const reason =
        error instanceof ApiError && error.status === 401 ? 'key rejected' : 'key lookup failed';
      console.log(`access: unavailable (${reason})`);
    }
    await printDestination(memory.read(), verdict, memory.keptByNewer());
    return;
  }

  console.log(`pointer: ${whereText(pointerPath(resolution.dir))}`);
  try {
    const library = openLocalLibrary(resolution.dir);
    try {
      // db_path and the workspace id come from the pointer file and the
      // library's own meta row — file-controlled strings, same posture as
      // note fields: strip on display, never on store.
      console.log(`target: ${whereText(library.path)}`);
      console.log(
        `library: workspace ${whereText(library.workspaceId)}, schema version ${library.schemaVersion}`,
      );
    } finally {
      library.close();
    }
  } catch (error) {
    console.log(`target: unavailable`);
    console.log(`error:  ${whereText(error instanceof Error ? error.message : String(error))}`);
    process.exitCode = 1;
  }
}

export interface RunKeyDeps {
  env?: NodeJS.ProcessEnv;
  flags?: ReadonlyMap<string, string>;
  // Bypasses the real prompt entirely, so a test need not drive stream
  // mechanics. No test drives those mechanics.
  readHidden?: () => Promise<string>;
  input?: ReadHiddenLineOptions['input'];
  output?: ReadHiddenLineOptions['output'];
  isTTY?: boolean;
  stdout?: { write: (chunk: string) => unknown };
  stderr?: { write: (chunk: string) => unknown };
}

/**
 * The MCP client setup for an account saved on this machine: none of it carries
 * the key or the endpoint, because the server reads the saved pair, and
 * `resolveConfig` refuses a `KINJOT_API_URL` that differs from the saved
 * endpoint (#1883). The server finds it
 * through `configDir()`, so a `KINJOT_CONFIG_DIR` that moved the saved account
 * has to travel with the command, or the server would read `~/.kinjot` instead.
 */
export function storedMcpSetupText(setup: { configDir?: string }): string {
  const vars: Array<[string, string]> = [];
  if (setup.configDir !== undefined) vars.push(['KINJOT_CONFIG_DIR', setup.configDir]);
  const claudeEnv = vars.map(([name, value]) => ` -e ${name}=${shellQuote(value)}`).join('');
  const codexEnv = vars.map(([name, value]) => ` --env ${name}=${shellQuote(value)}`).join('');
  const server = {
    command: 'npx',
    args: ['-y', 'kinjot'],
    ...(vars.length > 0 ? { env: Object.fromEntries(vars) } : {}),
  };
  return [
    'With the Claude Code CLI:\n\n',
    `claude mcp add --scope user kinjot${claudeEnv} -- npx -y kinjot\n`,
    '\nWith the Codex CLI:\n\n',
    `codex mcp add kinjot${codexEnv} -- npx -y kinjot\n`,
    '\nFor other MCP clients, add this JSON to your private user config.\n\n',
    `${JSON.stringify({ mcpServers: { kinjot: server } }, null, 2)}\n`,
  ].join('');
}

function printStoredMcpSetup(
  stdout: { write: (chunk: string) => unknown },
  setup: { configDir?: string },
): void {
  stdout.write(storedMcpSetupText(setup));
}

export async function runKey(deps: RunKeyDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  const readHidden =
    deps.readHidden ??
    (() => {
      const input = deps.input ?? (process.stdin as unknown as ReadHiddenLineOptions['input']);
      return readHiddenLine({
        input,
        output: deps.output ?? stdout,
        isTTY: deps.isTTY ?? Boolean((input as unknown as { isTTY?: boolean }).isTTY),
        prompt: 'Paste your Kinjot API key (input hidden): ',
      });
    });

  rejectUnknownFlags(deps.flags ?? new Map(), ['api-url']);
  const apiUrl = pastedKeyApiUrl('key', deps.flags ?? new Map(), env);
  const key = await readHidden();
  if (!API_KEY_PATTERN.test(key)) {
    throw new Error(
      'that does not look like a Kinjot key (expected kj_live_ + 43 characters) — nothing was saved.',
    );
  }

  const api = accountApi({ apiUrl, apiKey: key }, env);

  stdout.write('Checking the key against the API… ');
  await api.listRecentNotes(1);
  stdout.write('ok ✔\n\n');
  await printKeyAccess(api, (line) => stdout.write(line));

  if (apiUrl === DEFAULT_API_URL) saveStoredKey(key, configDir(env));
  else saveStoredAccount(key, apiUrl, configDir(env));

  if (env.KINJOT_API_KEY?.trim()) {
    stderr.write(
      'warning: KINJOT_API_KEY is set in your environment; it will override the stored key until you unset it.\n',
    );
  }

  stdout.write(
    apiUrl === DEFAULT_API_URL
      ? 'Saved — Kinjot will use this key automatically from now on, no env var needed.\n\n'
      : 'Saved — Kinjot will use this key and custom endpoint automatically.\n\n',
  );
  printStoredMcpSetup(stdout, { configDir: env.KINJOT_CONFIG_DIR?.trim() || undefined });
  stdout.write(`\n${MCP_RESTART_PROMPT}\n`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...rest] = argv;

  try {
    // No subcommand: an MCP host launching us pipes stdio; a human at a
    // terminal gets help.
    if (command === undefined) {
      if (process.stdin.isTTY) {
        console.log(HELP);
        return;
      }
      const [{ serveBackend }, { serveStdio }] = await Promise.all([
        import('./backend.js'),
        import('./server.js'),
      ]);
      await serveStdio(serveBackend(process.env), VERSION);
      return;
    }

    // Capture plugins put the title first, and user text may begin with --.
    // A following non-flag value still forms a flag/value pair, so flag-first
    // typos are rejected rather than mistaken for titles; so is a lone
    // flag-shaped token (`add --foldr`), which reads as a valueless flag, not
    // a one-word title.
    const titleFirst =
      (command === 'add' || command === 'notify') &&
      rest[0]?.startsWith('--') &&
      (rest.length === 1 ? !/^--[^\s=]+$/.test(rest[0]) : rest[1]!.startsWith('--')) &&
      !(command === 'add'
        ? ['--body', '--tags', '--folder', '--id', '--batch-id'].includes(rest[0])
        : [
            '--kind',
            '--detail',
            '--pr',
            '--note',
            '--cwd',
            '--session',
            '--agent',
            '--id',
            '--input-json',
            '--json',
            '--no-cache',
          ].includes(rest[0]));
    const { positional, flags } = parseFlags(titleFirst ? rest.slice(1) : rest);
    if (titleFirst) positional.unshift(rest[0]!);
    switch (command) {
      case 'init':
        if (positional.length)
          throw new UsageError('usage: kinjot init --key <key> [--api-url <url>]');
        await runInit(flags, process.env);
        return;
      case 'init-selfhost':
        if (positional.length)
          throw new UsageError('usage: kinjot init-selfhost [--api-url <ref|url>] [--key <key>]');
        await runInitSelfHost({ flags });
        return;
      case 'key':
        if (positional.length) throw new UsageError('usage: kinjot key [--api-url <url>]');
        await runKey({ flags });
        return;
      case 'use':
        rejectUnknownFlags(flags, []);
        if (positional.length !== 1) throw new UsageError('usage: kinjot use local|account');
        runUse(positional, process.env);
        return;
      case 'where':
        rejectUnknownFlags(flags, ['forget']);
        if (positional.length) throw new UsageError('usage: kinjot where [--forget]');
        if (flags.has('forget')) runWhereForget(process.env);
        else await runWhere(process.env);
        return;
      case 'add': {
        rejectUnknownFlags(flags, ['body', 'tags', 'folder', 'id', 'batch-id']);
        const title = positional[0];
        if (!title || positional.length !== 1)
          throw new UsageError(
            'usage: kinjot add <title> [--body <text>] [--tags a,b] [--folder <name>] [--id <uuid>] [--batch-id <uuid>] (body is read from stdin when piped)',
          );
        const suppliedId = flags.get('id');
        if (suppliedId !== undefined && !isUuidShapeAnyCase(suppliedId)) {
          throw new UsageError('--id must be a UUID in 8-4-4-4-12 hexadecimal form');
        }
        const id = suppliedId?.toLowerCase();
        const batchId = batchIdFlag(flags);
        const body = flags.get('body') ?? (process.stdin.isTTY ? '' : await readStdin());
        const api = resolveBackend(process.env).backend;
        const note = await api.saveNote({
          ...(id === undefined ? {} : { id }),
          ...(batchId === undefined ? {} : { batchId }),
          title,
          body,
          tags: tagsFlag(flags),
          folder: flags.get('folder'),
          source: 'cli',
        });
        if ('sealed' in note) {
          console.log(sealedReceipt(note.id));
          return;
        }
        if ('recovered' in note) {
          console.log(`Jotted (id ${note.id}). Recovered after retry.`);
          return;
        }
        console.log(
          `Jotted "${terminalSafe(note.title)}" (${terminalSafe(savedNoteIdentity(note))})${note.aiExcluded ? " into a No AI folder: agents can't read it back." : '.'}`,
        );
        return;
      }
      case 'notify': {
        rejectUnknownFlags(flags, [
          'kind',
          'detail',
          'pr',
          'note',
          'cwd',
          'session',
          'agent',
          'id',
          'input-json',
          'json',
          'no-cache',
        ]);
        const inputJson = flags.has('input-json');
        if ((inputJson && positional.length) || (!inputJson && positional.length !== 1))
          throw new UsageError('usage: kinjot notify <title> --kind <kind> [--input-json]');
        let title = positional[0];
        let detail = flags.get('detail');
        if (inputJson) {
          if (flags.has('detail'))
            throw new UsageError('--detail cannot be combined with --input-json');
          let value: unknown;
          try {
            value = JSON.parse(await readStdin());
          } catch {
            throw new UsageError('--input-json needs a JSON object');
          }
          if (
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value) ||
            typeof (value as { title?: unknown }).title !== 'string' ||
            ((value as { detail?: unknown }).detail !== undefined &&
              typeof (value as { detail?: unknown }).detail !== 'string')
          )
            throw new UsageError('--input-json needs {"title":string,"detail"?:string}');
          title = (value as { title: string }).title;
          detail = (value as { detail?: string }).detail;
        } else if (detail === undefined && !process.stdin.isTTY) {
          detail = (await readStdin()) || undefined;
        }
        if (!title) throw new UsageError('notify title is required');
        const kind = flags.get('kind');
        if (!kind || !['question', 'blocker', 'handoff', 'done', 'waiting'].includes(kind))
          throw new UsageError('--kind must be question, blocker, handoff, done, or waiting');
        const session = flags.get('session');
        if (session !== undefined && !/^[A-Za-z0-9_-]{1,100}$/.test(session))
          throw new UsageError('--session is invalid');
        if (kind === 'waiting' && !session)
          throw new ApiError(400, 'invalid_session', 'invalid_session');
        const agent = flags.get('agent');
        if (agent !== undefined && !/^[a-z0-9._-]{1,40}$/.test(agent))
          throw new UsageError('--agent is invalid');
        const id = flags.get('id') ?? crypto.randomUUID();
        if (!isUuidShapeAnyCase(id)) throw new UsageError('--id must be a UUID');
        const noteRef = parseNotifyNote(flags.get('note'));
        const prs = rest
          .flatMap((arg, index) => (arg === '--pr' ? [rest[index + 1]!] : []))
          .filter((pr) =>
            /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]*$/.test(pr),
          )
          .slice(0, 3);
        const { backend, resolution } = resolveBackend(process.env);
        const config = resolution.mode === 'account' ? resolveConfig(process.env) : undefined;
        const cacheDir = configDir(process.env);
        const cacheState =
          config && !flags.has('no-cache') ? cachedMuteState(cacheDir, config, kind) : 'unknown';
        let answer:
          | {
              id: string;
              status: 'sent' | 'repeated' | 'duplicate' | 'muted';
              repeat_count: number;
            }
          | undefined;
        if (cacheState === 'muted') answer = { id, status: 'muted', repeat_count: 0 };
        if (kind === 'waiting' && cacheState === 'unknown') {
          const state = await backend.inboxMuteState();
          if (config) refreshMute(cacheDir, config, state);
          if (state.key_muted || !state.send_kinds.includes(kind))
            answer = { id, status: 'muted', repeat_count: 0 };
        }
        if (!answer) {
          const note = await resolveNotifyNote(backend, noteRef);
          const sent = await backend.inboxNotify({
            id: id.toLowerCase(),
            kind: kind as 'question' | 'blocker' | 'handoff' | 'done' | 'waiting',
            title,
            ...(detail ? { detail } : {}),
            source: 'cli',
            context: {
              ...(await gitContext(flags.get('cwd') ?? process.cwd())),
              ...(agent ? { agent } : {}),
              ...(prs.length ? { prs } : {}),
              ...(note ? { note } : {}),
              ...(session ? { session_id: session } : {}),
            },
          });
          answer = sent;
          if (config) refreshMute(cacheDir, config, sent);
        }
        if (flags.has('json'))
          console.log(
            JSON.stringify({
              id: answer.id,
              status: answer.status,
              repeat_count: answer.repeat_count,
            }),
          );
        else
          console.log(
            answer.status === 'muted'
              ? 'Not sent: muted.'
              : answer.status === 'sent'
                ? `Sent to Kinjot Inbox (${answer.id.slice(0, 8)}).`
                : answer.status === 'repeated'
                  ? `Already in the Inbox; marked as repeated (${answer.id.slice(0, 8)}, ${answer.repeat_count} times).`
                  : `Already in the Inbox (${answer.id.slice(0, 8)}).`,
          );
        return;
      }
      case 'inbox': {
        if (positional[0] === 'resolve') {
          rejectUnknownFlags(flags, ['note']);
          if (
            positional.length !== 2 ||
            !/^(?:[a-fA-F0-9]{8}|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$/.test(
              positional[1]!,
            )
          )
            throw new UsageError(
              'usage: kinjot inbox resolve <8-character-prefix|uuid> [--note <text>]',
            );
          const resolution = flags.get('note');
          if (resolution && (Array.from(resolution).length > 200 || /[\r\n]/.test(resolution)))
            throw new UsageError('--note must be one line of at most 200 characters');
          const result = await resolveBackend(process.env).backend.inboxResolve({
            ref: positional[1]!,
            resolution,
          });
          console.log(`Resolved ${terminalSafe(result.id.slice(0, 8))}.`);
          return;
        }
        rejectUnknownFlags(flags, ['all', 'kind', 'cwd', 'json']);
        if (positional.length)
          throw new UsageError(
            'usage: kinjot inbox [--all] [--kind <kind>] [--cwd <dir>] [--json]',
          );
        const kind = flags.get('kind') ?? 'handoff';
        if (!['handoff', 'question', 'blocker', 'done', 'any'].includes(kind))
          throw new UsageError('--kind is invalid');
        const repo = flags.has('all')
          ? undefined
          : (await gitContext(flags.get('cwd') ?? process.cwd())).repo;
        const kinds =
          kind === 'any'
            ? (['question', 'blocker', 'handoff', 'done'] as const)
            : [kind as 'handoff' | 'question' | 'blocker' | 'done'];
        const result = await resolveBackend(process.env).backend.inboxList({
          repo,
          kinds: [...kinds],
          limit: 10,
        });
        if (flags.has('json')) console.log(terminalSafeJson(result));
        else {
          if (!repo && !flags.has('all'))
            console.log('Repository could not be detected; showing all repositories.');
          for (const item of result.items.slice(0, 10)) {
            const { place, jot } = inboxContextMetadata(item.context);
            const metadata = [place, jot].filter(Boolean).join(' · ');
            console.log(
              `${terminalSafe(item.id)}  ${terminalSafe(item.kind.toUpperCase())}  ${terminalSafe(item.title)}${metadata ? ` — ${terminalSafe(metadata)}` : ''}`,
            );
            // Every detail line is indented, so a multi-line detail cannot
            // print a line that reads as another Inbox item.
            if (item.detail)
              console.log(`  ${terminalSafeBody(item.detail).replace(/\n/g, '\n  ')}`);
          }
          if (result.other_open > 0)
            console.log(
              `${result.other_open} other open Inbox item${result.other_open === 1 ? '' : 's'}.`,
            );
        }
        return;
      }
      case 'append': {
        rejectUnknownFlags(flags, ['text', 'no-snapshot', 'batch-id', 'title', 'tags', 'folder']);
        const id = positional[0];
        if (!id || positional.length !== 1)
          throw new UsageError(
            'usage: kinjot append <label|id-prefix|uuid> [--text <text>] [--no-snapshot] [--batch-id <uuid>] [--title <text>] [--tags a,b] [--folder <name>]',
          );
        const batchId = batchIdFlag(flags);
        const text = flags.get('text') ?? (process.stdin.isTTY ? '' : await readStdin());
        const textError = appendTextUsageError(text);
        if (textError) throw new UsageError(textError);
        const note = await resolveBackend(process.env).backend.appendNote({
          id,
          text,
          ...(flags.has('no-snapshot') ? { snapshot: false } : {}),
          ...(batchId === undefined ? {} : { batchId }),
          title: flags.get('title'),
          tags: tagsFlag(flags),
          folder: flags.get('folder'),
          source: 'cli',
        });
        if ('sealed' in note) {
          console.log(sealedReceipt(note.id));
          return;
        }
        console.log(`Appended to ${terminalSafe(noteHandle(note))} "${terminalSafe(note.title)}".`);
        if (flags.has('no-snapshot') && note.snapshot_skipped !== true) process.exitCode = 5;
        return;
      }
      case 'upload-image': {
        rejectUnknownFlags(flags, ['alt', 'json']);
        const path = positional[0];
        if (!path || positional.length !== 1)
          throw new UsageError('usage: kinjot upload-image <path> [--alt <text>] [--json]');
        const image = await resolveBackend(process.env).backend.uploadImage({
          path,
          alt: flags.get('alt'),
        });
        if (flags.has('json')) {
          console.log(terminalSafeJson(image));
        } else {
          console.log(terminalSafe(image.markdown));
        }
        console.error(
          `uploaded ${terminalSafe(image.path)} (${image.bytes} bytes, ${image.width}×${image.height})`,
        );
        return;
      }
      case 'search': {
        rejectUnknownFlags(flags, []);
        const query = positional.join(' ').trim();
        if (!query) throw new UsageError('usage: kinjot search <query>');
        printSearch(await readingBackend().searchNotes(query), query);
        return;
      }
      case 'recall': {
        rejectUnknownFlags(flags, []);
        const query = positional.join(' ').trim();
        if (!query) throw new UsageError('usage: kinjot recall <query>');
        printRecall(await readingBackend().recallNotes(query), query);
        return;
      }
      case 'get': {
        rejectUnknownFlags(flags, ['json']);
        const id = positional[0];
        if (!id || positional.length !== 1)
          throw new UsageError('usage: kinjot get <label|id-prefix|uuid> [--json]');
        const note = await readingBackend().getNote(id);
        if (flags.has('json')) {
          console.log(terminalSafeJson(note));
          return;
        }
        const tags = note.tags.map(terminalSafe).join(', ') || 'none';
        console.log(
          `${noteHandle(note)}  ${terminalSafe(note.title) || '(untitled)'}  [${tags}]  (updated ${note.updated_at.slice(0, 10)})`,
        );
        console.log('');
        console.log(terminalSafeBody(note.body));
        return;
      }
      case 'recent': {
        rejectUnknownFlags(flags, []);
        if (positional.length > 1) throw new UsageError('usage: kinjot recent [n]');
        const limit = positional[0] ? Number.parseInt(positional[0], 10) : 10;
        if (Number.isNaN(limit)) throw new UsageError('usage: kinjot recent [n]');
        (await readingBackend().listRecentNotes(limit)).forEach(printHit);
        return;
      }
      case 'tasks': {
        rejectUnknownFlags(flags, ['folder', 'tag', 'due', 'limit', 'json']);
        const usage =
          'usage: kinjot tasks [--folder <name>] [--tag <name>] [--due overdue|today|week] [--limit <n>] [--json]';
        if (positional.length) throw new UsageError(usage);
        const due = flags.get('due');
        if (
          due !== undefined &&
          (due === 'any' || !(OPEN_TASK_DUE_FILTERS as readonly string[]).includes(due))
        )
          throw new UsageError(usage);
        const limitFlag = flags.get('limit');
        const limit = limitFlag === undefined ? undefined : Number(limitFlag);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100))
          throw new UsageError('--limit must be a whole number from 1 to 100');
        const today = localDate();
        const result = await readingBackend().listOpenTasks({
          folder: flags.get('folder'),
          tag: flags.get('tag'),
          due: due as 'overdue' | 'today' | 'week' | undefined,
          limit,
          today,
        });
        console.log(
          flags.has('json')
            ? terminalSafeJson(result)
            : terminalSafeBody(formatOpenTasks(result, today)),
        );
        return;
      }
      case 'help':
      case '--help':
      case '-h':
        // `kinjot help add` and the like still print the help.
        console.log(HELP);
        return;
      // This is the same package version the MCP handshake reports.
      case 'version':
      case '--version':
      case '-v':
        rejectUnknownFlags(flags, []);
        if (positional.length) throw new UsageError('usage: kinjot --version');
        console.log(VERSION);
        return;
      default:
        throw new UsageError(`unknown command "${command}" — run kinjot help`);
    }
  } catch (error) {
    const message =
      error instanceof ApiError || error instanceof Error ? error.message : String(error);
    // Error messages interpolate pointer- and server-derived strings
    // (db_path, API error bodies) — the same smuggling surface as a title.
    console.error(`error: ${terminalSafe(message)}`);
    process.exitCode =
      error instanceof SaveStopped
        ? error.exitCode
        : error instanceof UsageError || error instanceof NotifyNoteError
          ? 2
          : error instanceof ApiError &&
              error.kind !== 'ai_configuration_missing' &&
              (error.status === 401 ||
                error.status === 429 ||
                (error.status >= 500 && error.status <= 599))
            ? 1
            : error instanceof LocalUnavailableError ||
                (error instanceof ApiError &&
                  (error.kind === 'unsupported_action' ||
                    error.kind === 'key_access' ||
                    error.kind === 'ai_configuration_missing'))
              ? 4
              : error instanceof ApiError && error.kind === 'inbox_item_not_found'
                ? 3
                : error instanceof ApiError &&
                    error.kind !== undefined &&
                    DEFINITE_INBOX_REFUSALS.has(error.kind)
                  ? 2
                  : error instanceof NotInRegularError ||
                      (error instanceof ApiError &&
                        error.status === 404 &&
                        error.message === 'note not found')
                    ? 3
                    : 1;
  }
}
