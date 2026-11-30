import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CommunityKind } from './entities/community.entity';

/**
 * Resolves the kind of communities by slug in one round trip. Parameter:
 * `$1` the slugs.
 */
export const COMMUNITY_KINDS_BY_SLUG_SQL =
  'SELECT "slug", "kind" FROM "communities" WHERE "slug" = ANY($1::varchar[])';

interface CommunityKindBySlugRow {
  slug: string;
  kind: CommunityKind;
}

/**
 * Read-time kind lookup for surfaces that only hold a community slug
 * (notifications, push). One batched query per page, so a list of fifty
 * notifications costs one read.
 */
@Injectable()
export class CommunityKindLookupService {
  constructor(private readonly dataSource: DataSource) {}

  /** The kind of one slug, or null when no community has that slug. */
  async kindForSlug(slug: string): Promise<CommunityKind | null> {
    const kindsBySlug = await this.kindsForSlugs([slug]);
    return kindsBySlug.get(slug) ?? null;
  }

  /**
   * The kind of every slug that still resolves. Each slug is queried once,
   * a slug with no row is absent from the map, and an empty list runs no
   * query.
   */
  async kindsForSlugs(
    slugs: readonly string[],
  ): Promise<Map<string, CommunityKind>> {
    const kindsBySlug = new Map<string, CommunityKind>();
    const uniqueSlugs = [...new Set(slugs)];
    if (uniqueSlugs.length === 0) return kindsBySlug;
    const rows: CommunityKindBySlugRow[] = await this.dataSource.query(
      COMMUNITY_KINDS_BY_SLUG_SQL,
      [uniqueSlugs],
    );
    for (const row of rows) {
      kindsBySlug.set(row.slug, row.kind);
    }
    return kindsBySlug;
  }
}
