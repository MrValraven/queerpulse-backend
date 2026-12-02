import type { DataSource, Repository } from 'typeorm';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import type { CinemaCardLoader } from './cinema-card-loader.service';
import type { CinemaTitleCard, CinemaTitleDetail } from './cinema-response';
import {
  CinemaTitleDetailService,
  RELATED_TITLES_SQL,
  TITLE_COLLECTIONS_SQL,
  TITLE_CREDITS_SQL,
} from './cinema-title-detail.service';
import { visibleCinemaTitleSql } from './cinema-visibility';
import type { CinemaCollection } from './entities/cinema-collection.entity';
import type { CinemaContentNote } from './entities/cinema-content-note.entity';
import {
  type CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    slug: 'noite-clara',
    kind: TitleKind.Film,
    title: 'Noite Clara',
    format: 'essay',
    year: 2025,
    countries: ['PT'],
    spokenLanguages: ['pt'],
    moods: ['tender'],
    description: 'A synopsis',
    directorStatement: null,
    hasPhotosensitivityWarning: true,
    coverImageUrl: null,
    status: TitleStatus.Ready,
    durationSeconds: 600,
    publishedAt: new Date('2026-11-01T00:00:00Z'),
    removedAt: null,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

function card(id: string): CinemaTitleCard {
  return { id, slug: id } as CinemaTitleCard;
}

const CREDIT_ROWS = [
  {
    credit_id: 'credit-1',
    role: 'director',
    credit_display_name: 'Ana',
    position: 0,
    identity_tags: ['lesbian'],
    credit_persona_id: 'persona-1',
    id: 'persona-1',
    handle: 'ana',
    display_name: 'Ana Films',
    kind: 'filmmaker',
    avatar_url: null,
    is_linkable: false,
    is_mine: true,
  },
  {
    credit_id: 'credit-2',
    role: 'writer',
    credit_display_name: 'Rui',
    position: 1,
    identity_tags: ['gay'],
    credit_persona_id: 'persona-2',
    id: 'persona-2',
    handle: 'rui',
    display_name: 'Rui Writes',
    kind: 'filmmaker',
    avatar_url: null,
    is_linkable: true,
    is_mine: false,
  },
];

describe('CinemaTitleDetailService', () => {
  let dataSource: { query: jest.Mock };
  let titles: { findOne: jest.Mock };
  let contentNotes: { find: jest.Mock };
  let collections: { findBy: jest.Mock };
  let cardLoader: {
    isTitleHiddenByBlock: jest.Mock;
    loadCards: jest.Mock;
    loadReadyCaptionTracks: jest.Mock;
    loadCollectionCards: jest.Mock;
    loadVisibleCardsByIds: jest.Mock;
  };
  let service: CinemaTitleDetailService;

  beforeEach(() => {
    dataSource = {
      query: jest.fn().mockImplementation((sql: string) => {
        if (sql === TITLE_CREDITS_SQL) {
          return Promise.resolve(CREDIT_ROWS);
        }
        if (sql === TITLE_COLLECTIONS_SQL) {
          return Promise.resolve([{ id: 'collection-1' }]);
        }
        if (sql === RELATED_TITLES_SQL) {
          return Promise.resolve([{ id: 'title-3' }, { id: 'title-2' }]);
        }
        return Promise.resolve([]);
      }),
    };
    titles = { findOne: jest.fn().mockResolvedValue(makeTitle()) };
    contentNotes = { find: jest.fn().mockResolvedValue([]) };
    collections = {
      findBy: jest
        .fn()
        .mockResolvedValue([{ id: 'collection-1' }] as CinemaCollection[]),
    };
    cardLoader = {
      isTitleHiddenByBlock: jest.fn().mockResolvedValue(false),
      loadCards: jest.fn().mockResolvedValue([card('title-1')]),
      loadReadyCaptionTracks: jest.fn().mockResolvedValue(
        new Map([
          [
            'title-1',
            [
              {
                id: 'cap-1',
                language: 'pt',
                label: 'Português',
                isClosedCaptions: false,
              },
            ],
          ],
        ]),
      ),
      loadCollectionCards: jest
        .fn()
        .mockResolvedValue([{ id: 'collection-1' }]),
      loadVisibleCardsByIds: jest.fn().mockResolvedValue(
        new Map([
          ['title-2', card('title-2')],
          ['title-3', card('title-3')],
        ]),
      ),
    };
    service = new CinemaTitleDetailService(
      dataSource as unknown as DataSource,
      titles as unknown as Repository<CinemaTitle>,
      contentNotes as unknown as Repository<CinemaContentNote>,
      collections as unknown as Repository<CinemaCollection>,
      cardLoader as unknown as CinemaCardLoader,
    );
  });

  it('lowercases the slug and answers 404 for an invisible title', async () => {
    titles.findOne.mockResolvedValueOnce(
      makeTitle({ removedAt: new Date('2026-11-20T00:00:00Z') }),
    );
    await expect(
      service.getBySlug('viewer-1', 'Noite-Clara'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    expect(titles.findOne).toHaveBeenCalledWith({
      where: { slug: 'noite-clara' },
    });
  });

  it('answers 404 for a missing title and a malformed slug', async () => {
    titles.findOne.mockResolvedValueOnce(null);
    await expect(service.getBySlug('viewer-1', 'gone')).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    await expect(
      service.getBySlug('viewer-1', 'not a slug'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    expect(titles.findOne).toHaveBeenCalledTimes(1);
  });

  it('answers a title hidden by the Cinema block rule exactly as a missing one', async () => {
    cardLoader.isTitleHiddenByBlock.mockResolvedValueOnce(true);
    await expect(
      service.getBySlug('viewer-1', 'noite-clara'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    expect(cardLoader.isTitleHiddenByBlock).toHaveBeenCalledWith(
      'viewer-1',
      'title-1',
    );
    expect(cardLoader.loadCards).not.toHaveBeenCalled();
  });

  it('drops credits whose persona creator is blocked and related titles hidden by a block', () => {
    expect(TITLE_CREDITS_SQL).toContain(
      personaCreatorClearOfBlocksSql('"credit"."persona_id"', '$2'),
    );
    expect(RELATED_TITLES_SQL).toContain(
      titleVisibleThroughBlocksSql('title', '$5'),
    );
  });

  describe('a visible title', () => {
    let detail: CinemaTitleDetail;

    beforeEach(async () => {
      detail = await service.getBySlug('viewer-1', 'noite-clara');
    });

    it('shows a credit whose persona failed the rule as a plain name, still mine for its owner', () => {
      expect(detail.credits[0]).toEqual({
        id: 'credit-1',
        role: 'director',
        displayName: 'Ana',
        persona: null,
        position: 0,
        isMine: true,
        myIdentityTags: ['lesbian'],
      });
    });

    it('never shows another member identity tags', () => {
      expect(detail.credits[1]).toMatchObject({
        isMine: false,
        myIdentityTags: null,
        persona: { id: 'persona-2', handle: 'rui', name: 'Rui Writes' },
      });
    });

    it('carries the detail fields, ready tracks, collections and related in order', () => {
      expect(detail).toMatchObject({
        id: 'title-1',
        description: 'A synopsis',
        spokenLanguages: ['pt'],
        hasPhotosensitivityWarning: true,
        captionTracks: [{ id: 'cap-1', language: 'pt' }],
        collections: [{ id: 'collection-1' }],
        related: [card('title-3'), card('title-2')],
      });
      expect(dataSource.query).toHaveBeenCalledWith(TITLE_CREDITS_SQL, [
        'title-1',
        'viewer-1',
      ]);
      expect(dataSource.query).toHaveBeenCalledWith(RELATED_TITLES_SQL, [
        'title-1',
        'essay',
        ['tender'],
        8,
        'viewer-1',
      ]);
      expect(cardLoader.loadCollectionCards).toHaveBeenCalledWith('viewer-1', [
        { id: 'collection-1' },
      ]);
    });
  });

  it('relates up to 8 visible titles sharing a format or a mood', () => {
    expect(RELATED_TITLES_SQL).toContain('LIMIT $4');
    expect(RELATED_TITLES_SQL).toContain(visibleCinemaTitleSql('title'));
    expect(RELATED_TITLES_SQL).toContain('"title"."id" <> $1');
  });

  it('reads ownership from the credit persona whatever its state', () => {
    expect(TITLE_CREDITS_SQL).toContain(
      '"member"."subprofile_id" = "credit"."persona_id" AND "member"."user_id" = $2',
    );
  });

  it('answers a visible card by id and 404 otherwise', async () => {
    cardLoader.loadVisibleCardsByIds.mockResolvedValueOnce(
      new Map([['title-1', card('title-1')]]),
    );
    await expect(service.getCardById('viewer-1', 'title-1')).resolves.toEqual(
      card('title-1'),
    );
    cardLoader.loadVisibleCardsByIds.mockResolvedValueOnce(new Map());
    await expect(
      service.getCardById('viewer-1', 'title-9'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
  });
});
