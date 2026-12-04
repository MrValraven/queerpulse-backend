import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, Repository, SelectQueryBuilder } from 'typeorm';
import { SUPPORT_OPEN_REPORT_THRESHOLD } from '../admin-communities/admin-communities-response';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { reportBackgroundError } from '../common/report-background-error';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { REPORT_CREATED, ReportCreatedEvent } from '../reports/report.events';
import { Event as Gathering } from '../events/entities/event.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { ROSTER_TIER_ROLES } from './community-act-gate';
import { CommunityGovernanceLogService } from './community-governance-log.service';
import { GovernanceLogAction } from './entities/community-governance-log.entity';
import { CommunityMember } from './entities/community-member.entity';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import { CommunityPost } from './entities/community-post.entity';
import { Community, CommunityFrozenReason } from './entities/community.entity';
import { SubcommunityCascadeService } from './subcommunity-cascade.service';

/** Report `subjectId` is a varchar carrying a uuid for post/reply subjects. A
 *  non-uuid value can't match a content id and would 500 a uuid-typed lookup,
 *  so it's filtered before any id query — mirrors `admin-communities.service`. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How many DISTINCT members must be holding an open report against a community
 * before the pile-up trigger fires, on top of `SUPPORT_OPEN_REPORT_THRESHOLD`
 * open reports overall. Three, so that neither one determined member nor a
 * pair of them can freeze a community between them (BE-COM-20).
 */
const MIN_PILEUP_REPORTERS = 3;

/**
 * Reacts to a new report by auto-freezing its community when
 * `autoFreezeOnReports` is on and either the report is an emergency
 * (doxxing/outing) or the community's open reports have piled up to
 * SUPPORT_OPEN_REPORT_THRESHOLD. Freezing keeps the community visible but blocks
 * new joins and new posts from plain members (see `Community.frozenAt`) until an
 * owner/mod lifts it.
 *
 * A listener, not an inline call in `ReportsService`, so the reports module
 * stays decoupled from communities — and by contract (see ReportCreatedEvent)
 * anything thrown here is swallowed and must never fail the report filing.
 */
@Injectable()
export class CommunityAutoFreezeService {
  private readonly logger = new Logger(CommunityAutoFreezeService.name);

  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityPost)
    private readonly posts: Repository<CommunityPost>,
    @InjectRepository(CommunityPostReply)
    private readonly replies: Repository<CommunityPostReply>,
    // TS-13: a reported gathering photo resolves to its community through its
    // album's gathering. `Event` is imported under the name `Gathering` here
    // because every listener method in this file already binds `event` to a
    // `ReportCreatedEvent`, and two different things called "event" in one
    // resolver is exactly how the wrong row gets read.
    @InjectRepository(EventPhoto)
    private readonly eventPhotos: Repository<EventPhoto>,
    @InjectRepository(Gathering)
    private readonly gatherings: Repository<Gathering>,
    @InjectRepository(Report)
    private readonly reports: Repository<Report>,
    @InjectRepository(CommunityMember)
    private readonly members: Repository<CommunityMember>,
    private readonly governanceLog: CommunityGovernanceLogService,
    private readonly notifications: NotificationsService,
    private readonly subcommunityCascade: SubcommunityCascadeService,
  ) {}

  @OnEvent(REPORT_CREATED)
  async onReportCreated(event: ReportCreatedEvent): Promise<void> {
    try {
      await this.maybeFreeze(event);
    } catch (error) {
      // Best-effort: a freeze failure must never surface to the reporter or
      // fail the filing that produced this event. It is reported to Sentry so
      // a check that keeps failing gets noticed.
      reportBackgroundError(this.logger, 'community-auto-freeze-check', error);
    }
  }

  private async maybeFreeze(event: ReportCreatedEvent): Promise<void> {
    const community = await this.resolveCommunity(event);
    if (!community) return; // report isn't attributable to a community
    if (!community.autoFreezeOnReports) return; // policy off
    if (community.frozenAt || community.archivedAt) return; // already frozen / down

    // SEC-32. The single-report emergency trigger belongs to a signed-in
    // member's report. `POST /reports` takes signed-out filings too, and one
    // of those with an emergency reason used to freeze any community with
    // auto-freeze on, again every day from a fresh IP. A signed-out emergency
    // report still reaches platform moderation as an Emergency-band report;
    // here it only takes part in the pile-up check, where it counts toward
    // the volume alone.
    const isEmergency =
      event.severity === ReportSeverity.Emergency &&
      (await this.isFiledByMember(event));
    // Pile-up now needs BOTH the volume it always did and a floor on how many
    // DIFFERENT signed-in members are behind it (SEC-32: a signed-out report
    // adds to the volume only, see `distinctOpenReporterCount`). The dedupe
    // index on `reports` keys on `reason_code`, so one member can legitimately
    // hold several open reports on the same post (one per reason); five of
    // them, filed well inside the `/reports` 10-per-minute throttle, used to
    // be enough for ONE person to freeze any community with
    // `autoFreezeOnReports` on, and to do it again after every staff
    // unfreeze (BE-COM-20). A pile-up is meant to be a signal about the
    // community, which a single reporter cannot produce.
    //
    // The emergency trigger is deliberately left as a single-reporter one: an
    // outing/doxxing report from a member has to be able to stop a community
    // on its own. That is also the trigger `CommunitiesService.unfreeze`'s
    // gate protects.
    const shouldFreeze = isEmergency || (await this.isReportPileUp(community));
    if (!shouldFreeze) return;

    // Conditional UPDATE so two reports racing don't both fire (and so a
    // community archived/frozen in the meantime is left alone). `affected === 0`
    // just means someone else won — nothing to do.
    //
    // `frozenReason` is stamped alongside the marker so `CommunitiesService
    // .unfreeze` can tell this automatic freeze apart from a manual one an
    // owner set themselves: an owner may lift their own manual freeze at will,
    // but an outing/doxxing freeze only once the reports behind it are handled
    // (BE-COM-04).
    //
    // A top-level community's spaces freeze with it, in the same transaction,
    // so a space is never left open under a parent held for review. Only a
    // freeze that won the race cascades.
    const { isFrozenByThisReport, frozenSpaceIds } =
      await this.communities.manager.transaction(async (manager) => {
        const freezeResult = await manager
          .createQueryBuilder()
          .update(Community)
          .set({
            frozenAt: () => 'now()',
            frozenReason: isEmergency
              ? CommunityFrozenReason.EmergencyReport
              : CommunityFrozenReason.ReportPileup,
          })
          .where('id = :id AND frozen_at IS NULL AND archived_at IS NULL', {
            id: community.id,
          })
          .execute();
        const hasFrozen = Boolean(freezeResult.affected);
        const cascadedSpaceIds =
          hasFrozen && community.parentId === null
            ? await this.subcommunityCascade.freezeSpaces(
                manager,
                community.id,
                null,
              )
            : [];
        return {
          isFrozenByThisReport: hasFrozen,
          frozenSpaceIds: cascadedSpaceIds,
        };
      });
    if (isFrozenByThisReport) {
      this.logger.log(
        `auto-froze community ${community.slug} (report ${event.reportId}, trigger: ${
          isEmergency ? 'emergency' : 'pile-up'
        })`,
      );
      await this.logAndNotifyFreeze(community, isEmergency);
      await this.logCascadedSpaceFreezes(frozenSpaceIds);
    }
  }

  /**
   * One `Frozen` entry per space the cascade froze, after commit and best
   * effort, with the same `parent_frozen` reason the manual freeze writes
   * (`CommunitiesService.freeze`). Without it a space's own history would
   * show it frozen with no record of when or why.
   */
  private async logCascadedSpaceFreezes(spaceIds: string[]): Promise<void> {
    for (const spaceId of spaceIds) {
      try {
        await this.governanceLog.log({
          communityId: spaceId,
          actorUserId: null,
          action: GovernanceLogAction.Frozen,
          metadata: { reason: 'parent_frozen' },
        });
      } catch (error) {
        this.logger.error(
          `Failed to write governance log for the cascaded freeze of space ${spaceId}: ${String(error)}`,
        );
      }
    }
  }

  /**
   * Governance-log + staff notification for an auto-freeze that has already
   * committed (the conditional UPDATE above). Own try/catch per step — this
   * runs after the freeze itself succeeded, so a failure here must never make
   * `maybeFreeze`'s caller (`onReportCreated`) think the freeze didn't
   * happen, and must never roll it back (there's nothing left to roll back:
   * no surrounding transaction ties these together).
   */
  private async logAndNotifyFreeze(
    community: Community,
    isEmergency: boolean,
  ): Promise<void> {
    const reason = isEmergency ? 'emergency_report' : 'report_pileup';
    try {
      await this.governanceLog.log({
        communityId: community.id,
        actorUserId: null,
        action: GovernanceLogAction.Frozen,
        metadata: { reason },
      });
    } catch (error) {
      this.logger.error(
        `Failed to write governance log for auto-freeze of community ${community.id}: ${String(error)}`,
      );
    }
    try {
      const staff = await this.members.find({
        where: {
          communityId: community.id,
          role: In([...ROSTER_TIER_ROLES.staff]),
        },
        select: { userId: true },
      });
      const recipientIds = [
        ...new Set(
          [community.ownerId, ...staff.map((row) => row.userId)].filter(
            (id): id is string => id !== null,
          ),
        ),
      ];
      if (!recipientIds.length) return;
      await this.notifications.createForRecipients(
        recipientIds,
        NotificationType.CommunityFrozen,
        {
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
          reason,
        },
      );
    } catch (error) {
      this.logger.error(
        `Failed to notify staff of auto-freeze for community ${community.id}: ${String(error)}`,
      );
    }
  }

  /**
   * The community a report belongs to, or null when it isn't community-scoped
   * (member/message/venue/… subjects, or a flat post with no community).
   *
   * The four arms here are the same four `ModerationService
   * .communityIdForReportSubject` answers for, plus the `community` subject
   * that names a community directly. They have to agree: that resolver decides
   * which community's moderators may ACT on a report, and this one decides
   * which community a report can freeze, and a report a room is answerable for
   * but cannot be stopped by is a gap in exactly the emergency band this
   * trigger exists for.
   */
  private async resolveCommunity(
    event: ReportCreatedEvent,
  ): Promise<Community | null> {
    if (event.subjectType === ReportSubjectType.Community) {
      return this.communities.findOne({ where: { slug: event.subjectId } });
    }
    if (event.subjectType === ReportSubjectType.Post) {
      return this.communityForPostId(event.subjectId);
    }
    if (event.subjectType === ReportSubjectType.Reply) {
      if (!UUID_RE.test(event.subjectId)) return null;
      const reply = await this.replies.findOne({
        where: { id: event.subjectId },
        select: { postId: true },
      });
      return reply ? this.communityForPostId(reply.postId) : null;
    }
    if (event.subjectType === ReportSubjectType.EventPhoto) {
      return this.communityForPhotoId(event.subjectId);
    }
    return null;
  }

  /**
   * TS-13: the community that hosts the gathering whose album a reported
   * photograph is in, or null.
   *
   * `outing` and `doxxing` are the two codes in `EMERGENCY_REASONS`, they are
   * the entire reason a single photograph became reportable, and `maybeFreeze`
   * deliberately lets ONE emergency report stop a community on its own. A
   * photo of somebody at a community's gathering, filed as outing, is that
   * report. Leaving it out would have meant the one subject type built for the
   * emergency band was the one subject type the emergency trigger could not
   * see.
   *
   * The community is the GATHERING's own (`events.community_id`) and is never
   * inferred from the uploader's memberships: a gathering that belongs to no
   * community freezes nothing, which is the same answer
   * `ModerationService.communityIdForReportSubject` gives.
   */
  private async communityForPhotoId(
    photoId: string,
  ): Promise<Community | null> {
    if (!UUID_RE.test(photoId)) return null;
    const photo = await this.eventPhotos.findOne({
      where: { id: photoId },
      select: { eventId: true },
    });
    if (!photo) return null;
    const gathering = await this.gatherings.findOne({
      where: { id: photo.eventId },
      select: { communityId: true },
    });
    if (!gathering?.communityId) return null; // not a community's gathering
    return this.communities.findOne({ where: { id: gathering.communityId } });
  }

  /**
   * Whether this community's open reports amount to a genuine pile-up:
   * `SUPPORT_OPEN_REPORT_THRESHOLD` open reports AND at least
   * `MIN_PILEUP_REPORTERS` distinct people behind them (see `maybeFreeze`).
   */
  private async isReportPileUp(community: Community): Promise<boolean> {
    const openReports = await this.openReportCount(community);
    if (openReports < SUPPORT_OPEN_REPORT_THRESHOLD) return false;
    const reporters = await this.distinctOpenReporterCount(community);
    return reporters >= MIN_PILEUP_REPORTERS;
  }

  private async communityForPostId(postId: string): Promise<Community | null> {
    if (!UUID_RE.test(postId)) return null;
    const post = await this.posts.findOne({
      where: { id: postId },
      select: { communityId: true },
    });
    if (!post?.communityId) return null; // flat post: no community
    return this.communities.findOne({ where: { id: post.communityId } });
  }

  /**
   * Open reports scoped to this community: its own `community`-subject reports
   * plus reports on its posts and replies.
   *
   * The pile-up trigger's volume. `CommunitiesService.unfreeze` gates on the
   * member-filed share of the same scope (`openMemberReportCount`), since
   * only a member's report can freeze a community on its own (SEC-32).
   *
   * Joined, not an `IN (...)` list. This used to load every post id AND every
   * reply id of the community into Node and bind them as one parameter list,
   * which Postgres rejects past 65535 parameters — and this runs inside the
   * `REPORT_CREATED` listener, whose `catch` swallows the failure, so
   * auto-freeze would have silently stopped working for exactly the busiest
   * communities (BE-COM-13). The `EXISTS` subqueries compare
   * `<content>.id::text` against `reports.subject_id` (a varchar that carries
   * slugs as well as uuids, so the uuid side is cast rather than the varchar
   * — casting `subject_id` to uuid would throw on a `community`-subject row).
   */
  async openReportCount(community: Community): Promise<number> {
    return this.openReportsScoped(community).getCount();
  }

  /**
   * Open reports in the same scope that signed-in members filed. This is the
   * count `CommunitiesService.unfreeze` waits on to lift an AUTOMATIC freeze
   * (BE-COM-04). It matches what can start a freeze under SEC-32: a
   * signed-out report can neither trip the emergency trigger nor count as a
   * distinct reporter, so a visitor filing one from a fresh IP cannot hold a
   * community frozen after its members' reports are resolved.
   */
  async openMemberReportCount(community: Community): Promise<number> {
    return this.openReportsScoped(community)
      .andWhere('report.reporter_id IS NOT NULL')
      .getCount();
  }

  /**
   * SEC-32. Whether the report behind this event was filed by a signed-in
   * member. `ReportCreatedEvent` carries no reporter, so the row is read back:
   * `ReportsService.create` saves it outside any transaction and emits only
   * after the save, so the row is committed by the time this runs.
   *
   * A row that cannot be found answers false, so a report this listener cannot
   * attribute to a member never gets the single-report trigger.
   */
  private async isFiledByMember(event: ReportCreatedEvent): Promise<boolean> {
    const report = await this.reports.findOne({
      where: { id: event.reportId },
      select: { id: true, reporterId: true },
    });
    return Boolean(report?.reporterId);
  }

  /**
   * The number of DISTINCT members currently holding an open report against
   * this community, the pile-up trigger's real measure (see `maybeFreeze`).
   *
   * SEC-32. A signed-out report (no `reporterId`) is left out, which is what
   * `COUNT(DISTINCT ...)` does with a NULL. Each one used to count as its own
   * distinct reporter, so a visitor rotating IPs could supply all three
   * "different people" the trigger asks for. Signed-out reports still count
   * toward the open-report volume in `openReportCount`.
   */
  async distinctOpenReporterCount(community: Community): Promise<number> {
    const row = await this.openReportsScoped(community)
      .select(`COUNT(DISTINCT report.reporter_id)`, 'count')
      .getRawOne<{ count: string }>();
    return Number(row?.count ?? 0);
  }

  /**
   * The shared scope predicate behind both counts above: OPEN reports whose
   * subject is this community, one of its posts, one of its replies, or (TS-13)
   * a photograph in the album of a gathering it hosts.
   *
   * The photo arm is not optional once `resolveCommunity` can freeze on one.
   * `CommunitiesService.unfreeze` gates lifting an AUTOMATIC freeze on
   * `openReportCount` reaching zero, so a photo report that could freeze a
   * community while this predicate could not see it would be a freeze the
   * owner could lift the same second, with the report still open. The two
   * change together.
   *
   * INNER join and an equality on `community_id`, so a photo from a gathering
   * that belongs to no community counts against no community at all.
   */
  private openReportsScoped(community: Community): SelectQueryBuilder<Report> {
    return this.reports
      .createQueryBuilder('report')
      .where('report.status = :open', { open: ReportStatus.Open })
      .andWhere(
        new Brackets((where) => {
          where
            .where(
              'report.subject_type = :communityType AND report.subject_id = :slug',
              {
                communityType: ReportSubjectType.Community,
                slug: community.slug,
              },
            )
            .orWhere(
              `report.subject_type = :postType AND EXISTS (
                SELECT 1 FROM "community_posts" "__scoped_post"
                WHERE "__scoped_post"."id"::text = report.subject_id
                  AND "__scoped_post"."community_id" = :communityId
              )`,
              {
                postType: ReportSubjectType.Post,
                communityId: community.id,
              },
            )
            .orWhere(
              `report.subject_type = :replyType AND EXISTS (
                SELECT 1 FROM "community_post_replies" "__scoped_reply"
                JOIN "community_posts" "__scoped_reply_post"
                  ON "__scoped_reply_post"."id" = "__scoped_reply"."post_id"
                WHERE "__scoped_reply"."id"::text = report.subject_id
                  AND "__scoped_reply_post"."community_id" = :communityId
              )`,
              {
                replyType: ReportSubjectType.Reply,
                communityId: community.id,
              },
            )
            .orWhere(
              `report.subject_type = :eventPhotoType AND EXISTS (
                SELECT 1 FROM "event_photos" "__scoped_photo"
                JOIN "events" "__scoped_photo_event"
                  ON "__scoped_photo_event"."id" = "__scoped_photo"."event_id"
                WHERE "__scoped_photo"."id"::text = report.subject_id
                  AND "__scoped_photo_event"."community_id" = :communityId
              )`,
              {
                eventPhotoType: ReportSubjectType.EventPhoto,
                communityId: community.id,
              },
            );
        }),
      );
  }
}
