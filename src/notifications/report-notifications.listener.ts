import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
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
import { Report } from '../reports/entities/report.entity';
import { formatReportReference } from '../reports/report-reference';
import { REPORT_CREATED, ReportCreatedEvent } from '../reports/report.events';
import {
  BusinessStaffSource,
  bySlug,
  byUuid,
  FanOutCommunitySource,
  ReportedMemberSource,
  SubjectLookup,
} from '../reports/subjects/report-subject-descriptor';
import {
  COMPANY_REVIEW_SQL,
  FORUM_POST_SQL,
  GROUP_LISTING_SQL,
  HOUSING_LISTING_SQL,
  HOUSING_REVIEW_SQL,
  LISTING_REVIEW_SQL,
  LISTING_SQL,
  MAGAZINE_COMMENT_SQL,
} from '../reports/subjects/report-subject-lookup-statements';
import { REPORT_SUBJECTS } from '../reports/subjects/report-subjects';
import { Profile } from '../users/entities/profile.entity';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { NotificationType } from './entities/notification.entity';
import { NotificationsService } from './notifications.service';

/**
 * Report `subjectId` is a varchar carrying whatever addresses the subject: a
 * uuid for a post/reply, a slug for a community, either for a member. A
 * non-uuid value would 500 a uuid-typed lookup, so it is filtered before any
 * id query. Same guard `CommunityAutoFreezeService` and
 * `CommunityMembershipService` each keep their own copy of.
 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The roster roles that answer for a community's content (TS-04 fan-out). */
const COMMUNITY_STAFF_ROLES: readonly RosterRole[] = [
  RosterRole.Owner,
  RosterRole.CoOwner,
  RosterRole.Mod,
];

/**
 * The two things a reported photograph tells this listener, read together
 * because they come out of one row (TS-13).
 *
 * Both are independently nullable and both mean something specific:
 * `communityId` is null for a gathering that belongs to no community, so the
 * report stays platform-only; `uploaderId` is null for a member who erased
 * their account (`event_photos.uploader_id` is `ON DELETE SET NULL`), so there
 * is simply nobody to leave out of the fan-out.
 */
interface EventPhotoSubject {
  /** The community hosting the gathering whose album the photo is in. */
  communityId: string | null;
  /** The member who attached the photograph. */
  uploaderId: string | null;
}

/**
 * OT-06: the member who wrote a reported persona post. `subprofile_posts`
 * records its own author, and any co-owner of the persona can post, so the
 * persona's creator (what `PERSONA_POST_SQL` names for the moderation drawer)
 * is the wrong person to leave out. An erased author reads as NULL.
 */
const PERSONA_POST_AUTHOR_SQL = `
  SELECT p.author_user_id AS user_id
  FROM subprofile_posts p
  WHERE p.id = ANY($1::uuid[])
`;

/**
 * OT-06: every owner of the persona a reported Studio release belongs to.
 * `studio_releases` records no author, and every `subprofile_members` row of
 * the persona is an owner who could have made it, so all of them are left
 * out, with the persona's creator added in case their member row is missing.
 * `$1` names a release or a track: a track resolves through the release it
 * sits on. Release and track ids are uuids from disjoint tables, so one id
 * can only ever match one of the two.
 */
const STUDIO_RELEASE_OWNERS_SQL = `
  WITH reported_release AS (
    SELECT r.subprofile_id
    FROM studio_releases r
    WHERE r.id = ANY($1::uuid[])
       OR r.id IN (
         SELECT t.release_id FROM studio_tracks t WHERE t.id = ANY($1::uuid[])
       )
  )
  SELECT s.user_id AS user_id
  FROM reported_release rr
  JOIN subprofiles s ON s.id = rr.subprofile_id
  UNION
  SELECT sm.user_id AS user_id
  FROM reported_release rr
  JOIN subprofile_members sm ON sm.subprofile_id = rr.subprofile_id
`;

/** Finds the reported members for one `fanOut.reportedMember` tag: one
 *  person for most tags, every owner for a Studio release or track. */
type ReportedMemberLookup = (
  subjectId: string,
  photoSubject: EventPhotoSubject | null,
) => Promise<string[]>;

/** One resolved member as the list `ReportedMemberLookup` answers. */
async function asMemberList(
  pendingUserId: Promise<string | null>,
): Promise<string[]> {
  const userId = await pendingUserId;
  return userId ? [userId] : [];
}

/** Finds the reported business's staff for one `fanOut.businessStaff` tag. */
type BusinessStaffLookup = (subjectId: string) => Promise<string[]>;

/** Finds the id of the community a report belongs to for one
 *  `fanOut.community` tag. */
type CommunityIdLookup = (
  subjectId: string,
  photoSubject: EventPhotoSubject | null,
) => Promise<string | null>;

/**
 * Tells the people who can act on a report that one has landed (TS-04).
 *
 * Before this, filing a report emitted `REPORT_CREATED` and notified nobody:
 * the only signal was a count pill inside the admin console, so the platform's
 * 1-hour outing/doxxing SLA held only while someone happened to have the queue
 * open. Nights and weekends were uncovered.
 *
 * A SECOND listener on `REPORT_CREATED` (alongside
 * `CommunityAutoFreezeService`), rather than a call inlined into
 * `ReportsService.create`, for the reason that event's contract already
 * states: reacting to it must never fail the filing that produced it. A
 * notification failure here is logged and swallowed, and the member who filed
 * still gets their confirmation.
 *
 * Two fan-outs, in this order:
 *
 *  1. PLATFORM STAFF: every active `users.role` of `moderator` or `admin`.
 *     This is the SLA-bearing channel and it fires for every report, whatever
 *     the subject.
 *  2. COMMUNITY STAFF: the owner, co-owners and mods of the community a
 *     reported post, reply or gathering photograph belongs to. Anyone
 *     already reached by the platform fan-out is dropped from this one, so a
 *     moderator who also runs a community is told once, on the channel that
 *     carries the SLA. A report on the community itself never reaches this
 *     fan-out (ENG-481): that community's own staff are the reported party,
 *     and the report stays on the platform channel only.
 *
 * Three people are never reached by EITHER responder fan-out, whatever role
 * they hold: the member who filed the report (nobody needs paging about their
 * own filing), the member the report is about, and anyone a fan-out already
 * reached. The reporter's exclusion from the responder channels is permanent
 * and is not what PRD-289 changed: they now get their own separate
 * `ReportReceived` receipt (`notifyReporter`), which carries their case
 * reference and nothing a responder is told. The reporter is
 * also never NAMED: no notification here carries an actor id, so the bell
 * reads as the platform speaking whether or not the report was filed
 * anonymously, and no block or mute between a reporter and a moderator can
 * suppress duty mail.
 */
@Injectable()
export class ReportNotificationsListener {
  private readonly logger = new Logger(ReportNotificationsListener.name);

  constructor(
    @InjectRepository(Report)
    private readonly reports: Repository<Report>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityMember)
    private readonly communityMembers: Repository<CommunityMember>,
    // TS-13: a reported gathering photograph resolves to its community and to
    // its uploader through the album's gathering. Read through the shared
    // `DataSource` rather than through two more injected repositories, for the
    // reason `ReportSubjectResolverService` gives for the same join: it is a
    // scoped, read-only, parameterized lookup that adds no entity registration
    // and no edge to the module graph. `Event` is imported under the name
    // `Gathering` because `event` is already bound to a `ReportCreatedEvent`
    // throughout this class, and two different things called "event" in one
    // resolver is how the wrong row gets read.
    private readonly dataSource: DataSource,
    private readonly membership: CommunityMembershipService,
    private readonly notifications: NotificationsService,
    // Who staffs a reported business, so none of them is paged about a report
    // on it. `IdentitiesService.staffUserIds` is the one definition of that
    // staff; `IdentitiesModule` imports only `TypeOrmModule.forFeature`, so
    // importing it closes no cycle.
    private readonly identities: IdentitiesService,
  ) {}

  @OnEvent(REPORT_CREATED)
  async onReportCreated(event: ReportCreatedEvent): Promise<void> {
    const report = await this.loadReport(event.reportId);
    if (!report) return;

    // TWO INDEPENDENT FAN-OUTS, each behind its own guard, because they answer
    // to different people: the reporter's receipt (PRD-289) and the responders'
    // duty mail. One shared `try` would let whichever ran first swallow the
    // other, and "the reporter heard nothing because a community roster query
    // failed" is exactly the silence PRD-289 exists to end.
    await this.notifyReporter(report);

    try {
      await this.notifyResponders(event, report);
    } catch (error) {
      // Best-effort by the event's contract: a notification failure must never
      // surface to the reporter or fail the filing that produced this event.
      reportBackgroundError(this.logger, 'report-notifications-fan-out', error);
    }
  }

  /**
   * The report row both fan-outs read, loaded once. A lookup failure is
   * swallowed on the same best-effort terms as everything else here: the
   * filing has already committed and nothing this listener does may surface to
   * the member who filed it.
   */
  private async loadReport(reportId: string): Promise<Report | null> {
    try {
      return await this.reports.findOne({ where: { id: reportId } });
    } catch (error) {
      reportBackgroundError(this.logger, 'report-notifications-lookup', error);
      return null;
    }
  }

  /**
   * PRD-289: the reporter's own receipt, and the ONLY row in this file that
   * goes to the person who filed.
   *
   * Before this, filing produced a submit confirmation and nothing else. The
   * two responder fan-outs below deliberately exclude the reporter (they are
   * duty mail, and nobody needs paging about their own filing), so a reporter
   * who dismissed that confirmation had no durable record until a moderator
   * closed the case and `report_resolved` arrived, which on the low band is
   * seven days. This writes the record at filing time, carrying the same
   * display reference the reporter already sees on `GET /reports/mine`.
   *
   * THREE THINGS IT IS CAREFUL ABOUT:
   *
   *  1. NO ACCOUNT, NO ROW. `reports.reporter_id` is nullable, and since
   *     `POST /reports` became public a signed-out filing leaves it null.
   *     `notifications.user_id` carries a foreign key to `users(id)`, so a row
   *     for nobody is a referential failure rather than a notification.
   *  2. ANONYMOUS STILL GETS ITS RECEIPT. `reports.anonymous` shields the
   *     reporter from moderators and from the reported party
   *     (`ModerationService.toReporterDTO` returns `{ anonymous: true }`); it
   *     has never governed what the reporter may see about their own report,
   *     and `report_resolved` already reads it that way. Suppressing the
   *     receipt on that flag would punish the members who most need to know
   *     the platform has their case.
   *  3. NO ACTOR ARGUMENT. Like the responder fan-outs and like
   *     `report_resolved`, this is the platform speaking, so it must not be
   *     filterable by a block or a mute, and the payload names nobody.
   *
   * The payload carries no `detail` and nothing about the reported party: the
   * reporter wrote the detail and the report is theirs to re-read behind
   * `GET /reports/mine`.
   */
  private async notifyReporter(report: Report): Promise<void> {
    if (!report.reporterId) return;
    try {
      await this.notifications.create(
        report.reporterId,
        NotificationType.ReportReceived,
        {
          source: 'report',
          reportId: report.id,
          reference: formatReportReference(report),
          subjectType: report.subjectType,
          severity: report.severity,
        },
      );
    } catch (error) {
      reportBackgroundError(this.logger, 'report-notifications-receipt', error);
    }
  }

  private async notifyResponders(
    event: ReportCreatedEvent,
    report: Report,
  ): Promise<void> {
    // One lookup, read once and handed to both resolvers below: a photo report
    // needs the uploader (to leave out of the fan-out) and the gathering's
    // community (to fan out TO), and both live on the same row. Resolving it
    // twice would be two round trips for one photograph, and on the emergency
    // band this listener exists for that is the wrong way round. Either
    // event-photo tag on the subject's `REPORT_SUBJECTS` fan-out asks for it.
    const fanOut = REPORT_SUBJECTS[event.subjectType].fanOut;
    const isPhotoSubjectNeeded =
      fanOut.reportedMember === 'event_photo_uploader' ||
      fanOut.community === 'event_photo_gathering';
    const photoSubject = isPhotoSubjectNeeded
      ? await this.resolvePhotoSubject(event.subjectId)
      : null;

    const excludedUserIds = new Set<string>();
    if (report.reporterId) excludedUserIds.add(report.reporterId);
    // Its own try/catch for the reason the business staff lookup below gives:
    // a failed author read must not skip the staff pages that follow it.
    let reportedUserIds: string[] = [];
    try {
      reportedUserIds = await this.resolveReportedUserIds(event, photoSubject);
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'report-notifications-reported-member-lookup',
        error,
      );
    }
    for (const reportedUserId of reportedUserIds) {
      excludedUserIds.add(reportedUserId);
    }
    // This lookup gets its OWN try/catch, separate from the one around the
    // whole of `notifyResponders` in `onReportCreated`: that outer catch
    // would otherwise let a failure here skip `notifyPlatformStaff` and
    // `notifyCommunityStaff` entirely, paging nobody about an active report.
    // Paging a conflicted moderator is the lesser harm.
    let businessStaffUserIds: string[] = [];
    try {
      businessStaffUserIds = await this.resolveReportedBusinessStaffIds(event);
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'report-notifications-business-staff-lookup',
        error,
      );
    }
    for (const staffUserId of businessStaffUserIds) {
      excludedUserIds.add(staffUserId);
    }

    const sharedPayload = {
      reportId: report.id,
      severity: report.severity,
      reasonCode: report.reasonCode,
      subjectType: report.subjectType,
    };

    const notifiedUserIds = await this.notifyPlatformStaff(
      excludedUserIds,
      sharedPayload,
    );
    for (const userId of notifiedUserIds) excludedUserIds.add(userId);

    await this.notifyCommunityStaff(
      event,
      photoSubject,
      excludedUserIds,
      sharedPayload,
    );
  }

  /**
   * The platform's own responders. `createForRecipients` is called with no
   * actor argument on purpose: this is duty mail and must not be filtered by a
   * block or mute between the reporter and whoever is on shift. Returns the
   * recipients a row was actually written for, so the community fan-out below
   * can skip them.
   */
  private async notifyPlatformStaff(
    excludedUserIds: Set<string>,
    sharedPayload: Record<string, unknown>,
  ): Promise<string[]> {
    const staff = await this.users.find({
      where: {
        role: In([UserRole.Moderator, UserRole.Admin]),
        status: UserStatus.Active,
      },
      select: { id: true },
    });
    const recipientIds = staff
      .map((staffUser) => staffUser.id)
      .filter((userId) => !excludedUserIds.has(userId));
    if (!recipientIds.length) return [];
    return this.notifications.createForRecipients(
      recipientIds,
      NotificationType.ReportFiled,
      sharedPayload,
    );
  }

  /**
   * The community's own responders, when the report is attributable to one:
   * its subject's `REPORT_SUBJECTS` descriptor names a `fanOut.community`
   * source, which today is a post, a reply, or a gathering photograph, the
   * subjects `resolveCommunity` answers for. They see the same report from
   * the mod-tools side, where the actions available to them live, so the
   * payload carries
   * the community's slug and name for the deep link and the copy.
   *
   * A report on the community itself never reaches this fan-out (ENG-481).
   * The community's own staff are the reported party for that report, so
   * paging them about it would tell the people being reported on that a
   * report was filed. That report stays on the platform fan-out only.
   */
  private async notifyCommunityStaff(
    event: ReportCreatedEvent,
    photoSubject: EventPhotoSubject | null,
    excludedUserIds: Set<string>,
    sharedPayload: Record<string, unknown>,
  ): Promise<void> {
    const community = await this.resolveCommunity(event, photoSubject);
    if (!community) return; // report is not attributable to a community
    if (community.archivedAt) return; // nobody is running it any more

    const roster = await this.communityMembers.find({
      where: {
        communityId: community.id,
        role: In([...COMMUNITY_STAFF_ROLES]),
      },
      select: { userId: true },
    });
    const recipientIds = [
      ...new Set(
        [community.ownerId, ...roster.map((row) => row.userId)].filter(
          (userId): userId is string => !!userId,
        ),
      ),
    ].filter((userId) => !excludedUserIds.has(userId));
    if (!recipientIds.length) return;

    await this.notifications.createForRecipients(
      recipientIds,
      NotificationType.CommunityReportFiled,
      {
        ...sharedPayload,
        communitySlug: community.slug,
        communityName: community.name,
      },
    );
  }

  /**
   * The community a report belongs to, or `null` when it is not
   * community-scoped (a member, message or venue subject, a report on the
   * community itself, or a flat forum post that belongs to no community).
   * Post and reply subjects resolve through `CommunityMembershipService`,
   * which already owns that mapping and its own uuid guard.
   *
   * Which subjects resolve is read from each descriptor's `fanOut.community`
   * tag in `REPORT_SUBJECTS`, and the tagged subjects are exactly the three
   * `ModerationService.communityIdForReportSubject` answers for, and they
   * have to keep agreeing: that resolver decides which community may ACT on
   * a report, and
   * telling a room about a report it cannot act on is the same drift read
   * from either end.
   *
   * A `community`-subject report resolves to `null` here on purpose
   * (ENG-481): the community's own owner, co-owners and mods are the reported
   * party for that report, and notifying them would tell the people the
   * report is about that it exists. That report reaches platform staff only,
   * on the same SLA-bearing channel every report uses.
   * `CommunityAutoFreezeService.resolveCommunity` keeps its own `Community`
   * arm: freezing a reported community is a platform safety action that does
   * not depend on who currently staffs the room.
   *
   * TS-13: an `event_photo` resolves through the gathering whose album it is
   * in, so the community is the GATHERING's own (`events.community_id`) and is
   * never inferred from the uploader's memberships. A gathering that belongs
   * to no community notifies no community staff and the report stays
   * platform-only, which is the same answer the other two resolvers give.
   */
  private async resolveCommunity(
    event: ReportCreatedEvent,
    photoSubject: EventPhotoSubject | null,
  ): Promise<Community | null> {
    const source = REPORT_SUBJECTS[event.subjectType].fanOut.community;
    if (source === 'none') return null;
    const communityId = await this.communityIdLookups[source](
      event.subjectId,
      photoSubject,
    );
    if (!communityId) return null;
    return this.communities.findOne({ where: { id: communityId } });
  }

  /**
   * One arm per `fanOut.community` tag, so a new tag does not compile until
   * it says where its community comes from. Each answers the community id,
   * or `null` when the subject belongs to no community.
   */
  private readonly communityIdLookups: Record<
    Exclude<FanOutCommunitySource, 'none'>,
    CommunityIdLookup
  > = {
    event_photo_gathering: (_subjectId, photoSubject) =>
      Promise.resolve(photoSubject?.communityId ?? null),
    community_post: (subjectId) =>
      this.membership.communityIdForPost(subjectId),
    community_reply: (subjectId) =>
      this.membership.communityIdForReply(subjectId),
  };

  /**
   * One reported photograph read once: the community that hosts the gathering
   * its album belongs to, and the member who attached it.
   *
   * `LEFT JOIN` on the gathering, because a photo whose gathering row is gone
   * still has an uploader worth leaving out of the fan-out. `uploader_id` is
   * nullable (`ON DELETE SET NULL` since
   * `AddEventPhotoAndFeaturedCommunityForeignKeys1785001300000`), so an
   * erased uploader reads as `null` rather than crashing the fan-out, and it
   * NEVER falls back to the gathering's `host_id`: the host is a different
   * person from the uploader on most albums, and excluding them would silence
   * the one person most likely to be on duty for the room.
   *
   * A non-uuid `subjectId` is dropped before it reaches the `uuid` column, the
   * same guard every other resolver of a report subject keeps: `subjectId` is
   * only ever validated as a 1-200 character string, so a member can file a
   * report whose subject id would 500 a uuid-typed lookup.
   */
  private async resolvePhotoSubject(
    photoId: string,
  ): Promise<EventPhotoSubject | null> {
    if (!UUID_RE.test(photoId)) return null;
    const photoRow = await this.dataSource
      .createQueryBuilder(EventPhoto, 'photo')
      .leftJoin(Gathering, 'gathering', 'gathering.id = photo.event_id')
      .select('photo.uploader_id', 'uploaderId')
      .addSelect('gathering.community_id', 'communityId')
      .where('photo.id = :photoId', { photoId })
      .getRawOne<{ uploaderId: string | null; communityId: string | null }>();
    if (!photoRow) return null;
    return {
      communityId: photoRow.communityId ?? null,
      uploaderId: photoRow.uploaderId ?? null,
    };
  }

  /**
   * The member a report is about, so they are never told about it even when
   * they hold a staff role. Resolvable for every subject whose
   * `REPORT_SUBJECTS` descriptor names a `fanOut.reportedMember` source: a
   * community or forum post or reply through its author, an event photograph
   * through its uploader (TS-13, the only member `event_photos` records:
   * nothing on that row says who is depicted), a member subject through its
   * `subjectId`, which is addressed by slug or by user id exactly as
   * `ModerationService.resolveReportedProfiles` reads it, (PRD-356) a group
   * conversation through its current owner, a community gift through its
   * sender, and (OT-06) a review, a listing, a housing listing, a group room
   * or a magazine comment through the person `ReportSubjectResolverService`
   * names as its author, a persona post through the member who wrote it, and
   * a Studio release or track through every owner of its persona. Every
   * other subject type (a venue, a message, an event) is tagged `none` and
   * yields an empty list, which only means there is nobody to exclude on
   * that axis.
   *
   * An erased uploader or author yields an empty list on the same terms:
   * there is no account left to leave out, and the fan-out carries on.
   */
  private async resolveReportedUserIds(
    event: ReportCreatedEvent,
    photoSubject: EventPhotoSubject | null,
  ): Promise<string[]> {
    const source = REPORT_SUBJECTS[event.subjectType].fanOut.reportedMember;
    if (source === 'none') return [];
    return this.reportedMemberLookups[source](event.subjectId, photoSubject);
  }

  /**
   * One arm per `fanOut.reportedMember` tag, so a new tag does not compile
   * until it says who the reported member is.
   */
  private readonly reportedMemberLookups: Record<
    Exclude<ReportedMemberSource, 'none'>,
    ReportedMemberLookup
  > = {
    event_photo_uploader: (_subjectId, photoSubject) =>
      Promise.resolve(
        photoSubject?.uploaderId ? [photoSubject.uploaderId] : [],
      ),
    // A `post` or `reply` id names a community post or reply, or a forum
    // post (`forum_post` backs both a thread's opening post and its replies).
    // The tables are disjoint, so the forum read runs only when the
    // community read found nobody.
    community_or_forum_post_author: async (subjectId) => {
      const authorUserId =
        (await this.membership.authorIdForPost(subjectId)) ??
        (await this.resolveAuthorFromLookups(subjectId, [
          byUuid(FORUM_POST_SQL),
        ]));
      return authorUserId ? [authorUserId] : [];
    },
    community_or_forum_reply_author: async (subjectId) => {
      const authorUserId =
        (await this.membership.authorIdForReply(subjectId)) ??
        (await this.resolveAuthorFromLookups(subjectId, [
          byUuid(FORUM_POST_SQL),
        ]));
      return authorUserId ? [authorUserId] : [];
    },
    // OT-06: each arm below runs the statements its subject's descriptor
    // lists in `REPORT_SUBJECTS`, in the same order, so the member left out
    // here is the member the moderation drawer names as the author.
    review_author: (subjectId) =>
      asMemberList(
        this.resolveAuthorFromLookups(subjectId, [
          byUuid(LISTING_REVIEW_SQL),
          byUuid(COMPANY_REVIEW_SQL),
          byUuid(HOUSING_REVIEW_SQL),
        ]),
      ),
    listing_owner_by_slug: (subjectId) =>
      asMemberList(
        this.resolveAuthorFromLookups(subjectId, [bySlug(LISTING_SQL)]),
      ),
    housing_listing_owner_by_slug: (subjectId) =>
      asMemberList(
        this.resolveAuthorFromLookups(subjectId, [bySlug(HOUSING_LISTING_SQL)]),
      ),
    group_listing_poster: (subjectId) =>
      asMemberList(
        this.resolveAuthorFromLookups(subjectId, [byUuid(GROUP_LISTING_SQL)]),
      ),
    magazine_comment_author: (subjectId) =>
      asMemberList(
        this.resolveAuthorFromLookups(subjectId, [
          byUuid(MAGAZINE_COMMENT_SQL),
        ]),
      ),
    // These two read the content's own rows (see the statements above):
    // the moderation drawer's statements name the persona's creator, and
    // the person to leave out here is whoever wrote or owns the content.
    persona_post_author: (subjectId) =>
      this.resolveUserIdsByUuid(subjectId, PERSONA_POST_AUTHOR_SQL),
    studio_release_owners: (subjectId) =>
      this.resolveUserIdsByUuid(subjectId, STUDIO_RELEASE_OWNERS_SQL),
    conversation_owner: (subjectId) =>
      asMemberList(this.resolveConversationOwnerId(subjectId)),
    community_gift_sender: (subjectId) =>
      asMemberList(this.resolveCommunityGiftSenderId(subjectId)),
    member_by_slug_or_user_id: async (subjectId) => {
      const profile = await this.profiles.findOne({
        where: UUID_RE.test(subjectId)
          ? [{ slug: subjectId }, { userId: subjectId }]
          : { slug: subjectId },
        select: { userId: true },
      });
      return profile?.userId ? [profile.userId] : [];
    },
  };

  /**
   * Every `user_id` one uuid-keyed statement answers for one subject id, in
   * one scoped, read-only, parameterized query on the shared `DataSource`.
   * `$1` is a one-element uuid array, the shape every report subject
   * statement takes. A non-uuid subject id is dropped before it reaches the
   * `uuid` column, and a NULL (an erased account) is left out.
   */
  private async resolveUserIdsByUuid(
    subjectId: string,
    statement: string,
  ): Promise<string[]> {
    if (!UUID_RE.test(subjectId)) return [];
    const userRows = await this.dataSource.query<{ user_id: string | null }[]>(
      statement,
      [[subjectId]],
    );
    return [
      ...new Set(
        userRows
          .map((userRow) => userRow.user_id)
          .filter((userId): userId is string => !!userId),
      ),
    ];
  }

  /**
   * The author one report subject's lookup statements name, read through the
   * same statements `ReportSubjectResolverService` runs
   * (`report-subject-lookup-statements.ts`), each a scoped, read-only,
   * parameterized query on the shared `DataSource`. Every statement takes an
   * array of subject ids as `$1`, so this passes a one-element array.
   *
   * A lookup keyed by a `uuid` column is skipped for a non-uuid subject id,
   * the guard every resolver of a report subject keeps. The statements run
   * together and a LATER statement that found a row wins, the merge order the
   * resolver uses. An unknown id or an erased author answers `null`.
   */
  private async resolveAuthorFromLookups(
    subjectId: string,
    lookups: readonly SubjectLookup[],
  ): Promise<string | null> {
    const runnableLookups = lookups.filter(
      (lookup) => lookup.keyedBy === 'slug' || UUID_RE.test(subjectId),
    );
    const authorRowsPerLookup = await Promise.all(
      runnableLookups.map((lookup) =>
        this.dataSource.query<{ author_user_id: string | null }[]>(
          lookup.statement,
          [[subjectId]],
        ),
      ),
    );
    let authorUserId: string | null = null;
    for (const authorRows of authorRowsPerLookup) {
      const authorRow = authorRows[0];
      if (authorRow) authorUserId = authorRow.author_user_id ?? null;
    }
    return authorUserId;
  }

  /**
   * Community badges: the sender of a reported gift, so a sender who is also
   * platform staff is left out of the fan-out about their own gift. Mirrors
   * `ReportSubjectResolverService`'s `COMMUNITY_GIFT_SQL`, which names the
   * same person as the reported author. A malformed id, an unknown gift and a
   * deleted sender all answer null.
   */
  private async resolveCommunityGiftSenderId(
    giftId: string,
  ): Promise<string | null> {
    if (!UUID_RE.test(giftId)) return null;
    const giftRows: { sender_id: string | null }[] =
      await this.dataSource.query(
        `SELECT "sender_id" FROM "community_gifts" WHERE "id" = $1`,
        [giftId],
      );
    return giftRows[0]?.sender_id ?? null;
  }

  /**
   * Everyone who owns or staffs the business or persona a report is about, so
   * a platform or community moderator who runs it is never paged about a
   * report on it. `resolveReportedUserIds` names the content's own people,
   * and a business or persona is answered for by a team.
   *
   * The source is each descriptor's `fanOut.businessStaff` tag in
   * `REPORT_SUBJECTS`, and today the tags are:
   *
   * - `identity_staff` (`identity`): the reported mailbox identity's
   *   `staffUserIds`.
   * - `listing_staff_by_slug` (`listing` and `business`): both address the
   *   same `listings` row by slug
   *   (`ReportSubjectResolverService` reads them through one arm), and its
   *   staff are the listing mailbox's `staffUserIds`: the owner plus every
   *   active co-manager.
   * - `company_staff_by_slug` (`company`): addressed by slug, exactly as
   *   `ReportSubjectResolverService`
   *   reads it (`COMPANY_SQL`). Its staff are the company mailbox's
   *   `staffUserIds`: the owner plus the team.
   * - `subprofile_staff_by_uuid_or_slug` (`subprofile`): addressed by uuid or
   *   by slug, exactly as
   *   `ReportSubjectResolverService` reads it (`SUBPROFILE_BY_ID_SQL` /
   *   `SUBPROFILE_BY_SLUG_SQL`). Its staff are the persona mailbox's
   *   `staffUserIds`: the owner plus every co-owner.
   *
   * Every arm but `identity_staff` reads the owning entity's mailbox identity
   * through `ensureIdentityFor`, the public way to reach it, which creates
   * the row for an entity made before the `identities` table the same way the
   * mailbox switcher does.
   *
   * Every other subject is tagged `none` and answers an empty list. A
   * non-uuid identity id or an
   * unknown slug does too, and the fan-out proceeds.
   */
  private async resolveReportedBusinessStaffIds(
    event: ReportCreatedEvent,
  ): Promise<string[]> {
    const source = REPORT_SUBJECTS[event.subjectType].fanOut.businessStaff;
    if (source === 'none') return [];
    return this.businessStaffLookups[source](event.subjectId);
  }

  /**
   * One arm per `fanOut.businessStaff` tag, so a new tag does not compile
   * until it says who staffs the reported business.
   */
  private readonly businessStaffLookups: Record<
    Exclude<BusinessStaffSource, 'none'>,
    BusinessStaffLookup
  > = {
    identity_staff: async (subjectId) => {
      if (!UUID_RE.test(subjectId)) return [];
      return this.identities.staffUserIds(subjectId);
    },
    listing_staff_by_slug: async (subjectId) => {
      const listingRow = await this.dataSource
        .createQueryBuilder()
        .select('listing.id', 'listingId')
        .from('listings', 'listing')
        .where('listing.slug = :slug', { slug: subjectId })
        .getRawOne<{ listingId: string }>();
      if (!listingRow) return [];
      const listingIdentity = await this.identities.ensureIdentityFor(
        IdentityKind.Listing,
        listingRow.listingId,
      );
      return this.identities.staffUserIds(listingIdentity.id);
    },
    company_staff_by_slug: async (subjectId) => {
      const companyRow = await this.dataSource
        .createQueryBuilder()
        .select('company.id', 'companyId')
        .from('companies', 'company')
        .where('company.slug = :slug', { slug: subjectId })
        .getRawOne<{ companyId: string }>();
      if (!companyRow) return [];
      const companyIdentity = await this.identities.ensureIdentityFor(
        IdentityKind.Company,
        companyRow.companyId,
      );
      return this.identities.staffUserIds(companyIdentity.id);
    },
    subprofile_staff_by_uuid_or_slug: async (subjectId) => {
      const subprofileRow = await this.dataSource
        .createQueryBuilder()
        .select('subprofile.id', 'subprofileId')
        .from('subprofiles', 'subprofile')
        .where(
          UUID_RE.test(subjectId)
            ? 'subprofile.id = :subjectId OR subprofile.slug = :subjectId'
            : 'subprofile.slug = :subjectId',
          { subjectId },
        )
        .getRawOne<{ subprofileId: string }>();
      if (!subprofileRow) return [];
      const subprofileIdentity = await this.identities.ensureIdentityFor(
        IdentityKind.Subprofile,
        subprofileRow.subprofileId,
      );
      return this.identities.staffUserIds(subprofileIdentity.id);
    },
  };

  /**
   * PRD-356: the current owner of a reported GROUP conversation, the seated
   * `owner` participant, falling back to `created_by` for a group whose owner
   * has left with nobody promoted in their place. Mirrors
   * `ReportSubjectResolverService`'s `CONVERSATION_SQL` exactly, so the person
   * excluded here (as the reported party) and the person the drawer names as
   * `contentAuthor` can never disagree. Read through the shared `DataSource`
   * rather than the messaging repositories, the same reason
   * `resolvePhotoSubject` above gives: a scoped, read-only, parameterized
   * lookup that adds no edge to the module graph.
   */
  private async resolveConversationOwnerId(
    conversationId: string,
  ): Promise<string | null> {
    if (!UUID_RE.test(conversationId)) return null;
    const ownerRow = await this.dataSource
      .createQueryBuilder()
      .select('cp.user_id', 'userId')
      .from('conversation_participants', 'cp')
      .where('cp.conversation_id = :conversationId', { conversationId })
      .andWhere("cp.role = 'owner'")
      .andWhere('cp.left_at IS NULL')
      .getRawOne<{ userId: string }>();
    if (ownerRow?.userId) return ownerRow.userId;
    const conversationRow = await this.dataSource
      .createQueryBuilder()
      .select('c.created_by', 'createdBy')
      .from('conversations', 'c')
      .where('c.id = :conversationId', { conversationId })
      .getRawOne<{ createdBy: string | null }>();
    return conversationRow?.createdBy ?? null;
  }
}
