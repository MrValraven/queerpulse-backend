import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomBytes } from 'crypto';
import { In, IsNull, MoreThanOrEqual, Repository } from 'typeorm';
import { isUniqueViolation } from '../common/db-errors';
import { CINEMA_ACCESS } from '../cinema/cinema-access.feature';
import { cinemaError } from '../cinema/cinema.constants';
import { visibleCinemaTitleSql } from '../cinema/cinema-visibility';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { GroupListing } from '../housing-groups/entities/group-listing.entity';
import { HousingListing } from '../housing-listings/entities/housing-listing.entity';
import {
  IdentityKind,
  isOwnedIdentityKind,
  ownerColumnForKind,
} from '../identities/entities/identity.entity';
import { IdentitiesService } from '../identities/identities.service';
import {
  ConversationParticipant,
  ConversationRole,
} from '../messaging/entities/conversation-participant.entity';
import {
  Conversation,
  ConversationKind,
} from '../messaging/entities/conversation.entity';
import { Message } from '../messaging/entities/message.entity';
import { groupJoinHistoryFloorCoversPredicate } from '../messaging/group-join-history-floor';
import { hasAbsenceGap } from '../messaging/group-absence-gap';
import { isCoveredByMailboxStaffFloor } from '../messaging/mailbox-seats';
import { isEvidenceHoldActive } from '../messaging/message-evidence-hold';
import { MESSAGE_SUBJECT_TYPE } from '../messaging/message-visibility-predicates';
import { MAX_GROUP_MEMBERS } from '../messaging/messaging.constants';
import {
  StudioRelease,
  StudioReleaseStatus,
} from '../studio/entities/studio-release.entity';
import { captureQuizshowAnswerForReport } from '../quizshow/quizshow-answer-report';
import { captureQuizshowGameForReport } from '../quizshow/quizshow-game-report';
import { captureCommunityGiftForReport } from '../community-badges/community-gift-report';
import { communityBadgeError } from '../community-badges/community-badges.constants';
import type {
  QuizshowAnswerSnapshotEvidence,
  QuizshowGameSnapshotEvidence,
} from '../quizshow/quizshow.contract';
import { playableTrackSql } from '../studio/studio-playlist-visibility';
import { studioSafetyError } from '../studio/studio-safety.constants';
import { SubprofilePost } from '../subprofile-posts/entities/subprofile-post.entity';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from './entities/report.entity';
import { deriveAnonymousReporterKey } from './anonymous-reporter-key';
import {
  REPORT_ANONYMOUS_DAILY_CAP_MESSAGE,
  REPORT_ANONYMOUS_DAILY_EMERGENCY_ALLOWANCE,
  REPORT_ANONYMOUS_DAILY_EMERGENCY_ALLOWANCE_MESSAGE,
  REPORT_ANONYMOUS_DAILY_EMERGENCY_CEILING,
  REPORT_ANONYMOUS_DAILY_LIMIT,
  REPORT_ANONYMOUS_DAILY_WINDOW_MS,
  REPORT_ANONYMOUS_PER_SUBJECT_CAP_MESSAGE,
  REPORT_ANONYMOUS_PER_SUBJECT_LIMIT,
  REPORT_ANONYMOUS_PER_SUBJECT_WINDOW_MS,
  REPORT_DAILY_CAP_MESSAGE,
  REPORT_DAILY_EMERGENCY_ALLOWANCE,
  REPORT_DAILY_EMERGENCY_ALLOWANCE_MESSAGE,
  REPORT_DAILY_EMERGENCY_CEILING,
  REPORT_DAILY_LIMIT,
  REPORT_DAILY_WINDOW_MS,
  REPORT_FLOOD_CAP_CODE,
  REPORT_PER_SUBJECT_CAP_MESSAGE,
  REPORT_PER_SUBJECT_LIMIT,
  REPORT_PER_SUBJECT_WINDOW_MS,
  type ReportFloodCap,
} from './report-flood-limits';
import { MetricsService } from '../metrics/metrics.service';
import {
  isReasonOfferedFor,
  reasonsFor,
  ReasonCode,
  ReasonOption,
  SYSTEM_REASON_CODES,
} from './reason-catalogue';
import {
  FOLLOW_UP_HEADING_PATTERN,
  REPEATED_ACCOUNT_SQL,
  followUpHeading,
  isRepeatedAccount,
} from './report-follow-up-detail';
import { deriveSeverity, slaDueAtFor } from './report-severity';
import { ReportDTO, toReportDTO } from './report-response';
import { REPORT_CREATED, ReportCreatedEvent } from './report.events';
import {
  isUnlinkedSubjectId,
  LEGACY_UNLINKED_SUBJECT_ID,
  mintUnlinkedSubjectId,
  UNLINKED_SUBJECT_RE,
  UNLINKED_SUBJECT_TYPES,
} from './unlinked-subject';
import { subjectTypesWhere } from './subjects/report-subjects';
import {
  CommunityGiftSnapshotEvidence,
  GROUP_LISTING_SNAPSHOT_TYPE,
  GroupListingSnapshotEvidence,
  GroupSnapshotEvidence,
  MailboxIdentitySnapshotEvidence,
  messageSnapshotAttachmentFrom,
  PHOTO_SNAPSHOT_TYPE,
} from './report-evidence';

export interface ReportEvidenceInput {
  type: 'url' | 'screenshot';
  value?: string;
  uploadId?: string;
}

// How much of a caller-supplied `subjectId` reaches the moderation log line.
// Every real subject id is far shorter (a uuid is 36, a slug shorter still),
// so this only ever truncates something padded out toward the DTO's 200-char
// ceiling to push the rest of the line out of view.
const MAX_LOGGED_SUBJECT_ID_LENGTH = 64;

/**
 * PRD-368: a `message` report from someone who was never in that message's
 * conversation (or had left it before the message was sent). Also the answer
 * for a message id that names nothing, so the route is no oracle for which
 * message ids exist.
 */
export const REPORT_NOT_PARTICIPANT_CODE = 'REPORT_NOT_PARTICIPANT';

/**
 * PRD-361: a `message` report the platform cannot back with any evidence,
 * because the reported message is a tombstone whose hold has ended or one a
 * moderator has already taken down. Accepting it opened a case whose body was
 * `''` and whose attachment route could only answer 404.
 */
export const REPORT_EVIDENCE_EXPIRED_CODE = 'REPORT_EVIDENCE_EXPIRED';

/**
 * ENG-488: a `reasonCode` the subject type does not offer (see
 * `isReasonOfferedFor`). The reason picker only ever shows the offered codes,
 * so this is a hand-built or stale request and a 400 is the honest answer.
 */
export const REPORT_REASON_NOT_OFFERED_CODE = 'REPORT_REASON_NOT_OFFERED';

/**
 * ENG-483: a `subjectId` carrying the `unlinked:` prefix that is either
 * malformed or filed under a subject type the public form never uses (see
 * `unlinked-subject.ts`).
 */
export const REPORT_UNLINKED_SUBJECT_INVALID_CODE =
  'REPORT_UNLINKED_SUBJECT_INVALID';

/**
 * PRD-510: a repeat filing would add details to the reporter's open report
 * past what one report holds (see {@link MAX_REPORT_DETAIL_WITH_FOLLOW_UPS}
 * and {@link MAX_REPORT_CLIENT_EVIDENCE_WITH_FOLLOW_UPS}). A 409, because the
 * open report already on record is what the new filing collides with.
 */
export const REPORT_FOLLOW_UP_LIMIT_CODE = 'REPORT_FOLLOW_UP_LIMIT';

/**
 * PRD-510: the longest `detail` one report reaches once follow-ups are
 * appended to it. Five full-length filings (the DTO caps one at 4000), which
 * is far past any account of one incident and still a bounded row. A repeat
 * filing goes through the dedupe ahead of the flood caps, so without this
 * only the burst throttle would bound how large one report can grow.
 */
const MAX_REPORT_DETAIL_WITH_FOLLOW_UPS = 20_000;

/**
 * PRD-510: the most reporter-attached evidence entries (links and
 * screenshots) one report holds across its follow-ups. Four full filings'
 * worth (the DTO caps one at 10). Server snapshots do not count against it.
 */
const MAX_REPORT_CLIENT_EVIDENCE_WITH_FOLLOW_UPS = 40;

/**
 * PRD-510: what a filing did, so the reporter is told the truth about it.
 *
 *  - `filed`: a new report reached the queue.
 *  - `details_added`: the reporter already had an open report about this
 *    subject for this reason, and the new account or evidence was added to
 *    it, where the moderator reading it will see it.
 *  - `already_open`: the same open report, with nothing new to add (a
 *    double-tapped submit or a retry). Nothing changed.
 */
export type ReportFilingOutcome = 'filed' | 'details_added' | 'already_open';

/** `ReportDTO` plus the {@link ReportFilingOutcome} of this one filing. */
export interface FiledReportDTO extends ReportDTO {
  filing: ReportFilingOutcome;
}

function toFiledReportDTO(
  report: Report,
  filing: ReportFilingOutcome,
): FiledReportDTO {
  return { ...toReportDTO(report), filing };
}

/** The reporter-attached entries (`url` / `screenshot`) in a report's evidence. */
function isClientEvidenceEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const type: unknown = Reflect.get(entry, 'type');
  return type === 'url' || type === 'screenshot';
}

/** One stable key per client evidence entry, so a resent link is not stored twice. */
function clientEvidenceKey(entry: unknown): string {
  if (typeof entry !== 'object' || entry === null) return '';
  const type: unknown = Reflect.get(entry, 'type');
  const value: unknown = Reflect.get(entry, 'value');
  const uploadId: unknown = Reflect.get(entry, 'uploadId');
  return JSON.stringify([type, value ?? null, uploadId ?? null]);
}

// PRD-356: the most active-member ids a `GroupSnapshotEvidence` entry ever
// stores, the same number as `MAX_GROUP_MEMBERS`, a group's own hard ceiling
// on active members, so the snapshot can never grow past what a group could
// legitimately hold.
const MAX_GROUP_SNAPSHOT_MEMBER_IDS = MAX_GROUP_MEMBERS;

// The most staff ids a `MailboxIdentitySnapshotEvidence` entry stores, capped
// on the same number as the group snapshot's member ids so one evidence row
// stays bounded however large a business's team grows.
const MAX_IDENTITY_SNAPSHOT_STAFF_IDS = MAX_GROUP_MEMBERS;

/**
 * Every direct thread the reporter is in with the reported identity, current
 * or former, one row per thread. Each row names whichever of the reporter's
 * own identities sat on their side of that thread (`customerIdentityId`,
 * `customerIdentityKind`), so `captureReportedIdentity` can settle ownership
 * in TypeScript through `IdentitiesService.isAllowedToActAs`, the same gate
 * every messaging write path already answers to, so the rule keeps a single
 * copy and SQL never restates it. A `profile` identity's `user_id` names its
 * one owner directly, but a `subprofile` or `company` identity carries no
 * such column of its own: the humans allowed to speak as it live behind
 * `staffUserIds`, and only that method knows how to read them for each kind.
 *
 * `customerIdentity.kind` is restricted to `profile`, `subprofile` and
 * `company`: `listing` is a business identity kind, and the reporter's own
 * side of a customer thread is always one of the other three. `left_at` and
 * `cleared_at` are deliberately unread on both seats, so a customer who
 * cleared the thread, or a business whose staff seats have all ended, still
 * has their thread counted. `"customerSeat"."identity_id" <> $2` keeps a
 * seat speaking AS the reported identity itself out of its own candidate
 * list, alongside the staff check `captureReportedIdentity` already runs
 * before this query.
 *
 * Read as one statement through the `ConversationParticipant` repository
 * already registered here, over the same identity pair
 * `MessagingCoreService.identityPairKey` keys a direct thread on, without
 * importing `MessagingModule` (see the constructor's note on the cycle).
 */
const CUSTOMER_THREAD_WITH_IDENTITY_SQL = `
  SELECT "customerSeat"."conversation_id" AS "conversationId",
         "customerSeat"."identity_id" AS "customerIdentityId",
         "customerIdentity"."kind" AS "customerIdentityKind"
  FROM "conversation_participants" AS "customerSeat"
  INNER JOIN "identities" AS "customerIdentity"
    ON "customerIdentity"."id" = "customerSeat"."identity_id"
   AND "customerIdentity"."kind" IN ('profile', 'subprofile', 'company')
  INNER JOIN "conversations" AS "conversation"
    ON "conversation"."id" = "customerSeat"."conversation_id"
   AND "conversation"."kind" = 'direct'
  WHERE "customerSeat"."user_id" = $1
    AND "customerSeat"."identity_id" <> $2
    AND EXISTS (
      SELECT 1
      FROM "conversation_participants" AS "businessSeat"
      WHERE "businessSeat"."conversation_id" = "customerSeat"."conversation_id"
        AND "businessSeat"."identity_id" = $2
    )
  ORDER BY "customerSeat"."conversation_id"
`;

/** The one refusal body every unfileable `identity` report shares. */
const IDENTITY_NOT_FOUND_MESSAGE = 'Business not found';

// A `subjectId` is a `varchar` the reporter's client supplies, validated only
// as a 1-200 character string (`CreateReportDto`). The subjects addressed by a
// uuid therefore need this before their id reaches a `uuid` column, or an
// arbitrary string turns a filing into a Postgres `22P02` and a 500. Declared
// locally, exactly as `AdminCommunitiesService` and `CommunityMembershipService`
// each declare their own: the alternative is a shared utility nothing else
// wants, or reaching into another module's internals for one regex.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Studio safety: the subjects whose `copyright` reports go to the claim
 *  form (`POST /studio/tracks/:id/copyright-claims`): `studio_release` and
 *  `studio_track`, the entries of `REPORT_SUBJECTS` whose
 *  `isCopyrightRoutedToClaimForm` is true. */
export const STUDIO_COPYRIGHT_CLAIM_SUBJECT_TYPES: readonly ReportSubjectType[] =
  subjectTypesWhere((descriptor) => descriptor.isCopyrightRoutedToClaimForm);

/** Studio safety: a track a listener can play right now, by its uuid. The
 *  same rule every Studio listener read applies, blocks aside. */
export const LISTENER_PLAYABLE_TRACK_SQL = `SELECT "track"."id"::text AS "id"
  FROM "studio_tracks" "track"
 INNER JOIN "studio_releases" "release" ON "release"."id" = "track"."release_id"
 INNER JOIN "subprofiles" "persona" ON "persona"."id" = "release"."subprofile_id"
 WHERE "track"."id" = $1
   AND ${playableTrackSql('track', 'release', 'persona')}
 LIMIT 1`;

/** Cinema v1: a film a member can file a report on, by its uuid. `$1` is the
 *  title id and `$2` the reporter's id: one row when the film is visible to
 *  members and the reporter holds a Cinema grant, none otherwise. */
export const CINEMA_REPORTABLE_TITLE_SQL = `SELECT "title"."id"::text AS "id"
  FROM "cinema_titles" "title"
 WHERE "title"."id" = $1
   AND ${visibleCinemaTitleSql('title')}
   AND ${CINEMA_ACCESS.holdsGrantSql('grant', '$2')}
 LIMIT 1`;

/**
 * Makes a caller-supplied string safe to interpolate into a `key=value` log
 * line: collapses every character outside a conservative allowlist to `_`, then
 * truncates.
 *
 * An ALLOWLIST rather than a denylist of newlines, because the shapes that
 * corrupt a log line are open-ended (CR, LF, NEL, line/paragraph separators,
 * a bare `=`, quotes, ANSI escapes) while the shapes a legitimate subject id
 * takes are not: uuids, slugs, and content ids all live comfortably inside
 * word characters plus `.`, `:`, `@`, `/` and `-`. Enumerating what is safe is
 * the side of this worth being exhaustive about.
 *
 * See `ReportsService.recordRefusal` for why this is applied even though the
 * current log transport already escapes its values.
 */
function sanitizeForLogLine(value: string): string {
  const collapsed = value.replace(/[^\w.:@/-]+/g, '_');
  return collapsed.length > MAX_LOGGED_SUBJECT_ID_LENGTH
    ? `${collapsed.slice(0, MAX_LOGGED_SUBJECT_ID_LENGTH)}_truncated`
    : collapsed;
}

export interface CreateReportInput {
  subjectType: ReportSubjectType;
  subjectId: string;
  reasonCode: ReasonCode;
  detail?: string;
  anonymous?: boolean;
  contactEmail?: string;
  evidence?: ReportEvidenceInput[];
}

/**
 * Filing and reading member reports.
 *
 * Three independent guards sit on `create`, in this order:
 *
 * 1. The 60-second burst `@Throttle` on `ReportsController.create`, which stops
 *    a script hammering the endpoint.
 * 2. The open-report dedupe below, which makes a double-submit idempotent and
 *    keeps identical rows off the moderation queue.
 * 3. The rolling per-reporter and per-subject caps in `report-flood-limits.ts`,
 *    which bound the SUSTAINED flood the first two cannot see.
 *
 * That file's doc comment is the full argument for why each layer exists and
 * why none of them subsumes another. Read it before changing any of the three.
 *
 * All three of those describe a SIGNED-IN filing. `POST /reports` is public
 * (PRD-280), and on a signed-out filing layer 2 is deliberately skipped and
 * layer 3 is replaced: `assertAnonymousReportingWindowIsClear` runs separate,
 * tighter caps keyed on a peppered digest of the caller's network address. The
 * signed-in path is byte-for-byte what it was.
 */
@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    @InjectRepository(Report) private readonly reports: Repository<Report>,
    // Read-only lookup for the message self-report guard below. Registered
    // directly in `ReportsModule` (not via `MessagingModule`, which would
    // create a cycle through `SocialModule` -> `ReportsModule`) — TypeORM
    // permits the same entity's repository being registered in more than one
    // module (see `AccountModule`'s identical cross-module `Message` reuse).
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    // Read-only lookup so a housing-listing report can snapshot the listing's
    // key fields into `evidence` at filing time (P0.9). Registered directly in
    // `ReportsModule` (same cross-module `forFeature` pattern as `Message`).
    @InjectRepository(HousingListing)
    private readonly housing: Repository<HousingListing>,
    // Read-only lookup so an `event_photo` report can snapshot the photo's
    // facts into `evidence` at filing time. Registered directly in
    // `ReportsModule` (same cross-module `forFeature` pattern as `Message` and
    // `HousingListing` above) rather than importing `EventsModule`, which would
    // pull a whole feature module in for one `findOne`.
    @InjectRepository(EventPhoto)
    private readonly eventPhotos: Repository<EventPhoto>,
    // Read-only lookups so a GROUP-conversation report (PRD-356) can confirm
    // the reporter belongs to the group and snapshot its facts into
    // `evidence` at filing time. Same cross-module `forFeature` pattern as
    // `Message`/`HousingListing`/`EventPhoto` above, rather than importing
    // `MessagingModule` for two `find`s.
    @InjectRepository(Conversation)
    private readonly conversations: Repository<Conversation>,
    @InjectRepository(ConversationParticipant)
    private readonly conversationParticipants: Repository<ConversationParticipant>,
    // Read-only lookup for the evidence-expiry refusal below, which has to see
    // a moderator takedown exactly as `toMessageResponses`'s `canReport` does.
    // Same cross-module `forFeature` registration as the entities above.
    @InjectRepository(ContentModeration)
    private readonly contentModeration: Repository<ContentModeration>,
    // The `identity` subject's filing gate and snapshot: which identity the
    // report names, who staffs it, and its display name. `IdentitiesModule`
    // imports nothing but `TypeOrmModule`, so importing it here closes no
    // cycle.
    private readonly identities: IdentitiesService,
    // Fire-and-forget domain event on a genuinely new report — a community
    // auto-freeze listener reacts to it. `EventEmitter2` is globally available
    // (`EventEmitterModule.forRoot()` in the root module), so no module change
    // is needed here.
    private readonly events: EventEmitter2,
    // Counts flood-cap refusals, which write no report row and are therefore
    // invisible to every row-counting moderation surface. `MetricsModule` is
    // `@Global` and exports this, so `ReportsModule` needs no import.
    private readonly metrics: MetricsService,
    // Holds the pepper the anonymous flood-cap key is derived under
    // (`reports.config.ts`, registered via `ConfigModule.forFeature` in
    // `ReportsModule`). `ConfigModule` is global, so nothing else is needed.
    private readonly config: ConfigService,
  ) {}

  /**
   * The fallback pepper for the anonymous flood-cap key, generated ONCE per
   * process. Used only when `REPORT_ANONYMOUS_FLOOD_PEPPER` is unset.
   *
   * Deliberately random rather than a constant. A hard-coded default would be
   * in the repository, and a pepper in the repository is not a pepper: the
   * digests on the `reports` table would be reversible by anyone who could read
   * both. The cost of randomness is that the anonymous caps reset when the
   * process restarts, which is the same durability the burst `@Throttle` has,
   * and `reports.config.ts` says so.
   */
  private readonly fallbackAnonymousFloodPepper =
    randomBytes(32).toString('hex');

  private hasWarnedAboutMissingAnonymousFloodPepper = false;

  /**
   * The configured pepper, or the per-process fallback. Warns ONCE per process
   * when it falls back, so an operator sees it without a line per filing.
   */
  private anonymousFloodPepper(): string {
    const configured = this.config.get<string>('reports.anonymousFloodPepper');
    if (configured) {
      return configured;
    }
    if (!this.hasWarnedAboutMissingAnonymousFloodPepper) {
      this.hasWarnedAboutMissingAnonymousFloodPepper = true;
      this.logger.warn(
        'REPORT_ANONYMOUS_FLOOD_PEPPER is not set. The anonymous report flood caps are running under a per-process pepper, so they reset on every restart. Set it in production.',
      );
    }
    return this.fallbackAnonymousFloodPepper;
  }

  /**
   * File a report. `reporterId` is NULL for a signed-out filing, which
   * `POST /reports` now accepts (PRD-280).
   *
   * `clientIp` is the raw client address the controller read off the request
   * (`@Ip()`, resolved through `trust proxy` in `main.ts`). It is used for ONE
   * thing and never stored: deriving the anonymous flood-cap key. It is
   * ignored entirely on a signed-in filing, whose caps key on the account.
   * Optional and defaulting to null so the server-side callers that file
   * through this pipeline (`ListingsService`'s dispute and owner-notify tasks)
   * need no change: they always carry a real `reporterId` and no request.
   *
   * PRD-510: the answer carries `filing`, which says whether this filing
   * opened a report, added its details to the reporter's open one, or found
   * that open one with nothing new to add.
   */
  async create(
    reporterId: string | null,
    input: CreateReportInput,
    clientIp: string | null = null,
  ): Promise<FiledReportDTO> {
    // ENG-483: a filing that names no record gets its own subject id per
    // incident, so it runs first and every check below (dedupe, both sets of
    // flood caps, the insert) keys on the id it settles on.
    input = this.withUnlinkedSubjectSettled(input);

    // ENG-488: only a reason the subject type offers. Checked before anything
    // reads the database, so a refused filing costs one comparison. The
    // system-filed listing codes are offered on no subject and reach here only
    // from `ListingsService`, so they pass.
    if (
      !SYSTEM_REASON_CODES.includes(input.reasonCode) &&
      !isReasonOfferedFor(input.subjectType, input.reasonCode)
    ) {
      throw new BadRequestException({
        code: REPORT_REASON_NOT_OFFERED_CODE,
        message: 'That reason does not apply to this kind of report.',
      });
    }

    // Studio safety and moderation: copyright on a Studio track or release
    // goes through the claim form, which collects a good-faith statement and
    // reaches the artist. Refused before anything reads the subject.
    if (
      input.reasonCode === 'copyright' &&
      STUDIO_COPYRIGHT_CLAIM_SUBJECT_TYPES.includes(input.subjectType)
    ) {
      throw studioSafetyError('studio_use_copyright_claim');
    }

    // Persona report (ENG-446): a moderator takedown is stored under the
    // report's `subjectId`, and every persona read looks it up by the
    // persona's lowercase uuid. So the id is canonicalised here, before the
    // dedupe lookup and the insert both read it.
    if (input.subjectType === ReportSubjectType.Subprofile) {
      input = await this.withCanonicalPersonaSubject(input);
    }

    // Studio v1: a release report names a live release by its uuid,
    // canonicalised before the dedupe lookup and the insert read it.
    if (input.subjectType === ReportSubjectType.StudioRelease) {
      input = await this.withCanonicalStudioReleaseSubject(input);
    }

    // Studio safety: a track report names a track a listener can play, by
    // its uuid, canonicalised before the dedupe lookup and the insert.
    if (input.subjectType === ReportSubjectType.StudioTrack) {
      input = await this.withCanonicalStudioTrackSubject(input);
    }

    // Cinema v1: a film report names a visible film by its uuid and needs a
    // reporter who holds a Cinema grant, canonicalised before the dedupe
    // lookup and the insert.
    if (input.subjectType === ReportSubjectType.CinemaTitle) {
      input = await this.withCanonicalCinemaTitleSubject(input, reporterId);
    }

    // Studio v3: a persona post report names a post by its uuid,
    // canonicalised before the dedupe lookup and the insert read it.
    if (input.subjectType === ReportSubjectType.PersonaPost) {
      input = await this.withCanonicalPersonaPostSubject(input);
    }

    // Pulse Live: an answer report names an answer by its uuid and keeps a
    // snapshot of it (see `captureQuizshowAnswerForReport`). A malformed id
    // never reaches the database.
    let reportedQuizshowAnswerSnapshot: QuizshowAnswerSnapshotEvidence | null =
      null;
    if (input.subjectType === ReportSubjectType.QuizshowAnswer) {
      if (reporterId === null || !UUID_RE.test(input.subjectId)) {
        throw new NotFoundException('Answer not found');
      }
      const answerId = input.subjectId.toLowerCase();
      reportedQuizshowAnswerSnapshot = await captureQuizshowAnswerForReport(
        this.reports.manager,
        answerId,
        reporterId,
        new Date(),
      );
      if (!reportedQuizshowAnswerSnapshot) {
        throw new NotFoundException('Answer not found');
      }
      input = { ...input, subjectId: answerId };
    }

    // Pulse Live game: a game report names a game session by its uuid and
    // keeps a snapshot of the questions it showed (see
    // `captureQuizshowGameForReport`). Only a member with a player row in the
    // session may file; a malformed id never reaches the database.
    let reportedQuizshowGameSnapshot: QuizshowGameSnapshotEvidence | null =
      null;
    if (input.subjectType === ReportSubjectType.QuizshowGame) {
      if (reporterId === null || !UUID_RE.test(input.subjectId)) {
        throw new NotFoundException('Game not found');
      }
      const sessionId = input.subjectId.toLowerCase();
      reportedQuizshowGameSnapshot = await captureQuizshowGameForReport(
        this.reports.manager,
        sessionId,
        reporterId,
        new Date(),
      );
      if (!reportedQuizshowGameSnapshot) {
        throw new NotFoundException('Game not found');
      }
      input = { ...input, subjectId: sessionId };
    }

    // Community badges: a gift report names one gift by its uuid and keeps a
    // snapshot of it (see `captureCommunityGiftForReport`). Only the gift's
    // recipient may file; anyone else, a signed-out filer and a malformed id
    // all get `gift_not_found`, and a malformed id never reaches the database.
    let reportedCommunityGiftSnapshot: CommunityGiftSnapshotEvidence | null =
      null;
    if (input.subjectType === ReportSubjectType.CommunityGift) {
      if (reporterId === null || !UUID_RE.test(input.subjectId)) {
        throw communityBadgeError('gift_not_found');
      }
      const giftId = input.subjectId.toLowerCase();
      reportedCommunityGiftSnapshot = await captureCommunityGiftForReport(
        this.reports.manager,
        giftId,
        reporterId,
        new Date(),
      );
      if (!reportedCommunityGiftSnapshot) {
        throw communityBadgeError('gift_not_found');
      }
      input = { ...input, subjectId: giftId };
    }

    // A member can't report their own message — mirrors the DTO's `canReport`
    // flag (`!isDeleted && !isAuthor` in `MessagingCoreService.toMessageResponses`),
    // which is only a UI convenience unless the server enforces the same rule.
    // Scoped to the `message` subject type only: other subject types (member,
    // post, reply, …) have no equivalent server-computed "is this mine" flag
    // today, so there's no matching gap to close for them here. Kept (not
    // re-fetched below) so its body can be snapshotted into `evidence` — see
    // `buildEvidence`.
    let reportedMessage: Message | null = null;
    if (input.subjectType === ReportSubjectType.Message) {
      // `UUID_RE` first: `messages.id` is a `uuid` column and `subjectId` a
      // client string, so an arbitrary value would 500 the filing. A non-uuid
      // names no message, and the participant guard below refuses it.
      reportedMessage = UUID_RE.test(input.subjectId)
        ? await this.messages.findOne({
            where: { id: input.subjectId },
            // A soft-deleted message still has a real author; withDeleted so a
            // deleted-but-still-yours message can't be self-reported either.
            // PRD-361: it also keeps a tombstone under its evidence hold
            // reportable, with its retained body and attachment snapshotted.
            withDeleted: true,
          })
        : null;
      // `reporterId !== null` is spelled out rather than left to the strict
      // comparison below doing the right thing by accident: a signed-out caller
      // has no messages to self-report, and an anonymous filing must never be
      // refused because some column somewhere went nullable.
      if (
        reporterId !== null &&
        reportedMessage &&
        reportedMessage.senderId === reporterId
      ) {
        throw new ForbiddenException('You cannot report your own message');
      }
      // PRD-368: only someone who could have received the message may report
      // it. Without this, anyone holding a message uuid could file against it
      // and push its author toward the trust-network "warned" band.
      await this.assertReporterWasInConversation(reporterId, reportedMessage);
      // PRD-361: and only while there is still something for staff to look at.
      await this.assertMessageEvidenceStillExists(reportedMessage);
    }

    // Housing-listing report (P0.9): snapshot the listing's key fields NOW, so a
    // moderator reviewing later sees exactly what was reported even if the owner
    // edits or the listing is taken down in the meantime. Server-authoritative
    // (looked up here, never trusted from the client) and keyed by the slug the
    // report carries as `subjectId`. `withDeleted` (ENG-466): an owner delete
    // is a soft delete, and a listing deleted after it was reported is still
    // the evidence a moderator needs.
    let reportedHousing: HousingListing | null = null;
    if (input.subjectType === ReportSubjectType.Housing) {
      reportedHousing = await this.housing.findOne({
        where: { slug: input.subjectId },
        withDeleted: true,
      });
    }

    // Housing-group room report (PRD-443): the same snapshot for ONE room
    // shared inside a group. Needed more here than for a home, because
    // `HousingGroupsService.removeListing` hard-deletes the row: a reported
    // poster could otherwise erase the room and leave the case empty.
    let reportedGroupListingSnapshot: GroupListingSnapshotEvidence | null =
      null;
    if (input.subjectType === ReportSubjectType.GroupListing) {
      reportedGroupListingSnapshot = await this.captureReportedGroupListing(
        input.subjectId,
      );
    }

    // Gathering-photo report: snapshot the photo's facts NOW. Sharper than the
    // two snapshots above, because this subject's whole content is an image and
    // the uploader can delete it — `EventPhotosService.remove` drops the row,
    // the crop AND the stored object. See `PhotoSnapshotEvidence` for why the
    // BYTES are still held by reference and no second copy is kept.
    //
    // Guarded by `UUID_RE`: `subjectId` is a client string and `event_photos.id`
    // is a `uuid` column, so an arbitrary value would 500 the filing rather than
    // simply failing to match. A non-uuid could never have named a photo anyway,
    // so skipping the lookup is behaviour-preserving and the report still files.
    let reportedEventPhoto: EventPhoto | null = null;
    if (
      input.subjectType === ReportSubjectType.EventPhoto &&
      UUID_RE.test(input.subjectId)
    ) {
      reportedEventPhoto = await this.eventPhotos.findOne({
        where: { id: input.subjectId },
      });
    }

    // GROUP-conversation report (PRD-356): the one subject that also refuses
    // a caller who has never belonged to the group, since a group's roster
    // and messages are otherwise invisible to anyone outside it. Refused with
    // the same 404 a caller gets for any other subject id nobody can name,
    // rather than a 403, so the response never confirms a group with that id
    // exists to somebody who is not and never was in it.
    //
    // `reportedGroupSnapshot` is captured NOW (one participants query) rather
    // than left to a later read, on the same argument as the housing/photo
    // snapshots above: a group's title, description and roster can all change,
    // or the group can dissolve outright, between the filing and the
    // review.
    let reportedGroupSnapshot: GroupSnapshotEvidence | null = null;
    if (input.subjectType === ReportSubjectType.Conversation) {
      if (!UUID_RE.test(input.subjectId)) {
        throw new NotFoundException('Group not found');
      }
      const reportedConversation = await this.conversations.findOne({
        where: { id: input.subjectId },
      });
      // Only a GROUP resolves. A DM's `subjectId` can never legitimately
      // reach here (the frontend never offers "report" against one under this
      // subject type), so a caller passing a DM's id is refused exactly like
      // an unknown id.
      if (
        !reportedConversation ||
        reportedConversation.kind !== ConversationKind.Group
      ) {
        throw new NotFoundException('Group not found');
      }
      // A signed-out filing has no membership to check against. `member`
      // reports and every other membership-gated subject in this file are
      // signed-in-only for the same reason.
      if (reporterId === null) {
        throw new NotFoundException('Group not found');
      }
      const reporterParticipation = await this.conversationParticipants.findOne(
        {
          where: {
            conversationId: reportedConversation.id,
            userId: reporterId,
          },
        },
      );
      // CURRENT or FORMER participant, deliberately: `leftAt`/`removedBy` are
      // not checked here, so a member who left or was removed can still
      // report a group they were once part of: exactly the flexibility the
      // spec calls for, and the same shape a message report already has (a
      // reporter needs no ongoing standing to name something they witnessed).
      if (!reporterParticipation) {
        throw new NotFoundException('Group not found');
      }

      const activeParticipants = await this.conversationParticipants.find({
        where: { conversationId: reportedConversation.id, leftAt: IsNull() },
        select: { userId: true, role: true },
      });
      const seatedOwner = activeParticipants.find(
        (participant) => participant.role === ConversationRole.Owner,
      );
      reportedGroupSnapshot = {
        kind: 'group',
        title: reportedConversation.title,
        // `description` is PRD-358's column (`AddGroupConsentInvitesAndDissolve`).
        // Read straight off the entity, which carries it.
        description: reportedConversation.description ?? null,
        ownerId: seatedOwner?.userId ?? reportedConversation.createdBy,
        memberCount: activeParticipants.length,
        memberIds: activeParticipants
          .slice(0, MAX_GROUP_SNAPSHOT_MEMBER_IDS)
          .map((participant) => participant.userId),
        capturedAt: new Date().toISOString(),
      };
    }

    // Business-mailbox identity report: filed by a CUSTOMER from their own
    // direct thread with a listing, persona or company. Refused with one 404
    // body for a signed-out caller, a malformed id, an unknown identity, a
    // profile identity (a person is reported through `member`) and a member
    // with no thread with it, so the route never confirms that a business
    // thread exists. The snapshot is taken now, on the group argument above.
    let reportedIdentitySnapshot: MailboxIdentitySnapshotEvidence | null = null;
    if (input.subjectType === ReportSubjectType.Identity) {
      reportedIdentitySnapshot = await this.captureReportedIdentity(
        reporterId,
        input.subjectId,
      );
    }

    // De-duplicate: one open report per (reporter, subject). A member
    // double-submitting — or re-reporting a subject already in the queue — gets
    // the existing report back rather than piling identical rows on the mods'
    // desk. The `findOne` fast-paths the common case; the partial unique index
    // `UQ_reports_open_reporter_subject` (WHERE status = 'open') is what
    // actually closes the check-then-insert race — two concurrent identical
    // filings can both miss the `findOne`, and the loser of the insert race
    // then re-reads and returns the winner's row (below). (Resolved/escalated
    // reports don't block a fresh filing: a recurrence after a resolution is
    // worth surfacing again, hence the partial `WHERE status = 'open'`.)
    //
    // SIGNED-IN ONLY, and the guard is the point rather than an optimisation.
    // There is no anonymous equivalent of "the caller's existing open report",
    // because there is no caller to own one. Matching on `reporterId IS NULL`
    // would collapse across PEOPLE: the first stranger to report a subject for
    // a reason would own that row, and every later signed-out reporter naming
    // the same subject and reason would have their filing thrown away and be
    // handed somebody else's report back as if it were theirs. That is a
    // silent loss of a safety report and a leak of another person's report id
    // and status in one move. The database agrees by accident and then by
    // design: `UQ_reports_open_reporter_subject` is over `reporter_id`, and
    // Postgres treats NULLs as distinct in a unique index, so two anonymous
    // rows never collide there either.
    //
    // The price is that the anonymous path has no idempotency: a double-tapped
    // submit or a retry after a dropped connection writes two rows.
    // `REPORT_ANONYMOUS_PER_SUBJECT_LIMIT` is sized to absorb exactly that.
    //
    // PRD-510: a repeat filing used to hand the open report back and drop
    // whatever the member had just written, so someone adding details of an
    // escalating situation saw success while moderators never got them. The
    // new account and evidence are now appended to the open report
    // (`addFollowUpToOpenReport`), and the answer says so. When the open
    // report closed between the read and the append, the filing carries on
    // below and opens a fresh report.
    const existing =
      reporterId === null ? null : await this.findOpenReport(reporterId, input);
    if (existing) {
      const followedUp = await this.addFollowUpToOpenReport(existing, input);
      if (followedUp) return followedUp;
    }

    // Derived BEFORE the flood caps run, because the caps need it: an
    // Emergency-band filing (`outing` / `doxxing`, per `EMERGENCY_REASONS` in
    // `report-severity.ts`) is exempt from the per-subject cap and carries a
    // bounded allowance above the daily one. Deriving it here keeps ONE
    // definition of the emergency band. Re-listing the two codes beside either
    // cap check would be a second hand-maintained copy of the same list, which
    // is exactly the drift that let this bug exist.
    const severity = deriveSeverity(input.reasonCode);

    // Rolling flood caps (TS-05). Checked HERE, after the dedupe fast-path has
    // already returned, so a network retry or a double-tapped submit button
    // never spends a slot and never gets refused: that request is answered
    // idempotently above and never reaches this point. Only a genuinely new
    // report is counted against the caps.
    //
    // Two sets of caps, one per path, and a filing is only ever subject to
    // one. A signed-in filing is counted per member off `reporterId`, exactly
    // as it always was; nothing about that path changed when the route became
    // public. A signed-out filing is counted per anonymous key, under the
    // separate and tighter numbers in `report-flood-limits.ts`.
    const anonymousReporterKey =
      reporterId === null
        ? deriveAnonymousReporterKey(clientIp, this.anonymousFloodPepper())
        : null;
    if (reporterId === null) {
      await this.assertAnonymousReportingWindowIsClear(
        anonymousReporterKey,
        input,
        severity,
      );
    } else {
      await this.assertReportingWindowIsClear(reporterId, input, severity);
    }

    const now = new Date();

    try {
      const saved = await this.reports.save(
        this.reports.create({
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          reasonCode: input.reasonCode,
          detail: input.detail ?? null,
          anonymous: input.anonymous ?? false,
          // SERVER-SIDE RULE, never the client's to decide (PRD-281): a
          // contact address is stored only when there is no account behind the
          // report. A signed-in member is already reachable through the
          // notification bell and can read their own report's status on
          // `GET /reports/mine`, so an off-platform address filed beside their
          // account buys nothing and leaves a second copy of their personal
          // data sitting on a moderation row. A signed-in filing that carries
          // one has it DROPPED rather than refused: the report is the thing
          // that matters, and refusing it over a field the reporter should not
          // have been shown would be the wrong trade. The frontend hides the
          // field for signed-in members; this is what makes that true rather
          // than merely displayed. Nothing sends to the stored address either
          // way, here or anywhere: QueerPulse delivers no email, and it is
          // kept so a human on the safety team can choose to reach out by hand.
          contactEmail:
            reporterId === null ? (input.contactEmail ?? null) : null,
          anonymousReporterKey,
          evidence: this.buildEvidence(
            input.evidence,
            reportedMessage,
            reportedHousing,
            reportedGroupListingSnapshot,
            reportedEventPhoto,
            reportedGroupSnapshot,
            reportedIdentitySnapshot,
            reportedQuizshowAnswerSnapshot,
            reportedQuizshowGameSnapshot,
            reportedCommunityGiftSnapshot,
          ),
          severity,
          slaDueAt: slaDueAtFor(severity, now),
          status: ReportStatus.Open,
          reporterId,
        }),
      );
      // Only a genuinely new report emits — the dedupe fast-path above returns
      // without reaching here. Best-effort by contract (see ReportCreatedEvent);
      // a listener throwing must not fail this filing.
      this.events.emit(REPORT_CREATED, {
        reportId: saved.id,
        subjectType: saved.subjectType,
        subjectId: saved.subjectId,
        severity: saved.severity,
        reasonCode: saved.reasonCode,
      } satisfies ReportCreatedEvent);
      return toFiledReportDTO(saved, 'filed');
    } catch (error) {
      // Lost the insert race against a concurrent identical filing — the
      // partial unique index rejected the duplicate open report. Converge on
      // the same idempotent outcome as the `findOne` fast-path: return the
      // report that won.
      //
      // Signed-in only, for the same reason the fast-path above is. The index
      // is over `reporter_id` and Postgres treats NULLs as distinct, so an
      // anonymous insert cannot raise this violation in the first place; the
      // `reporterId !== null` test is here so that if some future index ever
      // did make it possible, the recovery would not silently hand one
      // stranger another stranger's report.
      if (
        reporterId !== null &&
        isUniqueViolation(error, 'UQ_reports_open_reporter_subject')
      ) {
        const winner = await this.findOpenReport(reporterId, input);
        if (winner) {
          // PRD-510: the same follow-up rule as the fast-path. A double-tap
          // carries nothing new and comes back `already_open`.
          return (
            (await this.addFollowUpToOpenReport(winner, input)) ??
            toFiledReportDTO(winner, 'already_open')
          );
        }
      }
      throw error;
    }
  }

  /**
   * The `group-listing-snapshot` for a reported housing-group room, or null
   * when the id names no room. A null leaves the filing to go through without
   * a snapshot, exactly as an unknown housing slug does.
   *
   * `UUID_RE` first: `group_listings.id` is a `uuid` column and `subjectId` a
   * client string, so an arbitrary value would 500 the filing. Read through
   * the report repository's own manager, so this one lookup needs no extra
   * `forFeature` registration in `ReportsModule` (the persona check below
   * reads `Subprofile` the same way).
   */
  private async captureReportedGroupListing(
    subjectId: string,
  ): Promise<GroupListingSnapshotEvidence | null> {
    if (!UUID_RE.test(subjectId)) return null;
    const reportedListing = await this.reports.manager.findOne(GroupListing, {
      where: { id: subjectId.toLowerCase() },
      relations: { group: true },
    });
    if (!reportedListing) return null;
    return {
      type: GROUP_LISTING_SNAPSHOT_TYPE,
      listingId: reportedListing.id,
      groupId: reportedListing.groupId,
      groupSlug: reportedListing.group?.slug ?? null,
      groupName: reportedListing.group?.name ?? null,
      title: reportedListing.title,
      description: reportedListing.description,
      neighbourhood: reportedListing.neighbourhood,
      priceEuros: reportedListing.priceEuros,
      accessibilityInfo: reportedListing.accessibilityInfo,
      posterId: reportedListing.postedByUserId,
      listedAt: reportedListing.createdAt.toISOString(),
      snapshotAt: new Date().toISOString(),
    };
  }

  /**
   * A persona report names the persona by its uuid, the key every persona
   * takedown read uses (`subprofile-takedown.ts`). A slug, or any other string,
   * is refused with the same 404 an unknown persona gets: a slug is unique per
   * creator only, so it cannot say which persona is meant, and a takedown
   * stored under it would withhold nothing. The uuid is lowercased so an
   * uppercase spelling lands on the same key `subprofiles.id::text` produces.
   *
   * Read through the report repository's own manager, so this one existence
   * check needs no extra `forFeature` registration in `ReportsModule`.
   */
  private async withCanonicalPersonaSubject(
    input: CreateReportInput,
  ): Promise<CreateReportInput> {
    if (!UUID_RE.test(input.subjectId)) {
      throw new NotFoundException('Subprofile not found');
    }
    const subprofileId = input.subjectId.toLowerCase();
    const doesPersonaExist = await this.reports.manager.exists(Subprofile, {
      where: { id: subprofileId },
    });
    if (!doesPersonaExist) {
      throw new NotFoundException('Subprofile not found');
    }
    return { ...input, subjectId: subprofileId };
  }

  /**
   * Studio v1: a release report names a release that is live on Studio, by
   * its uuid. Studio v3 adds a scheduled release, whose title, cover and
   * description its listeners already see. A slug, an unknown id, a draft
   * and a taken-down release all get the same 404, so filing never confirms
   * that a hidden release exists. The
   * uuid is lowercased so an uppercase spelling lands on the key
   * `studio_releases.id::text` produces. Read through the report
   * repository's own manager, so no extra `forFeature` is needed.
   */
  private async withCanonicalStudioReleaseSubject(
    input: CreateReportInput,
  ): Promise<CreateReportInput> {
    if (!UUID_RE.test(input.subjectId)) {
      throw new NotFoundException('Release not found');
    }
    const releaseId = input.subjectId.toLowerCase();
    const isLiveRelease = await this.reports.manager.exists(StudioRelease, {
      where: {
        id: releaseId,
        status: In([
          StudioReleaseStatus.Published,
          StudioReleaseStatus.Scheduled,
        ]),
      },
    });
    if (!isLiveRelease) {
      throw new NotFoundException('Release not found');
    }
    return { ...input, subjectId: releaseId };
  }

  /**
   * Studio safety: a track report names a track a listener can play right
   * now (published release, listenable persona, audio in place, a published
   * episode, no copyright claim holding it). A slug, an unknown id and every hidden track
   * get the same 404, so filing never confirms that a hidden track exists.
   * The uuid is lowercased so an uppercase spelling lands on the key
   * `studio_tracks.id::text` produces.
   */
  private async withCanonicalStudioTrackSubject(
    input: CreateReportInput,
  ): Promise<CreateReportInput> {
    if (!UUID_RE.test(input.subjectId)) {
      throw new NotFoundException('Track not found');
    }
    const trackId = input.subjectId.toLowerCase();
    const rows: { id: string }[] = await this.reports.manager.query(
      LISTENER_PLAYABLE_TRACK_SQL,
      [trackId],
    );
    if (!rows.length) {
      throw new NotFoundException('Track not found');
    }
    return { ...input, subjectId: trackId };
  }

  /**
   * Cinema v1: a film report names a film members can see right now, by its
   * uuid, and the reporter holds a Cinema grant. A slug, an unknown id, a
   * hidden film, a reporter without a grant and a signed-out filing all get
   * the same 404 `cinema_title_not_found` the member routes answer, so filing
   * never confirms that a hidden film exists. The uuid is lowercased so an
   * uppercase spelling lands on the key `cinema_titles.id::text` produces.
   */
  private async withCanonicalCinemaTitleSubject(
    input: CreateReportInput,
    reporterId: string | null,
  ): Promise<CreateReportInput> {
    if (reporterId === null || !UUID_RE.test(input.subjectId)) {
      throw cinemaError('cinema_title_not_found');
    }
    const titleId = input.subjectId.toLowerCase();
    const rows: { id: string }[] = await this.reports.manager.query(
      CINEMA_REPORTABLE_TITLE_SQL,
      [titleId, reporterId],
    );
    if (!rows.length) {
      throw cinemaError('cinema_title_not_found');
    }
    return { ...input, subjectId: titleId };
  }

  /**
   * Studio v3: a persona post report names a post by its uuid. A slug and an
   * unknown id get the same 404 `Post not found`. The uuid is lowercased so
   * an uppercase spelling lands on the key `subprofile_posts.id::text`
   * produces.
   */
  private async withCanonicalPersonaPostSubject(
    input: CreateReportInput,
  ): Promise<CreateReportInput> {
    if (!UUID_RE.test(input.subjectId)) {
      throw new NotFoundException('Post not found');
    }
    const postId = input.subjectId.toLowerCase();
    const isPost = await this.reports.manager.exists(SubprofilePost, {
      where: { id: postId },
    });
    if (!isPost) {
      throw new NotFoundException('Post not found');
    }
    return { ...input, subjectId: postId };
  }

  /**
   * ENG-483: settles the subject id of a filing that names no record (see
   * `unlinked-subject.ts`), before the dedupe lookup, the flood caps and the
   * insert all read it.
   *
   * - The legacy `"unspecified"` sentinel on a `member` or `venue` filing is
   *   rewritten to a freshly minted unlinked id. A stale client therefore
   *   files each report as its own incident, and gives up only double-submit
   *   idempotency, since two taps now mint two ids. On any other subject type
   *   the string is left exactly as it was filed.
   * - An `unlinked:` id is accepted only well-formed and only on `member` or
   *   `venue`, the two subject types the public form files, and is lowercased
   *   so two spellings of one uuid dedupe and cap as the one incident they are.
   *   Anything else carrying the prefix is a 400.
   *
   * Every other id passes through untouched. Distinct ids per incident open no
   * new route past the per-subject cap: a `member` subject id is not checked
   * for existence, so a script could already vary it at will. The binding
   * limits on this path are the daily caps and the burst throttle.
   */
  private withUnlinkedSubjectSettled(
    input: CreateReportInput,
  ): CreateReportInput {
    const isUnlinkedSubjectType = UNLINKED_SUBJECT_TYPES.includes(
      input.subjectType,
    );
    if (
      isUnlinkedSubjectType &&
      input.subjectId === LEGACY_UNLINKED_SUBJECT_ID
    ) {
      return { ...input, subjectId: mintUnlinkedSubjectId() };
    }
    if (!isUnlinkedSubjectId(input.subjectId)) {
      return input;
    }
    if (!isUnlinkedSubjectType || !UNLINKED_SUBJECT_RE.test(input.subjectId)) {
      throw new BadRequestException({
        code: REPORT_UNLINKED_SUBJECT_INVALID_CODE,
        message: 'That report is not addressed to anything it can be filed on.',
      });
    }
    return { ...input, subjectId: input.subjectId.toLowerCase() };
  }

  /**
   * The rolling flood caps for a SIGNED-IN filing, unchanged by PRD-280: a
   * signed-out one is counted by `assertAnonymousReportingWindowIsClear`
   * instead and never reaches here.
   *
   * At most `REPORT_DAILY_LIMIT` reports across all
   * subjects in `REPORT_DAILY_WINDOW_MS`, and at most
   * `REPORT_PER_SUBJECT_LIMIT` against one subject in
   * `REPORT_PER_SUBJECT_WINDOW_MS`. Every number lives in
   * `report-flood-limits.ts`; nothing is hard-coded here.
   *
   * Both counts ignore `status` on purpose, so a moderator closing a case does
   * not hand the allowance back. See that file for the rest of the argument.
   *
   * ## The per-subject cap yields to an Emergency filing
   *
   * A report whose derived severity is `Emergency` (`outing` / `doxxing`) is
   * never refused by the per-subject cap. The whole promise of that band is a
   * one-hour response, and a cap that answers "you have already reported this
   * three times" to somebody being outed refuses the one report the platform
   * commits hardest to reading. The shapes the per-subject cap exists to catch
   * are re-filing after each closure and piling on a target, and neither is
   * worth buying at the price of silencing an active outing.
   *
   * The count still RUNS for an Emergency filing, so a member who would have
   * been refused is logged as a bypass rather than passing invisibly. A
   * reporter reaching for `outing` a fourth time against one subject is either
   * genuinely in danger or is using the emergency band to walk around the cap,
   * and the log line is what puts a moderator onto either one.
   *
   * ## The daily cap grants an allowance, never an exemption
   *
   * The DAILY cap is the ceiling on a single account flooding the whole
   * platform, and exempting a reason code from it would hand any account an
   * unbounded allowance for the asking, with the emergency band as the cheapest
   * way to take it. So the emergency band buys room above the cap rather than
   * freedom from it: once a reporter is at `REPORT_DAILY_LIMIT`, an Emergency
   * filing is still accepted up to `REPORT_DAILY_EMERGENCY_CEILING`, and past
   * that even an Emergency filing is refused. A genuine emergency at report
   * thirty-one goes through. Nobody files unboundedly by typing `outing` every
   * time, because the ceiling is absolute and counted per reporter per 24
   * hours, exactly like the cap it sits above.
   *
   * Both branches are written down. Spending the allowance logs a bypass under
   * `report-flood-cap-emergency-bypass` with `cap=daily`, which is what tells
   * it apart from the per-subject bypass above. Exhausting the allowance logs
   * `report-flood-cap-emergency-allowance-exhausted`, and that is the loudest
   * line this file can write: the reporter is either somebody a very bad day
   * has run past every ceiling the product has, or somebody who has now spent
   * thirty-five filings in a day. `report-flood-limits.ts` carries the argument
   * for the size of the allowance.
   *
   * ## Counted on the subject, never on the subject's owner
   *
   * The per-subject cap keys on (`subjectType`, `subjectId`) exactly as filed.
   * `subjectId` is a `varchar` addressed differently per domain, so mapping a
   * historical row back to a person means a per-domain lookup for every row in
   * the window, on a path that runs on every single filing. The residual gap is
   * real and deliberate: a reporter can still spread filings across many
   * distinct subjects belonging to the same target, for instance a message id
   * per message. The daily cap is what bounds that, and the refusal log below
   * is what puts a moderator onto it.
   *
   * A public-form filing that names no record carries its own `unlinked:` id
   * per incident (ENG-483, `withUnlinkedSubjectSettled`), so this cap counts
   * one incident's retries there, and the daily cap is its binding limit.
   *
   * ## No row lock
   *
   * Unlike `VouchService`'s daily cap this does not take a pessimistic lock
   * before counting, matching `CommunityOwnerReviewService`. Two concurrent
   * filings can both read a count one under the cap and both insert. Letting a
   * single extra report through costs nothing here: this is a flood ceiling,
   * where the difference between 30 and 31 is immaterial, and the burst
   * `@Throttle` already bounds how much concurrency is reachable. The vouch cap
   * locks because a vouch is a trust signal whose exact count is load-bearing.
   */
  private async assertReportingWindowIsClear(
    reporterId: string,
    input: CreateReportInput,
    severity: ReportSeverity,
  ): Promise<void> {
    const now = Date.now();
    // Read off the severity the caller already derived, so the emergency band
    // has exactly ONE definition (`EMERGENCY_REASONS` in `report-severity.ts`)
    // and this file never holds a copy of it that can drift.
    const isEmergencyReport = severity === ReportSeverity.Emergency;

    // Served by `IDX_reports_reporter_created_at` on (reporter_id, created_at
    // DESC) as an index range scan. See
    // `1795710000000-AddReportsReporterCreatedAtIndex`.
    const dailyWindowStartedAt = new Date(now - REPORT_DAILY_WINDOW_MS);
    const filedInDailyWindow = await this.reports.count({
      where: {
        reporterId,
        createdAt: MoreThanOrEqual(dailyWindowStartedAt),
      },
    });
    if (filedInDailyWindow >= REPORT_DAILY_LIMIT) {
      // The bounded allowance above the cap. `isEmergencyReport` is read off
      // the severity `create` already derived, so the emergency band still has
      // exactly one definition, and a third code added to `EMERGENCY_REASONS`
      // gets this allowance without a line changing here. The comparison is
      // against the same `filedInDailyWindow` count the cap used, so the
      // allowance is counted per reporter over the same rolling 24 hours and
      // costs no second query on the filing path.
      const hasEmergencyAllowanceLeft =
        isEmergencyReport &&
        filedInDailyWindow < REPORT_DAILY_EMERGENCY_CEILING;

      if (!hasEmergencyAllowanceLeft) {
        if (isEmergencyReport) {
          this.recordEmergencyAllowanceExhausted({
            reporterId,
            limit: REPORT_DAILY_LIMIT,
            allowance: REPORT_DAILY_EMERGENCY_ALLOWANCE,
            windowMs: REPORT_DAILY_WINDOW_MS,
            filedInWindow: filedInDailyWindow,
            input,
          });
        } else {
          this.recordRefusal({
            reporterId,
            cap: 'daily',
            limit: REPORT_DAILY_LIMIT,
            windowMs: REPORT_DAILY_WINDOW_MS,
            filedInWindow: filedInDailyWindow,
            input,
          });
        }
        // OBJECT body, never a bare string, so the client can tell this refusal
        // apart from the OTHER 429 this same route can answer with: the
        // `@nestjs/throttler` burst refusal, whose body is a string and whose
        // `message` is a framework exception string a member must never be shown.
        // Nest ships a string-thrown body with no `code`, so the presence of
        // `code` IS the discriminator. Matching on message text instead would
        // break silently the day the throttler reworded its default, and the
        // failure mode is raw framework prose on a member's screen. See
        // `report-flood-limits.ts` and `common/all-exceptions.filter.ts`.
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'Too Many Requests',
            code: REPORT_FLOOD_CAP_CODE,
            // Additive detail, safe to ignore: `code` alone is the contract.
            // `daily` covers both refusals here, since both are the daily
            // ceiling binding; the member-facing difference is in `message`.
            cap: 'daily',
            message: isEmergencyReport
              ? REPORT_DAILY_EMERGENCY_ALLOWANCE_MESSAGE
              : REPORT_DAILY_CAP_MESSAGE,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      // Accepted on the allowance. Written down rather than passed through
      // silently, then allowed to fall into the per-subject check below, which
      // has its own emergency handling: a filing can legitimately clear both.
      this.recordEmergencyBypass({
        reporterId,
        cap: 'daily',
        limit: REPORT_DAILY_LIMIT,
        allowance: REPORT_DAILY_EMERGENCY_ALLOWANCE,
        windowMs: REPORT_DAILY_WINDOW_MS,
        filedInWindow: filedInDailyWindow,
        input,
      });
    }

    // Same index, one range wider. The daily cap above is what keeps this
    // second count cheap without a subject-bearing index of its own: it bounds
    // the reporter's rows inside the 7-day window at roughly 7 x
    // `REPORT_DAILY_LIMIT`, so the planner filters the subject columns over a
    // couple of hundred tuples at the very worst.
    const subjectWindowStartedAt = new Date(now - REPORT_PER_SUBJECT_WINDOW_MS);
    const filedAgainstSubject = await this.reports.count({
      where: {
        reporterId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        createdAt: MoreThanOrEqual(subjectWindowStartedAt),
      },
    });
    if (filedAgainstSubject >= REPORT_PER_SUBJECT_LIMIT) {
      if (isEmergencyReport) {
        this.recordEmergencyBypass({
          reporterId,
          cap: 'subject',
          // No ceiling on this one: the per-subject cap yields to an Emergency
          // filing outright, and what bounds it is the daily ceiling above.
          allowance: null,
          limit: REPORT_PER_SUBJECT_LIMIT,
          windowMs: REPORT_PER_SUBJECT_WINDOW_MS,
          filedInWindow: filedAgainstSubject,
          input,
        });
        return;
      }
      this.recordRefusal({
        reporterId,
        cap: 'subject',
        limit: REPORT_PER_SUBJECT_LIMIT,
        windowMs: REPORT_PER_SUBJECT_WINDOW_MS,
        filedInWindow: filedAgainstSubject,
        input,
      });
      // Same object body and the same single `code` as the daily cap above:
      // the client's question is only ever "does this 429 carry copy worth
      // showing?", and the member-facing difference is already in `message`.
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          code: REPORT_FLOOD_CAP_CODE,
          cap: 'subject',
          message: REPORT_PER_SUBJECT_CAP_MESSAGE,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * The rolling flood caps for a SIGNED-OUT filing.
   *
   * Same three-part shape as `assertReportingWindowIsClear` — a daily cap with
   * a bounded Emergency allowance above it, then a per-subject cap the
   * Emergency band walks past — under the separate, tighter numbers in
   * `report-flood-limits.ts`, and keyed on `anonymousReporterKey` instead of
   * on an account. That file carries the full argument for the sizes and, more
   * importantly, for how much weaker this key is than a member id. The short
   * version: it is a peppered digest of a network address, so a determined
   * flooder buys new keys and several unrelated strangers can share one.
   *
   * ## A NULL key is not refused
   *
   * `deriveAnonymousReporterKey` returns null when there is no readable client
   * address, and this method then does nothing at all. That is deliberate, and
   * it is the one place these caps are weakest by choice: a caller who can
   * strip their address past `trust proxy` is uncapped by this layer, bounded
   * only by the burst `@Throttle`. Refusing instead would mean turning away a
   * safety report because of a proxy configuration, which is the worse
   * failure by a wide margin, and the shape it would take in practice is a
   * whole deployment where nobody signed out can report anything.
   *
   * ## Same refusal contract as the member caps
   *
   * The same 429 and the same `REPORT_FLOOD_CAP` code, with the same additive
   * `cap` field. A client cannot tell the two apart and does not need to: its
   * only question is whether this 429 carries platform-authored copy worth
   * showing, and the answer is yes either way. Only the wording differs, and
   * the wording is already in `message`.
   */
  private async assertAnonymousReportingWindowIsClear(
    anonymousReporterKey: string | null,
    input: CreateReportInput,
    severity: ReportSeverity,
  ): Promise<void> {
    if (!anonymousReporterKey) {
      return;
    }
    const now = Date.now();
    const isEmergencyReport = severity === ReportSeverity.Emergency;

    // Served by the partial index `IDX_reports_anonymous_reporter_key` on
    // (anonymous_reporter_key, created_at) as a range scan — the anonymous
    // counterpart of `IDX_reports_reporter_created_at`.
    const dailyWindowStartedAt = new Date(
      now - REPORT_ANONYMOUS_DAILY_WINDOW_MS,
    );
    const filedInDailyWindow = await this.reports.count({
      where: {
        anonymousReporterKey,
        createdAt: MoreThanOrEqual(dailyWindowStartedAt),
      },
    });
    if (filedInDailyWindow >= REPORT_ANONYMOUS_DAILY_LIMIT) {
      const hasEmergencyAllowanceLeft =
        isEmergencyReport &&
        filedInDailyWindow < REPORT_ANONYMOUS_DAILY_EMERGENCY_CEILING;

      if (!hasEmergencyAllowanceLeft) {
        if (isEmergencyReport) {
          this.recordEmergencyAllowanceExhausted({
            reporterId: null,
            anonymousReporterKey,
            limit: REPORT_ANONYMOUS_DAILY_LIMIT,
            allowance: REPORT_ANONYMOUS_DAILY_EMERGENCY_ALLOWANCE,
            windowMs: REPORT_ANONYMOUS_DAILY_WINDOW_MS,
            filedInWindow: filedInDailyWindow,
            input,
          });
        } else {
          this.recordRefusal({
            reporterId: null,
            anonymousReporterKey,
            cap: 'daily',
            limit: REPORT_ANONYMOUS_DAILY_LIMIT,
            windowMs: REPORT_ANONYMOUS_DAILY_WINDOW_MS,
            filedInWindow: filedInDailyWindow,
            input,
          });
        }
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'Too Many Requests',
            code: REPORT_FLOOD_CAP_CODE,
            cap: 'daily',
            message: isEmergencyReport
              ? REPORT_ANONYMOUS_DAILY_EMERGENCY_ALLOWANCE_MESSAGE
              : REPORT_ANONYMOUS_DAILY_CAP_MESSAGE,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      this.recordEmergencyBypass({
        reporterId: null,
        anonymousReporterKey,
        cap: 'daily',
        limit: REPORT_ANONYMOUS_DAILY_LIMIT,
        allowance: REPORT_ANONYMOUS_DAILY_EMERGENCY_ALLOWANCE,
        windowMs: REPORT_ANONYMOUS_DAILY_WINDOW_MS,
        filedInWindow: filedInDailyWindow,
        input,
      });
    }

    // Same index, one range wider, and cheap for the same reason the member
    // per-subject count is: the daily cap above bounds this key's rows inside
    // the 7-day window at roughly 7 x `REPORT_ANONYMOUS_DAILY_LIMIT`.
    const subjectWindowStartedAt = new Date(
      now - REPORT_ANONYMOUS_PER_SUBJECT_WINDOW_MS,
    );
    const filedAgainstSubject = await this.reports.count({
      where: {
        anonymousReporterKey,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        createdAt: MoreThanOrEqual(subjectWindowStartedAt),
      },
    });
    if (filedAgainstSubject >= REPORT_ANONYMOUS_PER_SUBJECT_LIMIT) {
      if (isEmergencyReport) {
        this.recordEmergencyBypass({
          reporterId: null,
          anonymousReporterKey,
          cap: 'subject',
          allowance: null,
          limit: REPORT_ANONYMOUS_PER_SUBJECT_LIMIT,
          windowMs: REPORT_ANONYMOUS_PER_SUBJECT_WINDOW_MS,
          filedInWindow: filedAgainstSubject,
          input,
        });
        return;
      }
      this.recordRefusal({
        reporterId: null,
        anonymousReporterKey,
        cap: 'subject',
        limit: REPORT_ANONYMOUS_PER_SUBJECT_LIMIT,
        windowMs: REPORT_ANONYMOUS_PER_SUBJECT_WINDOW_MS,
        filedInWindow: filedAgainstSubject,
        input,
      });
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          code: REPORT_FLOOD_CAP_CODE,
          cap: 'subject',
          message: REPORT_ANONYMOUS_PER_SUBJECT_CAP_MESSAGE,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Who the moderation log line names, as `key=value` pairs.
   *
   * A signed-in refusal names the member, exactly as it always did. A
   * signed-out one has nobody to name, so it carries a SHORT PREFIX of the
   * anonymous key instead: enough for a moderator reading a window of log
   * lines to see that twelve refusals came from one place rather than twelve,
   * which is the whole question a flood raises. The full digest stays out of
   * the log — the log stream is read by more people and kept in more places
   * than the table is, and a truncated prefix correlates without handing
   * anyone the value to compare against a `reports` row.
   *
   * `anonymous` as a literal, never an empty value, so a line about a
   * signed-out filing is unmistakably that rather than a line where the
   * reporter id failed to interpolate.
   */
  private describeReporterForLog(reporter: {
    reporterId: string | null;
    anonymousReporterKey?: string | null;
  }): string {
    if (reporter.reporterId !== null) {
      return `reporterId=${reporter.reporterId}`;
    }
    const keyPrefix = reporter.anonymousReporterKey
      ? reporter.anonymousReporterKey.slice(0, 12)
      : 'unkeyed';
    return `reporterId=anonymous anonymousKeyPrefix=${keyPrefix}`;
  }

  /**
   * A refused filing is a moderation signal, so it is never silent.
   *
   * A member who reaches either cap is either being harassed at scale, and is
   * frantically reporting a brigade, or is themselves using the report form as
   * the weapon. Both want a human looking, and neither is visible anywhere else
   * because a refused report writes no row.
   *
   * Recorded TWO ways, because they serve different readers.
   *
   * A Prometheus counter (`moderation_report_flood_refusals_total`, labelled
   * only by `cap`) is what a moderation surface can actually see. This matters
   * more than it looks: a refusal writes no report row, and every existing view
   * of moderation load counts rows, so once these caps start biting a concerted
   * flood would otherwise become LESS visible than it was before they existed.
   * The filings past the ceiling stop reaching the queue and its depth stops
   * rising. The counter is what keeps the pressure on a dashboard. No
   * per-reporter label, ever: unbounded cardinality, and a scrape surface is
   * the wrong place for a member's identity.
   *
   * A single greppable log line carries the detail a human needs once the
   * counter has pointed them at a window: which member, which subject, which
   * reason. It goes through the repo's standard `@nestjs/common` `Logger`,
   * which `main.ts` points at `nestjs-pino`, so it lands in the same structured
   * stream as every other server log, with `report-flood-cap` as the stable
   * grep handle. No email, since QueerPulse sends none.
   *
   * `reasonCode` and the subject are included because they are what makes the
   * line actionable. The report DETAIL text is deliberately left out: it is the
   * reporter's own words about another member, and a log stream is the wrong
   * home for that.
   */
  private recordRefusal(refusal: {
    /** NULL on the signed-out path; `anonymousReporterKey` names it instead. */
    reporterId: string | null;
    anonymousReporterKey?: string | null;
    cap: ReportFloodCap;
    limit: number;
    windowMs: number;
    filedInWindow: number;
    input: CreateReportInput;
  }): void {
    this.metrics.incrementReportFloodRefusal(refusal.cap);

    const windowHours = Math.round(refusal.windowMs / (60 * 60 * 1000));
    // `subjectId` is the ONLY caller-controlled value on this line. Its DTO
    // rule is `@IsString() @MinLength(1) @MaxLength(200)` with no charset
    // restriction, so newlines and `key=value` pairs pass validation, and a
    // reporter needs only four requests to reach here with a crafted one:
    // three against the same subject, then a fourth to trip the cap. Sanitised
    // rather than trusted, so a forged `reporterId=` or a second fake line can
    // never appear in the moderation log. Today `nestjs-pino` JSON-escapes the
    // value anyway, which makes this latent rather than live. Keep it: that
    // safety comes from the TRANSPORT, and this line should stay correct if the
    // transport is ever swapped. Every other value here is server-owned
    // (`reporterId` is a uuid off the JWT; `subjectType` and `reasonCode` are
    // `@IsIn` enum vocabularies), so they need no such treatment.
    const subjectId = sanitizeForLogLine(refusal.input.subjectId);
    this.logger.warn(
      `report-flood-cap refused a filing. ` +
        `cap=${refusal.cap} limit=${refusal.limit} windowHours=${windowHours} ` +
        `filedInWindow=${refusal.filedInWindow} ${this.describeReporterForLog(refusal)} ` +
        `subjectType=${refusal.input.subjectType} subjectId=${subjectId} ` +
        `reasonCode=${refusal.input.reasonCode}`,
    );
  }

  /**
   * An Emergency filing that walked past a cap: the per-subject one outright,
   * or the daily one on its bounded allowance.
   *
   * Not a refusal, so it increments no refusal counter and shows the member
   * nothing: the report was accepted and is on the queue. It is written down
   * because it is where a cap deliberately stops binding, and the two members
   * who reach it need opposite responses. Somebody being outed repeatedly is in
   * an escalating situation a moderator should be reading as a pattern rather
   * than as one more ticket. Somebody reaching for `outing` because it is the
   * code that gets through is abusing the band, and that is a moderation matter
   * in its own right.
   *
   * Same `Logger` and the same `key=value` shape as `recordRefusal`, with its
   * own stable grep handle (`report-flood-cap-emergency-bypass`) so the two are
   * never confused in a search. `cap=` separates the two bypasses from each
   * other, in the same vocabulary the 429 body and the refusal counter use, and
   * `allowance=` says how much room the band bought: a number on the daily
   * path, `unbounded` on the per-subject one, where the daily ceiling is what
   * bounds it instead. `subjectId` is sanitised for the same reason it is there:
   * it is the only caller-controlled value on the line. The report `detail`
   * stays out, as it does everywhere else in this file.
   *
   * No Prometheus counter: `MetricsService` exposes one report-flood counter
   * and it is a REFUSAL counter, labelled by cap. Folding an accepted filing
   * into it would corrupt the meaning of every existing point on that series.
   * A counter of its own is worth adding and belongs in `src/metrics`.
   */
  private recordEmergencyBypass(bypass: {
    /** NULL on the signed-out path; `anonymousReporterKey` names it instead. */
    reporterId: string | null;
    anonymousReporterKey?: string | null;
    cap: ReportFloodCap;
    /** Room the emergency band bought above the cap; null where it is uncapped. */
    allowance: number | null;
    limit: number;
    windowMs: number;
    filedInWindow: number;
    input: CreateReportInput;
  }): void {
    const windowHours = Math.round(bypass.windowMs / (60 * 60 * 1000));
    const subjectId = sanitizeForLogLine(bypass.input.subjectId);
    this.logger.warn(
      `report-flood-cap-emergency-bypass let an emergency filing through. ` +
        `cap=${bypass.cap} limit=${bypass.limit} ` +
        `allowance=${bypass.allowance ?? 'unbounded'} windowHours=${windowHours} ` +
        `filedInWindow=${bypass.filedInWindow} ${this.describeReporterForLog(bypass)} ` +
        `subjectType=${bypass.input.subjectType} subjectId=${subjectId} ` +
        `reasonCode=${bypass.input.reasonCode}`,
    );
  }

  /**
   * An Emergency filing refused because the daily allowance is spent too.
   *
   * The narrowest and loudest thing this service records. Reaching it means one
   * account has filed `REPORT_DAILY_EMERGENCY_CEILING` reports inside 24 hours
   * and the last of them said `outing` or `doxxing`, so the platform has just
   * turned away the one band it promises to answer within the hour. Exactly two
   * people arrive here and a moderator has to tell them apart quickly: somebody
   * whose very bad day has run past every ceiling the product has, who needs a
   * human now, and somebody who spent thirty-five filings in a day and reached
   * for the emergency band to buy the last five, which is abuse of the report
   * form at a scale nothing else in this file catches.
   *
   * Its own grep handle (`report-flood-cap-emergency-allowance-exhausted`), so
   * neither a search for ordinary refusals (`report-flood-cap refused`) nor one
   * for accepted bypasses turns it up, while the shared `report-flood-cap`
   * prefix still finds all three. `allowance=` is on the line because the
   * number is the whole story of how this refusal was reached.
   *
   * It DOES increment the refusal counter under `cap="daily"`, unlike the
   * bypass above: this filing was refused, by the daily ceiling, and leaving it
   * off the one series a moderation dashboard reads would make the worst
   * refusals the only invisible ones. A third `cap` label value would fragment
   * a series whose job is to show which cap is under pressure, so the log line
   * carries the distinction and the counter stays comparable.
   */
  private recordEmergencyAllowanceExhausted(exhausted: {
    /** NULL on the signed-out path; `anonymousReporterKey` names it instead. */
    reporterId: string | null;
    anonymousReporterKey?: string | null;
    limit: number;
    allowance: number;
    windowMs: number;
    filedInWindow: number;
    input: CreateReportInput;
  }): void {
    this.metrics.incrementReportFloodRefusal('daily');

    const windowHours = Math.round(exhausted.windowMs / (60 * 60 * 1000));
    const subjectId = sanitizeForLogLine(exhausted.input.subjectId);
    this.logger.warn(
      `report-flood-cap-emergency-allowance-exhausted refused an emergency filing. ` +
        `cap=daily limit=${exhausted.limit} allowance=${exhausted.allowance} ` +
        `windowHours=${windowHours} filedInWindow=${exhausted.filedInWindow} ` +
        `${this.describeReporterForLog(exhausted)} ` +
        `subjectType=${exhausted.input.subjectType} subjectId=${subjectId} ` +
        `reasonCode=${exhausted.input.reasonCode}`,
    );
  }

  /**
   * PRD-510: adds a repeat filing's new account and evidence to the reporter's
   * OPEN report on the same subject for the same reason, so the moderator
   * reading that report sees them.
   *
   *  - The new `detail` is appended under a dated line naming it as added by
   *    the reporter, unless it equals the first account or one added account
   *    as a whole (a retry, `isRepeatedAccount`). A short follow-up that only
   *    appears inside a longer account is new and is kept. The original
   *    account is never rewritten.
   *  - New `url` / `screenshot` evidence is appended to `evidence`, skipping
   *    an entry already on the report. Server snapshots are not re-taken: the
   *    open report already holds the one captured when it was filed.
   *  - Anonymity only ever goes UP. A follow-up asking for anonymity makes
   *    the open report anonymous from here on; a follow-up filed by name never
   *    reveals a reporter who asked to stay anonymous the first time.
   *
   * The append is one UPDATE guarded on `status = 'open'`, with the text and
   * the jsonb concatenated in SQL, so two follow-ups landing together both
   * keep their text. Answers `null` when the guard misses (a moderator closed
   * or escalated the report in between), and `create` then files a fresh
   * report, which is the same thing it does for a closed report today.
   *
   * Refused with {@link REPORT_FOLLOW_UP_LIMIT_CODE} when the report would
   * grow past {@link MAX_REPORT_DETAIL_WITH_FOLLOW_UPS} characters or
   * {@link MAX_REPORT_CLIENT_EVIDENCE_WITH_FOLLOW_UPS} attached entries.
   */
  private async addFollowUpToOpenReport(
    openReport: Report,
    input: CreateReportInput,
  ): Promise<FiledReportDTO | null> {
    const existingDetail = openReport.detail ?? '';
    const newDetail = input.detail?.trim() ?? '';
    const hasNewDetail =
      newDetail.length > 0 && !isRepeatedAccount(existingDetail, newDetail);

    const existingEvidence = openReport.evidence ?? [];
    const existingEvidenceKeys = new Set(
      existingEvidence.filter(isClientEvidenceEntry).map(clientEvidenceKey),
    );
    const newEvidence: ReportEvidenceInput[] = [];
    for (const entry of input.evidence ?? []) {
      const key = clientEvidenceKey(entry);
      if (existingEvidenceKeys.has(key)) continue;
      existingEvidenceKeys.add(key);
      newEvidence.push(entry);
    }

    const isAnonymityRaised = input.anonymous === true && !openReport.anonymous;

    if (!hasNewDetail && !newEvidence.length && !isAnonymityRaised) {
      return toFiledReportDTO(openReport, 'already_open');
    }

    const followUpText = hasNewDetail
      ? `${followUpHeading(new Date())}\n${newDetail}`
      : '';
    const followUpBlock = `\n\n${followUpText}`;
    const addedDetailLength = hasNewDetail ? followUpBlock.length : 0;
    const clientEvidenceCount = existingEvidence.filter(
      isClientEvidenceEntry,
    ).length;
    if (
      existingDetail.length + addedDetailLength >
        MAX_REPORT_DETAIL_WITH_FOLLOW_UPS ||
      clientEvidenceCount + newEvidence.length >
        MAX_REPORT_CLIENT_EVIDENCE_WITH_FOLLOW_UPS
    ) {
      throw new ConflictException({
        code: REPORT_FOLLOW_UP_LIMIT_CODE,
        message:
          'Your open report about this already holds as much as one report can, and a moderator has all of it. If something new and urgent has happened, use the Contact page.',
      });
    }

    // Two identical taps can both pass the in-memory checks above, so the
    // same checks run again inside the UPDATE, against the row as it stands:
    // the detail is appended only when no account on the open report equals
    // it (`REPEATED_ACCOUNT_SQL`), and only the evidence entries it does not already hold
    // are added. The WHERE also requires that at least one of those (or the
    // anonymity raise) still changes something, so an UPDATE that would
    // change nothing touches no row, and the answer below reads
    // `already_open`.
    const updateQuery = this.reports
      .createQueryBuilder()
      .update(Report)
      .set({
        detail: () =>
          hasNewDetail
            ? `CASE
                 WHEN ${REPEATED_ACCOUNT_SQL} THEN detail
                 WHEN detail IS NULL OR detail = '' THEN :followUpText
                 ELSE detail || :followUpBlock
               END`
            : 'detail',
        evidence: () =>
          newEvidence.length
            ? `COALESCE(evidence, '[]'::jsonb) || COALESCE((
                 SELECT jsonb_agg(added_entry)
                   FROM jsonb_array_elements(CAST(:followUpEvidence AS jsonb)) AS added_entry
                  WHERE NOT COALESCE(evidence, '[]'::jsonb) @> jsonb_build_array(added_entry)
               ), '[]'::jsonb)`
            : 'evidence',
        anonymous: () => (isAnonymityRaised ? 'TRUE' : 'anonymous'),
      })
      .where('id = :id', { id: openReport.id })
      .andWhere('status = :openStatus', { openStatus: ReportStatus.Open });
    const stillChangesSomething: string[] = [];
    if (hasNewDetail) {
      stillChangesSomething.push(`NOT (${REPEATED_ACCOUNT_SQL})`);
    }
    if (newEvidence.length) {
      stillChangesSomething.push(
        `EXISTS (
           SELECT 1
             FROM jsonb_array_elements(CAST(:followUpEvidence AS jsonb)) AS pending_entry
            WHERE NOT COALESCE(evidence, '[]'::jsonb) @> jsonb_build_array(pending_entry)
         )`,
      );
    }
    if (isAnonymityRaised) {
      stillChangesSomething.push('anonymous = FALSE');
    }
    updateQuery.andWhere(`(${stillChangesSomething.join(' OR ')})`);
    const result = await updateQuery
      .setParameters({
        newDetail,
        followUpHeadingPattern: FOLLOW_UP_HEADING_PATTERN,
        followUpText,
        followUpBlock,
        followUpEvidence: JSON.stringify(newEvidence),
      })
      .execute();

    const updatedReport = await this.reports.findOne({
      where: { id: openReport.id },
    });
    if (!result.affected) {
      // Still open: a concurrent identical tap already added this text.
      // Closed or escalated: `create` files a fresh report.
      return updatedReport?.status === ReportStatus.Open
        ? toFiledReportDTO(updatedReport, 'already_open')
        : null;
    }
    // The row did change, but perhaps only its anonymity (a concurrent tap
    // having added the same text or entries first). Compared against the
    // report as this filing found it: unchanged account and evidence is
    // `already_open`.
    const hasAddedDetails =
      updatedReport !== null &&
      (updatedReport.detail !== openReport.detail ||
        JSON.stringify(updatedReport.evidence ?? []) !==
          JSON.stringify(openReport.evidence ?? []));
    return toFiledReportDTO(
      updatedReport ?? openReport,
      hasAddedDetails ? 'details_added' : 'already_open',
    );
  }

  private findOpenReport(
    reporterId: string,
    input: CreateReportInput,
  ): Promise<Report | null> {
    return this.reports.findOne({
      where: {
        reporterId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        // Dedupe collapses only SAME-reason open reports by the same reporter
        // on the same subject. Two DISTINCT reasonCodes on one subject (e.g. a
        // `listing_dispute` then a high-severity abuse report on the same
        // listing) are genuinely different reports and must both reach the
        // queue — keyed here (and in the partial unique index) on reasonCode so
        // a distinct/higher-severity filing isn't silently dropped.
        reasonCode: input.reasonCode,
        status: ReportStatus.Open,
      },
    });
  }

  /**
   * PRD-368: refuse a `message` report unless the reporter was a participant
   * of the message's conversation when the message was sent. A former
   * participant qualifies when they left AFTER it was sent (they received it).
   * A signed-out filing is never a participant, and a message id that
   * resolves to nothing gets the same coded 403, so the route never reveals
   * which ids exist. Two seats get that same refusal for a message at or
   * before their history floor (`isBehindSeatHistoryFloor`): a mailbox staff
   * seat, and a group seat taken after the group began (PRD-400), whose
   * member reads the group from the moment they joined and so can report
   * only what was sent after that.
   */
  private async assertReporterWasInConversation(
    reporterId: string | null,
    message: Message | null,
  ): Promise<void> {
    if (reporterId !== null && message) {
      const participant = await this.conversationParticipants.findOne({
        where: { conversationId: message.conversationId, userId: reporterId },
        select: {
          id: true,
          leftAt: true,
          historyFloorAt: true,
          identityId: true,
          // SEC-25: a re-seated group member's away stretch, which
          // `isBehindSeatHistoryFloor` refuses like a join floor.
          absenceStartedAt: true,
          absenceEndedAt: true,
        },
      });
      const wasPresentWhenSent =
        participant !== null &&
        (participant.leftAt === null ||
          participant.leftAt.getTime() > message.createdAt.getTime());
      if (
        wasPresentWhenSent &&
        !(await this.isBehindSeatHistoryFloor(participant, message))
      ) {
        return;
      }
    }
    throw new ForbiddenException({
      statusCode: 403,
      message: 'You can only report a message from a conversation you were in',
      code: REPORT_NOT_PARTICIPANT_CODE,
    });
  }

  /**
   * Whether `message` sits at or before the history floor of the reporter's
   * seat. Reporting such a message by id would hand moderators content the
   * reporter could never read. Two seats carry that floor:
   *  - Task 13h review (M1), a MAILBOX STAFF seat: a staff member never sees
   *    what their mailbox thread held before their floor. The rule is
   *    `isCoveredByMailboxStaffFloor`, the in-memory twin of the SQL every
   *    read path composes; it holds only for a staff seat in a direct,
   *    non-official thread, so a personal seat and a customer's own seat
   *    are never refused by it.
   *  - PRD-400, a GROUP seat taken after the group began: its `historyFloorAt`
   *    is the join floor, and an unavailable reply quote still names a
   *    pre-join parent's id. The rule is `groupJoinHistoryFloorCoversPredicate`
   *    run in SQL through the `Message` repository. `message.createdAt`
   *    loads truncated to the millisecond, so an in-memory `<=` would refuse
   *    a message stamped within the millisecond after the floor, which the
   *    joiner's history shows; SQL compares the full microseconds, exactly
   *    as every read path does.
   *
   *  - SEC-25, a GROUP seat that left and came back: a message posted while
   *    it was away (`absenceStartedAt` to `absenceEndedAt`) does not exist
   *    for that member, so it is refused too. The same SQL predicate covers
   *    it, through `insideAbsenceGapPredicate`.
   *
   * The lookups run only for a seat that has a floor or an absence gap at
   * all, so an ordinary filing costs no extra query.
   * A personal "clear chat" moves `clearedAt` alone, so it leaves every
   * report its seat could file as it was.
   */
  private async isBehindSeatHistoryFloor(
    participant: Pick<
      ConversationParticipant,
      | 'id'
      | 'historyFloorAt'
      | 'identityId'
      | 'absenceStartedAt'
      | 'absenceEndedAt'
    >,
    message: Message,
  ): Promise<boolean> {
    if (!participant.historyFloorAt && !hasAbsenceGap(participant)) {
      return false;
    }
    const conversation = await this.conversations.findOne({
      where: { id: message.conversationId },
      select: { id: true, kind: true, isOfficial: true },
    });
    if (conversation?.kind === ConversationKind.Group) {
      return this.messages
        .createQueryBuilder('message')
        .withDeleted()
        .innerJoin(ConversationParticipant, 'seat', 'seat.id = :seatId', {
          seatId: participant.id,
        })
        .where('message.id = :messageId', { messageId: message.id })
        .andWhere(
          groupJoinHistoryFloorCoversPredicate('message.created_at', 'seat'),
        )
        .getExists();
    }
    const seatIdentity = await this.identities.getById(participant.identityId);
    return isCoveredByMailboxStaffFloor(message.createdAt, {
      historyFloorAt: participant.historyFloorAt,
      identityKind: seatIdentity?.kind,
      isGroupConversation: false,
      isOfficialConversation: conversation?.isOfficial ?? false,
    });
  }

  /**
   * PRD-361: refuse a `message` report the platform can no longer evidence.
   *
   * Mirrors the DTO's `canReport` (`MessagingCoreService.toMessageResponses`)
   * condition for condition, which is the whole point: a tombstone is
   * reportable only while its evidence hold is still running AND no moderator
   * has hidden or removed it. The client already hides the affordance on that
   * rule, and until now nothing enforced it, so a caller holding a message id
   * could still file. What they filed was an empty case:
   * `MessageEvidenceHoldSweepService` has blanked the body, dropped the
   * attachment and purged the bytes by then, leaving a moderator a report with
   * body `''` and a staff attachment route that can only 404. A moderator
   * takedown is refused on the same ground the DTO refuses it, since that
   * content has already been judged and withdrawn.
   *
   * A live message, and a tombstone still inside its hold, pass untouched. The
   * takedown lookup runs only for a tombstone, so an ordinary filing costs no
   * extra query, and `(subject_type, subject_id)` is unique on
   * `content_moderation`, so it is a single index hit.
   */
  private async assertMessageEvidenceStillExists(
    message: Message | null,
  ): Promise<void> {
    if (!message?.deletedAt) {
      return;
    }
    const takedown = await this.contentModeration.findOne({
      where: { subjectType: MESSAGE_SUBJECT_TYPE, subjectId: message.id },
      select: { id: true, hiddenAt: true, removedAt: true },
    });
    const hasStaffTakedown = Boolean(takedown?.hiddenAt ?? takedown?.removedAt);
    if (
      isEvidenceHoldActive(message.attachmentPurgeAfter) &&
      !hasStaffTakedown
    ) {
      return;
    }
    throw new BadRequestException({
      statusCode: 400,
      message:
        'This message can no longer be reported. There is nothing left of it for the moderation team to review.',
      code: REPORT_EVIDENCE_EXPIRED_CODE,
    });
  }

  /**
   * The `identity` subject's filing gate and its snapshot, in one pass.
   *
   * Every refusal but one is the same `404` body: a signed-out caller, a
   * non-uuid, an identity that does not exist, a `profile` identity, and a
   * member who holds no qualifying customer seat in a direct thread with it.
   * The exception is the identity's own staff, refused `403`: they already
   * know the business exists, and there is nothing for them to report as its
   * customer.
   *
   * Staff are checked before the thread on purpose. A member who was a
   * customer before joining the team still holds that old customer seat, and
   * the rule is about who they are now.
   *
   * A qualifying seat is worked out per candidate thread
   * `CUSTOMER_THREAD_WITH_IDENTITY_SQL` returns: each row names the identity
   * that sat on the reporter's own side of that thread, and
   * `IdentitiesService.isAllowedToActAs` is asked whether the reporter may
   * act as it today, the same gate every messaging write path already
   * answers to. That admits a reporter's own profile, a persona they own or
   * staff, or a company they own or staff, reusing today's entitlement rules
   * as they stand, without assuming any owner column
   * lines up with a seat's `user_id` the way `identity.userId` does for a
   * `profile` identity alone. The qualifying identity is recorded on the
   * snapshot (`reporterIdentityId`/`reporterIdentityKind`), so a persona or
   * company customer thread carries who filed it from the day one first
   * exists.
   */
  private async captureReportedIdentity(
    reporterId: string | null,
    identityId: string,
  ): Promise<MailboxIdentitySnapshotEvidence> {
    if (reporterId === null || !UUID_RE.test(identityId)) {
      throw new NotFoundException(IDENTITY_NOT_FOUND_MESSAGE);
    }
    const identity = await this.identities.getById(identityId);
    // The QueerPulse Team is the platform itself, not a business a member
    // could report as a whole; its staff's individual messages stay
    // reportable message by message.
    if (
      !identity ||
      identity.kind === IdentityKind.Profile ||
      !isOwnedIdentityKind(identity.kind)
    ) {
      throw new NotFoundException(IDENTITY_NOT_FOUND_MESSAGE);
    }
    const ownerEntityId = identity[ownerColumnForKind(identity.kind)];
    if (!ownerEntityId) {
      throw new NotFoundException(IDENTITY_NOT_FOUND_MESSAGE);
    }

    const staffUserIds = await this.identities.staffUserIds(identity.id);
    if (staffUserIds.includes(reporterId)) {
      throw new ForbiddenException(
        'You are on the team of this business, so it has no customer thread of yours to report.',
      );
    }

    const customerThreadCandidates: Array<{
      conversationId: string;
      customerIdentityId: string;
      customerIdentityKind: string;
    }> = await this.conversationParticipants.query(
      CUSTOMER_THREAD_WITH_IDENTITY_SQL,
      [reporterId, identity.id],
    );
    let qualifyingCustomerThread:
      (typeof customerThreadCandidates)[number] | null = null;
    for (const candidate of customerThreadCandidates) {
      if (
        await this.identities.isAllowedToActAs(
          reporterId,
          candidate.customerIdentityId,
        )
      ) {
        qualifyingCustomerThread = candidate;
        break;
      }
    }
    if (!qualifyingCustomerThread) {
      throw new NotFoundException(IDENTITY_NOT_FOUND_MESSAGE);
    }

    const descriptionById = await this.identities.describeIdentities([
      identity.id,
    ]);
    return {
      kind: 'mailbox_identity',
      identityId: identity.id,
      // The template literal turns the narrowed enum into the plain string
      // union the snapshot type spells out.
      identityKind: `${identity.kind}`,
      ownerEntityId,
      displayName: descriptionById.get(identity.id)?.displayName ?? null,
      conversationId: qualifyingCustomerThread.conversationId,
      staffUserIds: staffUserIds.slice(0, MAX_IDENTITY_SNAPSHOT_STAFF_IDS),
      capturedAt: new Date().toISOString(),
      reporterIdentityId: qualifyingCustomerThread.customerIdentityId,
      reporterIdentityKind: qualifyingCustomerThread.customerIdentityKind as
        'profile' | 'subprofile' | 'company',
    };
  }

  // Server-owned reason taxonomy — always `other` plus whatever's relevant
  // to the subject type (see `reason-catalogue.ts`).
  reasonsFor(subjectType: ReportSubjectType): ReasonOption[] {
    return reasonsFor(subjectType);
  }

  // The reporter's own filed reports, newest first — backs `GET /reports/mine`
  // so a member can check on something they reported. Capped at 50: this is a
  // self-service status list, not a full moderation history export.
  async listMine(reporterId: string): Promise<Report[]> {
    return this.reports.find({
      where: { reporterId },
      order: { createdAt: 'DESC' },
      take: 50,
    });
  }

  /**
   * Merges the reporter's own evidence with a server-authoritative snapshot
   * of the reported message's content, when the subject is a message
   * (messaging P0.7 safety slice — "preserve the reported message context as
   * evidence"). Necessary because `Message.body` has no version history:
   * `MessagingService.editMessage` overwrites it in place, so a message that
   * gets edited (within its 15-minute author-only window) or later
   * soft-deleted after being reported would otherwise leave moderators
   * looking at content that no longer matches what was actually reported.
   * Captured here — not trusted from the client — so it can't be spoofed or
   * omitted by a caller that forgot to attach it. Stored in the same
   * `evidence` jsonb array as client-supplied entries (`{type:'url'|
   * 'screenshot',…}`); this entry uses its own `type: 'message-snapshot'`
   * discriminant, which existing evidence consumers should treat as opaque
   * unless they specifically render it.
   *
   * More snapshots have joined it on the same argument, each with its own
   * discriminant: `housing-snapshot` for a reported home,
   * `group-listing-snapshot` for a room shared inside a housing group, and
   * `photo-snapshot` for ONE gathering photo. Every shape is declared in `report-evidence.ts`,
   * which also carries the reasoning for the one decision that is not obvious:
   * the photo snapshot holds the image BY REFERENCE and no copy of the
   * photograph is retained anywhere.
   */
  private buildEvidence(
    clientEvidence: CreateReportInput['evidence'],
    reportedMessage: Message | null,
    reportedHousing: HousingListing | null,
    reportedGroupListingSnapshot: GroupListingSnapshotEvidence | null,
    reportedEventPhoto: EventPhoto | null,
    reportedGroupSnapshot: GroupSnapshotEvidence | null,
    reportedIdentitySnapshot: MailboxIdentitySnapshotEvidence | null,
    reportedQuizshowAnswerSnapshot: QuizshowAnswerSnapshotEvidence | null,
    reportedQuizshowGameSnapshot: QuizshowGameSnapshotEvidence | null,
    reportedCommunityGiftSnapshot: CommunityGiftSnapshotEvidence | null,
  ): unknown[] | null {
    const evidence: unknown[] = clientEvidence ? [...clientEvidence] : [];
    if (reportedMessage) {
      evidence.push({
        type: 'message-snapshot',
        messageId: reportedMessage.id,
        body: reportedMessage.body,
        senderId: reportedMessage.senderId,
        createdAt: reportedMessage.createdAt.toISOString(),
        editedAt: reportedMessage.editedAt?.toISOString() ?? null,
        deletedAtTimeOfReport: reportedMessage.deletedAt != null,
        // PRD-360: where the message sits, so staff can open the conversation
        // around it and see what it answered.
        conversationId: reportedMessage.conversationId,
        replyToId: reportedMessage.replyToId,
        kind: reportedMessage.kind,
        // PRD-361: the attachment by reference (a key, never a URL). For a
        // tombstone this is the retained attachment under its evidence hold.
        attachment: messageSnapshotAttachmentFrom(reportedMessage.attachment),
        capturedAt: new Date().toISOString(),
      });
    }
    // Housing-listing snapshot (P0.9): the key fields a moderator needs to judge
    // a reported home — captured at filing time so a later edit/takedown can't
    // rewrite what was reported. `listerId` (owner) not the lister's name: this
    // is an internal moderation record, kept minimal. Uses its own
    // `type: 'housing-snapshot'` discriminant, opaque to other evidence readers.
    if (reportedHousing) {
      evidence.push({
        type: 'housing-snapshot',
        ref: reportedHousing.ref,
        slug: reportedHousing.slug,
        title: reportedHousing.title,
        blurb: reportedHousing.blurb,
        rentEuros: reportedHousing.rentEuros,
        city: reportedHousing.city,
        area: reportedHousing.area,
        listerId: reportedHousing.ownerId,
        listedAt: reportedHousing.createdAt.toISOString(),
        snapshotAt: new Date().toISOString(),
      });
    }
    // Housing-group room snapshot: built by `captureReportedGroupListing` and
    // appended here like the group snapshot below. The poster is held by id,
    // matching `housing-snapshot`.
    if (reportedGroupListingSnapshot) {
      evidence.push(reportedGroupListingSnapshot);
    }
    // Gathering-photo snapshot: the facts a moderator needs to judge ONE
    // photograph, captured at filing time so a later takedown cannot erase what
    // was reported. The pixels stay by reference (`storageKey`) and no copy is
    // made — the argument for that, and what would have to be built to overrule
    // it, is written out on `PhotoSnapshotEvidence` in `report-evidence.ts`.
    // Ids rather than names, matching `housing-snapshot`: this is an internal
    // moderation record and the drawer resolves display names itself.
    if (reportedEventPhoto) {
      evidence.push({
        type: PHOTO_SNAPSHOT_TYPE,
        photoId: reportedEventPhoto.id,
        eventId: reportedEventPhoto.eventId,
        storageKey: reportedEventPhoto.storageKey,
        caption: reportedEventPhoto.caption,
        uploaderId: reportedEventPhoto.uploaderId,
        uploadedAt: reportedEventPhoto.createdAt.toISOString(),
        snapshotAt: new Date().toISOString(),
      });
    }
    // Group-conversation snapshot (PRD-356): already fully built by `create`
    // (it needs the participants query run before the flood caps, alongside
    // the membership check), so this just appends it. Uses its own `kind`
    // discriminant rather than `type`; see `GroupSnapshotEvidence`'s doc.
    if (reportedGroupSnapshot) {
      evidence.push(reportedGroupSnapshot);
    }
    // Business-mailbox identity snapshot: built by `captureReportedIdentity`
    // alongside its filing gate, appended here like the group snapshot.
    if (reportedIdentitySnapshot) {
      evidence.push(reportedIdentitySnapshot);
    }
    // Pulse Live answer snapshot: captured at filing so it survives the
    // 30-day deletion and a host deleting the results.
    if (reportedQuizshowAnswerSnapshot) {
      evidence.push(reportedQuizshowAnswerSnapshot);
    }
    // Pulse Live game snapshot: the shown questions, kept past a game delete.
    if (reportedQuizshowGameSnapshot) {
      evidence.push(reportedQuizshowGameSnapshot);
    }
    // Community gift snapshot: the note as the recipient read it, kept past a
    // takedown or a removal by the sender.
    if (reportedCommunityGiftSnapshot) {
      evidence.push(reportedCommunityGiftSnapshot);
    }
    return evidence.length ? evidence : null;
  }
}
