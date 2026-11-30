import { FindOperator, type DataSource } from 'typeorm';
import { MediaReferenceResolver } from './media-reference.resolver';
import { MagazineIssue } from '../magazine/entities/magazine-issue.entity';
import { Profile } from '../users/entities/profile.entity';
import { WorkItem } from '../profiles/entities/work-item.entity';
import { Listing } from '../listings/entities/listing.entity';
import { Company } from '../companies/entities/company.entity';
import {
  Community,
  CommunityKind,
} from '../communities/entities/community.entity';
import {
  CardIssuerType,
  CommunityCard,
} from '../membership-cards/entities/community-card.entity';
import { VjClip } from '../vj/entities/vj-clip.entity';

/** A repository stub covering both call shapes `MediaReferenceSource`s use:
 *  plain-column sources call `repository.find(...)`; structured/array
 *  sources call `repository.createQueryBuilder(alias).where(...).getMany()`.
 *  Tests supply canned rows unconditionally (ignoring the query args) — the
 *  resolver itself re-filters every match against the caller's candidate
 *  bare keys, so an over-broad stub row is still asserted correctly. */
function makeMockRepository(
  config: {
    findRows?: unknown[];
    queryBuilderRows?: unknown[];
    findImplementation?: () => Promise<unknown[]>;
  } = {},
) {
  const findMock = config.findImplementation
    ? jest.fn(config.findImplementation)
    : jest.fn().mockResolvedValue(config.findRows ?? []);
  const queryBuilderStub = {
    // Sources that read only some columns (e.g. `SubprofileItem.structured`)
    // narrow the selection first.
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    // Sources with an `additionalWhere` (e.g. `Message.attachment.url`) chain
    // one of these onto the prefilter.
    andWhere: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(config.queryBuilderRows ?? []),
  };
  return {
    find: findMock,
    createQueryBuilder: jest.fn().mockReturnValue(queryBuilderStub),
    metadata: { tableName: 'mock_table' },
  };
}

/** A `find` stub that answers like Postgres for a plain-column source: only
 *  rows whose queried column holds one of the `In(...)` candidates come back,
 *  so a null column never matches. */
function findRowsMatchingCandidates(rows: Record<string, unknown>[]) {
  return (...findArguments: unknown[]): Promise<unknown[]> => {
    const options = findArguments[0] as {
      where: Record<string, { value: unknown[] }>;
    };
    const queriedColumn = Object.keys(options.where)[0] ?? '';
    const candidates: unknown[] = options.where[queriedColumn]?.value ?? [];
    return Promise.resolve(
      rows.filter((row) => candidates.includes(row[queriedColumn])),
    );
  };
}

/** Builds a `DataSource` stub whose `getRepository` returns the entity's
 *  overridden mock repository, or a default empty repository otherwise —
 *  so every registered source resolves cleanly even when a test only cares
 *  about one or two of them. Takes an entries array (not a
 *  `Map` literal) so TypeScript doesn't try to unify the mock repository
 *  shapes of unrelated entities into one tuple type. */
function createMockDataSource(
  repositoryOverrides: Array<[unknown, ReturnType<typeof makeMockRepository>]>,
): DataSource {
  const repositoriesByEntity = new Map<
    unknown,
    ReturnType<typeof makeMockRepository>
  >(repositoryOverrides);
  return {
    getRepository: jest.fn((entity: unknown) => {
      return repositoriesByEntity.get(entity) ?? makeMockRepository();
    }),
    // The Pulse Live question source reads raw SQL; no quiz holds these keys.
    query: jest.fn().mockResolvedValue([]),
  } as unknown as DataSource;
}

describe('MediaReferenceResolver', () => {
  it('normalizes a /files/<key> URL and resolves a story-cover reference', async () => {
    const bareKey = 'story-covers/one.jpg';
    const storedValue = `/files/${bareKey}`;
    const dataSource = createMockDataSource([
      [
        MagazineIssue,
        makeMockRepository({
          findRows: [
            { id: 'issue-1', coverUrl: storedValue, title: 'Issue One' },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references, degraded } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual([
      { type: 'story-cover', entityId: 'issue-1', label: 'Issue One' },
    ]);
    // Every source resolved cleanly, so the set is authoritative.
    expect(degraded).toBe(false);
  });

  it('returns two references when a key is used by two sources', async () => {
    const bareKey = 'avatars/user-1/live.jpg';
    const dataSource = createMockDataSource([
      [
        Profile,
        makeMockRepository({
          findRows: [
            {
              userId: 'user-1',
              avatarUrl: bareKey,
              firstName: 'Ada',
              lastName: 'Lovelace',
              slug: 'ada',
            },
          ],
        }),
      ],
      [
        WorkItem,
        makeMockRepository({
          findRows: [
            { id: 'work-1', imageUrl: bareKey, title: 'Showcase Piece' },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual(
      expect.arrayContaining([
        {
          type: 'profile-photo',
          entityId: 'user-1',
          label: 'Ada Lovelace',
          slug: 'ada',
        },
        { type: 'showcase', entityId: 'work-1', label: 'Showcase Piece' },
      ]),
    );
    expect(references.get(bareKey)).toHaveLength(2);
  });

  it('leaves an unreferenced key absent from the map', async () => {
    const dataSource = createMockDataSource([]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([
      'uploads/nobody/orphan.jpg',
    ]);

    expect(references.has('uploads/nobody/orphan.jpg')).toBe(false);
  });

  it('swallows a throwing source and still resolves the others', async () => {
    const bareKey = 'avatars/user-1/live.jpg';
    const dataSource = createMockDataSource([
      [
        Profile,
        makeMockRepository({
          findImplementation: () => Promise.reject(new Error('db is down')),
        }),
      ],
      [
        WorkItem,
        makeMockRepository({
          findRows: [
            { id: 'work-1', imageUrl: bareKey, title: 'Showcase Piece' },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references, degraded } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual([
      { type: 'showcase', entityId: 'work-1', label: 'Showcase Piece' },
    ]);
    // A swallowed source error must flag the whole resolution as degraded so
    // callers never present the incomplete set as "safe to delete".
    expect(degraded).toBe(true);
  });

  // The ordered `photoGallery` is the only listing-photo source. The legacy
  // `photos` slot pair is a derived mirror of its first four entries, so every
  // key it holds is already in the gallery and a second source over it would
  // report the same listing twice for one key.
  it('resolves a listing reference from the ordered photo gallery', async () => {
    const bareKey = 'listing-photos/owner-1/wide.jpg';
    const dataSource = createMockDataSource([
      [
        Listing,
        makeMockRepository({
          queryBuilderRows: [
            {
              id: 'listing-1',
              name: 'Great Listing',
              slug: 'great-listing',
              photoGallery: [
                { image: bareKey, alt: 'The storefront', caption: '' },
              ],
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual([
      {
        type: 'listing',
        entityId: 'listing-1',
        label: 'Great Listing',
        slug: 'great-listing',
      },
    ]);
  });

  // Without this source `StorageMaintenanceService` reads every cover kept
  // out of the gallery as unreferenced and deletes it on the next sweep.
  it('resolves a listing reference from the cover photo', async () => {
    const bareKey =
      'listing-covers/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.webp';
    const dataSource = createMockDataSource([
      [
        Listing,
        makeMockRepository({
          queryBuilderRows: [
            {
              id: 'listing-3',
              name: 'Cover Listing',
              slug: 'cover-listing',
              photoGallery: [],
              coverPhoto: { image: bareKey, alt: 'The front door' },
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual([
      {
        type: 'listing',
        entityId: 'listing-3',
        label: 'Cover Listing',
        slug: 'cover-listing',
      },
    ]);
  });

  it('reports no cover reference for a listing without a cover photo', async () => {
    const bareKey = 'listing-covers/owner-1/unused.webp';
    const dataSource = createMockDataSource([
      [
        Listing,
        makeMockRepository({
          queryBuilderRows: [
            {
              id: 'listing-4',
              name: 'Bar',
              slug: 'bar',
              photoGallery: [],
              coverPhoto: null,
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.has(bareKey)).toBe(false);
  });

  // Without this source `StorageMaintenanceService` reads every menu file's
  // storage key as unreferenced and deletes it on the next sweep.
  it('resolves a listing-menu reference from menu.file.url', async () => {
    const bareKey =
      'listing-menus/0b8f7c9e-1d2a-4b3c-9e8f-7a6b5c4d3e2f/5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a.pdf';
    const dataSource = createMockDataSource([
      [
        Listing,
        makeMockRepository({
          queryBuilderRows: [
            {
              id: 'l1',
              name: 'Café',
              slug: 'cafe',
              menu: {
                sections: [],
                file: {
                  url: bareKey,
                  contentType: 'application/pdf',
                  fileName: 'Menu.pdf',
                },
                link: '',
              },
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual([
      {
        type: 'listing-menu',
        entityId: 'l1',
        label: 'Café',
        slug: 'cafe',
      },
    ]);
  });

  it('reports no references when a listing has no menu file', async () => {
    const bareKey = 'listing-menus/owner-1/unused.pdf';
    const dataSource = createMockDataSource([
      [
        Listing,
        makeMockRepository({
          queryBuilderRows: [
            {
              id: 'l2',
              name: 'Bar',
              slug: 'bar',
              menu: { sections: [], file: null, link: '' },
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.has(bareKey)).toBe(false);
  });

  it('resolves a company-work reference from work[].imageUrl', async () => {
    const bareKey = 'company-work/owner-1/two.jpg';
    const dataSource = createMockDataSource([
      [
        Company,
        makeMockRepository({
          queryBuilderRows: [
            {
              id: 'company-1',
              nameText: 'Acme Co',
              slug: 'acme-co',
              work: [
                { imageUrl: 'company-work/owner-1/one.jpg' },
                { imageUrl: bareKey },
              ],
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual([
      {
        type: 'company-work',
        entityId: 'company-1',
        label: 'Acme Co',
        slug: 'acme-co',
      },
    ]);
  });

  it('rejects a LIKE-prefiltered row whose exact ref is not a candidate (no false positives)', async () => {
    const bareKey = 'listing-photos/owner-1/wide.jpg';
    const dataSource = createMockDataSource([
      [
        Listing,
        makeMockRepository({
          // This row's `wide` value merely CONTAINS bareKey as a substring
          // (would pass a `LIKE '%bareKey%'` prefilter) but is not an exact
          // stored form of it — it must be rejected, not matched.
          queryBuilderRows: [
            {
              id: 'listing-2',
              name: 'Decoy Listing',
              slug: 'decoy-listing',
              photos: { wide: `${bareKey}.bak`, d1: '', d2: '', vibe: '' },
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.has(bareKey)).toBe(false);
  });
  it('resolves a membership-card crest to the issuing community', async () => {
    const bareKey = 'community-images/crest.png';
    const dataSource = createMockDataSource([
      [
        CommunityCard,
        makeMockRepository({
          findRows: [
            {
              id: 'card-program-1',
              crestMediaKey: bareKey,
              issuerType: CardIssuerType.Community,
              issuerId: 'community-1',
            },
          ],
        }),
      ],
      [
        Community,
        makeMockRepository({
          findRows: [
            {
              id: 'community-1',
              name: 'Coletivo Gula',
              slug: 'coletivo-gula',
              kind: CommunityKind.Community,
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    // The ISSUING community's id and slug, so the reference links to
    // `/community/<slug>` — a card programme has no page of its own.
    expect(references.get(bareKey)).toEqual([
      {
        type: 'card-crest',
        entityId: 'community-1',
        label: 'Coletivo Gula',
        slug: 'coletivo-gula',
        communityKind: 'community',
      },
    ]);
  });

  it('carries the kind of a book club cover reference', async () => {
    const bareKey = 'community-covers/book-club-cover.png';
    const dataSource = createMockDataSource([
      [
        Community,
        makeMockRepository({
          findRows: [
            {
              id: 'book-club-1',
              name: 'Pages and Pride',
              slug: 'pages-and-pride',
              kind: CommunityKind.BookClub,
              coverImageUrl: bareKey,
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual([
      {
        type: 'community-cover',
        entityId: 'book-club-1',
        label: 'Pages and Pride',
        slug: 'pages-and-pride',
        communityKind: 'book_club',
      },
    ]);
  });

  it('carries no communityKind for a collective-issued card background', async () => {
    const bareKey = 'community-covers/collective-ground.png';
    const dataSource = createMockDataSource([
      [
        CommunityCard,
        makeMockRepository({
          findRows: [
            {
              id: 'card-program-3',
              backgroundMediaKey: bareKey,
              issuerType: CardIssuerType.Collective,
              issuerId: 'collective-2',
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    const [reference] = references.get(bareKey) ?? [];
    expect(reference).toBeDefined();
    expect(reference).not.toHaveProperty('communityKind');
  });

  it('resolves a /files/<key> card background even for a collective issuer', async () => {
    const bareKey = 'community-covers/desk.png';
    const dataSource = createMockDataSource([
      [
        CommunityCard,
        makeMockRepository({
          findRows: [
            {
              id: 'card-program-2',
              backgroundMediaKey: `/files/${bareKey}`,
              // A collective-issued programme has no `communities` row to
              // resolve: the reference must still exist (the key IS in use),
              // just without a label or a link.
              issuerType: CardIssuerType.Collective,
              issuerId: 'collective-1',
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references } = await resolver.resolve([bareKey]);

    expect(references.get(bareKey)).toEqual([
      {
        type: 'card-background',
        entityId: 'card-program-2',
        label: '',
        slug: '',
      },
    ]);
  });

  it('keeps a VJ clip and its thumbnail referenced', async () => {
    const CLIP_ID = 'clip-1';
    const CLIP_KEY = 'vj-clips/aaaaaaaa/bbbbbbbb.mp4';
    const THUMB_KEY = 'vj-thumbnails/cccccccc/dddddddd.png';
    const dataSource = createMockDataSource([
      [
        VjClip,
        makeMockRepository({
          findRows: [
            {
              id: CLIP_ID,
              storageKey: CLIP_KEY,
              thumbnailStorageKey: THUMB_KEY,
              title: 'Loop',
            },
          ],
        }),
      ],
    ]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references, degraded } = await resolver.resolve([
      CLIP_KEY,
      THUMB_KEY,
    ]);

    expect(references.get(CLIP_KEY)).toEqual([
      { type: 'vj-clip', entityId: CLIP_ID, label: 'Loop' },
    ]);
    expect(references.get(THUMB_KEY)).toEqual([
      { type: 'vj-thumbnail', entityId: CLIP_ID, label: 'Loop' },
    ]);
    expect(degraded).toBe(false);
  });

  it('keeps a VJ preview referenced', async () => {
    const PREVIEW_KEY = 'vj-previews/eeeeeeee.webm';
    const UNPREVIEWED_CLIP_KEY = 'vj-clips/ffffffff/gggggggg.mp4';
    const clipRows: Record<string, unknown>[] = [
      {
        id: 'clip-1',
        storageKey: 'vj-clips/aaaaaaaa/bbbbbbbb.mp4',
        thumbnailStorageKey: null,
        previewStorageKey: PREVIEW_KEY,
        title: 'Loop',
      },
      {
        id: 'clip-2',
        storageKey: UNPREVIEWED_CLIP_KEY,
        thumbnailStorageKey: null,
        previewStorageKey: null,
        title: 'Drift',
      },
    ];
    const clipRepository = makeMockRepository({
      findImplementation: findRowsMatchingCandidates(clipRows),
    });
    const dataSource = createMockDataSource([[VjClip, clipRepository]]);
    const resolver = new MediaReferenceResolver(dataSource);

    const { references, degraded } = await resolver.resolve([
      PREVIEW_KEY,
      UNPREVIEWED_CLIP_KEY,
    ]);

    expect(references.get(PREVIEW_KEY)).toEqual([
      { type: 'vj-preview', entityId: 'clip-1', label: 'Loop' },
    ]);
    // The clip with a null preview key is referenced by its clip key only.
    expect(references.get(UNPREVIEWED_CLIP_KEY)).toEqual([
      { type: 'vj-clip', entityId: 'clip-2', label: 'Drift' },
    ]);
    const previewReferences = [...references.values()]
      .flat()
      .filter((reference) => reference.type === 'vj-preview');
    expect(previewReferences).toEqual([
      { type: 'vj-preview', entityId: 'clip-1', label: 'Loop' },
    ]);
    expect(degraded).toBe(false);

    // The preview source asks for its own column with the candidate keys,
    // so Postgres never matches a null key.
    const previewFindOptions = clipRepository.find.mock.calls
      .map((call: unknown[]) => call[0] as { where: Record<string, unknown> })
      .find((options) => 'previewStorageKey' in options.where);
    expect(previewFindOptions?.where.previewStorageKey).toBeInstanceOf(
      FindOperator,
    );
    const previewCandidates = (
      previewFindOptions?.where.previewStorageKey as FindOperator<string[]>
    ).value;
    expect(previewCandidates).toEqual(expect.arrayContaining([PREVIEW_KEY]));
    expect(previewCandidates).not.toContain(null);
  });
});
