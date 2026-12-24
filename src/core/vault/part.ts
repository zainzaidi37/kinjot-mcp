// @generated — DO NOT EDIT.
//
// Vendored copy of packages/core/src/vault/part.ts, emitted by
// `pnpm --filter @kinjot/core emit:mcp-core` (plans/desktop-app.md §4.5).
// Edit the source module and re-run; CI fails on any difference.

import { z } from 'zod';

const uuid = z.guid();
const timestamptz = z.string().datetime({ offset: true });

/**
 * Upper bound of `vault_items.payload` (`octet_length`, ASCII), and of a sealed
 * capture's payload (`plans/encrypted-space-2026-12-18.md` §6).
 */
export const VAULT_PAYLOAD_MAX_CHARS = 4_194_304;

export const VAULT_PART_OPS = ['create', 'append'] as const;
/** The cap on a part's `source`, a label a device only shows. */
export const VAULT_PART_SOURCE_MAX_CHARS = 64;
/**
 * How many of a part's `tags` a device files (`VaultFiling` in
 * `apps/web/src/data/vault/vault-filing.ts`): the first ones.
 * {@link VaultCapturePartSchema} has no such limit, since a part over it would
 * then not open at all.
 */
export const VAULT_PART_MAX_TAGS = 10;

/**
 * A sealed capture part (§6, "What is sealed"). `source` is an open string,
 * as `NoteSchema.source` is, so a part from a newer client (the extension of
 * PR 8) still parses on an older device. It is display-only: a device shows
 * it and decides nothing by it, and it is capped at
 * {@link VAULT_PART_SOURCE_MAX_CHARS} characters.
 */
export const VaultCapturePartSchema = z.looseObject({
  v: z.literal(1),
  op: z.enum(VAULT_PART_OPS),
  note_id: uuid,
  title: z.string().optional(),
  text: z.string(),
  tags: z.array(z.string()).optional(),
  folder: z.string().optional(),
  snapshot: z.boolean().optional(),
  source: z.string().min(1).max(VAULT_PART_SOURCE_MAX_CHARS),
  at: timestamptz,
});
export type VaultCapturePart = z.infer<typeof VaultCapturePartSchema>;
