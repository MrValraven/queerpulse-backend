import type { DataSource } from 'typeorm';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import type { ModAuditService } from '../moderation/mod-audit.service';
import {
  ADMIN_COLLECTION_CURATORS_SQL,
  ADMIN_COLLECTION_ENTRIES_SQL,
  AdminCinemaCollectionsService,
  CINEMA_COLLECTION_CURATOR_IDS_SQL,
  CINEMA_COLLECTION_HAS_VISIBLE_ENTRY_SQL,
  CINEMA_COLLECTION_SLUG_TAKEN_SQL,
  CLEAR_FORMER_CURATOR_NOTES_SQL,
  EXISTING_CINEMA_TITLE_IDS_SQL,
  LOCK_ALL_CINEMA_COLLECTION_ROWS_SQL,
  MAX_CINEMA_COLLECTION_POSITION_SQL,
} from './admin-cinema-collections.service';
import { LINKABLE_PERSONA_SQL } from './cinema-persona-checks';
import { CinemaCollectionCurator } from './entities/cinema-collection-curator.entity';
import { CinemaCollectionTitle } from './entities/cinema-collection-title.entity';
import { CinemaCollection } from './entities/cinema-collection.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

const CREATED_AT = new Date('2026-11-01T10:00:00.000Z');
const staff = { userId: 'staff-1', role: 'moderator' } as CurrentUserData;

function makeCollection(
  overrides: Partial<CinemaCollection> = {},
): CinemaCollection {
  return {
    id: 'col-1',
    slug: 'love-in-lisbon',
    title: 'Love in Lisbon',
    tagline: null,
    essay: null,
    coverImageUrl: null,
    status: 'draft',
    isShortsShelf: false,
    position: 0,
    publishedAt: null,
    createdById: 'staff-1',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    slug: 'night-swim',
    kind: 'short',
    title: 'Night Swim',
    format: null,
    status: 'ready',
    coverImageUrl: null,
    durationSeconds: 840,
    publishedAt: CREATED_AT,
    removedAt: null,
    viewCount: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

const FILMMAKER_PERSONA_ROW = {
  id: 'persona-1',
  handle: 'ana',
  display_name: 'Ana Souza',
  kind: 'filmmaker',
  avatar_url: null,
};
const CURATOR_PERSONA_ROW = { ...FILMMAKER_PERSONA_ROW, kind: 'curator' };

type PersonaRow = typeof CURATOR_PERSONA_ROW;

interface QueryAnswers {
  maxPosition: number | null;
  slugTaken: boolean;
  existingTitleIds: string[];
  curatingPersonaIds: string[];
  hasVisibleEntry: boolean;
  linkablePersonas: Record<string, PersonaRow>;
  storedCollectionIds: string[];
  curatorRows: Record<string, unknown>[];
  entryRows: Record<string, unknown>[];
}

describe('AdminCinemaCollectionsService', () => {
  let answers: QueryAnswers;
  let lockedCollection: CinemaCollection | null;
  let manager: {
    query: jest.Mock;
    find: jest.Mock;
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    insert: jest.Mock;
    delete: jest.Mock;
  };
  let modAudit: { writeAuditLog: jest.Mock };
  let service: AdminCinemaCollectionsService;

  function managerQueries(): [string, unknown][] {
    return manager.query.mock.calls.map(
      ([sql, params]: [string, unknown]): [string, unknown] => [sql, params],
    );
  }

  function savedCollection(): Partial<CinemaCollection> {
    const [savedValues] = manager.save.mock.calls[0] as [
      Partial<CinemaCollection>,
    ];
    return savedValues;
  }

  function lastUpdate(): Record<string, unknown> {
    const calls = (
      manager.update.mock.calls as [unknown, unknown, Record<string, unknown>][]
    ).filter(([entity]) => entity === CinemaCollection);
    const lastCall = calls[calls.length - 1];
    expect(lastCall).toBeDefined();
    return lastCall?.[2] ?? {};
  }

  beforeEach(() => {
    answers = {
      maxPosition: null,
      slugTaken: false,
      existingTitleIds: [],
      curatingPersonaIds: [],
      hasVisibleEntry: true,
      linkablePersonas: {},
      storedCollectionIds: [],
      curatorRows: [],
      entryRows: [],
    };
    lockedCollection = makeCollection();
    manager = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        if (sql === LOCK_ALL_CINEMA_COLLECTION_ROWS_SQL) {
          return Promise.resolve(
            answers.storedCollectionIds.map((id) => ({ id })),
          );
        }
        if (sql === MAX_CINEMA_COLLECTION_POSITION_SQL) {
          return Promise.resolve([{ max_position: answers.maxPosition }]);
        }
        if (sql === CINEMA_COLLECTION_SLUG_TAKEN_SQL) {
          return Promise.resolve(answers.slugTaken ? [{ found: 1 }] : []);
        }
        if (sql === EXISTING_CINEMA_TITLE_IDS_SQL) {
          return Promise.resolve(
            answers.existingTitleIds.map((id) => ({ id })),
          );
        }
        if (sql === CINEMA_COLLECTION_CURATOR_IDS_SQL) {
          return Promise.resolve(
            answers.curatingPersonaIds.map((personaId) => ({
              persona_id: personaId,
            })),
          );
        }
        if (sql === CINEMA_COLLECTION_HAS_VISIBLE_ENTRY_SQL) {
          return Promise.resolve(answers.hasVisibleEntry ? [{ found: 1 }] : []);
        }
        if (sql === LINKABLE_PERSONA_SQL) {
          const personaId = String(params?.[0]);
          const row: PersonaRow | undefined =
            answers.linkablePersonas[personaId];
          return Promise.resolve(row ? [row] : []);
        }
        if (sql === ADMIN_COLLECTION_CURATORS_SQL) {
          return Promise.resolve(answers.curatorRows);
        }
        if (sql === ADMIN_COLLECTION_ENTRIES_SQL) {
          return Promise.resolve(answers.entryRows);
        }
        return Promise.resolve([]);
      }),
      find: jest.fn((entity: unknown) => {
        if (entity === CinemaCollection) {
          return Promise.resolve(lockedCollection ? [lockedCollection] : []);
        }
        if (entity === CinemaTitle) {
          return Promise.resolve([makeTitle()]);
        }
        return Promise.resolve([]);
      }),
      findOne: jest.fn(() => Promise.resolve(lockedCollection)),
      create: jest.fn((_entity: unknown, values: object) => values),
      save: jest.fn((values: object) =>
        Promise.resolve({ id: 'col-1', ...values }),
      ),
      update: jest.fn().mockResolvedValue(undefined),
      insert: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    const dataSource = {
      manager,
      transaction: jest.fn((work: (entityManager: unknown) => unknown) =>
        Promise.resolve(work(manager)),
      ),
    };
    service = new AdminCinemaCollectionsService(
      dataSource as unknown as DataSource,
      modAudit as unknown as ModAuditService,
    );
  });

  it('creates a draft at the last position', async () => {
    answers.maxPosition = 3;
    await service.create(staff, { title: 'Love in Lisbon' });
    expect(savedCollection()).toMatchObject({
      slug: 'love-in-lisbon',
      status: 'draft',
      position: 4,
      publishedAt: null,
      createdById: 'staff-1',
    });
  });

  it('puts the first collection at position 0', async () => {
    await service.create(staff, { title: 'Love in Lisbon' });
    expect(savedCollection()).toMatchObject({ position: 0 });
  });

  it('answers 409 cinema_slug_taken for a slug another collection holds', async () => {
    answers.slugTaken = true;
    await expect(
      service.create(staff, { title: 'Love in Lisbon', slug: 'taken' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_slug_taken', statusCode: 409 },
    });
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('answers 409 cinema_slug_taken when a concurrent write wins the unique index', async () => {
    manager.save.mockRejectedValue({ code: '23505' });
    await expect(
      service.create(staff, { title: 'Love in Lisbon' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_slug_taken', statusCode: 409 },
    });
  });

  it('answers 422 cinema_upload_wrong_kind for a cover that is not a cinema poster', async () => {
    await expect(
      service.create(staff, {
        title: 'Love in Lisbon',
        coverImageUrl: 'https://example.com/cover.png',
      }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_upload_wrong_kind', statusCode: 422 },
    });
  });

  it('audits a create inside the transaction', async () => {
    await service.create(staff, { title: 'Love in Lisbon' });
    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      'staff-1',
      'cinema_collection_created',
      undefined,
      'col-1',
      undefined,
      manager,
      null,
    );
  });

  it('answers 404 cinema_collection_not_found for an unknown collection', async () => {
    lockedCollection = null;
    await expect(
      service.update(staff, 'missing', { title: 'New' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_collection_not_found', statusCode: 404 },
    });
    await expect(
      service.replaceTitles('staff-1', 'missing', { entries: [] }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_collection_not_found' },
    });
    await expect(
      service.replaceCurators('staff-1', 'missing', { curators: [] }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_collection_not_found' },
    });
    await expect(service.publish('staff-1', 'missing')).rejects.toMatchObject({
      response: { code: 'cinema_collection_not_found' },
    });
    await expect(service.unpublish('staff-1', 'missing')).rejects.toMatchObject(
      {
        response: { code: 'cinema_collection_not_found' },
      },
    );
    await expect(service.remove('staff-1', 'missing')).rejects.toMatchObject({
      response: { code: 'cinema_collection_not_found' },
    });
  });

  it('updates only the fields sent and audits the change', async () => {
    await service.update(staff, 'col-1', { tagline: '  A season  ' });
    expect(lastUpdate()).toEqual({ tagline: 'A season' });
    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      'staff-1',
      'cinema_collection_updated',
      undefined,
      'col-1: fields=tagline',
      undefined,
      manager,
      null,
    );
  });

  it('stores a blank essay as null', async () => {
    await service.update(staff, 'col-1', { essay: '   ' });
    expect(lastUpdate()).toEqual({ essay: null });
  });

  it('writes and audits nothing for an update that changes nothing', async () => {
    await service.update(staff, 'col-1', {});
    expect(manager.update).not.toHaveBeenCalled();
    expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
  });

  it('answers 409 cinema_slug_taken when an update takes another collection slug', async () => {
    answers.slugTaken = true;
    await expect(
      service.update(staff, 'col-1', { slug: 'other' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_slug_taken', statusCode: 409 },
    });
  });

  it('answers 404 cinema_title_not_found for an unknown title id', async () => {
    answers.existingTitleIds = ['title-1'];
    await expect(
      service.replaceTitles('staff-1', 'col-1', {
        entries: [{ titleId: 'title-1' }, { titleId: 'title-9' }],
      }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    expect(manager.delete).not.toHaveBeenCalled();
  });

  it('answers 422 cinema_why_curator_not_curating for a note credited to someone else', async () => {
    answers.existingTitleIds = ['title-1'];
    answers.curatingPersonaIds = ['persona-1'];
    await expect(
      service.replaceTitles('staff-1', 'col-1', {
        entries: [
          {
            titleId: 'title-1',
            whyNote: 'Watch this',
            whyCuratorPersonaId: 'persona-2',
          },
        ],
      }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_why_curator_not_curating', statusCode: 422 },
    });
  });

  it('replaces the entries in array order and accepts draft films', async () => {
    answers.existingTitleIds = ['title-1', 'title-2'];
    answers.curatingPersonaIds = ['persona-1'];
    await service.replaceTitles('staff-1', 'col-1', {
      entries: [
        { titleId: 'title-2' },
        {
          titleId: 'title-1',
          whyNote: 'Start here',
          whyCuratorPersonaId: 'persona-1',
        },
      ],
    });
    expect(manager.delete).toHaveBeenCalledWith(CinemaCollectionTitle, {
      collectionId: 'col-1',
    });
    expect(manager.insert).toHaveBeenCalledWith(CinemaCollectionTitle, [
      {
        collectionId: 'col-1',
        titleId: 'title-2',
        position: 0,
        whyNote: null,
        whyCuratorPersonaId: null,
      },
      {
        collectionId: 'col-1',
        titleId: 'title-1',
        position: 1,
        whyNote: 'Start here',
        whyCuratorPersonaId: 'persona-1',
      },
    ]);
    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      'staff-1',
      'cinema_collection_titles_replaced',
      undefined,
      'col-1: entries=2',
      undefined,
      manager,
      null,
    );
  });

  it('answers 422 cinema_curator_persona_kind for a filmmaker named as curator', async () => {
    answers.linkablePersonas = { 'persona-1': FILMMAKER_PERSONA_ROW };
    await expect(
      service.replaceCurators('staff-1', 'col-1', {
        curators: [{ personaId: 'persona-1', role: 'lead' }],
      }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_curator_persona_kind', statusCode: 422 },
    });
    expect(manager.delete).not.toHaveBeenCalled();
  });

  it('answers 422 cinema_persona_not_linkable for a persona that is not listenable', async () => {
    await expect(
      service.replaceCurators('staff-1', 'col-1', {
        curators: [{ personaId: 'persona-9', role: 'lead' }],
      }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_persona_not_linkable', statusCode: 422 },
    });
  });

  it('replaces the curators in array order', async () => {
    answers.linkablePersonas = {
      'persona-1': CURATOR_PERSONA_ROW,
      'persona-2': { ...CURATOR_PERSONA_ROW, id: 'persona-2' },
    };
    await service.replaceCurators('staff-1', 'col-1', {
      curators: [
        { personaId: 'persona-1', role: 'lead' },
        { personaId: 'persona-2', role: 'co_curator' },
      ],
    });
    expect(manager.delete).toHaveBeenCalledWith(CinemaCollectionCurator, {
      collectionId: 'col-1',
    });
    expect(manager.insert).toHaveBeenCalledWith(CinemaCollectionCurator, [
      {
        collectionId: 'col-1',
        personaId: 'persona-1',
        role: 'lead',
        position: 0,
      },
      {
        collectionId: 'col-1',
        personaId: 'persona-2',
        role: 'co_curator',
        position: 1,
      },
    ]);
  });

  it('clears why notes naming a curator who was removed', async () => {
    answers.linkablePersonas = {
      'persona-2': { ...CURATOR_PERSONA_ROW, id: 'persona-2' },
    };
    await service.replaceCurators('staff-1', 'col-1', {
      curators: [{ personaId: 'persona-2', role: 'lead' }],
    });
    expect(managerQueries()).toContainEqual([
      expect.stringContaining('"why_curator_persona_id" <> ALL($2::uuid[])'),
      ['col-1', ['persona-2']],
    ]);
    expect(CLEAR_FORMER_CURATOR_NOTES_SQL).toContain('"collection_id" = $1');
  });

  it('clears every why note when the last curator is removed', async () => {
    await service.replaceCurators('staff-1', 'col-1', { curators: [] });
    expect(managerQueries()).toContainEqual([
      CLEAR_FORMER_CURATOR_NOTES_SQL,
      ['col-1', []],
    ]);
    expect(manager.insert).not.toHaveBeenCalled();
  });

  it('answers 409 cinema_collection_publish_empty when every entry is a draft or taken down', async () => {
    answers.hasVisibleEntry = false;
    await expect(service.publish('staff-1', 'col-1')).rejects.toMatchObject({
      response: { code: 'cinema_collection_publish_empty', statusCode: 409 },
    });
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('publishes with a published_at stamp and audits it', async () => {
    await service.publish('staff-1', 'col-1');
    expect(lastUpdate()).toEqual({
      status: 'published',
      publishedAt: expect.any(Date) as Date,
    });
    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      'staff-1',
      'cinema_collection_published',
      undefined,
      'col-1',
      undefined,
      manager,
      null,
    );
  });

  it('answers 409 cinema_collection_not_draft for deleting a published collection', async () => {
    lockedCollection = makeCollection({
      status: 'published',
      publishedAt: CREATED_AT,
    });
    await expect(service.remove('staff-1', 'col-1')).rejects.toMatchObject({
      response: { code: 'cinema_collection_not_draft', statusCode: 409 },
    });
    expect(manager.delete).not.toHaveBeenCalled();
  });

  it('deletes a draft collection and audits it', async () => {
    await service.remove('staff-1', 'col-1');
    expect(manager.delete).toHaveBeenCalledWith(CinemaCollection, {
      id: 'col-1',
    });
    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      'staff-1',
      'cinema_collection_deleted',
      undefined,
      'col-1',
      undefined,
      manager,
      null,
    );
  });

  it('answers 409 cinema_collection_order_mismatch for a repeated id', async () => {
    answers.storedCollectionIds = ['col-1', 'col-2'];
    await expect(
      service.reorder('staff-1', { collectionIds: ['col-1', 'col-1'] }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_collection_order_mismatch', statusCode: 409 },
    });
  });

  it('answers 409 cinema_collection_order_mismatch for a missing id', async () => {
    answers.storedCollectionIds = ['col-1', 'col-2'];
    await expect(
      service.reorder('staff-1', { collectionIds: ['col-1'] }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_collection_order_mismatch' },
    });
  });

  it('reorders when every collection appears once', async () => {
    answers.storedCollectionIds = ['col-1', 'col-2'];
    await service.reorder('staff-1', { collectionIds: ['col-2', 'col-1'] });
    expect(managerQueries()).toContainEqual([
      expect.stringContaining('WITH ORDINALITY'),
      [['col-2', 'col-1']],
    ]);
    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      'staff-1',
      'cinema_collections_reordered',
      undefined,
      'collection-order: collections=2',
      undefined,
      manager,
      null,
    );
  });

  it('matches reorder ids and why curators case-insensitively', async () => {
    answers.storedCollectionIds = ['aaaaaaaa-0000-4000-8000-000000000001'];
    await service.reorder('staff-1', {
      collectionIds: ['AAAAAAAA-0000-4000-8000-000000000001'],
    });
    expect(managerQueries()).toContainEqual([
      expect.stringContaining('WITH ORDINALITY'),
      [['aaaaaaaa-0000-4000-8000-000000000001']],
    ]);
    answers.existingTitleIds = ['title-1'];
    answers.curatingPersonaIds = ['bbbbbbbb-0000-4000-8000-000000000002'];
    await service.replaceTitles('staff-1', 'col-1', {
      entries: [
        {
          titleId: 'title-1',
          whyCuratorPersonaId: 'BBBBBBBB-0000-4000-8000-000000000002',
        },
      ],
    });
    expect(manager.insert).toHaveBeenCalledWith(CinemaCollectionTitle, [
      expect.objectContaining({
        whyCuratorPersonaId: 'bbbbbbbb-0000-4000-8000-000000000002',
      }),
    ]);
  });

  it('locks every collection row for reorder and never the table', async () => {
    answers.storedCollectionIds = ['col-1'];
    await service.reorder('staff-1', { collectionIds: ['col-1'] });
    const queries = managerQueries().map(([sql]) => sql);
    expect(queries).toContain(LOCK_ALL_CINEMA_COLLECTION_ROWS_SQL);
    expect(LOCK_ALL_CINEMA_COLLECTION_ROWS_SQL).toContain('FOR UPDATE');
    expect(queries.some((sql) => sql.startsWith('LOCK TABLE'))).toBe(false);
  });

  it('clears published_at on unpublish', async () => {
    lockedCollection = makeCollection({
      status: 'published',
      publishedAt: CREATED_AT,
    });
    await service.unpublish('staff-1', 'col-1');
    expect(lastUpdate()).toEqual({ status: 'draft', publishedAt: null });
    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      'staff-1',
      'cinema_collection_unpublished',
      undefined,
      'col-1',
      undefined,
      manager,
      null,
    );
  });

  it('shows stored curators with their persona refs and entries as title rows', async () => {
    answers.curatorRows = [
      {
        collection_id: 'col-1',
        curator_role: 'lead',
        ...CURATOR_PERSONA_ROW,
      },
    ];
    answers.entryRows = [
      {
        collection_id: 'col-1',
        title_id: 'title-1',
        entry_position: 0,
        why_note: 'Start here',
        why_curator_persona_id: 'persona-1',
      },
    ];
    const [collection] = await service.list();
    expect(collection).toBeDefined();
    if (collection === undefined) {
      return;
    }
    expect(collection.curators).toEqual([
      {
        persona: {
          id: 'persona-1',
          handle: 'ana',
          name: 'Ana Souza',
          kind: 'curator',
          avatarUrl: null,
        },
        role: 'lead',
      },
    ]);
    expect(collection.entries).toHaveLength(1);
    expect(collection.entries[0]).toMatchObject({
      position: 0,
      whyNote: 'Start here',
      whyCurator: { id: 'persona-1' },
      title: { id: 'title-1', slug: 'night-swim', status: 'ready' },
    });
  });
});
