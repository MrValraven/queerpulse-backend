import { listenablePersonaSql } from '../studio/studio-visibility';

/**
 * The one rule for "a member can see this film": ingested, published and not
 * taken down. Every member read joins through this fragment so a takedown or
 * an unpublish drops a film from every surface at once. `titleAlias` is a
 * literal from the calling module, never user input.
 */
export function visibleCinemaTitleSql(titleAlias: string): string {
  return `("${titleAlias}"."status" = 'ready' AND "${titleAlias}"."published_at" IS NOT NULL AND "${titleAlias}"."removed_at" IS NULL)`;
}

/** `visibleCinemaTitleSql` for a title already loaded in memory. */
export function isCinemaTitleVisible(title: {
  status: string;
  publishedAt: Date | null;
  removedAt: Date | null;
}): boolean {
  return (
    title.status === 'ready' &&
    title.publishedAt !== null &&
    title.removedAt === null
  );
}

/** A persona can be linked from a credit, a curator row or a weekly pick when
 *  it passes Studio's listenable rule (published, open to everyone, has a
 *  handle, clear of moderation, creator active). */
export function linkableCinemaPersonaSql(personaAlias: string): string {
  return listenablePersonaSql(personaAlias);
}
