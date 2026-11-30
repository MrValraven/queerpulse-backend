import { DataSource } from 'typeorm';
import {
  COMMUNITY_KINDS_BY_SLUG_SQL,
  CommunityKindLookupService,
} from './community-kind-lookup.service';
import { CommunityKind } from './entities/community.entity';

function buildService(rows: Array<{ slug: string; kind: CommunityKind }>) {
  const query = jest.fn().mockResolvedValue(rows);
  const service = new CommunityKindLookupService({
    query,
  } as unknown as DataSource);
  return { service, query };
}

describe('CommunityKindLookupService', () => {
  it('answers the kind of one slug', async () => {
    const { service, query } = buildService([
      { slug: 'club', kind: CommunityKind.BookClub },
    ]);
    await expect(service.kindForSlug('club')).resolves.toBe(
      CommunityKind.BookClub,
    );
    expect(query).toHaveBeenCalledWith(COMMUNITY_KINDS_BY_SLUG_SQL, [['club']]);
  });

  it('answers null for a slug with no row', async () => {
    const { service } = buildService([]);
    await expect(service.kindForSlug('gone')).resolves.toBeNull();
  });

  it('reads a whole page in one query with each slug once', async () => {
    const { service, query } = buildService([
      { slug: 'a', kind: CommunityKind.Community },
      { slug: 'b', kind: CommunityKind.BookClub },
    ]);
    const kindsBySlug = await service.kindsForSlugs(['a', 'b', 'a']);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(COMMUNITY_KINDS_BY_SLUG_SQL, [
      ['a', 'b'],
    ]);
    expect(kindsBySlug.get('a')).toBe(CommunityKind.Community);
    expect(kindsBySlug.get('b')).toBe(CommunityKind.BookClub);
  });

  it('runs no query for an empty page', async () => {
    const { service, query } = buildService([]);
    const kindsBySlug = await service.kindsForSlugs([]);
    expect(kindsBySlug.size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});
