/**
 * One thing that happened to a painting, kept so an artist can retrace their process and a developer
 * can export what led to a problem. It holds what was done and asked for, and never any credentials.
 */
export interface JournalEntry {
  /** Milliseconds since the epoch. */
  readonly at: number;
  readonly kind: string;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
}

/** Enough for years of ordinary painting. The oldest entries go first. */
export const MAXIMUM_JOURNAL_ENTRIES = 20_000;

export function isJournalEntry(value: unknown): value is JournalEntry {
  if (typeof value !== "object" || value === null) return false;
  const { at, kind, detail } = value as Record<string, unknown>;
  return (
    typeof at === "number" &&
    typeof kind === "string" &&
    typeof detail === "object" &&
    detail !== null &&
    !Array.isArray(detail)
  );
}
