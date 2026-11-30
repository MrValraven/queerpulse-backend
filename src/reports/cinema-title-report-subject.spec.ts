import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { visibleCinemaTitleSql } from '../cinema/cinema-visibility';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { HousingListing } from '../housing-listings/entities/housing-listing.entity';
import { IdentitiesService } from '../identities/identities.service';
import { ConversationParticipant } from '../messaging/entities/conversation-participant.entity';
import { Conversation } from '../messaging/entities/conversation.entity';
import { Message } from '../messaging/entities/message.entity';
import { MetricsService } from '../metrics/metrics.service';
import { Report, ReportSubjectType } from './entities/report.entity';
import {
  CINEMA_REPORTABLE_TITLE_SQL,
  ReportsService,
  STUDIO_COPYRIGHT_CLAIM_SUBJECT_TYPES,
} from './reports.service';

const TITLE_ID = 'c1000000-0000-4000-8000-0000000000aa';
const HIDDEN_TITLE_ID = 'c1000000-0000-4000-8000-0000000000bb';
const REPORTER_ID = 'reporter-1';

const failureOf = async (pending: Promise<unknown>): Promise<HttpException> => {
  try {
    await pending;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error('Expected the call to throw');
};

describe('ReportsService: the Cinema title subject', () => {
  let service: ReportsService;
  let reportableTitleIds: Set<string>;
  let reports: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    count: jest.Mock;
    manager: { exists: jest.Mock; query: jest.Mock };
  };

  beforeEach(async () => {
    reportableTitleIds = new Set([TITLE_ID]);
    reports = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((value: object) => value),
      count: jest.fn().mockResolvedValue(0),
      save: jest.fn((row: unknown) =>
        Promise.resolve({
          id: 'report-1',
          createdAt: new Date('2026-11-30T00:00:00.000Z'),
          ...(row as object),
        }),
      ),
      manager: {
        exists: jest.fn().mockResolvedValue(true),
        // The grant check lives in the SQL, so a reporter without a grant is
        // an empty result here, exactly as the database answers it.
        query: jest.fn((_sql: string, parameters: string[]) =>
          Promise.resolve(
            reportableTitleIds.has(parameters[0]!) &&
              parameters[1] !== 'reporter-without-grant'
              ? [{ id: parameters[0] }]
              : [],
          ),
        ),
      },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReportsService,
        { provide: getRepositoryToken(Report), useValue: reports },
        {
          provide: getRepositoryToken(Message),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: getRepositoryToken(HousingListing),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: getRepositoryToken(EventPhoto),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: getRepositoryToken(Conversation),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: getRepositoryToken(ConversationParticipant),
          useValue: {
            findOne: jest.fn().mockResolvedValue(null),
            find: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: getRepositoryToken(ContentModeration),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        { provide: IdentitiesService, useValue: {} },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: MetricsService,
          useValue: { incrementReportFloodRefusal: jest.fn() },
        },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    service = module.get(ReportsService);
  });

  const fileAgainst = (
    subjectId: string,
    reporterId: string | null = REPORTER_ID,
    reasonCode: 'copyright' | 'outing' = 'outing',
  ) =>
    service.create(reporterId, {
      subjectType: ReportSubjectType.CinemaTitle,
      subjectId,
      reasonCode,
    });

  it('files a report on a visible title by a grant holder, lowercasing the id', async () => {
    await fileAgainst(TITLE_ID.toUpperCase());

    expect(reports.manager.query).toHaveBeenCalledWith(
      CINEMA_REPORTABLE_TITLE_SQL,
      [TITLE_ID, REPORTER_ID],
    );
    expect(reports.save).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectType: ReportSubjectType.CinemaTitle,
        subjectId: TITLE_ID,
      }),
    );
  });

  it.each(['not-a-uuid', HIDDEN_TITLE_ID])(
    'answers 404 cinema_title_not_found for %s',
    async (subjectId) => {
      const failure = await failureOf(fileAgainst(subjectId));
      expect(failure.getStatus()).toBe(404);
      expect(failure.getResponse()).toMatchObject({
        code: 'cinema_title_not_found',
        statusCode: 404,
      });
      expect(reports.save).not.toHaveBeenCalled();
    },
  );

  it('answers 404 for a reporter without a Cinema grant', async () => {
    const failure = await failureOf(
      fileAgainst(TITLE_ID, 'reporter-without-grant'),
    );
    expect(failure.getResponse()).toMatchObject({
      code: 'cinema_title_not_found',
      statusCode: 404,
    });
    expect(reports.save).not.toHaveBeenCalled();
  });

  it('answers 404 for an anonymous filing without querying', async () => {
    const failure = await failureOf(fileAgainst(TITLE_ID, null));
    expect(failure.getResponse()).toMatchObject({
      code: 'cinema_title_not_found',
      statusCode: 404,
    });
    expect(reports.manager.query).not.toHaveBeenCalled();
    expect(reports.save).not.toHaveBeenCalled();
  });

  it('checks the title through the member visibility rule and the grant table', () => {
    expect(CINEMA_REPORTABLE_TITLE_SQL).toContain(
      visibleCinemaTitleSql('title'),
    );
    expect(CINEMA_REPORTABLE_TITLE_SQL).toContain('"title"."id" = $1');
    expect(CINEMA_REPORTABLE_TITLE_SQL).toContain('"grant"."user_id" = $2');
  });

  it('keeps copyright offered and filable for a film', async () => {
    expect(STUDIO_COPYRIGHT_CLAIM_SUBJECT_TYPES).not.toContain(
      ReportSubjectType.CinemaTitle,
    );
    await fileAgainst(TITLE_ID, REPORTER_ID, 'copyright');
    expect(reports.save).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectType: ReportSubjectType.CinemaTitle,
        reasonCode: 'copyright',
      }),
    );
  });
});
