import type { FullNote } from './api.js';
import type { JotBackend } from './backend.js';
import { noteLabel, parseNoteLabel } from './core/note-label.js';
import { isUuidShapeAnyCase } from './uuid.js';

/**
 * The note's label (`A10`), or `null` when it has none: a backend one release
 * behind sends no `short_id`, a local or not-yet-flushed note has `null`, and a
 * note numbered past `Z999` has no label (D17). The wire schemas already refuse
 * a non-integer; `noteLabel` also throws on zero or a negative number, which
 * this reads as "no label" rather than an error.
 */
export function noteLabelOf(note: { short_id?: number | null }): string | null {
  const shortId = note.short_id;
  if (typeof shortId !== 'number' || !Number.isSafeInteger(shortId) || shortId < 1) return null;
  return noteLabel(shortId);
}

/** The reference a listing leads with: the label, else the 8-character id prefix. */
export function noteHandle(note: { id: string; short_id?: number | null }): string {
  return noteLabelOf(note) ?? note.id.slice(0, 8);
}

export function savedNoteIdentity(note: { id: string; short_id?: number | null }): string {
  const label = noteLabelOf(note);
  return label ? `${label}, id ${note.id}` : `id ${note.id}`;
}

export class NotifyNoteError extends Error {}

type NotifyNote = { label: string } | { id: string };

/**
 * `packages/mcp/src/cli.ts#main` validates before checking mutes so bad input
 * still exits 2. Deferring `resolveNotifyNote` lets a cached mute or a muted
 * waiting probe stop the send before it reads a jot.
 */
export function parseNotifyNote(input: string | undefined): NotifyNote | undefined {
  if (input === undefined) return undefined;
  if (parseNoteLabel(input) !== null) return { label: input.replace(/^#/, '').toUpperCase() };
  if (isUuidShapeAnyCase(input) || /^[0-9a-f]{8,32}$/i.test(input)) {
    return { id: input.toLowerCase() };
  }
  throw new NotifyNoteError(
    'Invalid note reference. Pass the jot label (A10) from the save receipt or a listing, a full UUID or 8–32 hex digits.',
  );
}

function linkRefusal(): NotifyNoteError {
  return new NotifyNoteError(
    'Could not link that jot. Pass its label (A10) from the save receipt or a listing, or its full UUID.',
  );
}

function lookupError(error: unknown): unknown {
  if (!(error instanceof Error) || !('status' in error) || typeof error.status !== 'number') {
    return error;
  }
  const { status } = error;
  if (status === 400 || status === 404) return linkRefusal();
  if (status === 409) {
    return new NotifyNoteError('Ambiguous jot prefix. Pass the full UUID or the jot label (A10).');
  }
  // Keep the error type and kind for `packages/mcp/src/cli.ts#main` while
  // withholding transport and server text from both callers.
  if (status === 0) {
    error.message = 'Could not reach Kinjot to look up the jot. Check your connection and retry.';
  } else if (status >= 200 && status < 300) {
    error.message = 'Kinjot returned an invalid jot lookup response.';
  } else if (status === 401) {
    error.message = 'API key was rejected. Check the key in Settings → Agent connections.';
  } else if ('kind' in error && error.kind === 'key_access') {
    error.message = 'Check the API key permissions in Settings → Agent connections.';
  } else {
    error.message = `Kinjot could not complete the jot lookup (HTTP ${status}).`;
  }
  return error;
}

export async function resolveNotifyNote(
  backend: Pick<JotBackend, 'getNote'>,
  ref: NotifyNote | undefined,
): Promise<string | undefined> {
  if (!ref) return undefined;
  if ('label' in ref) return ref.label;
  // `mcp_get_note` matches prefixes against dashed UUID text. Only the first
  // eight hex digits precede the first dash, so verify the entire prefix here.
  const hex = ref.id.replaceAll('-', '');
  const lookupId =
    hex.length === 32
      ? [
          hex.slice(0, 8),
          hex.slice(8, 12),
          hex.slice(12, 16),
          hex.slice(16, 20),
          hex.slice(20),
        ].join('-')
      : hex.slice(0, 8);
  let note: FullNote;
  try {
    note = await backend.getNote(lookupId);
  } catch (error) {
    throw lookupError(error);
  }
  if (!isUuidShapeAnyCase(note.id) || !note.id.replaceAll('-', '').toLowerCase().startsWith(hex)) {
    throw linkRefusal();
  }
  const label = noteLabelOf(note);
  if (!label) throw linkRefusal();
  return label;
}
