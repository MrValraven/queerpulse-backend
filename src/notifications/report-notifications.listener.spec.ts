import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CommunityMembershipService } from '../communities/community-membership.service';
import {
  CommunityMember,
  RosterRole,
} from '../communities/entities/community-member.entity';
import { Community } from '../communities/entities/community.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { Event as Gathering } from '../events/entities/event.entity';
import { IdentityKind } from '../identities/entities/identity.entity';
import { IdentitiesService } from '../identities/identities.service';
import {
  Report,
  ReportSeverity,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { ReportCreatedEvent } from '../reports/report.events';
import {
  COMPANY_REVIEW_SQL,
  FORUM_POST_SQL,
  GROUP_LISTING_SQL,
  HOUSING_LISTING_SQL,
  HOUSING_REVIEW_SQL,
  LISTING_REVIEW_SQL,
  LISTING_SQL,
  MAGAZINE_COMMENT_SQL,
  PERSONA_POST_SQL,
  STUDIO_RELEASE_SQL,
  STUDIO_TRACK_SQL,
} from '../reports/subjects/report-subject-lookup-statements';
import { Profile } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import { NotificationType } from './entities/notification.entity';
import { NotificationsService } from './notifications.service';
import { ReportNotificationsListener } from './report-notifications.listener';

// `event_photos.id` is a uuid column, so a subject id meant to actually
// resolve has to be UUID-shaped — the same constraint `UUID_RE` in the
// listener enforces before anything reaches Postgres.
const REPORTED_PHOTO_ID = '44444444-4444-4444-4444-444444444444';

const COMMUNITY = {
  id: 'community-1',
  slug: 'circle-of-care',
  name: 'Circle of Care',
  ownerId: 'user-owner',
  archivedAt: null,
} as unknown as Community;

const PHOTO_REPORT_EVENT: ReportCreatedEvent = {
  reportId: 'report-1',
  subjectType: ReportSubjectType.EventPhoto,
  subjectId: REPORTED_PHOTO_ID,
  severity: ReportSeverity.Emergency,
  reasonCode: 'outing',
};

const PHOTO_REPORT = {
  id: 'report-1',
  subjectType: ReportSubjectType.EventPhoto,
  subjectId: REPORTED_PHOTO_ID,
  severity: ReportSeverity.Emergency,
  reasonCode: 'outing',
  reporterId: 'user-reporter',
} as unknown as Report;

/** The payload every fan-out in this file shares, before the community fields
 *  the community channel adds. */
const SHARED_PAYLOAD = {
  reportId: 'report-1',
  severity: ReportSeverity.Emergency,
  reasonCode: 'outing',
  subjectType: ReportSubjectType.EventPhoto,
};

type QueryBuilderStub = Record<string, jest.Mock>;

/**
 * Stubs the one raw lookup this listener runs: `event_photos` left-joined to
 * `events`, read off the shared `DataSource`. `rawRow` is what
 * `getRawOne` resolves to — `undefined` for a photo id that matches nothing.
 */
function makePhotoQueryBuilderStub(
  rawRow: { uploaderId: string | null; communityId: string | null } | undefined,
): QueryBuilderStub {
  const queryBuilder: QueryBuilderStub = {};
  for (const chainedMethod of ['leftJoin', 'select', 'addSelect', 'where']) {
    queryBuilder[chainedMethod] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getRawOne = jest.fn().mockResolvedValue(rawRow);
  return queryBuilder;
}

function makeRosterRow(
  userId: string,
  role: RosterRole = RosterRole.Mod,
): CommunityMember {
  return { userId, role } as unknown as CommunityMember;
}

describe('ReportNotificationsListener', () => {
  let listener: ReportNotificationsListener;
  let reports: { findOne: jest.Mock };
  let users: { find: jest.Mock };
  let profiles: { findOne: jest.Mock };
  let communities: { findOne: jest.Mock };
  let communityMembers: { find: jest.Mock };
  let dataSource: { createQueryBuilder: jest.Mock; query: jest.Mock };
  let membership: {
    communityIdForPost: jest.Mock;
    communityIdForReply: jest.Mock;
    authorIdForPost: jest.Mock;
    authorIdForReply: jest.Mock;
  };
  let notifications: { createForRecipients: jest.Mock; create: jest.Mock };
  let photoQueryBuilder: QueryBuilderStub;
  let identities: { staffUserIds: jest.Mock; ensureIdentityFor: jest.Mock };

  /** Every `createForRecipients` call, as its three declared arguments. A
   *  FOURTH argument would be an actor id, which no fan-out here may pass. */
  type FanOutCall = [string[], NotificationType, Record<string, unknown>];
  function fanOutCalls(): FanOutCall[] {
    return notifications.createForRecipients.mock.calls as FanOutCall[];
  }

  /** The recipients of the one `CommunityReportFiled` fan-out, or `null` when
   *  no community notification was written at all. */
  function communityRecipients(): string[] | null {
    const call = fanOutCalls().find(
      ([, notificationType]) =>
        notificationType === NotificationType.CommunityReportFiled,
    );
    return call ? call[0] : null;
  }

  beforeEach(async () => {
    reports = { findOne: jest.fn().mockResolvedValue(PHOTO_REPORT) };
    // No platform staff by default, so the community fan-out under test is not
    // silently narrowed by the platform exclusion that runs before it.
    users = { find: jest.fn().mockResolvedValue([]) };
    profiles = { findOne: jest.fn().mockResolvedValue(null) };
    communities = { findOne: jest.fn().mockResolvedValue(COMMUNITY) };
    communityMembers = { find: jest.fn().mockResolvedValue([]) };
    photoQueryBuilder = makePhotoQueryBuilderStub({
      uploaderId: 'user-uploader',
      communityId: 'community-1',
    });
    dataSource = {
      createQueryBuilder: jest.fn(() => photoQueryBuilder),
      // OT-06: the content-author arms read through the shared lookup
      // statements. No row by default, so nobody extra is left out.
      query: jest.fn().mockResolvedValue([]),
    };
    membership = {
      communityIdForPost: jest.fn().mockResolvedValue(null),
      communityIdForReply: jest.fn().mockResolvedValue(null),
      authorIdForPost: jest.fn().mockResolvedValue(null),
      authorIdForReply: jest.fn().mockResolvedValue(null),
    };
    identities = {
      staffUserIds: jest.fn().mockResolvedValue([]),
      ensureIdentityFor: jest.fn(),
    };
    notifications = {
      createForRecipients: jest.fn().mockResolvedValue([]),
      // PRD-289. The reporter's own receipt goes through `create`, not the
      // responder fan-out. Without it on the stub the receipt throws into the
      // listener's own catch and every assertion here still passes, which is
      // exactly the silence this row exists to end.
      create: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReportNotificationsListener,
        { provide: getRepositoryToken(Report), useValue: reports },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(Community), useValue: communities },
        {
          provide: getRepositoryToken(CommunityMember),
          useValue: communityMembers,
        },
        { provide: DataSource, useValue: dataSource },
        { provide: CommunityMembershipService, useValue: membership },
        { provide: NotificationsService, useValue: notifications },
        { provide: IdentitiesService, useValue: identities },
      ],
    }).compile();
    listener = module.get(ReportNotificationsListener);
  });

  // TS-13. A single photograph became reportable because `outing` and
  // `doxxing` need answering inside the hour, and a photo report on a
  // community-hosted gathering now lands in that community's own queue. A
  // queue nobody is told about is a queue nobody reads.
  describe('a report on a gathering photograph', () => {
    it("tells the moderators of the community hosting the photo's gathering", async () => {
      communityMembers.find.mockResolvedValue([
        makeRosterRow('user-owner', RosterRole.Owner),
        makeRosterRow('user-mod'),
        makeRosterRow('user-co-owner', RosterRole.CoOwner),
      ]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      // The community comes off the GATHERING, never off the uploader's
      // memberships: one photo lookup, joined through `events`.
      expect(dataSource.createQueryBuilder).toHaveBeenCalledWith(
        EventPhoto,
        'photo',
      );
      expect(photoQueryBuilder.leftJoin).toHaveBeenCalledWith(
        Gathering,
        'gathering',
        'gathering.id = photo.event_id',
      );
      expect(communities.findOne).toHaveBeenCalledWith({
        where: { id: 'community-1' },
      });
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['user-owner', 'user-mod', 'user-co-owner'],
        NotificationType.CommunityReportFiled,
        {
          ...SHARED_PAYLOAD,
          communitySlug: 'circle-of-care',
          communityName: 'Circle of Care',
        },
      );
    });

    it('resolves the photograph once and serves both the exclusion and the fan-out from it', async () => {
      communityMembers.find.mockResolvedValue([makeRosterRow('user-mod')]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      // The uploader (to leave out) and the gathering's community (to fan out
      // to) come off the same row, so one report is one round trip.
      expect(dataSource.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('notifies nobody on the community channel when the gathering belongs to no community', async () => {
      photoQueryBuilder = makePhotoQueryBuilderStub({
        uploaderId: 'user-uploader',
        communityId: null,
      });
      communityMembers.find.mockResolvedValue([makeRosterRow('user-mod')]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      // No community is guessed at from the uploader's memberships: the
      // report stays platform-only.
      expect(communities.findOne).not.toHaveBeenCalled();
      expect(communityRecipients()).toBeNull();
    });

    it('notifies nobody on the community channel when the photograph is already gone', async () => {
      photoQueryBuilder = makePhotoQueryBuilderStub(undefined);
      communityMembers.find.mockResolvedValue([makeRosterRow('user-mod')]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      expect(communityRecipients()).toBeNull();
    });

    it('leaves the photograph out of the lookup entirely when its subject id is not a uuid', async () => {
      communityMembers.find.mockResolvedValue([makeRosterRow('user-mod')]);

      await listener.onReportCreated({
        ...PHOTO_REPORT_EVENT,
        subjectId: 'x',
      });

      // `event_photos.id` is a uuid column and `subjectId` is only ever
      // validated as a 1-200 character string, so 'x' would 500 the lookup.
      expect(dataSource.createQueryBuilder).not.toHaveBeenCalled();
      expect(communityRecipients()).toBeNull();
    });

    it('excludes the uploader from the fan-out even when they run the community', async () => {
      communityMembers.find.mockResolvedValue([
        makeRosterRow('user-uploader'),
        makeRosterRow('user-mod'),
      ]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      // Nobody is told about a report that is about them. The uploader is the
      // only member `event_photos` records, so they are who a photo report
      // names.
      expect(communityRecipients()).toEqual(['user-owner', 'user-mod']);
    });

    it('also excludes the reporter, who is never a recipient of their own filing', async () => {
      communityMembers.find.mockResolvedValue([
        makeRosterRow('user-reporter'),
        makeRosterRow('user-mod'),
      ]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      expect(communityRecipients()).toEqual(['user-owner', 'user-mod']);
    });

    it('still fans out when the uploader has erased their account', async () => {
      // `event_photos.uploader_id` is `ON DELETE SET NULL`, so an erased
      // uploader reads as null. There is simply nobody to leave out, and the
      // moderators still have to be told.
      photoQueryBuilder = makePhotoQueryBuilderStub({
        uploaderId: null,
        communityId: 'community-1',
      });
      communityMembers.find.mockResolvedValue([makeRosterRow('user-mod')]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      expect(communityRecipients()).toEqual(['user-owner', 'user-mod']);
    });

    it('never falls back to the gathering host in place of a missing uploader', async () => {
      photoQueryBuilder = makePhotoQueryBuilderStub({
        uploaderId: null,
        communityId: 'community-1',
      });
      communityMembers.find.mockResolvedValue([makeRosterRow('user-host')]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      // The host is a different person from the uploader on most albums, and
      // dropping them would silence somebody who did nothing but run the
      // event.
      expect(communityRecipients()).toContain('user-host');
    });

    it('says nothing to a community that has been archived', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        archivedAt: new Date('2026-07-01T00:00:00.000Z'),
      });
      communityMembers.find.mockResolvedValue([makeRosterRow('user-mod')]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      expect(communityRecipients()).toBeNull();
    });

    it('never names the reporter on either channel', async () => {
      users.find.mockResolvedValue([{ id: 'user-staff' }]);
      notifications.createForRecipients.mockResolvedValue(['user-staff']);
      communityMembers.find.mockResolvedValue([makeRosterRow('user-mod')]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      // Duty mail. No call passes an actor id, so the bell reads as the
      // platform speaking whether or not the report was filed anonymously,
      // and no block or mute between a reporter and a moderator can suppress
      // it. No payload carries the reporter either.
      for (const call of fanOutCalls()) {
        expect(call).toHaveLength(3);
        expect(JSON.stringify(call[2])).not.toContain('user-reporter');
      }
      // The SLA-bearing channel is every ACTIVE moderator/admin account, and
      // it fires whatever the subject.
      const [staffQuery] = users.find.mock.calls[0] as [
        {
          where: { role: unknown; status: UserStatus };
          select: Record<string, boolean>;
        },
      ];
      expect(staffQuery.where.status).toBe(UserStatus.Active);
      expect(staffQuery.select).toEqual({ id: true });
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['user-staff'],
        NotificationType.ReportFiled,
        SHARED_PAYLOAD,
      );
    });

    it('tells a moderator who is also platform staff once, on the SLA channel', async () => {
      users.find.mockResolvedValue([{ id: 'user-mod' }]);
      notifications.createForRecipients.mockResolvedValue(['user-mod']);
      communityMembers.find.mockResolvedValue([makeRosterRow('user-mod')]);

      await listener.onReportCreated(PHOTO_REPORT_EVENT);

      expect(communityRecipients()).toEqual(['user-owner']);
    });

    it('swallows a lookup failure rather than failing the filing that produced it', async () => {
      photoQueryBuilder.getRawOne!.mockRejectedValue(
        new Error('connection reset'),
      );

      await expect(
        listener.onReportCreated(PHOTO_REPORT_EVENT),
      ).resolves.toBeUndefined();
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });
  });

  // A business is answered for by a team, and any of them can hold a platform
  // role. None of them may be paged about a report on their own business.
  describe('a report on a business', () => {
    const IDENTITY_ID = '0c000000-0000-4000-8000-000000000001';
    const LISTING_ID = '0b000000-0000-4000-8000-000000000001';
    const LISTING_IDENTITY_ID = '0c000000-0000-4000-8000-000000000009';

    const businessEvent = (
      subjectType: ReportSubjectType,
      subjectId: string,
    ): ReportCreatedEvent => ({
      reportId: 'report-3',
      subjectType,
      subjectId,
      severity: ReportSeverity.High,
      reasonCode: 'harassment',
    });

    const platformRecipients = (): string[] | null => {
      const call = fanOutCalls().find(
        ([, notificationType]) =>
          notificationType === NotificationType.ReportFiled,
      );
      return call ? call[0] : null;
    };

    /** Stubs the listing slug lookup; `undefined` is a slug naming nothing. */
    const stubListingLookup = (
      rawRow: { listingId: string } | undefined,
    ): QueryBuilderStub => {
      const queryBuilder: QueryBuilderStub = {};
      for (const chainedMethod of ['select', 'from', 'where']) {
        queryBuilder[chainedMethod] = jest.fn().mockReturnValue(queryBuilder);
      }
      queryBuilder.getRawOne = jest.fn().mockResolvedValue(rawRow);
      dataSource.createQueryBuilder.mockReturnValue(queryBuilder);
      return queryBuilder;
    };

    /** Stubs the company/subprofile lookup the same shape the listing lookup
     *  above uses; `undefined` is a slug or uuid naming nothing. */
    const stubEntityLookup = (
      rawRow: Record<string, string> | undefined,
    ): QueryBuilderStub => {
      const queryBuilder: QueryBuilderStub = {};
      for (const chainedMethod of ['select', 'from', 'where']) {
        queryBuilder[chainedMethod] = jest.fn().mockReturnValue(queryBuilder);
      }
      queryBuilder.getRawOne = jest.fn().mockResolvedValue(rawRow);
      dataSource.createQueryBuilder.mockReturnValue(queryBuilder);
      return queryBuilder;
    };

    beforeEach(() => {
      users.find.mockResolvedValue([
        { id: 'user-business-owner' },
        { id: 'user-co-manager' },
        { id: 'user-on-shift' },
      ]);
    });

    it('pages no platform moderator who staffs the reported identity', async () => {
      reports.findOne.mockResolvedValue({
        ...PHOTO_REPORT,
        id: 'report-3',
        subjectType: ReportSubjectType.Identity,
        subjectId: IDENTITY_ID,
      });
      identities.staffUserIds.mockResolvedValue([
        'user-business-owner',
        'user-co-manager',
      ]);

      await listener.onReportCreated(
        businessEvent(ReportSubjectType.Identity, IDENTITY_ID),
      );

      expect(identities.staffUserIds).toHaveBeenCalledWith(IDENTITY_ID);
      expect(platformRecipients()).toEqual(['user-on-shift']);
    });

    it.each([ReportSubjectType.Listing, ReportSubjectType.Business])(
      'pages no platform moderator who owns or co-manages the reported %s',
      async (subjectType) => {
        reports.findOne.mockResolvedValue({
          ...PHOTO_REPORT,
          id: 'report-3',
          subjectType,
          subjectId: 'cafe-lisboa',
        });
        const listingLookup = stubListingLookup({ listingId: LISTING_ID });
        identities.ensureIdentityFor.mockResolvedValue({
          id: LISTING_IDENTITY_ID,
        });
        identities.staffUserIds.mockResolvedValue([
          'user-business-owner',
          'user-co-manager',
        ]);

        await listener.onReportCreated(
          businessEvent(subjectType, 'cafe-lisboa'),
        );

        expect(listingLookup.where).toHaveBeenCalledWith(
          'listing.slug = :slug',
          { slug: 'cafe-lisboa' },
        );
        expect(identities.ensureIdentityFor).toHaveBeenCalledWith(
          IdentityKind.Listing,
          LISTING_ID,
        );
        expect(identities.staffUserIds).toHaveBeenCalledWith(
          LISTING_IDENTITY_ID,
        );
        expect(platformRecipients()).toEqual(['user-on-shift']);
      },
    );

    it('still pages everyone on shift for a listing slug that names nothing', async () => {
      stubListingLookup(undefined);

      await listener.onReportCreated(
        businessEvent(ReportSubjectType.Listing, 'no-such-listing'),
      );

      expect(identities.ensureIdentityFor).not.toHaveBeenCalled();
      expect(platformRecipients()).toEqual([
        'user-business-owner',
        'user-co-manager',
        'user-on-shift',
      ]);
    });

    it('never asks for staff of a non-uuid identity id', async () => {
      await listener.onReportCreated(
        businessEvent(ReportSubjectType.Identity, 'cafe-lisboa'),
      );

      expect(identities.staffUserIds).not.toHaveBeenCalled();
      expect(platformRecipients()).toHaveLength(3);
    });

    // Task 21 review M2: the conflict exclusion mirrors the identity and
    // listing arms for a company and for a persona, so a platform moderator
    // who owns or staffs either is never paged about a report on it.
    it('pages no platform moderator who owns or staffs the reported company', async () => {
      const COMPANY_ID = '0d000000-0000-4000-8000-000000000001';
      const COMPANY_IDENTITY_ID = '0c000000-0000-4000-8000-000000000010';
      reports.findOne.mockResolvedValue({
        ...PHOTO_REPORT,
        id: 'report-3',
        subjectType: ReportSubjectType.Company,
        subjectId: 'acme-co',
      });
      const companyLookup = stubEntityLookup({ companyId: COMPANY_ID });
      identities.ensureIdentityFor.mockResolvedValue({
        id: COMPANY_IDENTITY_ID,
      });
      identities.staffUserIds.mockResolvedValue([
        'user-business-owner',
        'user-co-manager',
      ]);

      await listener.onReportCreated(
        businessEvent(ReportSubjectType.Company, 'acme-co'),
      );

      expect(companyLookup.where).toHaveBeenCalledWith('company.slug = :slug', {
        slug: 'acme-co',
      });
      expect(identities.ensureIdentityFor).toHaveBeenCalledWith(
        IdentityKind.Company,
        COMPANY_ID,
      );
      expect(identities.staffUserIds).toHaveBeenCalledWith(COMPANY_IDENTITY_ID);
      expect(platformRecipients()).toEqual(['user-on-shift']);
    });

    it('pages no platform moderator who owns or co-owns the reported persona, addressed by uuid', async () => {
      const SUBPROFILE_ID = '0e000000-0000-4000-8000-000000000001';
      const SUBPROFILE_IDENTITY_ID = '0c000000-0000-4000-8000-000000000011';
      reports.findOne.mockResolvedValue({
        ...PHOTO_REPORT,
        id: 'report-3',
        subjectType: ReportSubjectType.Subprofile,
        subjectId: SUBPROFILE_ID,
      });
      const subprofileLookup = stubEntityLookup({
        subprofileId: SUBPROFILE_ID,
      });
      identities.ensureIdentityFor.mockResolvedValue({
        id: SUBPROFILE_IDENTITY_ID,
      });
      identities.staffUserIds.mockResolvedValue([
        'user-business-owner',
        'user-co-manager',
      ]);

      await listener.onReportCreated(
        businessEvent(ReportSubjectType.Subprofile, SUBPROFILE_ID),
      );

      expect(subprofileLookup.where).toHaveBeenCalledWith(
        'subprofile.id = :subjectId OR subprofile.slug = :subjectId',
        { subjectId: SUBPROFILE_ID },
      );
      expect(identities.ensureIdentityFor).toHaveBeenCalledWith(
        IdentityKind.Subprofile,
        SUBPROFILE_ID,
      );
      expect(identities.staffUserIds).toHaveBeenCalledWith(
        SUBPROFILE_IDENTITY_ID,
      );
      expect(platformRecipients()).toEqual(['user-on-shift']);
    });

    it('pages no platform moderator who owns or co-owns the reported persona, addressed by slug', async () => {
      const SUBPROFILE_ID = '0e000000-0000-4000-8000-000000000002';
      const SUBPROFILE_IDENTITY_ID = '0c000000-0000-4000-8000-000000000012';
      reports.findOne.mockResolvedValue({
        ...PHOTO_REPORT,
        id: 'report-3',
        subjectType: ReportSubjectType.Subprofile,
        subjectId: 'a-persona-slug',
      });
      const subprofileLookup = stubEntityLookup({
        subprofileId: SUBPROFILE_ID,
      });
      identities.ensureIdentityFor.mockResolvedValue({
        id: SUBPROFILE_IDENTITY_ID,
      });
      identities.staffUserIds.mockResolvedValue(['user-business-owner']);

      await listener.onReportCreated(
        businessEvent(ReportSubjectType.Subprofile, 'a-persona-slug'),
      );

      // A slug is not uuid-shaped, so only the slug branch of the `where`
      // clause runs, matching `SUBPROFILE_BY_SLUG_SQL`.
      expect(subprofileLookup.where).toHaveBeenCalledWith(
        'subprofile.slug = :subjectId',
        { subjectId: 'a-persona-slug' },
      );
      expect(identities.ensureIdentityFor).toHaveBeenCalledWith(
        IdentityKind.Subprofile,
        SUBPROFILE_ID,
      );
    });

    it('still pages everyone on shift for a company slug that names nothing', async () => {
      stubEntityLookup(undefined);

      await listener.onReportCreated(
        businessEvent(ReportSubjectType.Company, 'no-such-company'),
      );

      expect(identities.ensureIdentityFor).not.toHaveBeenCalled();
      expect(platformRecipients()).toEqual([
        'user-business-owner',
        'user-co-manager',
        'user-on-shift',
      ]);
    });

    // Task 21 review M1: a failure in the staff lookup must never silence the
    // report. This must not share the try/catch every other resolver in this
    // fan-out already had, or the outer catch in `onReportCreated` swallows
    // the whole responder fan-out, paging nobody about an active report.
    it('still pages every platform moderator when the business staff lookup throws', async () => {
      reports.findOne.mockResolvedValue({
        ...PHOTO_REPORT,
        id: 'report-3',
        subjectType: ReportSubjectType.Identity,
        subjectId: IDENTITY_ID,
      });
      identities.staffUserIds.mockRejectedValue(new Error('connection reset'));

      await expect(
        listener.onReportCreated(
          businessEvent(ReportSubjectType.Identity, IDENTITY_ID),
        ),
      ).resolves.toBeUndefined();

      // Nobody could be excluded on the business-staff axis, so every active
      // platform moderator is paged.
      expect(platformRecipients()).toEqual([
        'user-business-owner',
        'user-co-manager',
        'user-on-shift',
      ]);
    });
  });

  // The photo arm must not have widened what any other subject type resolves
  // to: a post report still goes through `CommunityMembershipService`, which
  // owns that mapping.
  describe('the arms that were already here', () => {
    it('still resolves a post report through the membership service', async () => {
      const postReportEvent: ReportCreatedEvent = {
        reportId: 'report-2',
        subjectType: ReportSubjectType.Post,
        subjectId: '11111111-1111-1111-1111-111111111111',
        severity: ReportSeverity.High,
        reasonCode: 'harassment',
      };
      reports.findOne.mockResolvedValue({
        ...PHOTO_REPORT,
        id: 'report-2',
        subjectType: ReportSubjectType.Post,
        severity: ReportSeverity.High,
        reasonCode: 'harassment',
      });
      membership.communityIdForPost.mockResolvedValue('community-1');
      membership.authorIdForPost.mockResolvedValue('user-author');
      communityMembers.find.mockResolvedValue([
        makeRosterRow('user-author'),
        makeRosterRow('user-mod'),
      ]);

      await listener.onReportCreated(postReportEvent);

      expect(dataSource.createQueryBuilder).not.toHaveBeenCalled();
      expect(membership.communityIdForPost).toHaveBeenCalledWith(
        '11111111-1111-1111-1111-111111111111',
      );
      // The post's author is the reported member, so they are left out.
      expect(communityRecipients()).toEqual(['user-owner', 'user-mod']);
    });

    // ENG-481: a report about a community must not page that community's own
    // staff, since they are the reported party. Before this fix `subjectType
    // === 'community'` resolved to the reported community itself and its
    // owner/co-owners/mods were paged on the `CommunityReportFiled` channel.
    it("never pages a reported community's own staff, and still pages platform staff", async () => {
      const communityReportEvent: ReportCreatedEvent = {
        reportId: 'report-4',
        subjectType: ReportSubjectType.Community,
        subjectId: 'circle-of-care',
        severity: ReportSeverity.High,
        reasonCode: 'harassment',
      };
      reports.findOne.mockResolvedValue({
        ...PHOTO_REPORT,
        id: 'report-4',
        subjectType: ReportSubjectType.Community,
        subjectId: 'circle-of-care',
        severity: ReportSeverity.High,
        reasonCode: 'harassment',
      });
      users.find.mockResolvedValue([{ id: 'user-staff' }]);
      notifications.createForRecipients.mockResolvedValue(['user-staff']);

      await listener.onReportCreated(communityReportEvent);

      // No community lookup at all: the community arm is gone from
      // `resolveCommunity`, so this report is never treated as
      // community-scoped.
      expect(communities.findOne).not.toHaveBeenCalled();
      expect(communityRecipients()).toBeNull();
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['user-staff'],
        NotificationType.ReportFiled,
        {
          reportId: 'report-4',
          severity: ReportSeverity.High,
          reasonCode: 'harassment',
          subjectType: ReportSubjectType.Community,
        },
      );
    });
  });

  // Community badges: a gift report routes to platform moderation only. The
  // community that sent the gift is never told, and the sender is left out of
  // the platform fan-out even when they hold a platform role.
  describe('a community gift report', () => {
    const GIFT_ID = '0d000000-0000-4000-8000-000000000001';
    const giftReportEvent: ReportCreatedEvent = {
      reportId: 'report-5',
      subjectType: ReportSubjectType.CommunityGift,
      subjectId: GIFT_ID,
      severity: ReportSeverity.High,
      reasonCode: 'harassment',
    };
    let giftQuery: jest.Mock;

    const platformRecipients = (): string[] | null => {
      const call = fanOutCalls().find(
        ([, notificationType]) =>
          notificationType === NotificationType.ReportFiled,
      );
      return call ? call[0] : null;
    };

    beforeEach(() => {
      reports.findOne.mockResolvedValue({
        ...PHOTO_REPORT,
        id: 'report-5',
        subjectType: ReportSubjectType.CommunityGift,
        subjectId: GIFT_ID,
        severity: ReportSeverity.High,
        reasonCode: 'harassment',
      });
      giftQuery = jest.fn().mockResolvedValue([{ sender_id: 'user-sender' }]);
      Object.assign(dataSource, { query: giftQuery });
      communityMembers.find.mockResolvedValue([
        makeRosterRow('user-owner', RosterRole.Owner),
        makeRosterRow('user-mod'),
      ]);
    });

    it('files no community_report_filed for a community_gift report', async () => {
      users.find.mockResolvedValue([{ id: 'user-staff' }]);
      notifications.createForRecipients.mockResolvedValue(['user-staff']);

      await listener.onReportCreated(giftReportEvent);

      expect(communities.findOne).not.toHaveBeenCalled();
      expect(communityMembers.find).not.toHaveBeenCalled();
      expect(communityRecipients()).toBeNull();
      expect(platformRecipients()).toEqual(['user-staff']);
    });

    it('leaves the sender out of the platform fan-out', async () => {
      users.find.mockResolvedValue([
        { id: 'user-sender' },
        { id: 'user-staff' },
      ]);

      await listener.onReportCreated(giftReportEvent);

      expect(giftQuery).toHaveBeenCalledWith(
        'SELECT "sender_id" FROM "community_gifts" WHERE "id" = $1',
        [GIFT_ID],
      );
      expect(platformRecipients()).toEqual(['user-staff']);
    });

    it('reads no gift row for a malformed gift id', async () => {
      users.find.mockResolvedValue([{ id: 'user-staff' }]);

      await listener.onReportCreated({
        ...giftReportEvent,
        subjectId: 'gift-1',
      });

      expect(giftQuery).not.toHaveBeenCalled();
      expect(platformRecipients()).toEqual(['user-staff']);
    });
  });

  // OT-06: a moderator who wrote the reported review, listing, Studio
  // release, persona post, magazine comment or forum post is left out of the
  // page about it, and everyone else on shift is still paged.
  describe('a report on content a staff member wrote', () => {
    const CONTENT_ID = '0e000000-0000-4000-8000-000000000001';

    const platformRecipients = (): string[] | null => {
      const call = fanOutCalls().find(
        ([, notificationType]) =>
          notificationType === NotificationType.ReportFiled,
      );
      return call ? call[0] : null;
    };

    /** Answers `author_user_id` for `authoredStatement` and no row for any
     *  other statement. */
    const stubAuthorRow = (authoredStatement: string): void => {
      dataSource.query.mockImplementation((statement: string) =>
        Promise.resolve(
          statement === authoredStatement
            ? [{ author_user_id: 'user-author' }]
            : [],
        ),
      );
    };

    const contentReport = (
      subjectType: ReportSubjectType,
      subjectId: string,
    ): ReportCreatedEvent => ({
      reportId: 'report-6',
      subjectType,
      subjectId,
      severity: ReportSeverity.High,
      reasonCode: 'harassment',
    });

    beforeEach(() => {
      // A listing slug that names no `listings` row, so the business staff
      // lookup for `listing` and `business` reports answers nobody and only
      // the author arm under test can leave anyone out.
      const emptyEntityLookup: QueryBuilderStub = {};
      for (const chainedMethod of ['select', 'from', 'where']) {
        emptyEntityLookup[chainedMethod] = jest
          .fn()
          .mockReturnValue(emptyEntityLookup);
      }
      emptyEntityLookup.getRawOne = jest.fn().mockResolvedValue(undefined);
      dataSource.createQueryBuilder.mockReturnValue(emptyEntityLookup);
      users.find.mockResolvedValue([
        { id: 'user-author' },
        { id: 'user-on-shift' },
      ]);
    });

    it.each([
      {
        tag: 'community_or_forum_post_author',
        subjectType: ReportSubjectType.Post,
        subjectId: CONTENT_ID,
        authoredStatement: FORUM_POST_SQL,
      },
      {
        tag: 'community_or_forum_reply_author',
        subjectType: ReportSubjectType.Reply,
        subjectId: CONTENT_ID,
        authoredStatement: FORUM_POST_SQL,
      },
      {
        tag: 'review_author',
        subjectType: ReportSubjectType.Review,
        subjectId: CONTENT_ID,
        authoredStatement: COMPANY_REVIEW_SQL,
      },
      {
        tag: 'listing_owner_by_slug',
        subjectType: ReportSubjectType.Listing,
        subjectId: 'corner-bakery',
        authoredStatement: LISTING_SQL,
      },
      {
        tag: 'housing_listing_owner_by_slug',
        subjectType: ReportSubjectType.Housing,
        subjectId: 'sunny-room-in-arroios',
        authoredStatement: HOUSING_LISTING_SQL,
      },
      {
        tag: 'group_listing_poster',
        subjectType: ReportSubjectType.GroupListing,
        subjectId: CONTENT_ID,
        authoredStatement: GROUP_LISTING_SQL,
      },
      {
        tag: 'magazine_comment_author',
        subjectType: ReportSubjectType.MagazineComment,
        subjectId: CONTENT_ID,
        authoredStatement: MAGAZINE_COMMENT_SQL,
      },
    ])(
      '$tag leaves the author out of the platform page and pages everyone else',
      async ({ subjectType, subjectId, authoredStatement }) => {
        reports.findOne.mockResolvedValue({
          ...PHOTO_REPORT,
          id: 'report-6',
          subjectType,
          subjectId,
          severity: ReportSeverity.High,
          reasonCode: 'harassment',
        });
        stubAuthorRow(authoredStatement);

        await listener.onReportCreated(contentReport(subjectType, subjectId));

        expect(dataSource.query).toHaveBeenCalledWith(authoredStatement, [
          [subjectId],
        ]);
        expect(platformRecipients()).toEqual(['user-on-shift']);
      },
    );

    /** Answers `user_id` rows for the one statement that reads `tableName`,
     *  and no row for any other statement. */
    const stubUserRows = (tableName: string, userIds: string[]): void => {
      dataSource.query.mockImplementation((statement: string) =>
        Promise.resolve(
          statement.includes(tableName)
            ? userIds.map((userId) => ({ user_id: userId }))
            : [],
        ),
      );
    };

    it('persona_post_author leaves out the co-owner who wrote the post, and pages the persona creator', async () => {
      users.find.mockResolvedValue([
        { id: 'user-persona-creator' },
        { id: 'user-co-owner' },
        { id: 'user-on-shift' },
      ]);
      stubUserRows('FROM subprofile_posts p', ['user-co-owner']);

      await listener.onReportCreated(
        contentReport(ReportSubjectType.PersonaPost, CONTENT_ID),
      );

      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('p.author_user_id AS user_id'),
        [[CONTENT_ID]],
      );
      // The moderation drawer's statement names the persona creator; the
      // fan-out reads the post's own author.
      expect(dataSource.query).not.toHaveBeenCalledWith(PERSONA_POST_SQL, [
        [CONTENT_ID],
      ]);
      expect(platformRecipients()).toEqual([
        'user-persona-creator',
        'user-on-shift',
      ]);
    });

    it.each([
      {
        subjectType: ReportSubjectType.StudioRelease,
        drawerStatement: STUDIO_RELEASE_SQL,
      },
      {
        subjectType: ReportSubjectType.StudioTrack,
        drawerStatement: STUDIO_TRACK_SQL,
      },
    ])(
      'studio_release_owners leaves every owner of the persona out of a $subjectType report',
      async ({ subjectType, drawerStatement }) => {
        users.find.mockResolvedValue([
          { id: 'user-persona-creator' },
          { id: 'user-co-owner' },
          { id: 'user-on-shift' },
        ]);
        stubUserRows('subprofile_members sm', [
          'user-persona-creator',
          'user-co-owner',
        ]);

        await listener.onReportCreated(contentReport(subjectType, CONTENT_ID));

        expect(dataSource.query).toHaveBeenCalledTimes(1);
        expect(dataSource.query).toHaveBeenCalledWith(
          expect.stringContaining('FROM studio_tracks t'),
          [[CONTENT_ID]],
        );
        expect(dataSource.query).not.toHaveBeenCalledWith(drawerStatement, [
          [CONTENT_ID],
        ]);
        expect(platformRecipients()).toEqual(['user-on-shift']);
      },
    );

    it('reads all three review tables for one review report', async () => {
      stubAuthorRow(HOUSING_REVIEW_SQL);

      await listener.onReportCreated(
        contentReport(ReportSubjectType.Review, CONTENT_ID),
      );

      for (const reviewStatement of [
        LISTING_REVIEW_SQL,
        COMPANY_REVIEW_SQL,
        HOUSING_REVIEW_SQL,
      ]) {
        expect(dataSource.query).toHaveBeenCalledWith(reviewStatement, [
          [CONTENT_ID],
        ]);
      }
      expect(platformRecipients()).toEqual(['user-on-shift']);
    });

    it('reads no forum row when the community post already named its author', async () => {
      membership.authorIdForPost.mockResolvedValue('user-author');

      await listener.onReportCreated(
        contentReport(ReportSubjectType.Post, CONTENT_ID),
      );

      expect(dataSource.query).not.toHaveBeenCalled();
      expect(platformRecipients()).toEqual(['user-on-shift']);
    });

    it('sends no non-uuid id to a uuid-keyed author lookup', async () => {
      await listener.onReportCreated(
        contentReport(ReportSubjectType.StudioRelease, 'not-a-uuid'),
      );

      expect(dataSource.query).not.toHaveBeenCalled();
      expect(platformRecipients()).toEqual(['user-author', 'user-on-shift']);
    });

    it('still pages everyone on shift when the author lookup throws', async () => {
      dataSource.query.mockRejectedValue(new Error('connection reset'));

      await listener.onReportCreated(
        contentReport(ReportSubjectType.MagazineComment, CONTENT_ID),
      );

      expect(platformRecipients()).toEqual(['user-author', 'user-on-shift']);
    });
  });
});
