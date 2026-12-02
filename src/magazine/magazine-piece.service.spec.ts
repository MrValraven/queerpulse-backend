import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { CreateCorrectionDto } from './dto/create-correction.dto';
import { CreateLetterDto } from './dto/create-letter.dto';
import { CreatePieceDto } from './dto/create-piece.dto';
import { SubmitPitchDto } from './dto/submit-pitch.dto';
import { TriagePitchDto } from './dto/triage-pitch.dto';
import { UpdateArticleDto } from './dto/update-article.dto';
import { UpdateBylineDto } from './dto/update-byline.dto';
import { UpdatePaymentDto } from './dto/update-payment.dto';
import { UpdatePieceDto } from './dto/update-piece.dto';
import { UpdateRunOrderDto } from './dto/update-run-order.dto';
import {
  ArticleBlock,
  MagazineArticle,
} from './entities/magazine-article.entity';
import { MagazineArticleComment } from './entities/magazine-article-comment.entity';
import { MagazineArticleVersion } from './entities/magazine-article-version.entity';
import { MagazineAuthor } from './entities/magazine-author.entity';
import { MagazineCorrection } from './entities/magazine-correction.entity';
import { MagazineDeck } from './entities/magazine-deck.entity';
import { MagazineIssue } from './entities/magazine-issue.entity';
import { MagazineLetter } from './entities/magazine-letter.entity';
import { MagazinePayment } from './entities/magazine-payment.entity';
import { MagazinePieceEvent } from './entities/magazine-piece-event.entity';
import { MagazinePieceMessage } from './entities/magazine-piece-message.entity';
import { MagazinePiece, PieceCare } from './entities/magazine-piece.entity';
import { MagazinePitch } from './entities/magazine-pitch.entity';
import { MagazineSection } from './entities/magazine-section.entity';
import { MagazinePieceService } from './magazine-piece.service';
import { MagazineIssueAnnouncerService } from './magazine-issue-announcer.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { User, UserRole } from '../users/entities/user.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { MAGAZINE_ERROR_CODE } from './magazine-error-codes';

type RepositoryMock = {
  find: jest.Mock;
  findOne: jest.Mock;
  create: jest.Mock;
  save: jest.Mock;
  remove: jest.Mock;
  count: jest.Mock;
  createQueryBuilder: jest.Mock;
  /** `saveArticleDraftGuarded`'s optimistic-concurrency claim
   *  (`UPDATE ... WHERE id = :id AND version = :baseVersion`). Defaults to
   *  "claimed"; a test that wants the stale-write 409 makes it affect 0 rows. */
  update: jest.Mock;
  /** `deletePiece` removes the piece and its article/versions/comments by
   *  criteria rather than by entity, so the mock needs its own `delete`. */
  delete: jest.Mock;
};

function makeRepositoryMock(): RepositoryMock {
  return {
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((entity: unknown) => entity),
    save: jest.fn((entity: unknown) => Promise.resolve(entity)),
    remove: jest.fn((entity: unknown) => Promise.resolve(entity)),
    count: jest.fn().mockResolvedValue(0),
    createQueryBuilder: jest.fn(),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
  };
}

const PIECE: MagazinePiece = {
  id: 'piece-1',
  format: 'article',
  title: 'On chosen family',
  section: 'Features',
  kind: null,
  stage: 'drafting',
  editorId: 'editor-1',
  writerId: 'writer-1',
  byline: 'Kai Duarte',
  dueOn: null,
  issueId: null,
  articleId: null,
  deckId: null,
  wordTarget: 1500,
  slideTarget: null,
  fresh: false,
  pitchId: null,
  orderIndex: null,
  pages: null,
  laidOut: false,
  art: 'none',
  contentsBlurb: '',
  brief: null,
  care: null,
  createdAt: new Date('2026-08-01T00:00:00.000Z'),
  updatedAt: new Date('2026-08-01T00:00:00.000Z'),
};

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user-1',
    role: UserRole.Member,
    ...overrides,
  } as unknown as User;
}

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    userId: 'user-1',
    slug: 'user-1',
    firstName: 'Ana',
    lastName: 'Silva',
    avatarUrl: null,
    ...overrides,
  } as unknown as Profile;
}

const ARTICLE: MagazineArticle = {
  id: 'article-1',
  slug: 'on-chosen-family',
  title: 'On chosen family',
  dek: '',
  body: '',
  standfirst: '',
  kicker: '',
  section: 'Features',
  role: '',
  metaDescription: '',
  socialImage: '',
  canonicalUrl: '',
  heroImageKey: '',
  contentNotes: [],
  blocks: [],
  authorId: 'author-1',
  issueId: null,
  tags: [],
  readMinutes: 1,
  publishedAt: null,
  // CON-16 — a piece that has never left `live`, in the language it was
  // written in. What every row looked like before the lifecycle and
  // translation columns existed.
  lifecycle: 'live',
  lifecycleNote: '',
  lifecycleChangedAt: null,
  reviewDueOn: null,
  supersededByArticleId: null,
  locale: 'en',
  translationOfArticleId: null,
  translatorAuthorId: null,
  version: 0,
  createdAt: new Date('2026-08-01T00:00:00.000Z'),
  updatedAt: new Date('2026-08-01T00:00:00.000Z'),
};

const ISSUE: MagazineIssue = {
  id: 'issue-1',
  number: '05',
  title: 'The Belonging Issue',
  dek: '',
  publishedOn: '',
  // PRD-106 — nullable by default; an editor sets it on the production page.
  submissionDeadline: null,
  // Nullable by default; the desk header shows no countdown until it is set.
  closesOn: null,
  coverUrl: null,
  theme: 'Belonging',
  runOrder: [],
  digest: [],
  coverlines: [],
  digestSendOnPublish: false,
  digestSentAt: null,
  // ENG-110 — this fixture issue has never shipped.
  lastShip: null,
  createdAt: new Date('2026-08-01T00:00:00.000Z'),
  updatedAt: new Date('2026-08-01T00:00:00.000Z'),
};

/** A `PieceCare` record with every publish-gate item settled. */
const PAST_GATE_CARE: PieceCare = {
  subjects: [],
  contentNotes: ['All good.'],
  flags: [],
  read: {
    reader: 'Alex',
    role: 'sensitivity reader',
    status: 'done',
    askedOn: '2026-07-01',
    dueOn: '2026-07-10',
    checks: [],
  },
};

const PITCH: MagazinePitch = {
  id: 'pitch-1',
  title: 'A piece about queer nightlife',
  from: 'Sofia Andrade',
  note: 'Would love to write about this.',
  tags: ['Nightlife'],
  suggestFormat: 'article',
  status: 'waiting',
  fresh: true,
  issueId: null,
  passTemplate: null,
  passNote: null,
  submitterId: null,
  storySubmissionId: null,
  returnedAt: null,
  createdAt: new Date('2026-08-01T00:00:00.000Z'),
};

/** The grouped `MAX(created_at)` query behind a list row's `stageEnteredAt`. */
function makeStageEntryQueryBuilder(
  rows: { pieceId: string; enteredAt: Date | string }[],
) {
  return {
    innerJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(rows),
  };
}

describe('MagazinePieceService', () => {
  let service: MagazinePieceService;
  let pieces: RepositoryMock;
  let pitches: RepositoryMock;
  let pieceEvents: RepositoryMock;
  let pieceMessages: RepositoryMock;
  let sections: RepositoryMock;
  let payments: RepositoryMock;
  let letters: RepositoryMock;
  let corrections: RepositoryMock;
  let articles: RepositoryMock;
  let articleComments: RepositoryMock;
  let articleVersions: RepositoryMock;
  let authors: RepositoryMock;
  let decks: RepositoryMock;
  let issues: RepositoryMock;
  let staffRoles: RepositoryMock;
  let users: RepositoryMock;
  let profiles: RepositoryMock;
  let transactionManager: { getRepository: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let notifications: { create: jest.Mock };
  let issueAnnouncer: { announceIssueIfDue: jest.Mock };

  beforeEach(async () => {
    pieces = makeRepositoryMock();
    pitches = makeRepositoryMock();
    pieceEvents = makeRepositoryMock();
    pieceMessages = makeRepositoryMock();
    sections = makeRepositoryMock();
    payments = makeRepositoryMock();
    letters = makeRepositoryMock();
    corrections = makeRepositoryMock();
    articles = makeRepositoryMock();
    articleComments = makeRepositoryMock();
    articleVersions = makeRepositoryMock();
    authors = makeRepositoryMock();
    decks = makeRepositoryMock();
    issues = makeRepositoryMock();
    staffRoles = makeRepositoryMock();
    users = makeRepositoryMock();
    profiles = makeRepositoryMock();

    // The commission/ship flows run inside `dataSource.transaction`,
    // resolving per-entity repos off the transactional `EntityManager` —
    // route each `manager.getRepository(Entity)` call back to the same
    // mocks so assertions can inspect them regardless of which path wrote
    // to them.
    transactionManager = {
      getRepository: jest.fn((entity: unknown) => {
        if (entity === MagazinePiece) return pieces;
        if (entity === MagazinePitch) return pitches;
        if (entity === MagazinePieceEvent) return pieceEvents;
        if (entity === MagazineArticle) return articles;
        if (entity === MagazineDeck) return decks;
        if (entity === MagazineIssue) return issues;
        if (entity === MagazinePayment) return payments;
        if (entity === MagazineAuthor) return authors;
        return sections;
      }),
    };
    dataSource = {
      transaction: jest
        .fn()
        .mockImplementation(
          (
            runInTransaction: (
              manager: typeof transactionManager,
            ) => Promise<unknown>,
          ) => runInTransaction(transactionManager),
        ),
    };
    notifications = { create: jest.fn().mockResolvedValue(null) };
    issueAnnouncer = { announceIssueIfDue: jest.fn().mockResolvedValue(false) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MagazinePieceService,
        { provide: getRepositoryToken(MagazinePiece), useValue: pieces },
        { provide: getRepositoryToken(MagazinePitch), useValue: pitches },
        {
          provide: getRepositoryToken(MagazinePieceEvent),
          useValue: pieceEvents,
        },
        {
          provide: getRepositoryToken(MagazinePieceMessage),
          useValue: pieceMessages,
        },
        { provide: getRepositoryToken(MagazineSection), useValue: sections },
        { provide: getRepositoryToken(MagazinePayment), useValue: payments },
        { provide: getRepositoryToken(MagazineLetter), useValue: letters },
        {
          provide: getRepositoryToken(MagazineCorrection),
          useValue: corrections,
        },
        { provide: getRepositoryToken(MagazineArticle), useValue: articles },
        {
          provide: getRepositoryToken(MagazineArticleComment),
          useValue: articleComments,
        },
        {
          provide: getRepositoryToken(MagazineArticleVersion),
          useValue: articleVersions,
        },
        { provide: getRepositoryToken(MagazineAuthor), useValue: authors },
        { provide: getRepositoryToken(MagazineDeck), useValue: decks },
        { provide: getRepositoryToken(MagazineIssue), useValue: issues },
        { provide: getRepositoryToken(UserStaffRole), useValue: staffRoles },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: DataSource, useValue: dataSource },
        { provide: NotificationsService, useValue: notifications },
        { provide: MagazineIssueAnnouncerService, useValue: issueAnnouncer },
      ],
    }).compile();

    // `loadStageEnteredAt`'s grouped query, which every list read runs. Empty
    // by default (every piece falls back to createdAt); a test that wants a
    // stage-entry event overrides it with its own rows.
    pieceEvents.createQueryBuilder.mockReturnValue(
      makeStageEntryQueryBuilder([]),
    );

    // Real `CreateDateColumn` / `UpdateDateColumn` values are filled by the
    // database on insert, so a piece the service builds with `create()` and
    // saves comes back carrying both timestamps. `deriveStageEnteredAt` reads
    // them when the trail has no stage-entry event, so the mock stamps them
    // the way the insert would. `create()` stays an in-memory stub otherwise.
    pieces.create.mockImplementation((entity: Partial<MagazinePiece>) => ({
      createdAt: new Date('2026-08-10T00:00:00.000Z'),
      updatedAt: new Date('2026-08-10T00:00:00.000Z'),
      ...entity,
    }));

    service = module.get(MagazinePieceService);
    // The article-draft response resolves stored image keys through
    // `toImageUrl`, which throws `Service temporarily unavailable` when the
    // base was never wired. Only storage-key fixtures reach it (the M1
    // foreign-upload cases).
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  describe('createPiece', () => {
    it('flips a linked pitch to commissioned and records a commissioned event', async () => {
      const pitch = { ...PITCH };
      pitches.findOne.mockResolvedValue(pitch);
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-1';
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([
        {
          id: 'event-1',
          pieceId: 'piece-1',
          actorId: 'editor-1',
          action: 'commissioned',
          detail: null,
          createdAt: new Date('2026-08-10T00:00:00.000Z'),
        } as MagazinePieceEvent,
      ]);

      const dto: CreatePieceDto = {
        format: 'article',
        title: 'A feature',
        section: 'Features',
        editorId: 'editor-1',
        pitchId: 'pitch-1',
      };

      const result = await service.createPiece(dto, 'editor-1');

      expect(pitch.status).toBe('commissioned');
      expect(pitches.save).toHaveBeenCalledWith(pitch);
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          actorId: 'editor-1',
          action: 'commissioned',
        }),
      );
      expect(result.id).toBe('piece-1');
      expect(result.audit).toHaveLength(1);
    });

    it('starts a self-written piece at drafting and records started_writing', async () => {
      let saved: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        saved = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      // Editor and writer are the same person: no brief goes out, so there is
      // nothing to wait for before drafting begins.
      const dto: CreatePieceDto = {
        format: 'article',
        title: 'Untitled piece',
        section: 'Community',
        editorId: 'editor-1',
        writerId: 'editor-1',
      };

      await service.createPiece(dto, 'editor-1');

      expect(saved?.stage).toBe('drafting');
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-2',
          actorId: 'editor-1',
          action: 'started_writing',
        }),
      );
    });

    // PRD-439: the commission modal's angle and fee used to be dropped.
    it('opens the brief with the typed angle and saves the fee amount as a payment row', async () => {
      let saved: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-3';
        saved = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      const dto: CreatePieceDto = {
        format: 'article',
        title: 'A feature',
        section: 'Features',
        editorId: 'editor-1',
        writerId: 'writer-1',
        angle: '  The last queer bookshop in town  ',
        fee: '150,50',
      };
      await service.createPiece(dto, 'editor-1');

      expect(saved?.brief?.angle).toBe('The last queer bookshop in town');
      expect(saved?.brief?.commissionedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(payments.save).toHaveBeenCalledWith({
        pieceId: 'piece-3',
        currency: 'EUR',
        feeAmount: '150.50',
        feeText: null,
      });
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-3',
          actorId: 'editor-1',
          action: 'payment_updated',
        }),
      );
    });

    it('keeps a fee that is not an amount as the payment text', async () => {
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-3';
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      await service.createPiece(
        {
          format: 'article',
          title: 'A feature',
          section: 'Features',
          editorId: 'editor-1',
          fee: 'TBD',
        },
        'editor-1',
      );

      expect(payments.save).toHaveBeenCalledWith({
        pieceId: 'piece-3',
        currency: 'EUR',
        feeAmount: null,
        feeText: 'TBD',
      });
    });

    it('writes no brief and no payment row when the angle and fee are blank', async () => {
      let saved: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-3';
        saved = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      await service.createPiece(
        {
          format: 'article',
          title: 'A feature',
          section: 'Features',
          editorId: 'editor-1',
          angle: '  ',
          fee: '',
        },
        'editor-1',
      );

      expect(saved?.brief ?? null).toBeNull();
      expect(payments.save).not.toHaveBeenCalled();
    });
  });

  describe('updatePiece', () => {
    it('records a stage_changed event when the stage moves', async () => {
      const piece = { ...PIECE };
      pieces.findOne.mockResolvedValue(piece);
      pieceEvents.find.mockResolvedValue([]);

      const dto: UpdatePieceDto = { stage: 'in_review' };
      await service.updatePiece('piece-1', dto, 'editor-1');

      expect(piece.stage).toBe('in_review');
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          actorId: 'editor-1',
          action: 'stage_changed',
          detail: 'in_review',
        }),
      );
    });

    it('propagates BadRequestException from validatePieceBrief on a malformed brief', async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });

      const dto: UpdatePieceDto = { brief: { angle: 'missing fields' } };
      await expect(
        service.updatePiece('piece-1', dto, 'editor-1'),
      ).rejects.toMatchObject({
        constructor: BadRequestException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_BRIEF_INVALID },
      });
      expect(pieces.save).not.toHaveBeenCalled();
    });

    // A published piece leaves `published` only through the real
    // unpublish path (`unpublishPiece`), which also clears the live
    // article/deck `publishedAt`. A plain stage PATCH must not do that
    // silently.
    it('refuses a stage PATCH on a published piece with a 409 and saves nothing', async () => {
      const piece = { ...PIECE, stage: 'published' as const };
      pieces.findOne.mockResolvedValue(piece);

      const dto: UpdatePieceDto = { stage: 'ready' };
      await expect(
        service.updatePiece('piece-1', dto, 'editor-1'),
      ).rejects.toMatchObject({
        constructor: ConflictException,
        response: {
          code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_PUBLISHED_STAGE_LOCKED,
        },
      });
      expect(pieces.save).not.toHaveBeenCalled();
      expect(pieceEvents.create).not.toHaveBeenCalled();
    });

    it('still patches other fields on a published piece', async () => {
      const piece = { ...PIECE, stage: 'published' as const };
      pieces.findOne.mockResolvedValue(piece);
      pieceEvents.find.mockResolvedValue([]);

      const dto: UpdatePieceDto = { title: 'On chosen family, revisited' };
      const result = await service.updatePiece('piece-1', dto, 'editor-1');

      expect(piece.title).toBe('On chosen family, revisited');
      expect(piece.stage).toBe('published');
      expect(pieces.save).toHaveBeenCalledWith(piece);
      expect(result.title).toBe('On chosen family, revisited');
    });

    // ENG-460: a piece whose content carries a publish date (scheduled, or
    // live while not yet settled at `published`) is in front of readers on
    // the strength of its gate, so the desk may not move its stage or reopen
    // its care gate until it is unpublished.
    describe('on a piece with a publish date', () => {
      const SCHEDULED_PIECE: MagazinePiece = {
        ...PIECE,
        stage: 'ready',
        articleId: 'article-1',
        care: PAST_GATE_CARE,
      };

      beforeEach(() => {
        articles.findOne.mockResolvedValue({
          ...ARTICLE,
          publishedAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        });
        pieceEvents.find.mockResolvedValue([]);
      });

      async function scheduledRefusal(dto: UpdatePieceDto): Promise<unknown> {
        return service.updatePiece('piece-1', dto, 'editor-1').then(
          () => null,
          (rejection: unknown) => rejection,
        );
      }

      it('refuses a stage move on a scheduled piece with magazine_piece_scheduled and saves nothing', async () => {
        pieces.findOne.mockResolvedValue({ ...SCHEDULED_PIECE });

        const error = await scheduledRefusal({ stage: 'edit' });

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).getResponse()).toEqual({
          message:
            'This piece has a publish date. Unpublish it from the piece record to change its stage.',
          code: 'magazine_piece_scheduled',
        });
        expect(pieces.save).not.toHaveBeenCalled();
        expect(pieceEvents.create).not.toHaveBeenCalled();
      });

      it('refuses a care patch that reopens the gate on a scheduled piece', async () => {
        pieces.findOne.mockResolvedValue({ ...SCHEDULED_PIECE });

        const error = await scheduledRefusal({
          care: { ...PAST_GATE_CARE, contentNotes: [] },
        });

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).getResponse()).toEqual({
          message:
            'This piece has a publish date. Unpublish it from the piece record before reopening its care record.',
          code: 'magazine_piece_scheduled',
        });
        expect(pieces.save).not.toHaveBeenCalled();
      });

      it('accepts a care patch that keeps the gate clear', async () => {
        const piece = { ...SCHEDULED_PIECE };
        pieces.findOne.mockResolvedValue(piece);
        const clearCare: PieceCare = {
          ...PAST_GATE_CARE,
          contentNotes: ['All good.', 'Mentions a hospital stay.'],
        };

        await service.updatePiece('piece-1', { care: clearCare }, 'editor-1');

        expect(piece.care).toEqual(clearCare);
        expect(pieces.save).toHaveBeenCalledWith(piece);
      });

      // No scheduled job settles a Ready piece whose date passed, so its
      // content is live while the desk still reads it as Ready.
      describe('whose content is already live', () => {
        beforeEach(() => {
          articles.findOne.mockResolvedValue({
            ...ARTICLE,
            publishedAt: new Date('2026-08-01T09:00:00.000Z'),
          });
        });

        it('refuses a stage move on a live Ready piece', async () => {
          pieces.findOne.mockResolvedValue({ ...SCHEDULED_PIECE });

          const error = await scheduledRefusal({ stage: 'layout' });

          expect(error).toBeInstanceOf(ConflictException);
          expect((error as ConflictException).getResponse()).toEqual(
            expect.objectContaining({ code: 'magazine_piece_scheduled' }),
          );
          expect(pieces.save).not.toHaveBeenCalled();
        });

        it('refuses a gate-opening care patch on a live Ready piece', async () => {
          pieces.findOne.mockResolvedValue({ ...SCHEDULED_PIECE });

          const error = await scheduledRefusal({ care: null });

          expect(error).toBeInstanceOf(ConflictException);
          expect((error as ConflictException).getResponse()).toEqual(
            expect.objectContaining({ code: 'magazine_piece_scheduled' }),
          );
          expect(pieces.save).not.toHaveBeenCalled();
        });

        it('keeps the care record of a piece settled at published editable', async () => {
          const piece = { ...SCHEDULED_PIECE, stage: 'published' as const };
          pieces.findOne.mockResolvedValue(piece);

          await service.updatePiece('piece-1', { care: null }, 'editor-1');

          expect(piece.care).toBeNull();
          expect(pieces.save).toHaveBeenCalledWith(piece);
        });
      });

      it('moves the stage of a piece with no publish date', async () => {
        articles.findOne.mockResolvedValue({ ...ARTICLE, publishedAt: null });
        const piece = { ...SCHEDULED_PIECE };
        pieces.findOne.mockResolvedValue(piece);

        await service.updatePiece('piece-1', { stage: 'layout' }, 'editor-1');

        expect(piece.stage).toBe('layout');
      });
    });
  });

  describe('getPieceById', () => {
    it('throws NotFoundException when the piece does not exist', async () => {
      pieces.findOne.mockResolvedValue(null);
      await expect(service.getPieceById('missing')).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
      });
    });
  });

  describe('triagePitch', () => {
    it("sets status 'passed' and stores the pass template/note on a pass verdict", async () => {
      pitches.findOne
        .mockResolvedValueOnce({ ...PITCH })
        .mockResolvedValueOnce({
          ...PITCH,
          status: 'passed' as const,
          passTemplate: 'not-a-fit',
          passNote: 'Doesn’t fit an upcoming issue.',
        });

      const dto: TriagePitchDto = {
        verdict: 'pass',
        passTemplate: 'not-a-fit',
        passNote: 'Doesn’t fit an upcoming issue.',
      };
      const result = await service.triagePitch('pitch-1', dto, 'editor-1');

      // ENG-462: a conditional update that only an open pitch satisfies.
      expect(pitches.update).toHaveBeenCalledWith(
        { id: 'pitch-1', status: In(['waiting', 'maybe']) },
        {
          status: 'passed',
          passTemplate: 'not-a-fit',
          passNote: 'Doesn’t fit an upcoming issue.',
        },
      );
      expect(pitches.save).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'passed' });
    });

    it('answers 409 when a pass lands on a pitch another editor already commissioned', async () => {
      pitches.findOne.mockResolvedValue({
        ...PITCH,
        status: 'commissioned' as const,
      });
      pitches.update.mockResolvedValueOnce({ affected: 0 });

      const error: unknown = await service
        .triagePitch('pitch-1', { verdict: 'pass' }, 'editor-1')
        .then(
          () => null,
          (rejection: unknown) => rejection,
        );

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual(
        expect.objectContaining({ code: 'magazine_pitch_already_triaged' }),
      );
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('answers 409 when a maybe lands on a pitch already commissioned', async () => {
      pitches.findOne.mockResolvedValue({
        ...PITCH,
        status: 'commissioned' as const,
      });
      pitches.update.mockResolvedValueOnce({ affected: 0 });

      await expect(
        service.triagePitch('pitch-1', { verdict: 'maybe' }, 'editor-1'),
      ).rejects.toMatchObject({
        constructor: ConflictException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PITCH_ALREADY_TRIAGED },
      });
    });

    it('rings the submitter of a workspace pitch when it is passed on, with no actor', async () => {
      const workspacePitch = { ...PITCH, from: '', submitterId: 'writer-9' };
      pitches.findOne
        .mockResolvedValueOnce(workspacePitch)
        .mockResolvedValueOnce({
          ...workspacePitch,
          status: 'passed' as const,
        });

      await service.triagePitch('pitch-1', { verdict: 'pass' }, 'editor-1');

      expect(notifications.create).toHaveBeenCalledWith(
        'writer-9',
        NotificationType.MagazinePitchPassed,
        { source: 'magazine', pitchId: 'pitch-1', title: PITCH.title },
      );
    });

    it('sends no pass bell for a pitch that came from a story submission', async () => {
      const storyPitch = {
        ...PITCH,
        from: '',
        submitterId: 'writer-9',
        storySubmissionId: 'submission-1',
      };
      pitches.findOne
        .mockResolvedValueOnce(storyPitch)
        .mockResolvedValueOnce({ ...storyPitch, status: 'passed' as const });

      await service.triagePitch('pitch-1', { verdict: 'pass' }, 'editor-1');

      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('keeps the pass when the submitter bell fails', async () => {
      const workspacePitch = { ...PITCH, from: '', submitterId: 'writer-9' };
      pitches.findOne
        .mockResolvedValueOnce(workspacePitch)
        .mockResolvedValueOnce({
          ...workspacePitch,
          status: 'passed' as const,
        });
      notifications.create.mockRejectedValueOnce(new Error('bell down'));

      const result = await service.triagePitch(
        'pitch-1',
        { verdict: 'pass' },
        'editor-1',
      );

      expect(result).toMatchObject({ status: 'passed' });
    });

    it('creates a piece from the pitch inside a transaction on a commission verdict', async () => {
      const pitch = { ...PITCH };
      pitches.findOne.mockResolvedValue(pitch);
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      const dto: TriagePitchDto = {
        verdict: 'commission',
        editorId: 'editor-1',
        section: 'Features',
      };
      const result = await service.triagePitch('pitch-1', dto, 'editor-1');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(pitch.status).toBe('commissioned');
      expect(result).toMatchObject({
        id: 'piece-2',
        title: PITCH.title,
        byline: PITCH.from,
      });
    });

    it('rejects re-commissioning a pitch that was already triaged, without creating a second piece', async () => {
      const alreadyCommissioned = { ...PITCH, status: 'commissioned' as const };
      pitches.findOne.mockResolvedValue(alreadyCommissioned);

      const dto: TriagePitchDto = {
        verdict: 'commission',
        editorId: 'editor-1',
        section: 'Features',
      };

      await expect(
        service.triagePitch('pitch-1', dto, 'editor-1'),
      ).rejects.toMatchObject({
        constructor: ConflictException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PITCH_ALREADY_TRIAGED },
      });
      expect(pieces.save).not.toHaveBeenCalled();
      expect(pitches.save).not.toHaveBeenCalled();
    });

    // PRD-123 — the whole bug in one test. A pitch sent from inside the
    // platform carries `submitterId` and an EMPTY `from`; commissioning used to
    // hard-code `writerId: null` and copy that empty string onto the byline, so
    // the piece never reached the pitcher's assignments and shipped nameless.
    it('makes the submitter of an internal pitch the writer, with their resolved name as the byline', async () => {
      const internalPitch = {
        ...PITCH,
        from: '',
        submitterId: 'writer-9',
      };
      pitches.findOne.mockResolvedValue(internalPitch);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'writer-9',
          firstName: 'Sara',
          lastName: 'Nunes',
        }),
      ]);
      let savedPiece: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        savedPiece = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      const dto: TriagePitchDto = {
        verdict: 'commission',
        editorId: 'editor-1',
        section: 'Features',
      };
      await service.triagePitch('pitch-1', dto, 'editor-1');

      expect(savedPiece?.writerId).toBe('writer-9');
      expect(savedPiece?.byline).toBe('Sara Nunes');
    });

    // PRD-121 rides along: a writer only found out they had been commissioned
    // by opening the workspace on a hunch.
    it('rings the commissioned writer', async () => {
      const internalPitch = {
        ...PITCH,
        from: '',
        submitterId: 'writer-9',
      };
      pitches.findOne.mockResolvedValue(internalPitch);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'writer-9',
          firstName: 'Sara',
          lastName: 'Nunes',
        }),
      ]);
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      const dto: TriagePitchDto = {
        verdict: 'commission',
        editorId: 'editor-1',
        section: 'Features',
      };
      await service.triagePitch('pitch-1', dto, 'editor-1');

      expect(notifications.create).toHaveBeenCalledWith(
        'writer-9',
        NotificationType.MagazinePieceCommissioned,
        expect.objectContaining({ pieceId: 'piece-2', actorId: 'editor-1' }),
        'editor-1',
      );
    });

    // An external pitch has no account behind it, so it must keep behaving
    // exactly as it did: no writer, and the free text the editor typed.
    it('leaves an external pitch with no writer and its typed `from` as the byline', async () => {
      pitches.findOne.mockResolvedValue({ ...PITCH });
      let savedPiece: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        savedPiece = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      const dto: TriagePitchDto = {
        verdict: 'commission',
        editorId: 'editor-1',
        section: 'Features',
      };
      await service.triagePitch('pitch-1', dto, 'editor-1');

      expect(savedPiece?.writerId).toBeNull();
      expect(savedPiece?.byline).toBe(PITCH.from);
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // PRD-439: the commission modal's writer picker reaches an external pitch.
    it('makes the picked writer the writer of an external pitch and rings them', async () => {
      pitches.findOne.mockResolvedValue({ ...PITCH });
      let savedPiece: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        savedPiece = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      const dto: TriagePitchDto = {
        verdict: 'commission',
        editorId: 'editor-1',
        section: 'Features',
        writerId: 'writer-5',
      };
      await service.triagePitch('pitch-1', dto, 'editor-1');

      expect(savedPiece?.writerId).toBe('writer-5');
      expect(savedPiece?.byline).toBe(PITCH.from);
      expect(notifications.create).toHaveBeenCalledWith(
        'writer-5',
        NotificationType.MagazinePieceCommissioned,
        expect.objectContaining({ pieceId: 'piece-2' }),
        'editor-1',
      );
    });

    // The editor picked a writer in the Commission modal for a pitch with no
    // account behind it. The byline should read as that writer's resolved
    // name, replacing the free text the editor typed into `from`.
    it("gives an external pitch commissioned to a picked writer that writer's name as the byline", async () => {
      pitches.findOne.mockResolvedValue({ ...PITCH });
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'writer-5',
          firstName: 'Marta',
          lastName: 'Reis',
        }),
      ]);
      let savedPiece: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        savedPiece = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      const dto: TriagePitchDto = {
        verdict: 'commission',
        editorId: 'editor-1',
        section: 'Features',
        writerId: 'writer-5',
      };
      await service.triagePitch('pitch-1', dto, 'editor-1');

      expect(savedPiece?.writerId).toBe('writer-5');
      expect(savedPiece?.byline).toBe('Marta Reis');
    });

    it('keeps the submitter of an internal pitch as its writer over a picked writer', async () => {
      pitches.findOne.mockResolvedValue({
        ...PITCH,
        from: '',
        submitterId: 'writer-9',
      });
      let savedPiece: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        savedPiece = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      await service.triagePitch(
        'pitch-1',
        {
          verdict: 'commission',
          editorId: 'editor-1',
          section: 'Features',
          writerId: 'writer-5',
        },
        'editor-1',
      );

      expect(savedPiece?.writerId).toBe('writer-9');
    });

    it('opens the brief with the angle and saves a payment row with the fee amount', async () => {
      pitches.findOne.mockResolvedValue({ ...PITCH });
      let savedPiece: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        savedPiece = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      await service.triagePitch(
        'pitch-1',
        {
          verdict: 'commission',
          editorId: 'editor-1',
          section: 'Features',
          angle: '  Who keeps the nightlife safe  ',
          fee: '€400',
        },
        'editor-1',
      );

      expect(savedPiece?.brief?.angle).toBe('Who keeps the nightlife safe');
      expect(savedPiece?.brief?.commissionedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(transactionManager.getRepository).toHaveBeenCalledWith(
        MagazinePayment,
      );
      expect(payments.save).toHaveBeenCalledWith({
        pieceId: 'piece-2',
        currency: 'EUR',
        feeAmount: '400',
        feeText: null,
      });
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-2',
          action: 'payment_updated',
        }),
      );
    });

    it('keeps a fee that is not an amount as the payment text', async () => {
      pitches.findOne.mockResolvedValue({ ...PITCH });
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      await service.triagePitch(
        'pitch-1',
        {
          verdict: 'commission',
          editorId: 'editor-1',
          section: 'Features',
          fee: 'Half on filing, half on publication',
        },
        'editor-1',
      );

      expect(payments.save).toHaveBeenCalledWith({
        pieceId: 'piece-2',
        currency: 'EUR',
        feeAmount: null,
        feeText: 'Half on filing, half on publication',
      });
    });

    it('writes no brief and no payment row when the angle and fee are blank', async () => {
      pitches.findOne.mockResolvedValue({ ...PITCH });
      let savedPiece: MagazinePiece | undefined;
      pieces.save.mockImplementation((entity: MagazinePiece) => {
        entity.id = 'piece-2';
        savedPiece = entity;
        return Promise.resolve(entity);
      });
      pieceEvents.find.mockResolvedValue([]);

      await service.triagePitch(
        'pitch-1',
        {
          verdict: 'commission',
          editorId: 'editor-1',
          section: 'Features',
          angle: '   ',
          fee: '  ',
        },
        'editor-1',
      );

      expect(savedPiece?.brief).toBeNull();
      expect(payments.save).not.toHaveBeenCalled();
    });

    it('answers 409 and creates no piece when a pass claims the pitch mid-commission', async () => {
      // Both reads see an open pitch; the conditional claim finds it gone.
      pitches.findOne.mockResolvedValue({ ...PITCH });
      pitches.update.mockResolvedValueOnce({ affected: 0 });

      const error: unknown = await service
        .triagePitch(
          'pitch-1',
          { verdict: 'commission', editorId: 'editor-1', section: 'Features' },
          'editor-1',
        )
        .then(
          () => null,
          (rejection: unknown) => rejection,
        );

      expect(pitches.update).toHaveBeenCalledWith(
        { id: 'pitch-1', status: In(['waiting', 'maybe']) },
        { status: 'commissioned' },
      );
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual(
        expect.objectContaining({ code: 'magazine_pitch_already_triaged' }),
      );
      expect(pieces.save).not.toHaveBeenCalled();
      expect(payments.save).not.toHaveBeenCalled();
    });

    it('answers the already-triaged 409 with its code on a second commission', async () => {
      pitches.findOne.mockResolvedValue({
        ...PITCH,
        status: 'passed' as const,
      });

      const error: unknown = await service
        .triagePitch(
          'pitch-1',
          { verdict: 'commission', editorId: 'editor-1', section: 'Features' },
          'editor-1',
        )
        .then(
          () => null,
          (rejection: unknown) => rejection,
        );

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual(
        expect.objectContaining({ code: 'magazine_pitch_already_triaged' }),
      );
    });
  });

  describe('listPitches', () => {
    // PRD-123 — the inbox side of the same bug: the pitch list printed a blank
    // byline for every pitch submitted from inside the platform.
    it('resolves the submitter of an internal pitch into the displayed `from`', async () => {
      pitches.find.mockResolvedValue([
        { ...PITCH, from: '', submitterId: 'writer-9' },
      ]);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'writer-9',
          firstName: 'Sara',
          lastName: 'Nunes',
        }),
      ]);

      const result = await service.listPitches();

      expect(result[0]?.from).toBe('Sara Nunes');
      expect(result[0]?.submitterId).toBe('writer-9');
    });

    // The common case is an inbox of external pitches. Resolving names there
    // would load the whole editor directory for nothing.
    it('runs no name lookup when no pitch has a submitter', async () => {
      pitches.find.mockResolvedValue([{ ...PITCH }]);

      const result = await service.listPitches();

      expect(result[0]?.from).toBe(PITCH.from);
      expect(profiles.find).not.toHaveBeenCalled();
      expect(staffRoles.find).not.toHaveBeenCalled();
    });
  });

  describe('deletePiece', () => {
    // ENG-113. Deleting a mis-commissioned piece used to strand its pitch at
    // `commissioned`, and `listPitches` returns only waiting/maybe, so the
    // pitch left the inbox for good and could never be triaged again.
    it('returns the originating pitch to the inbox and marks it as returned', async () => {
      pieces.findOne.mockResolvedValue({
        ...PIECE,
        articleId: null,
        deckId: null,
        pitchId: 'pitch-1',
      });

      await service.deletePiece('piece-1', 'editor-1');

      expect(pitches.update).toHaveBeenCalledWith(
        { id: 'pitch-1' },
        expect.objectContaining({
          status: 'waiting',
          returnedAt: expect.any(Date) as unknown,
        }),
      );
    });

    it('touches no pitch when the piece was never commissioned from one', async () => {
      pieces.findOne.mockResolvedValue({
        ...PIECE,
        articleId: null,
        deckId: null,
        pitchId: null,
      });

      await service.deletePiece('piece-1', 'editor-1');

      expect(pitches.update).not.toHaveBeenCalled();
    });
  });

  describe('getPieceRecordFull', () => {
    it('throws NotFoundException when the piece does not exist', async () => {
      pieces.findOne.mockResolvedValue(null);
      await expect(service.getPieceRecordFull('missing')).rejects.toMatchObject(
        {
          constructor: NotFoundException,
          response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
        },
      );
    });

    it('returns a null payment when none has been recorded yet', async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });
      pieceEvents.find.mockResolvedValue([]);
      payments.findOne.mockResolvedValue(null);
      letters.find.mockResolvedValue([]);
      corrections.find.mockResolvedValue([]);

      const result = await service.getPieceRecordFull('piece-1');

      expect(result.payment).toBeNull();
      expect(result.letters).toEqual([]);
      expect(result.corrections).toEqual([]);
    });
  });

  describe('upsertPayment', () => {
    it('throws NotFoundException when the piece does not exist', async () => {
      pieces.findOne.mockResolvedValue(null);
      const dto: UpdatePaymentDto = { fee: '420' };
      await expect(
        service.upsertPayment('missing', dto, 'editor-1'),
      ).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
      });
    });

    it('creates the payment row when none exists yet', async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });
      payments.findOne.mockResolvedValue(null);

      const dto: UpdatePaymentDto = { fee: '420', invoice: 'INV-2026-084' };
      const result = await service.upsertPayment('piece-1', dto, 'editor-1');

      expect(payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ pieceId: 'piece-1', feeAmount: '420' }),
      );
      expect(payments.save).toHaveBeenCalled();
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          actorId: 'editor-1',
          action: 'payment_updated',
        }),
      );
      expect(result.fee).toBe('420');
      expect(result.invoice).toBe('INV-2026-084');
    });

    it("stamps paidOn on a first-time create when status is 'paid'", async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });
      payments.findOne.mockResolvedValue(null);

      const dto: UpdatePaymentDto = { fee: '1', status: 'paid' };
      const result = await service.upsertPayment('piece-1', dto, 'editor-1');

      expect(result.paidOn).not.toBeNull();
      expect(result.paidOn).not.toBeUndefined();
    });

    it('updates the existing payment row instead of creating a second one', async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });
      const existingPayment: MagazinePayment = {
        id: 'payment-1',
        pieceId: 'piece-1',
        currency: 'EUR',
        feeAmount: '420.00',
        feeText: null,
        expensesAmount: null,
        expensesText: null,
        invoice: null,
        filedOn: null,
        terms: '21 days',
        dueOn: null,
        status: 'agreed',
        paidOn: null,
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        updatedAt: new Date('2026-08-01T00:00:00.000Z'),
      };
      payments.findOne.mockResolvedValue(existingPayment);

      const dto: UpdatePaymentDto = { status: 'approved_unpaid' };
      const result = await service.upsertPayment('piece-1', dto, 'editor-1');

      expect(payments.create).not.toHaveBeenCalled();
      expect(payments.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'payment-1', status: 'approved_unpaid' }),
      );
      expect(result.status).toBe('approved_unpaid');
    });

    it("stamps paidOn with today's date when status moves to 'paid' without one", async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });
      const existingPayment: MagazinePayment = {
        id: 'payment-1',
        pieceId: 'piece-1',
        currency: 'EUR',
        feeAmount: '420.00',
        feeText: null,
        expensesAmount: null,
        expensesText: null,
        invoice: null,
        filedOn: null,
        terms: '21 days',
        dueOn: null,
        status: 'approved_unpaid',
        paidOn: null,
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        updatedAt: new Date('2026-08-01T00:00:00.000Z'),
      };
      payments.findOne.mockResolvedValue(existingPayment);

      const dto: UpdatePaymentDto = { status: 'paid' };
      const result = await service.upsertPayment('piece-1', dto, 'editor-1');

      expect(result.status).toBe('paid');
      expect(result.paidOn).not.toBeNull();
    });

    it('does not overwrite an explicit paidOn when status moves to paid', async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });
      const existingPayment: MagazinePayment = {
        id: 'payment-1',
        pieceId: 'piece-1',
        currency: 'EUR',
        feeAmount: '420.00',
        feeText: null,
        expensesAmount: null,
        expensesText: null,
        invoice: null,
        filedOn: null,
        terms: '21 days',
        dueOn: null,
        status: 'approved_unpaid',
        paidOn: null,
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        updatedAt: new Date('2026-08-01T00:00:00.000Z'),
      };
      payments.findOne.mockResolvedValue(existingPayment);

      const dto: UpdatePaymentDto = { status: 'paid', paidOn: '2026-07-01' };
      const result = await service.upsertPayment('piece-1', dto, 'editor-1');

      expect(result.paidOn).toBe('2026-07-01');
    });
  });

  describe('getArticleDraft', () => {
    it('auto-creates and links an article when the piece has no articleId yet', async () => {
      const piece = { ...PIECE, articleId: null };
      pieces.findOne.mockResolvedValue(piece);
      articles.save.mockImplementation((entity: MagazineArticle) => {
        entity.id = 'article-1';
        return Promise.resolve(entity);
      });

      const result = await service.getArticleDraft('piece-1');

      expect(piece.articleId).toBe('article-1');
      expect(pieces.save).toHaveBeenCalledWith(piece);
      expect(articles.save).toHaveBeenCalled();
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          actorId: null,
          action: 'article_created',
        }),
      );
      expect(result.id).toBe('article-1');
      expect(result.blocks).toEqual([]);
      expect(result.title).toBe(piece.title);
    });

    it('loads the existing article without creating a new one when articleId is already set', async () => {
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE });

      const result = await service.getArticleDraft('piece-1');

      expect(articles.save).not.toHaveBeenCalled();
      expect(pieces.save).not.toHaveBeenCalled();
      expect(result.id).toBe('article-1');
    });

    it('throws NotFoundException when the piece does not exist', async () => {
      pieces.findOne.mockResolvedValue(null);
      await expect(service.getArticleDraft('missing')).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
      });
    });
  });

  describe('updateArticleDraft', () => {
    it('throws BadRequestException on malformed blocks without saving', async () => {
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE });

      const dto: UpdateArticleDto = {
        blocks: [{ id: 'b1', kind: 'paragraph' }],
      };

      await expect(
        service.updateArticleDraft('piece-1', dto, 'editor-1'),
      ).rejects.toMatchObject({
        constructor: BadRequestException,
        response: {
          code: MAGAZINE_ERROR_CODE.MAGAZINE_ARTICLE_BLOCK_FIELD_REQUIRED,
        },
      });
      expect(articles.save).not.toHaveBeenCalled();
      expect(pieceEvents.create).not.toHaveBeenCalled();
    });

    it('derives a positive readMinutes from a non-empty block set and records article_edited', async () => {
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE, blocks: [] });

      const dto: UpdateArticleDto = {
        blocks: [
          { id: 'b1', kind: 'paragraph', html: 'word '.repeat(300).trim() },
        ],
      };

      const result = await service.updateArticleDraft(
        'piece-1',
        dto,
        'editor-1',
      );

      expect(articles.save).toHaveBeenCalled();
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          actorId: 'editor-1',
          action: 'article_edited',
        }),
      );
      expect(result.blocks).toHaveLength(1);
      expect(result.readMinutes).toBeGreaterThan(0);
    });

    it('stores the headline as plain text, stripping the contentEditable markup', async () => {
      // `RichText` hands the server the headline's raw `innerHTML`. The column
      // is plain text — the reader, the archive list, search and the issue
      // contents panel all render it as text — so the markup is stripped once,
      // here, on write.
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      const article = { ...ARTICLE, title: 'Old headline', publishedAt: null };
      // A title change re-derives the slug, and `allocateUniqueSlug` loops
      // while its `exists` predicate keeps saying "taken" — so the slug probe
      // (`where.slug`) must answer "free", separately from the by-id load.
      articles.findOne.mockImplementation(
        (options: { where?: { slug?: string } }) =>
          Promise.resolve(options?.where?.slug === undefined ? article : null),
      );

      const dto: UpdateArticleDto = {
        title: '<div>A <em>bold</em>&nbsp;claim</div>',
      };
      const result = await service.updateArticleDraft(
        'piece-1',
        dto,
        'editor-1',
      );

      expect(result.title).toBe('A bold claim');
      expect(article.title).toBe('A bold claim');
      // The plain-text mirror on the piece matches it exactly.
      expect(piece.title).toBe('A bold claim');
    });

    it('bumps the version and returns it so the client can round-trip it', async () => {
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE, version: 3 });

      const result = await service.updateArticleDraft(
        'piece-1',
        { standfirst: 'Updated lede.' },
        'editor-1',
      );

      expect(articles.update).toHaveBeenCalledWith(
        { id: 'article-1', version: 3 },
        { version: 4 },
      );
      expect(result.version).toBe(4);
    });

    it('refuses a save whose expectedVersion is behind the stored row', async () => {
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE, version: 7 });

      await expect(
        service.updateArticleDraft(
          'piece-1',
          { expectedVersion: 5, blocks: [] },
          'editor-1',
        ),
      ).rejects.toMatchObject({
        constructor: ConflictException,
        response: {
          code: MAGAZINE_ERROR_CODE.MAGAZINE_ARTICLE_DRAFT_VERSION_CONFLICT,
        },
      });
      // Nothing is written and no audit noise is left behind by the loser.
      expect(articles.save).not.toHaveBeenCalled();
      expect(pieceEvents.create).not.toHaveBeenCalled();
    });

    it('refuses a save that loses the row claim to a concurrent writer', async () => {
      // The precondition that actually matters: another request committed
      // between this one's load and its write, so the conditional UPDATE
      // matches no row.
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE, version: 2 });
      articles.update.mockResolvedValue({ affected: 0 });

      await expect(
        service.updateArticleDraft(
          'piece-1',
          { blocks: [{ id: 'b1', kind: 'paragraph', html: 'Mine.' }] },
          'editor-1',
        ),
      ).rejects.toMatchObject({
        constructor: ConflictException,
        response: {
          code: MAGAZINE_ERROR_CODE.MAGAZINE_ARTICLE_DRAFT_VERSION_CONFLICT,
        },
      });
      expect(articles.save).not.toHaveBeenCalled();
    });

    it('merges a rapid second article_edited event into the existing row instead of creating a new one', async () => {
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE, blocks: [] });

      const recentEvent = {
        id: 'event-1',
        pieceId: 'piece-1',
        actorId: 'editor-1',
        action: 'article_edited',
        detail: null,
        createdAt: new Date(Date.now() - 1000),
      };
      pieceEvents.findOne.mockResolvedValue(recentEvent);

      const dto: UpdateArticleDto = {
        blocks: [
          { id: 'b1', kind: 'paragraph', html: 'word '.repeat(300).trim() },
        ],
      };

      await service.updateArticleDraft('piece-1', dto, 'editor-1');

      expect(pieceEvents.create).not.toHaveBeenCalled();
      expect(pieceEvents.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'event-1', action: 'article_edited' }),
      );
    });

    it('merges article_edited into the existing row no matter how long ago it was made, as long as it is still the latest event on the piece', async () => {
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE, blocks: [] });

      const staleEvent = {
        id: 'event-1',
        pieceId: 'piece-1',
        actorId: 'editor-1',
        action: 'article_edited',
        detail: null,
        createdAt: new Date(Date.now() - 10 * 60 * 1000),
      };
      pieceEvents.findOne.mockResolvedValue(staleEvent);

      const dto: UpdateArticleDto = { standfirst: 'Updated lede.' };
      await service.updateArticleDraft('piece-1', dto, 'editor-1');

      // `expect.objectContaining` types its result as `any` (see
      // node_modules/@types/jest), so nesting it directly as an object-literal
      // property value (rather than passing it straight to a matcher call)
      // reads as an unsafe assignment. An `unknown`-typed intermediate keeps
      // the same runtime matcher while staying honest with the type checker.
      const pieceIdWhereMatcher: unknown = expect.objectContaining({
        pieceId: 'piece-1',
      });
      expect(pieceEvents.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: pieceIdWhereMatcher }),
      );
      expect(pieceEvents.create).not.toHaveBeenCalled();
      expect(pieceEvents.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'event-1', action: 'article_edited' }),
      );
    });

    it("starts a new article_edited row when the piece's latest event since the last edit is something else", async () => {
      const piece = { ...PIECE, articleId: 'article-1' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE, blocks: [] });

      pieceEvents.findOne.mockResolvedValue({
        id: 'event-1',
        pieceId: 'piece-1',
        actorId: 'editor-2',
        action: 'stage_changed',
        detail: 'ready_to_publish',
        createdAt: new Date(Date.now() - 1000),
      });

      const dto: UpdateArticleDto = { standfirst: 'Updated lede.' };
      await service.updateArticleDraft('piece-1', dto, 'editor-1');

      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          actorId: 'editor-1',
          action: 'article_edited',
        }),
      );
    });

    it('auto-creates the article first when the piece has no articleId yet', async () => {
      const piece = { ...PIECE, articleId: null };
      pieces.findOne.mockResolvedValue(piece);
      articles.save.mockImplementation((entity: MagazineArticle) => {
        entity.id = 'article-1';
        return Promise.resolve(entity);
      });

      const dto: UpdateArticleDto = { standfirst: 'A new lede.' };
      const result = await service.updateArticleDraft(
        'piece-1',
        dto,
        'editor-1',
      );

      expect(piece.articleId).toBe('article-1');
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'article_created' }),
      );
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'article_edited' }),
      );
      expect(result.standfirst).toBe('A new lede.');
    });

    // ENG-460: a scheduled article goes live on its own, so a save may not
    // reopen the readiness check it passed when it was scheduled.
    describe('on a scheduled article', () => {
      const SCHEDULED_ARTICLE: MagazineArticle = {
        ...ARTICLE,
        standfirst: 'A ready lede.',
        publishedAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      };
      const imageBlockWithAlt = (alt: string): ArticleBlock => ({
        id: 'img-1',
        kind: 'image',
        alt,
        caption: '',
        credit: 'A credit',
        rights: 'commissioned',
        tint: 'coral',
        crop: '16:9',
        focal: { x: 0.5, y: 0.5 },
      });

      it('refuses a save that clears the standfirst with magazine_publish_not_ready and saves nothing', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articles.findOne.mockResolvedValue({ ...SCHEDULED_ARTICLE });

        const error = await service
          .updateArticleDraft('piece-1', { standfirst: '' }, 'editor-1')
          .then(
            () => null,
            (rejection: unknown) => rejection,
          );

        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getResponse()).toMatchObject({
          code: 'magazine_publish_not_ready',
          openGateItems: ['The article needs a standfirst.'],
        });
        expect(articles.update).not.toHaveBeenCalled();
        expect(articles.save).not.toHaveBeenCalled();
        expect(pieceEvents.create).not.toHaveBeenCalled();
      });

      // The block validator already refuses an empty alt, so a
      // whitespace-only alt is the one that reaches this check.
      it('refuses a save that adds an image with a whitespace-only alt', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articles.findOne.mockResolvedValue({ ...SCHEDULED_ARTICLE });

        const error = await service
          .updateArticleDraft(
            'piece-1',
            { blocks: [imageBlockWithAlt('   ')] },
            'editor-1',
          )
          .then(
            () => null,
            (rejection: unknown) => rejection,
          );

        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getResponse()).toMatchObject({
          code: 'magazine_publish_not_ready',
          openGateItems: ['Every image needs alt text.'],
        });
        expect(articles.save).not.toHaveBeenCalled();
      });

      it('saves an edit that keeps the article ready', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articles.findOne.mockResolvedValue({ ...SCHEDULED_ARTICLE });

        const result = await service.updateArticleDraft(
          'piece-1',
          {
            standfirst: 'A sharper lede.',
            blocks: [imageBlockWithAlt('A crowd cheering.')],
          },
          'editor-1',
        );

        expect(result.standfirst).toBe('A sharper lede.');
        expect(articles.save).toHaveBeenCalled();
      });

      it('still saves a scheduled row that already carried a blocker, as long as the save adds none', async () => {
        // A legacy row scheduled before the gate existed: refusing every save
        // would leave nobody able to fix it.
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articles.findOne.mockResolvedValue({
          ...SCHEDULED_ARTICLE,
          standfirst: '',
        });

        await service.updateArticleDraft(
          'piece-1',
          { blocks: [imageBlockWithAlt('A crowd cheering.')] },
          'editor-1',
        );

        expect(articles.save).toHaveBeenCalled();
      });

      it('leaves an unscheduled draft freely editable', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articles.findOne.mockResolvedValue({
          ...SCHEDULED_ARTICLE,
          publishedAt: null,
        });

        await service.updateArticleDraft(
          'piece-1',
          { standfirst: '' },
          'editor-1',
        );

        expect(articles.save).toHaveBeenCalled();
      });
    });

    // M1 foreign-upload backstop: the article-draft handler keeps the
    // interceptor's shared-upload exemption, so the service must refuse a NEW
    // foreign storage key (social image or image-block src) while allowing an
    // UNCHANGED one to be re-saved.
    describe('image ownership (M1)', () => {
      const REQUESTER_ID = '11111111-2222-3333-4444-555555555555';
      const OTHER_EDITOR_ID = '99999999-8888-7777-6666-555555555555';
      const keyOf = (ownerId: string): string =>
        `avatars/${ownerId}/66666666-7777-8888-9999-000000000000.jpg`;
      const FOREIGN_KEY = keyOf(OTHER_EDITOR_ID);

      const imageBlock = (src: string): ArticleBlock => ({
        id: 'img-1',
        kind: 'image',
        alt: 'An alt',
        caption: '',
        credit: 'A credit',
        rights: 'commissioned',
        tint: 'coral',
        crop: '16:9',
        focal: { x: 0.5, y: 0.5 },
        src,
      });

      it('rejects a NEW foreign social image without saving', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articles.findOne.mockResolvedValue({
          ...ARTICLE,
          socialImage: '',
          blocks: [],
        });

        await expect(
          service.updateArticleDraft(
            'piece-1',
            { socialImage: FOREIGN_KEY },
            REQUESTER_ID,
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(articles.save).not.toHaveBeenCalled();
        expect(pieceEvents.create).not.toHaveBeenCalled();
      });

      it('rejects a NEW foreign image-block src without saving', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articles.findOne.mockResolvedValue({ ...ARTICLE, blocks: [] });

        await expect(
          service.updateArticleDraft(
            'piece-1',
            { blocks: [imageBlock(FOREIGN_KEY)] },
            REQUESTER_ID,
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(articles.save).not.toHaveBeenCalled();
      });

      it('allows re-saving an image whose foreign src is already stored', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articles.findOne.mockResolvedValue({
          ...ARTICLE,
          blocks: [imageBlock(FOREIGN_KEY)],
        });

        await expect(
          service.updateArticleDraft(
            'piece-1',
            { blocks: [imageBlock(FOREIGN_KEY)] },
            REQUESTER_ID,
          ),
        ).resolves.toBeDefined();
        expect(articles.save).toHaveBeenCalled();
      });
    });
  });

  describe('addLetter / listLetters', () => {
    it('throws NotFoundException when the piece does not exist', async () => {
      pieces.findOne.mockResolvedValue(null);
      const dto: CreateLetterDto = { who: 'Cláudia, 58', body: 'Thank you.' };
      await expect(service.addLetter('missing', dto)).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
      });
    });

    it('creates and returns a letter', async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });
      const dto: CreateLetterDto = { who: 'Cláudia, 58', body: 'Thank you.' };
      // A real `CreateDateColumn` only fills `createdAt` on insert, so this
      // test's own `create` mock synthesizes it the same way `pieces.save`
      // fills `id` elsewhere in this file (see `submitPitch`).
      letters.create.mockImplementation((entity: object) => ({
        ...entity,
        id: 'letter-new',
        createdAt: new Date('2026-08-10T00:00:00.000Z'),
      }));

      const result = await service.addLetter('piece-1', dto);

      expect(letters.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          who: 'Cláudia, 58',
          body: 'Thank you.',
          runInLetters: false,
        }),
      );
      expect(result.who).toBe('Cláudia, 58');
    });

    it('lists letters newest first', async () => {
      letters.find.mockResolvedValue([]);
      const result = await service.listLetters('piece-1');
      expect(letters.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { pieceId: 'piece-1' },
          order: { createdAt: 'DESC' },
        }),
      );
      expect(result).toEqual([]);
    });
  });

  describe('updateLetter', () => {
    const LETTER = {
      id: 'letter-1',
      pieceId: 'piece-1',
      who: 'Cláudia, 58',
      body: 'Thank you.',
      runInLetters: false,
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
    };

    it('throws NotFoundException when the letter does not exist', async () => {
      letters.findOne.mockResolvedValue(null);
      await expect(
        service.updateLetter('piece-1', 'missing', true),
      ).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_LETTER_NOT_FOUND },
      });
    });

    it('throws NotFoundException when the letter belongs to a different piece', async () => {
      letters.findOne.mockResolvedValue({
        ...LETTER,
        pieceId: 'some-other-piece',
      });
      await expect(
        service.updateLetter('piece-1', 'letter-1', true),
      ).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_LETTER_NOT_FOUND },
      });
    });

    it('toggles runInLetters on the existing row without creating a new one', async () => {
      letters.findOne.mockResolvedValue({ ...LETTER });

      const result = await service.updateLetter('piece-1', 'letter-1', true);

      expect(letters.create).not.toHaveBeenCalled();
      expect(letters.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'letter-1', runInLetters: true }),
      );
      expect(result.runInLetters).toBe(true);
      expect(result.id).toBe('letter-1');
    });

    it('is idempotent — toggling to the same value re-saves the same row', async () => {
      letters.findOne.mockResolvedValue({ ...LETTER, runInLetters: true });

      const result = await service.updateLetter('piece-1', 'letter-1', true);

      expect(result.runInLetters).toBe(true);
    });
  });

  describe('addCorrection', () => {
    it('throws NotFoundException when the piece does not exist', async () => {
      pieces.findOne.mockResolvedValue(null);
      const dto: CreateCorrectionDto = { text: 'We misstated a date.' };
      await expect(
        service.addCorrection('missing', dto, 'editor-1'),
      ).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
      });
    });

    it('creates a correction and records a correction_published audit event', async () => {
      pieces.findOne.mockResolvedValue({ ...PIECE });
      const dto: CreateCorrectionDto = { text: 'We misstated a date.' };
      // As with letters, the `CreateDateColumn` is DB-populated on insert —
      // synthesize it in the `create` mock so `toCorrectionResponse` has a
      // `createdAt` to serialize.
      corrections.create.mockImplementation((entity: object) => ({
        ...entity,
        id: 'correction-new',
        createdAt: new Date('2026-08-10T00:00:00.000Z'),
      }));

      const result = await service.addCorrection('piece-1', dto, 'editor-1');

      expect(corrections.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          text: 'We misstated a date.',
        }),
      );
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          actorId: 'editor-1',
          action: 'correction_published',
        }),
      );
      expect(result.text).toBe('We misstated a date.');
      expect(result.publishedOn).not.toBeNull();
    });
  });

  describe('getIssueProduction', () => {
    it('resolves the run order against pieces and derives the ship checklist', async () => {
      issues.findOne.mockResolvedValue({
        ...ISSUE,
        runOrder: [{ pieceId: 'piece-1', pages: '12-14' }],
        coverUrl: 'https://example.com/cover.jpg',
        coverlines: ['A coverline'],
        digest: [{ pieceId: 'piece-1', blurb: 'A blurb', on: true }],
      });
      pieces.find.mockResolvedValue([
        {
          ...PIECE,
          id: 'piece-1',
          issueId: 'issue-1',
          laidOut: true,
          care: PAST_GATE_CARE,
        },
      ]);

      const result = await service.getIssueProduction('05');

      expect(result.runOrder).toHaveLength(1);
      const [runOrderEntry] = result.runOrder;
      expect(runOrderEntry).toMatchObject({
        pages: '12-14',
        laidOut: true,
      });
      expect(runOrderEntry?.piece.id).toBe('piece-1');
      expect(result.shipChecklist).toEqual([
        { label: 'Every piece past the publish gate', done: true },
        { label: 'Cover art set', done: true },
        { label: 'Coverlines written', done: true },
        { label: '"In this issue" panel lists at least one piece', done: true },
      ]);
    });

    it('throws NotFoundException when the issue does not exist', async () => {
      issues.findOne.mockResolvedValue(null);
      await expect(service.getIssueProduction('99')).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_ISSUE_NOT_FOUND },
      });
    });
  });

  // M1 foreign-upload backstop for the issue cover: the handler keeps the
  // interceptor's shared-upload exemption, so the service must refuse a NEW
  // foreign cover key while allowing an UNCHANGED one to be re-saved.
  describe('updateCover image ownership (M1)', () => {
    const REQUESTER_ID = '11111111-2222-3333-4444-555555555555';
    const OTHER_EDITOR_ID = '99999999-8888-7777-6666-555555555555';
    const FOREIGN_KEY = `avatars/${OTHER_EDITOR_ID}/66666666-7777-8888-9999-000000000000.jpg`;

    it('rejects pointing the cover at a NEW foreign key without saving', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, coverUrl: null });
      await expect(
        service.updateCover('05', { coverUrl: FOREIGN_KEY }, REQUESTER_ID),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(issues.save).not.toHaveBeenCalled();
    });

    it('allows re-saving the existing (foreign-uploaded) cover unchanged', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, coverUrl: FOREIGN_KEY });
      await expect(
        service.updateCover('05', { coverUrl: FOREIGN_KEY }, REQUESTER_ID),
      ).resolves.toBeDefined();
      expect(issues.save).toHaveBeenCalled();
    });
  });

  describe('updateRunOrder', () => {
    it('persists the run order on the issue and syncs each referenced piece orderIndex/pages', async () => {
      const issue = { ...ISSUE };
      issues.findOne.mockResolvedValue(issue);

      const pieceA = { ...PIECE, id: 'piece-a', orderIndex: null, pages: null };
      const pieceB = { ...PIECE, id: 'piece-b', orderIndex: null, pages: null };
      // First `pieces.find` call resolves the `In(pieceIds)` lookup used to
      // sync orderIndex/pages; the second is `getIssueProduction`'s own
      // by-issue lookup for the returned response.
      pieces.find.mockResolvedValueOnce([pieceA, pieceB]);
      pieces.find.mockResolvedValueOnce([pieceA, pieceB]);

      const dto: UpdateRunOrderDto = {
        items: [
          { pieceId: 'piece-b', pages: '5-6' },
          { pieceId: 'piece-a', pages: '1-4' },
        ],
      };

      await service.updateRunOrder('05', dto, 'editor-1');

      expect(issue.runOrder).toEqual([
        { pieceId: 'piece-b', pages: '5-6' },
        { pieceId: 'piece-a', pages: '1-4' },
      ]);
      expect(issues.save).toHaveBeenCalledWith(issue);
      expect(pieceB.orderIndex).toBe(0);
      expect(pieceB.pages).toBe('5-6');
      expect(pieceA.orderIndex).toBe(1);
      expect(pieceA.pages).toBe('1-4');
      expect(pieces.save).toHaveBeenCalledWith([pieceB, pieceA]);
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-b',
          actorId: 'editor-1',
          action: 'run_order_updated',
        }),
      );
    });
  });

  describe('shipIssue', () => {
    it('publishes only pieces past their publish gate, leaving the rest unpublished', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, publishedOn: '2026-08-01' });

      // ENG-110 — a ship now answers to the SAME bar as the Publish button:
      // `stage: 'ready'`, a clear care gate, and format readiness (here, a
      // standfirst). The gate alone is no longer enough.
      const readyPiece = {
        ...PIECE,
        id: 'piece-ready',
        stage: 'ready' as const,
        articleId: 'article-ready',
        care: PAST_GATE_CARE,
      };
      const blockedPiece = {
        ...PIECE,
        id: 'piece-blocked',
        stage: 'ready' as const,
        articleId: 'article-blocked',
        care: null,
      };
      pieces.find.mockResolvedValue([readyPiece, blockedPiece]);

      const readyArticle = {
        ...ARTICLE,
        id: 'article-ready',
        standfirst: 'A standfirst, which publish readiness requires.',
        publishedAt: null,
      };
      const blockedArticle = {
        ...ARTICLE,
        id: 'article-blocked',
        standfirst: 'A standfirst, which publish readiness requires.',
        publishedAt: null,
      };
      articles.findOne.mockImplementation(
        ({ where }: { where: { id: string } }) =>
          Promise.resolve(
            where.id === 'article-ready' ? readyArticle : blockedArticle,
          ),
      );

      await service.shipIssue('05', 'editor-1');

      expect(readyArticle.publishedAt).not.toBeNull();
      expect(blockedArticle.publishedAt).toBeNull();
      expect(articles.save).toHaveBeenCalledTimes(1);
      expect(articles.save).toHaveBeenCalledWith(readyArticle);
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-ready',
          action: 'issue_shipped',
        }),
      );
      expect(pieceEvents.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ pieceId: 'piece-blocked' }),
      );
    });

    // PRD-438: the announcer decides whether the issue is due (live ship,
    // visible issue page) and keeps it to one announcement per issue.
    it('hands the shipped issue to the issue announcer after the ship commits', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, publishedOn: '2026-08-01' });
      pieces.find.mockResolvedValue([]);

      await service.shipIssue('05', 'editor-1');

      expect(issueAnnouncer.announceIssueIfDue).toHaveBeenCalledTimes(1);
      expect(issueAnnouncer.announceIssueIfDue).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'issue-1', number: '05' }),
      );
    });
  });

  // ENG-460 and PRD-437: the publish rails around a scheduled piece.
  describe('publishing a scheduled piece', () => {
    const FUTURE_INSTANT = (): Date =>
      new Date(Date.now() + 24 * 60 * 60 * 1000);
    const PAST_INSTANT = new Date('2026-08-01T09:00:00.000Z');
    const READY_ARTICLE_PIECE: MagazinePiece = {
      ...PIECE,
      stage: 'ready',
      articleId: 'article-1',
      care: PAST_GATE_CARE,
    };

    it('re-runs the care gate when a scheduled article is moved to now', async () => {
      pieces.findOne.mockResolvedValue({
        ...READY_ARTICLE_PIECE,
        care: null,
      });
      const article = {
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: FUTURE_INSTANT(),
      };
      articles.findOne.mockResolvedValue(article);
      const scheduledInstant = article.publishedAt;

      const error: unknown = await service
        .publishArticle('piece-1', {}, 'editor-1')
        .then(
          () => null,
          (rejection: unknown) => rejection,
        );

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({ code: 'magazine_care_gate_open' }),
      );
      expect(article.publishedAt).toBe(scheduledInstant);
      expect(articles.save).not.toHaveBeenCalled();
    });

    it('re-runs the care gate when a scheduled article is moved to another instant', async () => {
      pieces.findOne.mockResolvedValue({
        ...READY_ARTICLE_PIECE,
        care: null,
      });
      articles.findOne.mockResolvedValue({
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: FUTURE_INSTANT(),
      });

      await expect(
        service.publishArticle(
          'piece-1',
          {
            publishedAt: new Date(
              Date.now() + 2 * 24 * 60 * 60 * 1000,
            ).toISOString(),
          },
          'editor-1',
        ),
      ).rejects.toMatchObject({
        constructor: BadRequestException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_CARE_GATE_OPEN },
      });
      expect(articles.save).not.toHaveBeenCalled();
    });

    it('keeps the live date when the article rail publishes with no instant', async () => {
      const piece = { ...READY_ARTICLE_PIECE };
      pieces.findOne.mockResolvedValue(piece);
      const article = {
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: PAST_INSTANT,
      };
      articles.findOne.mockResolvedValue(article);

      await service.publishArticle('piece-1', {}, 'editor-1');

      expect(article.publishedAt).toBe(PAST_INSTANT);
      expect(piece.stage).toBe('published');
      expect(notifications.create).toHaveBeenCalledWith(
        'writer-1',
        NotificationType.MagazinePiecePublished,
        expect.objectContaining({ pieceId: 'piece-1' }),
        'editor-1',
      );
    });

    it('re-saves an article that is already live without re-running the gate', async () => {
      pieces.findOne.mockResolvedValue({
        ...READY_ARTICLE_PIECE,
        stage: 'published',
        care: null,
      });
      const article = { ...ARTICLE, publishedAt: PAST_INSTANT };
      articles.findOne.mockResolvedValue(article);

      await service.publishArticle(
        'piece-1',
        { publishedAt: PAST_INSTANT.toISOString() },
        'editor-1',
      );

      expect(articles.save).toHaveBeenCalledWith(article);
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // There is no scheduled job: an editor settles a piece whose scheduled
    // instant has passed by pressing Publish on the record.
    // ENG-731: the content row, the stage and the history commit together,
    // and the writer's bell only rings once they have.
    it('writes the article, stage and event rows through one transaction and rings the writer after it commits', async () => {
      const piece = { ...READY_ARTICLE_PIECE };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: null,
      });
      let isCommitted = false;
      dataSource.transaction.mockImplementationOnce(
        async (
          runInTransaction: (
            manager: typeof transactionManager,
          ) => Promise<unknown>,
        ) => {
          const result = await runInTransaction(transactionManager);
          isCommitted = true;
          return result;
        },
      );
      const commitStateWhenNotified: boolean[] = [];
      notifications.create.mockImplementation(() => {
        commitStateWhenNotified.push(isCommitted);
        return Promise.resolve(null);
      });

      await service.publishPiece('piece-1', {}, 'editor-1');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(transactionManager.getRepository).toHaveBeenCalledWith(
        MagazineArticle,
      );
      expect(transactionManager.getRepository).toHaveBeenCalledWith(
        MagazinePiece,
      );
      expect(transactionManager.getRepository).toHaveBeenCalledWith(
        MagazinePieceEvent,
      );
      expect(piece.stage).toBe('published');
      expect(commitStateWhenNotified).toEqual([true]);
    });

    it('settles a piece whose scheduled instant passed: keeps the date, advances the stage, rings the writer', async () => {
      const piece = { ...READY_ARTICLE_PIECE };
      pieces.findOne.mockResolvedValue(piece);
      const article = {
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: PAST_INSTANT,
      };
      articles.findOne.mockResolvedValue(article);

      await service.publishPiece('piece-1', {}, 'editor-1');

      expect(article.publishedAt).toBe(PAST_INSTANT);
      expect(piece.stage).toBe('published');
      expect(pieces.save).toHaveBeenCalledWith(piece);
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          action: 'article_published',
        }),
      );
      expect(notifications.create).toHaveBeenCalledWith(
        'writer-1',
        NotificationType.MagazinePiecePublished,
        expect.objectContaining({ pieceId: 'piece-1' }),
        'editor-1',
      );
    });

    it('still runs the care gate when settling a piece whose instant passed', async () => {
      pieces.findOne.mockResolvedValue({
        ...READY_ARTICLE_PIECE,
        care: null,
      });
      articles.findOne.mockResolvedValue({
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: PAST_INSTANT,
      });

      await expect(
        service.publishPiece('piece-1', {}, 'editor-1'),
      ).rejects.toMatchObject({
        constructor: BadRequestException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_CARE_GATE_OPEN },
      });
      expect(articles.save).not.toHaveBeenCalled();
    });

    it('does not ring the writer again when a published piece is re-published', async () => {
      const piece = { ...READY_ARTICLE_PIECE, stage: 'published' as const };
      pieces.findOne.mockResolvedValue(piece);
      const article = {
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: PAST_INSTANT,
      };
      articles.findOne.mockResolvedValue(article);

      await service.publishPiece('piece-1', {}, 'editor-1');

      expect(article.publishedAt).toBe(PAST_INSTANT);
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('publishes a scheduled piece now when no instant is given', async () => {
      const piece = { ...READY_ARTICLE_PIECE };
      pieces.findOne.mockResolvedValue(piece);
      const scheduledInstant = FUTURE_INSTANT();
      const article = {
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: scheduledInstant,
      };
      articles.findOne.mockResolvedValue(article);

      await service.publishPiece('piece-1', {}, 'editor-1');

      expect(article.publishedAt?.getTime()).toBeLessThanOrEqual(Date.now());
      expect(piece.stage).toBe('published');
    });

    // The go-live lock holds a dated piece still, so a schedule set from the
    // article rail at an earlier stage has to land the piece at `ready`, where
    // Publish and Unpublish both live.
    it('moves a piece scheduled from layout to ready without ringing the writer', async () => {
      const piece = { ...READY_ARTICLE_PIECE, stage: 'layout' as const };
      pieces.findOne.mockResolvedValue(piece);
      const scheduledInstant = FUTURE_INSTANT();
      const article: MagazineArticle = {
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: null,
      };
      articles.findOne.mockResolvedValue(article);

      await service.publishArticle(
        'piece-1',
        { publishedAt: scheduledInstant.toISOString() },
        'editor-1',
      );

      expect(article.publishedAt?.getTime()).toBe(scheduledInstant.getTime());
      expect(piece.stage).toBe('ready');
      expect(pieces.save).toHaveBeenCalledWith(piece);
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          action: 'article_scheduled',
        }),
      );
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('leaves the stage alone when a ready piece is scheduled', async () => {
      const piece = { ...READY_ARTICLE_PIECE };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({
        ...ARTICLE,
        standfirst: 'A standfirst.',
        publishedAt: null,
      });

      await service.publishArticle(
        'piece-1',
        { publishedAt: FUTURE_INSTANT().toISOString() },
        'editor-1',
      );

      expect(piece.stage).toBe('ready');
      expect(pieces.save).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('refuses to publish a deck piece whose deck is below the go-live bar', async () => {
      pieces.findOne.mockResolvedValue({
        ...READY_ARTICLE_PIECE,
        format: 'deck',
        articleId: null,
        deckId: 'deck-1',
      });
      decks.findOne.mockResolvedValue({
        id: 'deck-1',
        slug: 'nightlife-map',
        title: 'Nightlife, mapped',
        kicker: '',
        section: 'Culture',
        byline: 'Sofia Andrade',
        role: null,
        authorBio: '',
        cover: '',
        coverDesc: '',
        readTime: '',
        tags: [],
        related: [],
        slides: [],
        publishedAt: null,
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        updatedAt: new Date('2026-08-01T00:00:00.000Z'),
      });

      const error: unknown = await service
        .publishPiece('piece-1', {}, 'editor-1')
        .then(
          () => null,
          (rejection: unknown) => rejection,
        );

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({
          code: 'magazine_publish_not_ready',
          openGateItems: ['The deck has no slides yet.'],
        }),
      );
      expect(decks.save).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });
  });

  describe('unpublishPiece', () => {
    const LIVE_INSTANT = new Date('2026-08-01T09:00:00.000Z');
    const LIVE_ARTICLE_PIECE: MagazinePiece = {
      ...PIECE,
      stage: 'published',
      articleId: 'article-1',
    };
    const recordedActions = (): string[] =>
      pieceEvents.create.mock.calls.map(
        ([event]: [{ action: string }]) => event.action,
      );

    it('lands a published piece at ready when no stage is given', async () => {
      const piece = { ...LIVE_ARTICLE_PIECE };
      pieces.findOne.mockResolvedValue(piece);
      const article = { ...ARTICLE, publishedAt: LIVE_INSTANT };
      articles.findOne.mockResolvedValue(article);

      await service.unpublishPiece('piece-1', 'editor-1');

      expect(article.publishedAt).toBeNull();
      expect(piece.stage).toBe('ready');
      expect(recordedActions()).toEqual(['article_unpublished']);
    });

    // ENG-731: the takedown, the stage and the history commit together.
    it('writes the takedown, stage and event rows through one transaction', async () => {
      const piece = { ...LIVE_ARTICLE_PIECE };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({
        ...ARTICLE,
        publishedAt: LIVE_INSTANT,
      });

      await service.unpublishPiece('piece-1', 'editor-1', 'drafting');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(transactionManager.getRepository).toHaveBeenCalledWith(
        MagazineArticle,
      );
      expect(transactionManager.getRepository).toHaveBeenCalledWith(
        MagazinePiece,
      );
      expect(transactionManager.getRepository).toHaveBeenCalledWith(
        MagazinePieceEvent,
      );
      expect(recordedActions()).toEqual([
        'article_unpublished',
        'stage_changed',
      ]);
    });

    it('sends a published piece to drafting and records the stage move', async () => {
      const piece = { ...LIVE_ARTICLE_PIECE };
      pieces.findOne.mockResolvedValue(piece);
      const article = { ...ARTICLE, publishedAt: LIVE_INSTANT };
      articles.findOne.mockResolvedValue(article);

      await service.unpublishPiece('piece-1', 'editor-1', 'drafting');

      expect(article.publishedAt).toBeNull();
      expect(piece.stage).toBe('drafting');
      expect(pieces.save).toHaveBeenCalledWith(piece);
      expect(recordedActions()).toEqual([
        'article_unpublished',
        'stage_changed',
      ]);
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pieceId: 'piece-1',
          action: 'stage_changed',
          detail: 'drafting',
        }),
      );
    });

    it('sends a published deck piece to in review', async () => {
      const piece: MagazinePiece = {
        ...LIVE_ARTICLE_PIECE,
        format: 'deck',
        articleId: null,
        deckId: 'deck-1',
      };
      pieces.findOne.mockResolvedValue(piece);
      const deck = { id: 'deck-1', publishedAt: LIVE_INSTANT };
      decks.findOne.mockResolvedValue(deck);

      await service.unpublishPiece('piece-1', 'editor-1', 'in_review');

      expect(deck.publishedAt).toBeNull();
      expect(piece.stage).toBe('in_review');
      expect(pieceEvents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'stage_changed',
          detail: 'in_review',
        }),
      );
    });

    it('moves a scheduled piece parked at ready to the chosen stage', async () => {
      const piece: MagazinePiece = { ...LIVE_ARTICLE_PIECE, stage: 'ready' };
      pieces.findOne.mockResolvedValue(piece);
      const article = {
        ...ARTICLE,
        publishedAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      };
      articles.findOne.mockResolvedValue(article);

      await service.unpublishPiece('piece-1', 'editor-1', 'in_review');

      expect(article.publishedAt).toBeNull();
      expect(piece.stage).toBe('in_review');
      expect(recordedActions()).toEqual([
        'article_unpublished',
        'stage_changed',
      ]);
    });

    it('leaves the stage alone when the piece was neither live, scheduled nor published', async () => {
      const piece: MagazinePiece = { ...LIVE_ARTICLE_PIECE, stage: 'edit' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({ ...ARTICLE, publishedAt: null });

      await service.unpublishPiece('piece-1', 'editor-1', 'drafting');

      expect(piece.stage).toBe('edit');
      expect(pieces.save).not.toHaveBeenCalled();
      expect(recordedActions()).toEqual(['article_unpublished']);
    });

    it('writes no stage_changed row when the piece is already at the chosen stage', async () => {
      const piece: MagazinePiece = { ...LIVE_ARTICLE_PIECE, stage: 'drafting' };
      pieces.findOne.mockResolvedValue(piece);
      articles.findOne.mockResolvedValue({
        ...ARTICLE,
        publishedAt: LIVE_INSTANT,
      });

      await service.unpublishPiece('piece-1', 'editor-1', 'drafting');

      expect(piece.stage).toBe('drafting');
      expect(recordedActions()).toEqual(['article_unpublished']);
    });
  });

  /** A payment row for the batched writer lists (ENG-114). Only the columns the
   *  writer mappers read matter here. */
  function makePaymentRow(
    overrides: Partial<MagazinePayment> = {},
  ): MagazinePayment {
    return {
      id: 'payment-1',
      pieceId: 'piece-1',
      currency: 'EUR',
      feeAmount: '420.00',
      feeText: null,
      expensesAmount: null,
      expensesText: null,
      invoice: null,
      filedOn: null,
      terms: '21 days',
      dueOn: null,
      status: 'agreed',
      paidOn: null,
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      updatedAt: new Date('2026-08-01T00:00:00.000Z'),
      ...overrides,
    };
  }

  describe('writer workspace (Magazine Desk Phase 6)', () => {
    describe('listMyAssignments', () => {
      it("returns only the writer's own pieces, excluding a piece assigned to someone else", async () => {
        const myPiece = { ...PIECE, id: 'piece-mine', writerId: 'writer-1' };
        const otherPiece = {
          ...PIECE,
          id: 'piece-other',
          writerId: 'writer-2',
        };
        // The repository query is mocked, not real SQL — this fixture models
        // what TypeORM would already have filtered via `where: { writerId }`,
        // so a leak here means the query filter itself is wrong.
        pieces.find.mockImplementation(
          ({ where }: { where: { writerId: string } }) =>
            Promise.resolve(
              [myPiece, otherPiece].filter(
                (piece) => piece.writerId === where.writerId,
              ),
            ),
        );
        payments.find.mockResolvedValue([]);

        const result = await service.listMyAssignments('writer-1');

        expect(pieces.find).toHaveBeenCalledWith(
          expect.objectContaining({ where: { writerId: 'writer-1' } }),
        );
        expect(result).toHaveLength(1);
        expect(result[0]?.id).toBe('piece-mine');
        expect(
          result.some((assignment) => assignment.id === 'piece-other'),
        ).toBe(false);
      });

      it('loads every payment in ONE query, never one per piece (ENG-114)', async () => {
        const myPieces = [
          { ...PIECE, id: 'piece-a', writerId: 'writer-1' },
          { ...PIECE, id: 'piece-b', writerId: 'writer-1' },
          { ...PIECE, id: 'piece-c', writerId: 'writer-1' },
        ];
        pieces.find.mockResolvedValue(myPieces);
        payments.find.mockResolvedValue([
          makePaymentRow({ pieceId: 'piece-b', status: 'paid' }),
        ]);

        const result = await service.listMyAssignments('writer-1');

        expect(payments.findOne).not.toHaveBeenCalled();
        expect(payments.find).toHaveBeenCalledTimes(1);
        // Each row still gets its own payment, or none: the batch is an
        // implementation detail, the per-piece answer must not change.
        expect(result.map((assignment) => assignment.pay)).toEqual([
          'agreed',
          'paid',
          'agreed',
        ]);
      });

      it('fires no payment query at all for a writer with no assignments', async () => {
        pieces.find.mockResolvedValue([]);

        const result = await service.listMyAssignments('writer-1');

        expect(result).toEqual([]);
        expect(payments.find).not.toHaveBeenCalled();
      });
    });

    describe('listMyPitches', () => {
      it("scopes to the writer's submitterId", async () => {
        pitches.find.mockResolvedValue([{ ...PITCH, submitterId: 'writer-1' }]);

        await service.listMyPitches('writer-1');

        expect(pitches.find).toHaveBeenCalledWith(
          expect.objectContaining({ where: { submitterId: 'writer-1' } }),
        );
      });
    });

    describe('submitPitch', () => {
      it('stamps submitterId from the authenticated writer, not the request body', async () => {
        // `create()` is normally an in-memory stub (`entity => entity`); a
        // real `CreateDateColumn` only populates `createdAt` on insert, so
        // this test's own mock fills it in the same way `pieces.save` fills
        // `id` elsewhere in this file.
        pitches.create.mockImplementation((entity: Partial<MagazinePitch>) => ({
          ...entity,
          id: 'pitch-new',
          createdAt: new Date('2026-08-10T00:00:00.000Z'),
        }));

        const dto: SubmitPitchDto = {
          title: 'A piece about drag history',
          note: 'Would love to write this up.',
          tags: ['history'],
        };

        const result = await service.submitPitch('writer-1', dto);

        expect(pitches.create).toHaveBeenCalledWith(
          expect.objectContaining({
            submitterId: 'writer-1',
            title: dto.title,
            note: dto.note,
            status: 'waiting',
          }),
        );
        expect(pitches.save).toHaveBeenCalled();
        expect(result.title).toBe(dto.title);
      });
    });

    describe('listMyPayments', () => {
      it("scopes to the writer's own pieces", async () => {
        pieces.find.mockResolvedValue([{ ...PIECE, writerId: 'writer-1' }]);
        payments.find.mockResolvedValue([]);

        await service.listMyPayments('writer-1');

        expect(pieces.find).toHaveBeenCalledWith(
          expect.objectContaining({ where: { writerId: 'writer-1' } }),
        );
      });

      it('batches payments AND issues, one query each (ENG-114)', async () => {
        pieces.find.mockResolvedValue([
          { ...PIECE, id: 'piece-a', writerId: 'writer-1', issueId: 'issue-1' },
          { ...PIECE, id: 'piece-b', writerId: 'writer-1', issueId: 'issue-1' },
        ]);
        payments.find.mockResolvedValue([
          makePaymentRow({ pieceId: 'piece-a' }),
          makePaymentRow({ id: 'payment-2', pieceId: 'piece-b' }),
        ]);
        issues.find.mockResolvedValue([ISSUE]);

        const result = await service.listMyPayments('writer-1');

        expect(payments.findOne).not.toHaveBeenCalled();
        expect(payments.find).toHaveBeenCalledTimes(1);
        // Both pieces sit in the same issue: the id list is deduplicated, so
        // this stays one query however many pieces share an issue.
        expect(issues.find).toHaveBeenCalledTimes(1);
        expect(issues.find).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: In(['issue-1']) } }),
        );
        // The DISPLAY number, which is the whole point of loading the issue:
        // this tab used to print the raw UUID, and then "Unscheduled".
        expect(result.map((payment) => payment.issue)).toEqual(['05', '05']);
      });

      it('loads no issues for pieces that are all unscheduled', async () => {
        pieces.find.mockResolvedValue([
          { ...PIECE, id: 'piece-a', writerId: 'writer-1', issueId: null },
        ]);
        payments.find.mockResolvedValue([]);

        const result = await service.listMyPayments('writer-1');

        expect(issues.find).not.toHaveBeenCalled();
        expect(result[0]?.issue).toBeNull();
      });
    });

    describe('updateMyByline', () => {
      it('throws ForbiddenException when the piece is not assigned to the writer', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, writerId: 'writer-2' });

        const dto: UpdateBylineDto = { byline: 'A. Writer' };
        await expect(
          service.updateMyByline('writer-1', 'piece-1', dto),
        ).rejects.toMatchObject({
          constructor: ForbiddenException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_ASSIGNED_TO_YOU,
          },
        });
        expect(pieces.save).not.toHaveBeenCalled();
      });

      it('throws ForbiddenException once the piece is ready, even when owned', async () => {
        pieces.findOne.mockResolvedValue({
          ...PIECE,
          writerId: 'writer-1',
          stage: 'ready' as const,
        });

        const dto: UpdateBylineDto = { byline: 'A. Writer' };
        await expect(
          service.updateMyByline('writer-1', 'piece-1', dto),
        ).rejects.toMatchObject({
          constructor: ForbiddenException,
          response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_BYLINE_LOCKED },
        });
        expect(pieces.save).not.toHaveBeenCalled();
      });

      it('sets the byline when owned and not yet ready', async () => {
        const piece = {
          ...PIECE,
          writerId: 'writer-1',
          stage: 'drafting' as const,
        };
        pieces.findOne.mockResolvedValue(piece);
        payments.findOne.mockResolvedValue(null);

        const dto: UpdateBylineDto = { byline: 'A. Writer' };
        const result = await service.updateMyByline('writer-1', 'piece-1', dto);

        expect(piece.byline).toBe('A. Writer');
        expect(pieces.save).toHaveBeenCalledWith(piece);
        expect(result.byline).toBe('A. Writer');
      });
    });

    describe('fileDraft', () => {
      it('throws ForbiddenException when the piece is not assigned to the writer', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, writerId: 'writer-2' });

        await expect(
          service.fileDraft('writer-1', 'piece-1'),
        ).rejects.toMatchObject({
          constructor: ForbiddenException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_ASSIGNED_TO_YOU,
          },
        });
        expect(pieceEvents.create).not.toHaveBeenCalled();
      });

      it("moves drafting to in_review and records a 'filed' event when owned", async () => {
        const piece = {
          ...PIECE,
          writerId: 'writer-1',
          stage: 'drafting' as const,
        };
        pieces.findOne.mockResolvedValue(piece);
        payments.findOne.mockResolvedValue(null);

        const result = await service.fileDraft('writer-1', 'piece-1');

        expect(piece.stage).toBe('in_review');
        expect(pieces.save).toHaveBeenCalledWith(piece);
        expect(pieceEvents.create).toHaveBeenCalledWith(
          expect.objectContaining({
            pieceId: 'piece-1',
            actorId: 'writer-1',
            action: 'filed',
          }),
        );
        expect(result.stage).toBe('in_review');
      });

      it('leaves the stage untouched when already past drafting/commissioned', async () => {
        const piece = {
          ...PIECE,
          writerId: 'writer-1',
          stage: 'in_review' as const,
        };
        pieces.findOne.mockResolvedValue(piece);
        payments.findOne.mockResolvedValue(null);

        await service.fileDraft('writer-1', 'piece-1');

        expect(piece.stage).toBe('in_review');
        expect(pieces.save).not.toHaveBeenCalled();
        expect(pieceEvents.create).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'filed' }),
        );
      });
    });

    describe('fileDraft blocks (PRD-122b refile idempotency)', () => {
      const FILED_BLOCKS: ArticleBlock[] = [
        { id: 'client-1', kind: 'paragraph', html: 'The first paragraph.' },
        { id: 'client-2', kind: 'paragraph', html: 'The second paragraph.' },
      ];

      /** The same text a client would send on a SECOND filing: the frontend
       *  mints a fresh `crypto.randomUUID()` per block on every call, so the
       *  ids differ and only the content is comparable. This is exactly what
       *  defeated the old id-based dedup and doubled the article. */
      function refiled(blocks: ArticleBlock[]): ArticleBlock[] {
        return blocks.map((block, index) => ({
          ...block,
          id: `refiled-${index}`,
        }));
      }

      function stubPieceWithArticle(article: MagazineArticle) {
        const piece = {
          ...PIECE,
          writerId: 'writer-1',
          stage: 'drafting' as const,
          articleId: article.id,
        };
        pieces.findOne.mockResolvedValue(piece);
        articles.findOne.mockResolvedValue(article);
        payments.findOne.mockResolvedValue(null);
        return piece;
      }

      it('appends the filed blocks to an empty draft', async () => {
        const article = { ...ARTICLE, blocks: [] as ArticleBlock[] };
        stubPieceWithArticle(article);

        await service.fileDraft('writer-1', 'piece-1', {
          blocks: FILED_BLOCKS,
        });

        expect(article.blocks).toHaveLength(2);
      });

      it('appends NOTHING when the same draft is filed a second time', async () => {
        const article = { ...ARTICLE, blocks: [...FILED_BLOCKS] };
        stubPieceWithArticle(article);

        await service.fileDraft('writer-1', 'piece-1', {
          blocks: refiled(FILED_BLOCKS),
        });

        expect(article.blocks).toHaveLength(2);
        expect(articles.update).not.toHaveBeenCalled();
      });

      it('appends only the new tail when a refile adds paragraphs', async () => {
        const article = { ...ARTICLE, blocks: [...FILED_BLOCKS] };
        stubPieceWithArticle(article);

        await service.fileDraft('writer-1', 'piece-1', {
          blocks: refiled([
            ...FILED_BLOCKS,
            { id: 'client-3', kind: 'paragraph', html: 'A third paragraph.' },
          ]),
        });

        expect(article.blocks).toHaveLength(3);
        expect(article.blocks[2]).toEqual(
          expect.objectContaining({ html: 'A third paragraph.' }),
        );
      });

      it('replaces the whole body in replace mode, snapshotting first', async () => {
        const article = { ...ARTICLE, blocks: [...FILED_BLOCKS] };
        stubPieceWithArticle(article);

        await service.fileDraft('writer-1', 'piece-1', {
          mode: 'replace',
          blocks: [
            { id: 'client-9', kind: 'paragraph', html: 'A corrected draft.' },
          ],
        });

        expect(article.blocks).toHaveLength(1);
        // The pre-replace body has to be recoverable: a filing must never be
        // the one write in this service that loses work irrecoverably.
        expect(articleVersions.create).toHaveBeenCalledWith(
          expect.objectContaining({ label: 'Before refile' }),
        );
      });

      it('records the filed word count on the brief, spreading the rest of the blob (PRD-127)', async () => {
        const article = { ...ARTICLE, blocks: [...FILED_BLOCKS] };
        const piece = stubPieceWithArticle(article);
        piece.brief = {
          angle: 'Start at the waiting list.',
          wants: ['scene setting'],
          avoid: 'diagnosis talk',
          wordCount: 1500,
          filedWords: null,
          rate: '€0.30/word',
          killFee: '20%',
          commissionedBy: 'Marta',
          commissionedOn: '2026-07-01',
          art: '',
        };

        const result = await service.fileDraft('writer-1', 'piece-1');

        // "The first paragraph." + "The second paragraph." = 6 words.
        expect(piece.brief?.filedWords).toBe(6);
        expect(piece.brief?.angle).toBe('Start at the waiting list.');
        expect(piece.brief?.wordCount).toBe(1500);
        expect(piece.brief?.killFee).toBe('20%');
        expect(result.words).toBe(6);
      });
    });

    describe('getMyDraft (PRD-122a)', () => {
      it("throws ForbiddenException for another contributor's piece", async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, writerId: 'writer-2' });

        await expect(
          service.getMyDraft('writer-1', 'piece-1'),
        ).rejects.toMatchObject({
          constructor: ForbiddenException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_ASSIGNED_TO_YOU,
          },
        });
      });

      it('returns the draft body and the version to file against', async () => {
        pieces.findOne.mockResolvedValue({
          ...PIECE,
          writerId: 'writer-1',
          articleId: 'article-1',
        });
        articles.findOne.mockResolvedValue({
          ...ARTICLE,
          version: 7,
          blocks: [
            { id: 'block-1', kind: 'paragraph', html: 'Three words here.' },
          ],
        });

        const result = await service.getMyDraft('writer-1', 'piece-1');

        expect(result.hasDraft).toBe(true);
        expect(result.version).toBe(7);
        expect(result.blocks).toHaveLength(1);
      });

      it('never creates an article row on a read', async () => {
        pieces.findOne.mockResolvedValue({
          ...PIECE,
          writerId: 'writer-1',
          articleId: null,
        });

        const result = await service.getMyDraft('writer-1', 'piece-1');

        expect(result.hasDraft).toBe(false);
        expect(result.version).toBe(0);
        expect(articles.save).not.toHaveBeenCalled();
        expect(pieces.save).not.toHaveBeenCalled();
      });
    });
  });

  describe('listMagazineEditors', () => {
    it('returns only magazine_editor staff-role holders and admins, hand-mapped with no user-table leak', async () => {
      staffRoles.find.mockResolvedValue([
        {
          id: 'grant-1',
          userId: 'editor-1',
          role: 'magazine_editor',
          grantedById: null,
          grantedAt: new Date('2026-08-01T00:00:00.000Z'),
        },
      ]);
      users.find.mockResolvedValue([
        makeUser({ id: 'admin-1', role: UserRole.Admin }),
      ]);
      // A plain member who is neither an editor nor an admin has a profile
      // too, but must never surface here — proves the query, not just the
      // mapper, does the filtering.
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'editor-1',
          firstName: 'Kai',
          lastName: 'Duarte',
        }),
        makeProfile({ userId: 'admin-1', firstName: 'Ana', lastName: 'Silva' }),
      ]);

      const result = await service.listMagazineEditors();

      expect(result.map((editor) => editor.id).sort()).toEqual(
        ['admin-1', 'editor-1'].sort(),
      );
      for (const editor of result) {
        expect(Object.keys(editor).sort()).toEqual(
          ['avatarUrl', 'id', 'initials', 'name'].sort(),
        );
        expect(editor).not.toHaveProperty('email');
        expect(editor).not.toHaveProperty('googleId');
        expect(editor).not.toHaveProperty('role');
      }
    });

    it('dedupes a user who is both an admin and a magazine_editor grant holder', async () => {
      staffRoles.find.mockResolvedValue([
        {
          id: 'grant-1',
          userId: 'admin-1',
          role: 'magazine_editor',
          grantedById: null,
          grantedAt: new Date('2026-08-01T00:00:00.000Z'),
        },
      ]);
      users.find.mockResolvedValue([
        makeUser({ id: 'admin-1', role: UserRole.Admin }),
      ]);
      profiles.find.mockResolvedValue([
        makeProfile({ userId: 'admin-1', firstName: 'Ana', lastName: 'Silva' }),
      ]);

      const result = await service.listMagazineEditors();

      expect(result).toHaveLength(1);
    });

    it('returns an empty array when nobody holds the role and there are no admins', async () => {
      staffRoles.find.mockResolvedValue([]);
      users.find.mockResolvedValue([]);

      const result = await service.listMagazineEditors();

      expect(result).toEqual([]);
      expect(profiles.find).not.toHaveBeenCalled();
    });
  });

  describe('getCurrentIssueSummary', () => {
    it('returns the highest-number issue with filled/slots derived from real data', async () => {
      issues.find.mockResolvedValue([
        {
          id: 'issue-1',
          number: '07',
          theme: 'Chosen family',
          publishedOn: '2026-09-30',
          closesOn: '2026-09-12',
        } as MagazineIssue,
      ]);
      pieces.count.mockResolvedValue(3);
      sections.find.mockResolvedValue([
        { id: 's1', name: 'Cover', target: 1, note: '', orderIndex: 0 },
        { id: 's2', name: 'Features', target: 4, note: '', orderIndex: 1 },
      ]);

      const result = await service.getCurrentIssueSummary();

      expect(issues.find).toHaveBeenCalledWith(
        expect.objectContaining({ order: { number: 'DESC' }, take: 1 }),
      );
      expect(pieces.count).toHaveBeenCalledWith({
        where: { issueId: 'issue-1' },
      });
      expect(result).toEqual({
        id: 'issue-1',
        number: '07',
        theme: 'Chosen family',
        filled: 3,
        slots: 5,
        publishedOn: '2026-09-30',
        closesOn: '2026-09-12',
      });
    });

    it('returns null when no issue exists yet', async () => {
      issues.find.mockResolvedValue([]);

      const result = await service.getCurrentIssueSummary();

      expect(result).toBeNull();
      expect(pieces.count).not.toHaveBeenCalled();
    });
  });

  describe('listPieces saved view v-art', () => {
    // The saved view is SQL now (CNT-09) — it narrows before the LIMIT rather
    // than filtering `getMany()`'s full result set — so the assertion is on the
    // predicate handed to the query builder, not on rows discarded afterwards.
    function makeListQueryBuilder(rows: unknown[], total: number) {
      return {
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        offset: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([rows, total]),
      };
    }

    it('narrows to pieces whose art is none or brief (still needs art) in SQL', async () => {
      const queryBuilder = makeListQueryBuilder(
        [
          { ...PIECE, id: 'piece-none', art: 'none' as const },
          { ...PIECE, id: 'piece-brief', art: 'brief' as const },
        ],
        2,
      );
      pieces.createQueryBuilder.mockReturnValue(queryBuilder);

      const result = await service.listPieces({ savedView: 'v-art' });

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        "piece.art IN ('none', 'brief')",
      );
      expect(result.items.map((item) => item.id).sort()).toEqual(
        ['piece-brief', 'piece-none'].sort(),
      );
    });

    it('returns the paginated envelope and defaults to page 1', async () => {
      const queryBuilder = makeListQueryBuilder([{ ...PIECE, id: 'p1' }], 137);
      pieces.createQueryBuilder.mockReturnValue(queryBuilder);

      const result = await service.listPieces({});

      expect(queryBuilder.offset).toHaveBeenCalledWith(0);
      expect(queryBuilder.limit).toHaveBeenCalledWith(50);
      expect(result).toMatchObject({ total: 137, page: 1, pageSize: 50 });
      expect(result.items).toHaveLength(1);
    });

    it('offsets by the requested page and honours pageSize', async () => {
      const queryBuilder = makeListQueryBuilder([], 0);
      pieces.createQueryBuilder.mockReturnValue(queryBuilder);

      await service.listPieces({ page: 3, pageSize: 10 });

      expect(queryBuilder.offset).toHaveBeenCalledWith(20);
      expect(queryBuilder.limit).toHaveBeenCalledWith(10);
    });

    // One grouped event query and one payment query for the whole page, so a
    // 50-row board costs two extra round trips however many rows it shows.
    it('reads stageEnteredAt and paymentStatus for the page in two batched queries', async () => {
      pieces.createQueryBuilder.mockReturnValue(
        makeListQueryBuilder(
          [
            { ...PIECE, id: 'piece-moved', stage: 'edit' as const },
            { ...PIECE, id: 'piece-fresh' },
          ],
          2,
        ),
      );
      const stageEntryQueryBuilder = makeStageEntryQueryBuilder([
        { pieceId: 'piece-moved', enteredAt: new Date('2026-08-06T09:00:00Z') },
      ]);
      pieceEvents.createQueryBuilder.mockReturnValue(stageEntryQueryBuilder);
      payments.find.mockResolvedValue([
        { pieceId: 'piece-moved', status: 'paid' },
        { pieceId: 'piece-fresh', status: 'agreed' },
      ]);

      const result = await service.listPieces({});

      expect(pieceEvents.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(stageEntryQueryBuilder.where).toHaveBeenCalledWith(
        'stageEvent.pieceId IN (:...pieceIds)',
        { pieceIds: ['piece-moved', 'piece-fresh'] },
      );
      expect(payments.find).toHaveBeenCalledTimes(1);
      expect(result.items).toEqual([
        expect.objectContaining({
          id: 'piece-moved',
          stageEnteredAt: '2026-08-06T09:00:00.000Z',
          paymentStatus: 'paid',
        }),
        expect.objectContaining({
          id: 'piece-fresh',
          stageEnteredAt: PIECE.createdAt.toISOString(),
          paymentStatus: 'owed',
        }),
      ]);
    });

    it('runs no stage or payment query for an empty page', async () => {
      pieces.createQueryBuilder.mockReturnValue(makeListQueryBuilder([], 0));

      await service.listPieces({});

      expect(pieceEvents.createQueryBuilder).not.toHaveBeenCalled();
      expect(payments.find).not.toHaveBeenCalled();
    });

    // PRD-437: the board tells a scheduled piece from one merely ready, so
    // each row carries its linked article's or deck's `publishedAt`.
    it('carries each row its linked content publishedAt, batched per format', async () => {
      const scheduledInstant = new Date('2026-10-05T08:00:00.000Z');
      pieces.createQueryBuilder.mockReturnValue(
        makeListQueryBuilder(
          [
            { ...PIECE, id: 'piece-article', articleId: 'article-1' },
            {
              ...PIECE,
              id: 'piece-deck',
              format: 'deck' as const,
              deckId: 'deck-1',
            },
            { ...PIECE, id: 'piece-empty' },
          ],
          3,
        ),
      );
      articles.find.mockResolvedValue([
        { id: 'article-1', publishedAt: scheduledInstant },
      ]);
      decks.find.mockResolvedValue([{ id: 'deck-1', publishedAt: null }]);

      const result = await service.listPieces({});

      expect(articles.find).toHaveBeenCalledWith({
        where: { id: In(['article-1']) },
        select: { id: true, publishedAt: true },
      });
      expect(decks.find).toHaveBeenCalledWith({
        where: { id: In(['deck-1']) },
        select: { id: true, publishedAt: true },
      });
      expect(result.items).toEqual([
        expect.objectContaining({
          id: 'piece-article',
          publishedAt: '2026-10-05T08:00:00.000Z',
        }),
        expect.objectContaining({ id: 'piece-deck', publishedAt: null }),
        expect.objectContaining({ id: 'piece-empty', publishedAt: null }),
      ]);
    });

    it('runs no content query when no row links an article or deck', async () => {
      pieces.createQueryBuilder.mockReturnValue(
        makeListQueryBuilder([{ ...PIECE, id: 'piece-empty' }], 1),
      );

      await service.listPieces({});

      expect(articles.find).not.toHaveBeenCalled();
      expect(decks.find).not.toHaveBeenCalled();
    });
  });

  describe('searchArchive', () => {
    function makeQueryBuilder(rows: unknown[]) {
      return {
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(rows),
      };
    }

    const PUBLISHED_ARTICLE = {
      ...ARTICLE,
      id: 'article-2',
      title: 'On chosen family',
      authorId: 'author-1',
      issueId: 'issue-1',
      tags: ['family'],
      publishedAt: new Date('2026-07-01T00:00:00.000Z'),
    };

    const PUBLISHED_DECK = {
      id: 'deck-1',
      slug: 'nightlife-map',
      title: 'Nightlife, mapped',
      kicker: '',
      section: 'Culture',
      byline: 'Sofia Andrade',
      role: null,
      authorBio: '',
      cover: '',
      coverDesc: '',
      readTime: '',
      tags: ['nightlife'],
      related: [],
      slides: [],
      publishedAt: new Date('2026-06-01T00:00:00.000Z'),
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    } as MagazineDeck;

    it('returns matching published articles and decks, mapped and merged newest-first', async () => {
      articles.createQueryBuilder.mockReturnValue(
        makeQueryBuilder([PUBLISHED_ARTICLE]),
      );
      decks.createQueryBuilder.mockReturnValue(
        makeQueryBuilder([PUBLISHED_DECK]),
      );
      authors.find.mockResolvedValue([{ id: 'author-1', name: 'Kai Duarte' }]);
      issues.find.mockResolvedValue([{ id: 'issue-1', number: '05' }]);

      const result = await service.searchArchive('chosen');

      expect(result).toEqual([
        {
          title: 'On chosen family',
          issue: '05',
          by: 'Kai Duarte',
          tags: ['family'],
        },
        {
          title: 'Nightlife, mapped',
          issue: null,
          by: 'Sofia Andrade',
          tags: ['nightlife'],
        },
      ]);
    });

    it('excludes unpublished content — the query only ever loads published rows', async () => {
      const articleQueryBuilder = makeQueryBuilder([]);
      const deckQueryBuilder = makeQueryBuilder([]);
      articles.createQueryBuilder.mockReturnValue(articleQueryBuilder);
      decks.createQueryBuilder.mockReturnValue(deckQueryBuilder);

      const result = await service.searchArchive('anything');

      expect(articleQueryBuilder.where).toHaveBeenCalledWith(
        'article.published_at IS NOT NULL',
      );
      expect(deckQueryBuilder.where).toHaveBeenCalledWith(
        'deck.published_at IS NOT NULL',
      );
      expect(result).toEqual([]);
    });

    it('returns recent published items when the query is empty, skipping the text filter', async () => {
      const articleQueryBuilder = makeQueryBuilder([PUBLISHED_ARTICLE]);
      const deckQueryBuilder = makeQueryBuilder([]);
      articles.createQueryBuilder.mockReturnValue(articleQueryBuilder);
      decks.createQueryBuilder.mockReturnValue(deckQueryBuilder);
      authors.find.mockResolvedValue([{ id: 'author-1', name: 'Kai Duarte' }]);
      issues.find.mockResolvedValue([{ id: 'issue-1', number: '05' }]);

      const result = await service.searchArchive('');

      // No TEXT filter — that is the point of an empty query. The
      // not-yet-published guard is a separate `andWhere` that always runs, so
      // assert the conditions are exactly that guard, with no folded LIKE.
      const articleConditions = (
        articleQueryBuilder.andWhere.mock.calls as [string, unknown?][]
      ).map(([condition]) => condition);
      expect(articleConditions).toEqual(['article.published_at <= :now']);
      expect(deckQueryBuilder.andWhere).not.toHaveBeenCalled();
      expect(result).toHaveLength(1);
    });
  });

  describe('article comments (Magazine Desk Phase 7, Task D1)', () => {
    function stubSoleEditor() {
      staffRoles.find.mockResolvedValue([
        {
          id: 'grant-1',
          userId: 'editor-1',
          role: 'magazine_editor',
          grantedById: null,
          grantedAt: new Date('2026-08-01T00:00:00.000Z'),
        },
      ]);
      users.find.mockResolvedValue([]);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'editor-1',
          firstName: 'Marta',
          lastName: 'Reis',
        }),
      ]);
    }

    describe('listArticleComments', () => {
      it('returns an empty array when the piece has no article yet', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: null });

        const result = await service.listArticleComments('piece-1');

        expect(result).toEqual([]);
        expect(articleComments.find).not.toHaveBeenCalled();
      });

      it('throws NotFoundException when the piece does not exist', async () => {
        pieces.findOne.mockResolvedValue(null);

        await expect(
          service.listArticleComments('missing'),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
        });
      });

      it('returns a nested tree with resolved author names and no leak', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        stubSoleEditor();
        const topComment = {
          id: 'comment-1',
          articleId: 'article-1',
          blockId: null,
          parentId: null,
          authorId: 'editor-1',
          body: 'Nice lede.',
          resolved: false,
          createdAt: new Date('2026-08-09T09:00:00Z'),
        };
        const reply = {
          id: 'comment-2',
          articleId: 'article-1',
          blockId: null,
          parentId: 'comment-1',
          authorId: 'editor-1',
          body: 'Agreed.',
          resolved: false,
          createdAt: new Date('2026-08-09T10:00:00Z'),
        };
        articleComments.find.mockResolvedValue([topComment, reply]);

        const result = await service.listArticleComments('piece-1');

        expect(articleComments.find).toHaveBeenCalledWith({
          where: { articleId: 'article-1' },
        });
        expect(result).toHaveLength(1);
        expect(result[0]?.author).toBe('Marta Reis');
        expect(result[0]?.author).not.toContain('@');
        expect(result[0]?.replies).toHaveLength(1);
        expect(result[0]?.replies[0]?.author).toBe('Marta Reis');
      });

      it('resolves a non-editor author (e.g. a writer) via a batched Profile lookup', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        staffRoles.find.mockResolvedValue([]);
        users.find.mockResolvedValue([]);
        profiles.find.mockResolvedValue([
          makeProfile({
            userId: 'writer-9',
            firstName: 'Nina',
            lastName: 'Costa',
          }),
        ]);
        articleComments.find.mockResolvedValue([
          {
            id: 'comment-1',
            articleId: 'article-1',
            blockId: null,
            parentId: null,
            authorId: 'writer-9',
            body: 'Should we cut this?',
            resolved: false,
            createdAt: new Date('2026-08-09T09:00:00Z'),
          },
        ]);

        const [comment] = await service.listArticleComments('piece-1');

        expect(comment?.author).toBe('Nina Costa');
        expect(comment?.author).not.toContain('writer-9');
      });
    });

    describe('addArticleComment', () => {
      it('creates a top-level comment on the existing article and records a commented event', async () => {
        const piece = { ...PIECE, articleId: 'article-1' };
        pieces.findOne.mockResolvedValue(piece);
        articles.findOne.mockResolvedValue({ ...ARTICLE, id: 'article-1' });
        stubSoleEditor();
        articleComments.save.mockImplementation(
          (entity: MagazineArticleComment) => {
            entity.id = entity.id ?? 'comment-new';
            entity.createdAt =
              entity.createdAt ?? new Date('2026-08-10T09:00:00Z');
            return Promise.resolve(entity);
          },
        );

        const dto = { body: 'Watch this transition.', blockId: 'block-1' };
        const result = await service.addArticleComment(
          'piece-1',
          'editor-1',
          dto,
        );

        expect(articleComments.create).toHaveBeenCalledWith(
          expect.objectContaining({
            articleId: 'article-1',
            blockId: 'block-1',
            parentId: null,
            authorId: 'editor-1',
            body: 'Watch this transition.',
            resolved: false,
          }),
        );
        expect(pieceEvents.create).toHaveBeenCalledWith(
          expect.objectContaining({
            pieceId: 'piece-1',
            actorId: 'editor-1',
            action: 'commented',
          }),
        );
        expect(result.parentId).toBeNull();
        expect(result.replies).toEqual([]);
        expect(result.author).toBe('Marta Reis');
      });

      it('auto-creates the article draft first when the piece has none yet', async () => {
        const piece = { ...PIECE, articleId: null };
        pieces.findOne.mockResolvedValue(piece);
        articles.save.mockImplementation((entity: MagazineArticle) => {
          entity.id = 'article-1';
          return Promise.resolve(entity);
        });
        stubSoleEditor();
        articleComments.save.mockImplementation(
          (entity: MagazineArticleComment) => {
            entity.id = entity.id ?? 'comment-new';
            entity.createdAt =
              entity.createdAt ?? new Date('2026-08-10T09:00:00Z');
            return Promise.resolve(entity);
          },
        );

        await service.addArticleComment('piece-1', 'editor-1', {
          body: 'First note.',
        });

        expect(piece.articleId).toBe('article-1');
        expect(articleComments.create).toHaveBeenCalledWith(
          expect.objectContaining({ articleId: 'article-1' }),
        );
      });

      it('throws NotFoundException when the piece does not exist', async () => {
        pieces.findOne.mockResolvedValue(null);

        await expect(
          service.addArticleComment('missing', 'editor-1', {
            body: 'hello',
          }),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
        });
      });
    });

    describe('replyToArticleComment', () => {
      it('creates a reply inheriting the parent articleId, with no blockId of its own', async () => {
        const parent = {
          id: 'comment-1',
          articleId: 'article-1',
          blockId: 'block-1',
          parentId: null,
          authorId: 'editor-1',
          body: 'Original note.',
          resolved: false,
          createdAt: new Date('2026-08-09T09:00:00Z'),
        };
        articleComments.findOne.mockResolvedValue(parent);
        stubSoleEditor();
        articleComments.save.mockImplementation(
          (entity: MagazineArticleComment) => {
            entity.id = entity.id ?? 'reply-1';
            entity.createdAt =
              entity.createdAt ?? new Date('2026-08-10T09:00:00Z');
            return Promise.resolve(entity);
          },
        );

        const result = await service.replyToArticleComment(
          'comment-1',
          'editor-1',
          { body: 'Good point.' },
        );

        expect(articleComments.create).toHaveBeenCalledWith(
          expect.objectContaining({
            articleId: 'article-1',
            blockId: null,
            parentId: 'comment-1',
            authorId: 'editor-1',
            body: 'Good point.',
          }),
        );
        expect(result.parentId).toBe('comment-1');
      });

      it('throws NotFoundException when the parent comment does not exist', async () => {
        articleComments.findOne.mockResolvedValue(null);

        await expect(
          service.replyToArticleComment('missing', 'editor-1', {
            body: 'hi',
          }),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_DESK_COMMENT_NOT_FOUND,
          },
        });
        expect(articleComments.save).not.toHaveBeenCalled();
      });
    });

    describe('resolveArticleComment', () => {
      it('sets resolved to true and back to false idempotently', async () => {
        const comment = {
          id: 'comment-1',
          articleId: 'article-1',
          blockId: null,
          parentId: null,
          authorId: 'editor-1',
          body: 'Fix this.',
          resolved: false,
          createdAt: new Date('2026-08-09T09:00:00Z'),
        };
        articleComments.findOne.mockResolvedValue(comment);
        stubSoleEditor();

        const resolved = await service.resolveArticleComment('comment-1', {
          resolved: true,
        });
        expect(resolved.resolved).toBe(true);

        const reopened = await service.resolveArticleComment('comment-1', {
          resolved: false,
        });
        expect(reopened.resolved).toBe(false);
      });

      it('throws NotFoundException when the comment does not exist', async () => {
        articleComments.findOne.mockResolvedValue(null);

        await expect(
          service.resolveArticleComment('missing', { resolved: true }),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_DESK_COMMENT_NOT_FOUND,
          },
        });
      });
    });
  });

  describe('article versions (Magazine Desk Phase 7, Task E1)', () => {
    function stubSoleEditor() {
      staffRoles.find.mockResolvedValue([
        {
          id: 'grant-1',
          userId: 'editor-1',
          role: 'magazine_editor',
          grantedById: null,
          grantedAt: new Date('2026-08-01T00:00:00.000Z'),
        },
      ]);
      users.find.mockResolvedValue([]);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'editor-1',
          firstName: 'Marta',
          lastName: 'Reis',
        }),
      ]);
    }

    function stubArticleVersionSave() {
      articleVersions.save.mockImplementation(
        (entity: MagazineArticleVersion) => {
          entity.id = entity.id ?? `version-${Math.random()}`;
          entity.createdAt = entity.createdAt ?? new Date();
          return Promise.resolve(entity);
        },
      );
    }

    describe('listArticleVersions', () => {
      it('returns an empty array when the piece has no article yet', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: null });

        const result = await service.listArticleVersions('piece-1');

        expect(result).toEqual([]);
        expect(articleVersions.find).not.toHaveBeenCalled();
      });

      it('throws NotFoundException when the piece does not exist', async () => {
        pieces.findOne.mockResolvedValue(null);

        await expect(
          service.listArticleVersions('missing'),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
        });
      });

      it('lists versions newest-first with resolved author names and no blocks payload', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        stubSoleEditor();
        articleVersions.find.mockResolvedValue([
          {
            id: 'version-2',
            articleId: 'article-1',
            label: 'Manual save',
            authorId: 'editor-1',
            blocks: [{ id: 'b1', kind: 'paragraph', html: 'Newer.' }],
            createdAt: new Date('2026-08-10T09:00:00Z'),
          },
          {
            id: 'version-1',
            articleId: 'article-1',
            label: 'Filed draft',
            authorId: 'editor-1',
            blocks: [{ id: 'b1', kind: 'paragraph', html: 'Older.' }],
            createdAt: new Date('2026-08-09T09:00:00Z'),
          },
        ]);

        const result = await service.listArticleVersions('piece-1');

        expect(articleVersions.find).toHaveBeenCalledWith({
          where: { articleId: 'article-1' },
          order: { createdAt: 'DESC' },
        });
        expect(result.map((version) => version.id)).toEqual([
          'version-2',
          'version-1',
        ]);
        expect(result[0]?.author).toBe('Marta Reis');
        for (const version of result) {
          expect(version).not.toHaveProperty('blocks');
        }
      });
    });

    describe('getArticleVersion', () => {
      it('throws NotFoundException when the version does not exist', async () => {
        articleVersions.findOne.mockResolvedValue(null);

        await expect(
          service.getArticleVersion('missing'),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_ARTICLE_VERSION_NOT_FOUND,
          },
        });
      });

      it('returns the full blocks snapshot alongside the resolved author', async () => {
        stubSoleEditor();
        articleVersions.findOne.mockResolvedValue({
          id: 'version-1',
          articleId: 'article-1',
          label: 'Manual save',
          authorId: 'editor-1',
          blocks: [{ id: 'b1', kind: 'paragraph', html: 'Hello.' }],
          createdAt: new Date('2026-08-09T09:00:00Z'),
        });

        const result = await service.getArticleVersion('version-1');

        expect(result.blocks).toEqual([
          { id: 'b1', kind: 'paragraph', html: 'Hello.' },
        ]);
        expect(result.author).toBe('Marta Reis');
      });
    });

    describe('createArticleVersion', () => {
      it("snapshots the article's current blocks under the default 'Manual save' label", async () => {
        const piece = { ...PIECE, articleId: 'article-1' };
        pieces.findOne.mockResolvedValue(piece);
        const article = {
          ...ARTICLE,
          id: 'article-1',
          blocks: [{ id: 'b1', kind: 'paragraph', html: 'Current text.' }],
        };
        articles.findOne.mockResolvedValue(article);
        stubSoleEditor();
        stubArticleVersionSave();

        const result = await service.createArticleVersion(
          'piece-1',
          'editor-1',
        );

        expect(articleVersions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            articleId: 'article-1',
            label: 'Manual save',
            authorId: 'editor-1',
            blocks: [{ id: 'b1', kind: 'paragraph', html: 'Current text.' }],
          }),
        );
        expect(result.label).toBe('Manual save');
        expect(result.author).toBe('Marta Reis');
      });

      it('honors an explicit label when provided', async () => {
        const piece = { ...PIECE, articleId: 'article-1' };
        pieces.findOne.mockResolvedValue(piece);
        articles.findOne.mockResolvedValue({ ...ARTICLE, id: 'article-1' });
        stubSoleEditor();
        stubArticleVersionSave();

        const result = await service.createArticleVersion(
          'piece-1',
          'editor-1',
          'Before big rewrite',
        );

        expect(result.label).toBe('Before big rewrite');
      });

      it('auto-creates the article draft first when the piece has none yet', async () => {
        const piece = { ...PIECE, articleId: null };
        pieces.findOne.mockResolvedValue(piece);
        articles.save.mockImplementation((entity: MagazineArticle) => {
          entity.id = 'article-1';
          return Promise.resolve(entity);
        });
        stubSoleEditor();
        stubArticleVersionSave();

        await service.createArticleVersion('piece-1', 'editor-1');

        expect(piece.articleId).toBe('article-1');
        expect(articleVersions.create).toHaveBeenCalledWith(
          expect.objectContaining({ articleId: 'article-1' }),
        );
      });
    });

    describe('restoreArticleVersion', () => {
      it('throws NotFoundException when the piece does not exist', async () => {
        pieces.findOne.mockResolvedValue(null);

        await expect(
          service.restoreArticleVersion('missing', 'version-1', 'editor-1'),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
        });
      });

      it('throws NotFoundException when the piece has no article yet', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: null });

        await expect(
          service.restoreArticleVersion('piece-1', 'version-1', 'editor-1'),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_HAS_NO_ARTICLE },
        });
      });

      it('throws NotFoundException when the version does not exist', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articleVersions.findOne.mockResolvedValue(null);

        await expect(
          service.restoreArticleVersion('piece-1', 'missing', 'editor-1'),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_ARTICLE_VERSION_NOT_FOUND,
          },
        });
      });

      it('throws NotFoundException when the version belongs to a different article', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articleVersions.findOne.mockResolvedValue({
          id: 'version-1',
          articleId: 'some-other-article',
          label: 'Manual save',
          authorId: 'editor-1',
          blocks: [],
          createdAt: new Date('2026-08-09T09:00:00Z'),
        });

        await expect(
          service.restoreArticleVersion('piece-1', 'version-1', 'editor-1'),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_ARTICLE_VERSION_NOT_IN_PIECE,
          },
        });
        expect(articles.save).not.toHaveBeenCalled();
      });

      it('copies the version blocks back onto the article and records both a "Before restore" and a "Restored from…" version, losing nothing', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        const versionBlocks = [
          { id: 'b1', kind: 'paragraph', html: 'Old text.' },
        ];
        const version = {
          id: 'version-1',
          articleId: 'article-1',
          label: 'Filed draft',
          authorId: 'writer-1',
          blocks: versionBlocks,
          createdAt: new Date('2026-08-05T09:00:00Z'),
        };
        articleVersions.findOne.mockResolvedValue(version);
        const article = {
          ...ARTICLE,
          id: 'article-1',
          blocks: [{ id: 'b2', kind: 'paragraph', html: 'Current text.' }],
        };
        articles.findOne.mockResolvedValue(article);
        stubArticleVersionSave();

        const result = await service.restoreArticleVersion(
          'piece-1',
          'version-1',
          'editor-1',
        );

        // The article now carries the restored blocks.
        expect(article.blocks).toEqual(versionBlocks);
        expect(articles.save).toHaveBeenCalledWith(article);
        expect(result.blocks).toEqual(versionBlocks);

        // Nothing is lost: the pre-restore state and the restore itself both
        // became new versions.
        expect(articleVersions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            articleId: 'article-1',
            label: 'Before restore',
            authorId: 'editor-1',
            blocks: [{ id: 'b2', kind: 'paragraph', html: 'Current text.' }],
          }),
        );
        expect(articleVersions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            articleId: 'article-1',
            label: 'Restored from 2026-08-05',
            authorId: 'editor-1',
            blocks: versionBlocks,
          }),
        );
        expect(articleVersions.save).toHaveBeenCalledTimes(2);

        // The audit trail records the restore.
        expect(pieceEvents.create).toHaveBeenCalledWith(
          expect.objectContaining({
            pieceId: 'piece-1',
            actorId: 'editor-1',
            action: 'version_restored',
          }),
        );
      });

      it('copies the blocks by value — mutating the source version afterward never changes the restored article', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        const versionBlocks = [
          { id: 'b1', kind: 'paragraph', html: 'Old text.' },
        ];
        const version = {
          id: 'version-1',
          articleId: 'article-1',
          label: 'Filed draft',
          authorId: 'writer-1',
          blocks: versionBlocks,
          createdAt: new Date('2026-08-05T09:00:00Z'),
        };
        articleVersions.findOne.mockResolvedValue(version);
        const article = { ...ARTICLE, id: 'article-1', blocks: [] };
        articles.findOne.mockResolvedValue(article);
        stubArticleVersionSave();

        await service.restoreArticleVersion('piece-1', 'version-1', 'editor-1');

        (versionBlocks[0] as { html: string }).html = 'Mutated after restore.';

        expect((article.blocks[0] as unknown as { html: string }).html).toBe(
          'Old text.',
        );
      });

      it('rejects a malformed version blocks snapshot rather than saving it', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, articleId: 'article-1' });
        articleVersions.findOne.mockResolvedValue({
          id: 'version-1',
          articleId: 'article-1',
          label: 'Filed draft',
          authorId: 'writer-1',
          blocks: [{ id: 'b1', kind: 'paragraph' }],
          createdAt: new Date('2026-08-05T09:00:00Z'),
        });
        articles.findOne.mockResolvedValue({ ...ARTICLE, id: 'article-1' });
        stubArticleVersionSave();

        await expect(
          service.restoreArticleVersion('piece-1', 'version-1', 'editor-1'),
        ).rejects.toMatchObject({
          constructor: BadRequestException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_ARTICLE_BLOCK_FIELD_REQUIRED,
          },
        });
        expect(articles.save).not.toHaveBeenCalled();
        expect(articleVersions.create).not.toHaveBeenCalled();
      });
    });

    describe('fileDraft auto-snapshot', () => {
      it("records a 'Filed draft' version when the piece has a linked article", async () => {
        const piece = {
          ...PIECE,
          writerId: 'writer-1',
          stage: 'drafting' as const,
          articleId: 'article-1',
        };
        pieces.findOne.mockResolvedValue(piece);
        payments.findOne.mockResolvedValue(null);
        const article = { ...ARTICLE, id: 'article-1' };
        articles.findOne.mockResolvedValue(article);
        stubArticleVersionSave();

        await service.fileDraft('writer-1', 'piece-1');

        expect(articleVersions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            articleId: 'article-1',
            label: 'Filed draft',
            authorId: 'writer-1',
          }),
        );
      });

      it('skips the snapshot (never crashes) when the piece has no article yet', async () => {
        const piece = {
          ...PIECE,
          writerId: 'writer-1',
          stage: 'drafting' as const,
          articleId: null,
        };
        pieces.findOne.mockResolvedValue(piece);
        payments.findOne.mockResolvedValue(null);

        await expect(
          service.fileDraft('writer-1', 'piece-1'),
        ).resolves.toBeDefined();
        expect(articleVersions.create).not.toHaveBeenCalled();
        expect(articles.findOne).not.toHaveBeenCalled();
      });
    });
  });

  describe('piece message thread (Magazine Desk Phase 7, Task F1)', () => {
    // SECURITY IS THE THEME — every test here proves the access rule:
    // (a) the editor/admin surface (isEditor: true) OR (b) the piece's own
    // assigned writer (`piece.writerId === userId`), Forbidden otherwise.
    function stubSoleEditor() {
      staffRoles.find.mockResolvedValue([
        {
          id: 'grant-1',
          userId: 'editor-1',
          role: 'magazine_editor',
          grantedById: null,
          grantedAt: new Date('2026-08-01T00:00:00.000Z'),
        },
      ]);
      users.find.mockResolvedValue([]);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'editor-1',
          firstName: 'Marta',
          lastName: 'Reis',
        }),
      ]);
    }

    function makeMessage(
      overrides: Partial<MagazinePieceMessage> = {},
    ): MagazinePieceMessage {
      return {
        id: 'message-1',
        pieceId: 'piece-1',
        authorId: 'editor-1',
        body: 'Any update on the draft?',
        createdAt: new Date('2026-08-09T09:00:00Z'),
        ...overrides,
      };
    }

    describe('listPieceMessages', () => {
      it('throws ForbiddenException for a writer who is NOT assigned to the piece', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, writerId: 'writer-1' });

        await expect(
          service.listPieceMessages('piece-1', 'writer-2', false),
        ).rejects.toMatchObject({
          constructor: ForbiddenException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_THREAD_FORBIDDEN,
          },
        });
        expect(pieceMessages.find).not.toHaveBeenCalled();
      });

      it('throws NotFoundException when the piece does not exist', async () => {
        pieces.findOne.mockResolvedValue(null);

        await expect(
          service.listPieceMessages('missing', 'writer-1', false),
        ).rejects.toMatchObject({
          constructor: NotFoundException,
          response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_NOT_FOUND },
        });
      });

      it('succeeds for the assigned writer', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, writerId: 'writer-1' });
        stubSoleEditor();
        pieceMessages.find.mockResolvedValue([makeMessage()]);

        await expect(
          service.listPieceMessages('piece-1', 'writer-1', false),
        ).resolves.toHaveLength(1);
      });

      it('succeeds for the editor regardless of which writer is assigned', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, writerId: 'writer-1' });
        stubSoleEditor();
        pieceMessages.find.mockResolvedValue([makeMessage()]);

        await expect(
          service.listPieceMessages('piece-1', 'editor-1', true),
        ).resolves.toHaveLength(1);
      });

      it('orders the thread oldest first, resolves author names, and computes fromMe against the requester', async () => {
        pieces.findOne.mockResolvedValue({
          ...PIECE,
          editorId: 'editor-1',
          writerId: 'writer-1',
        });
        staffRoles.find.mockResolvedValue([
          {
            id: 'grant-1',
            userId: 'editor-1',
            role: 'magazine_editor',
            grantedById: null,
            grantedAt: new Date('2026-08-01T00:00:00.000Z'),
          },
        ]);
        users.find.mockResolvedValue([]);
        profiles.find.mockResolvedValue([
          makeProfile({
            userId: 'editor-1',
            firstName: 'Marta',
            lastName: 'Reis',
          }),
          makeProfile({
            userId: 'writer-1',
            firstName: 'Kai',
            lastName: 'Duarte',
          }),
        ]);
        const fromEditor = makeMessage({
          id: 'message-1',
          authorId: 'editor-1',
          createdAt: new Date('2026-08-09T09:00:00Z'),
        });
        const fromWriter = makeMessage({
          id: 'message-2',
          authorId: 'writer-1',
          createdAt: new Date('2026-08-09T10:00:00Z'),
        });
        pieceMessages.find.mockResolvedValue([fromEditor, fromWriter]);

        const result = await service.listPieceMessages(
          'piece-1',
          'writer-1',
          false,
        );

        expect(pieceMessages.find).toHaveBeenCalledWith({
          where: { pieceId: 'piece-1' },
          order: { createdAt: 'ASC' },
        });
        expect(result.map((message) => message.id)).toEqual([
          'message-1',
          'message-2',
        ]);
        expect(result[0]?.author).toBe('Marta Reis');
        expect(result[0]?.fromMe).toBe(false);
        expect(result[1]?.author).toBe('Kai Duarte');
        expect(result[1]?.fromMe).toBe(true);
        expect(JSON.stringify(result)).not.toContain('editor-1');
        expect(JSON.stringify(result)).not.toContain('writer-1');
      });
    });

    describe('postPieceMessage', () => {
      it('throws ForbiddenException for a writer who is NOT assigned to the piece', async () => {
        pieces.findOne.mockResolvedValue({ ...PIECE, writerId: 'writer-1' });

        await expect(
          service.postPieceMessage('piece-1', 'writer-2', false, {
            body: 'Let me in?',
          }),
        ).rejects.toMatchObject({
          constructor: ForbiddenException,
          response: {
            code: MAGAZINE_ERROR_CODE.MAGAZINE_PIECE_THREAD_FORBIDDEN,
          },
        });
        expect(pieceMessages.save).not.toHaveBeenCalled();
        expect(notifications.create).not.toHaveBeenCalled();
      });

      it('succeeds for the assigned writer and notifies the assigned editor (the OTHER party)', async () => {
        const piece = {
          ...PIECE,
          editorId: 'editor-1',
          writerId: 'writer-1',
        };
        pieces.findOne.mockResolvedValue(piece);
        stubSoleEditor();
        pieceMessages.save.mockImplementation(
          (entity: MagazinePieceMessage) => {
            entity.id = entity.id ?? 'message-new';
            entity.createdAt =
              entity.createdAt ?? new Date('2026-08-10T09:00:00Z');
            return Promise.resolve(entity);
          },
        );

        const result = await service.postPieceMessage(
          'piece-1',
          'writer-1',
          false,
          { body: 'Filed the draft, take a look.' },
        );

        expect(pieceMessages.create).toHaveBeenCalledWith(
          expect.objectContaining({
            pieceId: 'piece-1',
            authorId: 'writer-1',
            body: 'Filed the draft, take a look.',
          }),
        );
        // The OTHER party is notified — the writer posted, so the target is
        // the piece's assigned EDITOR, never the writer themself.
        expect(notifications.create).toHaveBeenCalledWith(
          'editor-1',
          NotificationType.MagazinePieceMessage,
          expect.objectContaining({ pieceId: 'piece-1' }),
          'writer-1',
        );
        expect(result.fromMe).toBe(true);
      });

      it('succeeds for the editor and notifies the assigned writer (the OTHER party)', async () => {
        const piece = {
          ...PIECE,
          editorId: 'editor-1',
          writerId: 'writer-1',
        };
        pieces.findOne.mockResolvedValue(piece);
        stubSoleEditor();
        pieceMessages.save.mockImplementation(
          (entity: MagazinePieceMessage) => {
            entity.id = entity.id ?? 'message-new';
            entity.createdAt =
              entity.createdAt ?? new Date('2026-08-10T09:00:00Z');
            return Promise.resolve(entity);
          },
        );

        await service.postPieceMessage('piece-1', 'editor-1', true, {
          body: 'Chasing your draft — any update?',
        });

        // The OTHER party is notified — the editor posted, so the target is
        // the piece's assigned WRITER, never the editor themself.
        expect(notifications.create).toHaveBeenCalledWith(
          'writer-1',
          NotificationType.MagazinePieceMessage,
          expect.objectContaining({ pieceId: 'piece-1' }),
          'editor-1',
        );
      });

      it('skips the notification (never crashes) when the piece has no assigned writer', async () => {
        const piece = { ...PIECE, editorId: 'editor-1', writerId: null };
        pieces.findOne.mockResolvedValue(piece);
        stubSoleEditor();
        pieceMessages.save.mockImplementation(
          (entity: MagazinePieceMessage) => {
            entity.id = entity.id ?? 'message-new';
            entity.createdAt =
              entity.createdAt ?? new Date('2026-08-10T09:00:00Z');
            return Promise.resolve(entity);
          },
        );

        await expect(
          service.postPieceMessage('piece-1', 'editor-1', true, {
            body: 'Note to self, no writer yet.',
          }),
        ).resolves.toBeDefined();
        expect(notifications.create).not.toHaveBeenCalled();
      });

      it('still returns the saved message when the notification write fails (best-effort, never fails the post)', async () => {
        const piece = {
          ...PIECE,
          editorId: 'editor-1',
          writerId: 'writer-1',
        };
        pieces.findOne.mockResolvedValue(piece);
        stubSoleEditor();
        pieceMessages.save.mockImplementation(
          (entity: MagazinePieceMessage) => {
            entity.id = entity.id ?? 'message-new';
            entity.createdAt =
              entity.createdAt ?? new Date('2026-08-10T09:00:00Z');
            return Promise.resolve(entity);
          },
        );
        notifications.create.mockRejectedValueOnce(new Error('insert failed'));

        const result = await service.postPieceMessage(
          'piece-1',
          'writer-1',
          false,
          { body: 'Filed the draft, take a look.' },
        );

        expect(pieceMessages.save).toHaveBeenCalled();
        expect(result.fromMe).toBe(true);
      });
    });
  });

  /**
   * PRD-106 — the issue's submission deadline. Before this, the public
   * submit-story form printed a hardcoded "Submission deadline 15 August
   * 2026" from a frontend constant, so by September every writer opening the
   * form read a date three weeks in the past. Nothing on the desk could set a
   * real one; these two methods are what an editor writes it through.
   */
  describe('submission deadline', () => {
    it('404s an unknown issue number on read', async () => {
      issues.findOne.mockResolvedValue(null);
      await expect(service.getSubmissionDeadline('99')).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_ISSUE_NOT_FOUND },
      });
    });

    it('404s an unknown issue number on write', async () => {
      issues.findOne.mockResolvedValue(null);
      await expect(
        service.updateSubmissionDeadline(
          '99',
          { submissionDeadline: '2026-10-01' },
          'editor-1',
        ),
      ).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_ISSUE_NOT_FOUND },
      });
    });

    it('reads back null when the desk has set no deadline', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, submissionDeadline: null });
      await expect(service.getSubmissionDeadline('05')).resolves.toEqual({
        submissionDeadline: null,
      });
    });

    it('stores the date the editor set', async () => {
      const issue = { ...ISSUE, submissionDeadline: null };
      issues.findOne.mockResolvedValue(issue);

      await expect(
        service.updateSubmissionDeadline(
          '05',
          { submissionDeadline: '2026-10-01' },
          'editor-1',
        ),
      ).resolves.toEqual({ submissionDeadline: '2026-10-01' });
      expect(issues.save).toHaveBeenCalledWith(
        expect.objectContaining({ submissionDeadline: '2026-10-01' }),
      );
    });

    // `null` is a value here, not an omission: clearing the deadline is how
    // an editor takes the line back off the public form.
    it('clears the deadline on null', async () => {
      const issue = { ...ISSUE, submissionDeadline: '2026-10-01' };
      issues.findOne.mockResolvedValue(issue);

      await expect(
        service.updateSubmissionDeadline(
          '05',
          { submissionDeadline: null },
          'editor-1',
        ),
      ).resolves.toEqual({ submissionDeadline: null });
      expect(issues.save).toHaveBeenCalledWith(
        expect.objectContaining({ submissionDeadline: null }),
      );
    });

    // Nothing enforces an ordering against `publishedOn`: a desk reopens a
    // number, and refusing that move would protect nobody.
    it('accepts a deadline after the publish date', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, publishedOn: '2026-09-01' });
      await expect(
        service.updateSubmissionDeadline(
          '05',
          { submissionDeadline: '2026-12-01' },
          'editor-1',
        ),
      ).resolves.toEqual({ submissionDeadline: '2026-12-01' });
    });
  });

  // The day the issue stops taking copy: the desk header's "closes" line and
  // days-left countdown read it.
  describe('issue close date', () => {
    it('404s an unknown issue number on read', async () => {
      issues.findOne.mockResolvedValue(null);
      await expect(service.getIssueClosesOn('99')).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_ISSUE_NOT_FOUND },
      });
    });

    it('404s an unknown issue number on write', async () => {
      issues.findOne.mockResolvedValue(null);
      await expect(
        service.updateIssueClosesOn(
          '99',
          { closesOn: '2026-10-01' },
          'editor-1',
        ),
      ).rejects.toMatchObject({
        constructor: NotFoundException,
        response: { code: MAGAZINE_ERROR_CODE.MAGAZINE_ISSUE_NOT_FOUND },
      });
    });

    it('reads back null when the desk has set no close date', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, closesOn: null });
      await expect(service.getIssueClosesOn('05')).resolves.toEqual({
        closesOn: null,
      });
    });

    it('stores the date the editor set', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, closesOn: null });

      await expect(
        service.updateIssueClosesOn(
          '05',
          { closesOn: '2026-10-01' },
          'editor-1',
        ),
      ).resolves.toEqual({ closesOn: '2026-10-01' });
      expect(issues.save).toHaveBeenCalledWith(
        expect.objectContaining({ closesOn: '2026-10-01' }),
      );
    });

    it('clears the close date on null', async () => {
      issues.findOne.mockResolvedValue({ ...ISSUE, closesOn: '2026-10-01' });

      await expect(
        service.updateIssueClosesOn('05', { closesOn: null }, 'editor-1'),
      ).resolves.toEqual({ closesOn: null });
      expect(issues.save).toHaveBeenCalledWith(
        expect.objectContaining({ closesOn: null }),
      );
    });

    it('surfaces closesOn on every desk issue summary', async () => {
      issues.find.mockResolvedValue([
        { ...ISSUE, closesOn: '2026-09-12', publishedOn: '2026-09-30' },
      ]);
      pieces.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      });

      const [summary] = await service.listIssuesForDesk();

      expect(summary).toMatchObject({
        publishedOn: '2026-09-30',
        closesOn: '2026-09-12',
      });
    });
  });
});
