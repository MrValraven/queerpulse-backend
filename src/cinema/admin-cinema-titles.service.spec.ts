import { ForbiddenException } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { DataSource, Repository } from 'typeorm';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import type { ModAuditService } from '../moderation/mod-audit.service';
import type { AdminCinemaTitleReader } from './admin-cinema-title-reader.service';
import {
  ADMIN_CINEMA_TITLE_FILTER_SQL,
  AdminCinemaTitlesService,
} from './admin-cinema-titles.service';
import { writeCinemaAudit, type CinemaAuditInput } from './cinema-audit';
import { claimCreditNoticesWithin } from './cinema-credit-notices';
import type { CinemaPlaybackService } from './cinema-playback.service';
import type { CinemaReconciliationService } from './cinema-reconciliation.service';
import { visibleCinemaTitleSql } from './cinema-visibility';
import type { CinemaService } from './cinema.service';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';

jest.mock('./cinema-audit', () => ({
  writeCinemaAudit: jest.fn().mockResolvedValue('audit-1'),
}));
jest.mock('./cinema-credit-notices', () => ({
  claimCreditNoticesWithin: jest.fn(),
}));

const NOW = new Date('2026-11-30T10:00:00.000Z');
const EARLIER = new Date('2026-10-01T10:00:00.000Z');
const FOREIGN_POSTER_KEY =
  'cinema-posters/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg';
const EVENT_COVER_KEY =
  'event-covers/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg';

const staff = { userId: 'staff-1', role: 'moderator' } as CurrentUserData;

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    slug: 'noite',
    kind: TitleKind.Film,
    title: 'Noite',
    format: 'narrative',
    status: TitleStatus.Ready,
    coverImageUrl: null,
    durationSeconds: 3600,
    muxPlaybackId: 'playback-1',
    publishedAt: EARLIER,
    removedAt: null,
    removedReasonCode: null,
    removedNote: null,
    removedById: null,
    viewCount: 0,
    description: null,
    directorStatement: null,
    year: null,
    countries: [],
    spokenLanguages: [],
    moods: [],
    hasPhotosensitivityWarning: false,
    createdAt: EARLIER,
    updatedAt: EARLIER,
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

describe('AdminCinemaTitlesService', () => {
  const notices = claimCreditNoticesWithin as jest.Mock;
  const auditWriter = writeCinemaAudit as jest.Mock;
  let titles: {
    exists: jest.Mock;
    findOne: jest.Mock;
    create: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let transactionManager: { save: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let reader: { getTitle: jest.Mock; loadTitleForUpdate: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let queryBuilder: {
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    addOrderBy: jest.Mock;
    skip: jest.Mock;
    take: jest.Mock;
    getManyAndCount: jest.Mock;
  };
  let lockedTitle: CinemaTitle;
  let service: AdminCinemaTitlesService;

  /** The last title handed to `manager.save`. */
  function savedTitle(): CinemaTitle {
    const calls = transactionManager.save.mock.calls;
    const lastCall = calls[calls.length - 1] as unknown[];
    return (lastCall.length === 2 ? lastCall[1] : lastCall[0]) as CinemaTitle;
  }

  /** The last audit input, with the manager the transaction handed out. */
  function audit(): CinemaAuditInput {
    const calls = auditWriter.mock.calls;
    const lastCall = calls[calls.length - 1] as [
      unknown,
      unknown,
      CinemaAuditInput,
    ];
    expect(lastCall[1]).toBe(transactionManager);
    return lastCall[2];
  }

  function listWhereSql(): string {
    return queryBuilder.andWhere.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .join(' AND ');
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    auditWriter.mockClear();
    notices.mockReset().mockResolvedValue([]);
    lockedTitle = makeTitle();
    titles = {
      exists: jest.fn().mockResolvedValue(false),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((fields: Partial<CinemaTitle>) => ({ ...fields })),
      createQueryBuilder: jest.fn(),
    };
    queryBuilder = {
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[makeTitle()], 1]),
    };
    titles.createQueryBuilder.mockReturnValue(queryBuilder);
    transactionManager = {
      save: jest.fn((...args: unknown[]) => {
        const entity = (args.length === 2 ? args[1] : args[0]) as CinemaTitle;
        return Promise.resolve({ ...entity, id: entity.id ?? 'title-1' });
      }),
    };
    dataSource = {
      transaction: jest.fn(
        (work: (manager: typeof transactionManager) => unknown) =>
          work(transactionManager),
      ),
    };
    reader = {
      getTitle: jest.fn().mockResolvedValue({ id: 'title-1' }),
      loadTitleForUpdate: jest.fn(() => Promise.resolve(lockedTitle)),
    };
    eventEmitter = { emit: jest.fn() };
    service = new AdminCinemaTitlesService(
      titles as unknown as Repository<CinemaTitle>,
      dataSource as unknown as DataSource,
      reader as unknown as AdminCinemaTitleReader,
      {} as ModAuditService,
      { requestUpload: jest.fn() } as unknown as CinemaService,
      {
        refreshTitle: jest.fn(),
      } as unknown as CinemaReconciliationService,
      {
        createPreviewSession: jest.fn(),
      } as unknown as CinemaPlaybackService,
      eventEmitter as unknown as EventEmitter2,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('creates a draft with a generated slug, numbered on collision', async () => {
    titles.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await service.create(staff, { kind: 'film', title: 'Noite' });
    expect(savedTitle()).toMatchObject({ slug: 'noite-2', status: 'draft' });
    expect(audit()).toMatchObject({
      action: 'cinema_title_created',
      subjectId: 'title-1',
      detail: 'slug=noite-2',
    });
  });

  it('answers 409 cinema_slug_taken for a given slug another title holds', async () => {
    titles.findOne.mockResolvedValue({ id: 'title-9' });
    await expect(
      service.create(staff, { kind: 'film', title: 'Noite', slug: 'noite' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_slug_taken', statusCode: 409 },
    });
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('refuses an event-cover key as the title cover with 422 cinema_upload_wrong_kind', async () => {
    await expect(
      service.create(staff, {
        kind: 'film',
        title: 'Noite',
        coverImageUrl: EVENT_COVER_KEY,
      }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_upload_wrong_kind', statusCode: 422 },
    });
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('refuses a poster key someone else uploaded', async () => {
    await expect(
      service.create(staff, {
        kind: 'film',
        title: 'Noite',
        coverImageUrl: FOREIGN_POSTER_KEY,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('stores an empty cover as null', async () => {
    await service.create(staff, {
      kind: 'film',
      title: 'Noite',
      coverImageUrl: '',
    });
    expect(savedTitle().coverImageUrl).toBeNull();
  });

  it('collapses a /files/ cover address to its key before the checks', async () => {
    const owner = {
      userId: '11111111-1111-4111-8111-111111111111',
      role: 'moderator',
    } as CurrentUserData;
    await service.create(owner, {
      kind: 'film',
      title: 'Noite',
      coverImageUrl: `/files/${FOREIGN_POSTER_KEY}`,
    });
    expect(savedTitle().coverImageUrl).toBe(FOREIGN_POSTER_KEY);
  });

  it('records changed field names only', async () => {
    await service.update(staff, 'title-1', {
      moods: ['tender'],
      directorStatement: 'A letter',
    });
    expect(audit().detail).toBe('fields=moods,directorStatement');
    expect(savedTitle()).toMatchObject({
      moods: ['tender'],
      directorStatement: 'A letter',
    });
  });

  it('writes nothing when every sent field equals the stored value', async () => {
    await service.update(staff, 'title-1', { title: 'Noite', moods: [] });
    expect(transactionManager.save).not.toHaveBeenCalled();
    expect(auditWriter).not.toHaveBeenCalled();
  });

  it('clears a nullable field with null', async () => {
    lockedTitle = makeTitle({ year: 2024 });
    await service.update(staff, 'title-1', { year: null });
    expect(savedTitle().year).toBeNull();
    expect(audit().detail).toBe('fields=year');
  });

  it('answers cinema_slug_taken when another title holds the new slug', async () => {
    titles.findOne.mockResolvedValue({ id: 'title-9' });
    await expect(
      service.update(staff, 'title-1', { slug: 'taken' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_slug_taken', statusCode: 409 },
    });
  });

  it.each([
    [
      { removedAt: NOW, removedReasonCode: 'staff_decision' },
      'cinema_title_removed',
    ],
    [{ status: TitleStatus.Processing }, 'cinema_publish_not_ready'],
    [{ muxPlaybackId: null }, 'cinema_title_no_playable_asset'],
    [{ format: null }, 'cinema_publish_missing_format'],
  ] as [Partial<CinemaTitle>, string][])(
    'refuses to publish %o with %s',
    async (overrides, code) => {
      lockedTitle = makeTitle({ publishedAt: null, ...overrides });
      await expect(service.publish('staff-1', 'title-1')).rejects.toMatchObject(
        { response: { code, statusCode: 409 } },
      );
      expect(auditWriter).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    },
  );

  it('keeps an earlier published_at and emits credit notices after commit', async () => {
    notices.mockResolvedValue(['credit-1']);
    await service.publish('staff-1', 'title-1');
    expect(notices).toHaveBeenCalledWith(transactionManager, {
      titleId: 'title-1',
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith('cinema.credits.visible', {
      creditIds: ['credit-1'],
    });
    expect(lockedTitle.publishedAt).toEqual(EARLIER);
    expect(audit()).toMatchObject({
      action: 'cinema_title_published',
      subjectId: 'title-1',
    });
  });

  it('stamps published_at on a first publish', async () => {
    lockedTitle = makeTitle({ publishedAt: null });
    await service.publish('staff-1', 'title-1');
    expect(savedTitle().publishedAt).toEqual(NOW);
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('stamps first_published_at on the first publish only', async () => {
    lockedTitle = makeTitle({ publishedAt: null, firstPublishedAt: null });
    await service.publish('staff-1', 'title-1');
    expect(savedTitle().firstPublishedAt).toEqual(NOW);
    expect(savedTitle().firstPublishedAt).toEqual(savedTitle().publishedAt);

    await service.unpublish('staff-1', 'title-1');
    expect(lockedTitle.firstPublishedAt).toEqual(NOW);

    jest.setSystemTime(new Date('2026-12-05T10:00:00.000Z'));
    await service.publish('staff-1', 'title-1');
    expect(savedTitle().publishedAt).toEqual(
      new Date('2026-12-05T10:00:00.000Z'),
    );
    expect(savedTitle().firstPublishedAt).toEqual(NOW);
  });

  it('stamps first_published_at from the kept published_at of a title that predates the column', async () => {
    lockedTitle = makeTitle({ publishedAt: EARLIER, firstPublishedAt: null });
    await service.publish('staff-1', 'title-1');
    expect(savedTitle().firstPublishedAt).toEqual(EARLIER);
  });

  it('leaves first_published_at alone on unpublish', async () => {
    lockedTitle = makeTitle({ firstPublishedAt: EARLIER });
    await service.unpublish('staff-1', 'title-1');
    expect(savedTitle().publishedAt).toBeNull();
    expect(savedTitle().firstPublishedAt).toEqual(EARLIER);
  });

  it('unpublishes with an audit, and writes nothing for an unpublished title', async () => {
    await service.unpublish('staff-1', 'title-1');
    expect(savedTitle().publishedAt).toBeNull();
    expect(audit()).toMatchObject({ action: 'cinema_title_unpublished' });
    auditWriter.mockClear();
    await service.unpublish('staff-1', 'title-1');
    expect(auditWriter).not.toHaveBeenCalled();
    expect(reader.getTitle).toHaveBeenCalledTimes(2);
  });

  it('filters removed titles with filter=removed', async () => {
    await service.list({ filter: 'removed' });
    expect(listWhereSql()).toContain('"title"."removed_at" IS NOT NULL');
  });

  it('leaves taken-down titles out of filter=published (the programme picker relies on it)', async () => {
    await service.list({ filter: 'published' });
    expect(listWhereSql()).toContain(visibleCinemaTitleSql('title')); // removed_at IS NULL is part of the rule
    expect(ADMIN_CINEMA_TITLE_FILTER_SQL.published).toContain(
      '"removed_at" IS NULL',
    );
  });

  it('searches the title with wildcards escaped, newest edit first, in the given page size', async () => {
    const result = await service.list({ q: ' 100%_ ', page: 2, pageSize: 10 });
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      '"title"."title" ILIKE :titleSearch',
      { titleSearch: '%100\\%\\_%' },
    );
    expect(queryBuilder.orderBy).toHaveBeenCalledWith(
      'title.updatedAt',
      'DESC',
    );
    expect(queryBuilder.addOrderBy).toHaveBeenCalledWith('title.id', 'DESC');
    expect(queryBuilder.skip).toHaveBeenCalledWith(10);
    expect(queryBuilder.take).toHaveBeenCalledWith(10);
    expect(result).toMatchObject({ total: 1, page: 2, pageSize: 10 });
  });

  it('defaults to every title, 24 per page', async () => {
    const result = await service.list({});
    expect(queryBuilder.andWhere).not.toHaveBeenCalled();
    expect(result.pageSize).toBe(24);
  });
});
