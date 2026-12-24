// One resolver, both surfaces (plans/desktop-app.md §5.4): the CLI commands and
// the MCP server tools choose their target the same way, because a rule that
// holds for `kinjot add` and not for the `jot` tool is a rule that ships jots
// to the wrong place from inside an agent session.

import { NotesApi } from './api.js';
import { FileCaptureMemory } from './capture-memory.js';
import { FileSealedIds } from './sealed-ids.js';
import type { SealedSave } from './capture-save.js';
import type {
  AppendNoteInput,
  EditedNote,
  EditNoteInput,
  FullNote,
  RecallMatch,
  SaveNoteInput,
  SavedNote,
  SearchHit,
  SearchResult,
  UploadedImage,
  UploadImageInput,
  InboxNotifyInput,
  InboxNotifyResult,
  InboxMuteState,
  InboxListInput,
  InboxListResult,
  InboxResolveInput,
  InboxResolveResult,
  OpenTasksInput,
  OpenTasksResult,
} from './api.js';
import { resolveConfig, type Config } from './config.js';
import { configDir } from './configFile.js';
import { openLocalLibrary } from './local/library.js';
import { LocalModeError } from './local/runtime.js';
import { saveNoteLocally } from './local/save-note.js';
import { resolveMode, type ModeResolution } from './mode.js';

/**
 * What both surfaces call. `NotesApi` satisfies it structurally, so account
 * commands and server tools can use the API object directly.
 */
export interface JotBackend {
  uploadImage(input: UploadImageInput): Promise<UploadedImage>;
  inboxMuteState(): Promise<InboxMuteState>;
  inboxNotify(input: InboxNotifyInput): Promise<InboxNotifyResult>;
  inboxList(input: InboxListInput): Promise<InboxListResult>;
  inboxResolve(input: InboxResolveInput): Promise<InboxResolveResult>;
  saveNote(input: SaveNoteInput): Promise<SavedNote>;
  editNote(input: EditNoteInput): Promise<EditedNote>;
  appendNote(input: AppendNoteInput): Promise<EditedNote | SealedSave>;
  /** Captures go to the Encrypted space, as far as this machine remembers: no request. */
  savesToEncrypted(): boolean;
  searchNotes(query: string): Promise<SearchResult>;
  recallNotes(query: string): Promise<RecallMatch[]>;
  getNote(id: string): Promise<FullNote>;
  listRecentNotes(limit?: number): Promise<SearchHit[]>;
  listOpenTasks(input?: OpenTasksInput): Promise<OpenTasksResult>;
}

/**
 * Search, recall, get, recent and open tasks are unavailable through the local
 * CLI. All five have real answers in the desktop app — MiniSearch, saved Recall
 * history, the note list, Checklists — and reimplementing any of them against SQLite in the CLI
 * would be a second search stack to keep in step with the app's. So each one
 * names the app.
 */
export class LocalUnavailableError extends LocalModeError {}

function notInLocalMode(what: string): LocalUnavailableError {
  return new LocalUnavailableError(
    `${what} is not available in local mode — open the Kinjot desktop app to browse, search ` +
      `and recall your local library. (\`kinjot add\` writes to it; \`kinjot where\` shows ` +
      `which library that is.)`,
  );
}

/**
 * Writes through the pointer handshake, one open per call.
 *
 * Per call rather than per process because the MCP server is long-lived: a
 * library that was uninstalled, replaced or migrated between two jots must be
 * met by a fresh handshake rather than by a handle taken at startup, and
 * nothing here is hot enough for the open to matter (an agent jots between
 * turns, not between keystrokes).
 */
export class LocalBackend implements JotBackend {
  constructor(private readonly dir: string) {}

  async uploadImage(_input: UploadImageInput): Promise<UploadedImage> {
    throw notInLocalMode('uploading an image');
  }

  async inboxMuteState(): Promise<InboxMuteState> {
    throw inboxLocalError();
  }

  async inboxNotify(_input: InboxNotifyInput): Promise<InboxNotifyResult> {
    throw inboxLocalError();
  }
  async inboxList(_input: InboxListInput): Promise<InboxListResult> {
    throw inboxLocalError();
  }
  async inboxResolve(_input: InboxResolveInput): Promise<InboxResolveResult> {
    throw inboxLocalError();
  }

  async saveNote(input: SaveNoteInput): Promise<SavedNote> {
    const library = openLocalLibrary(this.dir);
    try {
      const vocabularyOwner = `${library.path}\0${library.workspaceId}`;
      const note = saveNoteLocally(library, {
        title: input.title,
        id: input.id,
        body: input.body,
        tags: input.tags,
        folder: input.folder,
        source: input.source ?? 'mcp',
        vocabulary: input.vocabularyOwner === vocabularyOwner ? input.vocabulary : undefined,
      });
      return { ...note, vocabularyOwner };
    } finally {
      library.close();
    }
  }

  async editNote(_input: EditNoteInput): Promise<EditedNote> {
    throw notInLocalMode('editing a note');
  }

  async appendNote(_input: AppendNoteInput): Promise<EditedNote> {
    throw notInLocalMode('appending to a note');
  }

  savesToEncrypted(): boolean {
    return false;
  }

  async searchNotes(): Promise<SearchResult> {
    throw notInLocalMode('search');
  }

  async recallNotes(): Promise<RecallMatch[]> {
    throw notInLocalMode('recall');
  }

  async getNote(): Promise<FullNote> {
    throw notInLocalMode('reading a note by id');
  }

  async listRecentNotes(): Promise<SearchHit[]> {
    throw notInLocalMode('listing recent jots');
  }

  async listOpenTasks(): Promise<OpenTasksResult> {
    throw notInLocalMode('listing open tasks');
  }
}

function inboxLocalError(): LocalUnavailableError {
  return new LocalUnavailableError(
    'The Kinjot Inbox needs a Kinjot account; it is not available for a local library.',
  );
}

/**
 * The serve path's backend: re-resolves the mode on every tool call.
 *
 * The MCP server is long-lived and `plans/desktop-app.md` §5.4 is a
 * per-invocation rule. Resolving once at startup would freeze `kinjot use`
 * until the host restarts the server. A machine with both a pointer and key,
 * but no selected mode, must report its refusal as a tool error naming
 * `kinjot use account`, where the agent can relay it. A missing account key
 * likewise errors on a tool call rather than preventing server startup.
 *
 * `serveBackend` forwards the hint untouched: resolution precedes the write,
 * so only `NotesApi` or `LocalBackend` knows the key or library it reaches
 * (#1142 item 198).
 */
export function serveBackend(
  env: Record<string, string | undefined> = process.env,
  makeApi?: (env: Record<string, string | undefined>) => NotesApi,
): JotBackend {
  const resolve = () => resolveBackend(env, makeApi);
  return {
    uploadImage: (input) => resolve().backend.uploadImage(input),
    inboxMuteState: () => resolve().backend.inboxMuteState(),
    inboxNotify: (input) => resolve().backend.inboxNotify(input),
    inboxList: (input) => resolve().backend.inboxList(input),
    inboxResolve: (input) => resolve().backend.inboxResolve(input),
    saveNote: (input) => resolve().backend.saveNote(input),
    editNote: (input) => resolve().backend.editNote(input),
    appendNote: (input) => resolve().backend.appendNote(input),
    savesToEncrypted: () => resolve().backend.savesToEncrypted(),
    searchNotes: (query) => resolve().backend.searchNotes(query),
    recallNotes: (query) => resolve().backend.recallNotes(query),
    getNote: (id) => resolve().backend.getNote(id),
    listRecentNotes: (limit) => resolve().backend.listRecentNotes(limit),
    listOpenTasks: (input) => resolve().backend.listOpenTasks(input),
  };
}

/** The API client of an account, with what this machine remembers of where its saves go and what it sealed. */
export function accountApi(
  config: Config,
  env: Record<string, string | undefined> = process.env,
): NotesApi {
  return new NotesApi(config, undefined, {
    memory: new FileCaptureMemory(configDir(env), config),
    sealedIds: new FileSealedIds(configDir(env), config),
  });
}

export interface ResolvedBackend {
  readonly backend: JotBackend;
  readonly resolution: ModeResolution;
}

/** Resolves the mode and builds the backend for it. */
export function resolveBackend(
  env: Record<string, string | undefined> = process.env,
  makeApi: (env: Record<string, string | undefined>) => NotesApi = (e) =>
    accountApi(resolveConfig(e), e),
): ResolvedBackend {
  const resolution = resolveMode(env);
  if (resolution.mode === 'local') {
    return { backend: new LocalBackend(resolution.dir), resolution };
  }
  return { backend: makeApi(env), resolution };
}
