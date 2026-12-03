import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

// Mirrors the frontend's `ReportSubjectType`
// (`queerpulse/src/features/safety/reportReasons.ts`) exactly — the set of
// surfaces any member can report. This is the *live* contract the
// member-facing `POST /reports` + `GET /reports/reasons` and the
// moderator-facing `GET /mod/reports` endpoints are built against (NOT the
// stale `src/shared/contracts/contracts.ts`, which used a disjoint vocabulary
// — see `.superpowers/sdd/connect-FINAL-review.md` C3).
//
// Every value needs an entry in `REPORT_SUBJECTS`
// (`../subjects/report-subjects.ts`): its reasons, how it resolves, whether a
// takedown can hide it and who is left out of the staff fan-out. The map is a
// complete `Record`, so a value added here fails the build until its entry
// exists. The per-value comments below still say why each subject exists.
export enum ReportSubjectType {
  Member = 'member',
  Post = 'post',
  Reply = 'reply',
  Venue = 'venue',
  Message = 'message',
  Community = 'community',
  Housing = 'housing',
  Flatmate = 'flatmate',
  Landlord = 'landlord',
  Listing = 'listing',
  Event = 'event',
  Business = 'business',
  Company = 'company',
  Job = 'job',
  Subprofile = 'subprofile',
  // A review of a directory listing (`listing_reviews`), addressed by the
  // review's uuid. Added so a moderator can take a review down: a
  // `hide_content`/`remove_content` on a `review` subject writes a
  // `content_moderation` row that `DirectoryService`'s review reads filter on.
  // Backed by `AddReviewReportSubject` (adds the value to
  // `reports_subject_type_enum`).
  Review = 'review',
  // A public reader comment on a magazine article (`magazine_reader_comment`
  // — CNT-10), addressed by the comment's uuid. Backed by
  // `AddMagazineReaderComments1793100000000` (adds the value to
  // `reports_subject_type_enum`).
  MagazineComment = 'magazine_comment',
  // ONE photograph in a gathering's album (`event_photos`), addressed by the
  // photo's uuid.
  //
  // `Event` already existed, and it is the wrong grain for this: acting on it
  // takes down the whole gathering over one image. Until this value existed a
  // photo of an identifiable person at a queer event could be removed only by
  // the member who uploaded it or by an organizer, which on the reports that
  // matter most is the very people being complained about. That is why this is
  // the one place the taxonomy is worth widening.
  //
  // Backed by `AddPhotoAndRecommendationReportSubjects1797700000000`.
  EventPhoto = 'event_photo',
  // ONE tenant's recommendation of a landlord (`landlord_recommendations`),
  // addressed by the recommendation's uuid.
  //
  // Same grain problem as above, and sharper: `Landlord` reports the whole
  // directory entry, so acting on a complaint about one recommendation takes
  // down every other tenant's warning about that landlord with it. These
  // recommendations are how tenants warn each other, so removing them wholesale
  // is the failure mode to avoid.
  //
  // Backed by `AddPhotoAndRecommendationReportSubjects1797700000000`.
  LandlordRecommendation = 'landlord_recommendation',
  // ONE volunteering opportunity (`volunteer_opportunities`), addressed by the
  // opportunity's SLUG — the same handle `GET /volunteering/:slug` and the
  // public opportunity page use, so what a reporter's browser already holds is
  // what the report carries.
  //
  // The grain problem here is that there was no grain at all: nothing in this
  // taxonomy reached the volunteering directory, so the only way to raise a
  // scam posting, an unsafe placement or a host org that is not affirming was
  // the Contact form, which is a different queue with no subject attached.
  // `Job` is the nearest-looking neighbour and it is the wrong one: a `job`
  // subject is a slug in the PAID-work directory (`src/companies`), a
  // different table entirely, so a moderator acting on one would have been
  // acting on nothing. An opportunity asks a member to hand a stranger their
  // unpaid time and often to turn up somewhere in person, which is exactly the
  // kind of ask that has to be reportable.
  //
  // Backed by
  // `AddVolunteeringReportSubjectAndAnonymousFloodKey1813000000000` (adds the
  // value to `reports_subject_type_enum`).
  Volunteering = 'volunteering',
  // PRD-356. A whole GROUP conversation (`conversations.kind = 'group'`),
  // addressed by its uuid, reported from the group's own conversation menu
  // ("Report group") rather than any single message in it. The reporter must
  // be a current or former participant (`ReportsService.create` checks this
  // subject the same way it already checks `Community`'s roster requirement).
  //
  // `Message` already exists and is the wrong grain here: it reports ONE
  // bubble, and a group whose *culture* is the problem (outing, harassment
  // that spans many messages and members) has no single message to point at.
  //
  // Resolved by `ReportSubjectResolverService` to the group's current owner
  // (falling back to `createdBy` when the owner seat itself cannot be
  // resolved) and the group's own title as the excerpt.
  //
  // Backed by `AddGroupConsentInvitesAndDissolve1819000000000` (adds the
  // value to `reports_subject_type_enum`).
  Conversation = 'conversation',
  // A business-mailbox identity (`identities`, kind `listing`, `subprofile`
  // or `company`), addressed by the identity's uuid, reported by a customer
  // from their own direct thread with it ("Report business").
  //
  // `Member` is the wrong grain here: it would need the handle of the human
  // who replied, which the customer never holds and must never learn. The
  // `listing`, `company` and `subprofile` subjects are addressed by slug or
  // persona id and carry no thread, so none of them records which
  // conversation the complaint is about. Per-message reports still name the
  // human through `sender_id`; this subject is the whole-counterpart grain
  // beside them, the same reasoning PRD-356 used to add `conversation`.
  //
  // Customer-only: `ReportsService.create` accepts it only from a signed-in
  // member holding (or once holding) the customer seat of a direct thread
  // with the identity, and refuses the identity's own staff. Resolved by
  // `ReportSubjectResolverService` to the entity's owner (no one for an
  // ownerless listing) with the entity's display name as the excerpt.
  //
  // Backed by `AddIdentityReportSubject1821281000000` (adds the value to
  // `reports_subject_type_enum`).
  Identity = 'identity',
  // PRD-443. ONE room shared inside a housing group (`group_listings`),
  // addressed by the room's uuid. `Housing` names a member listing by slug in
  // `housing_listings`, a different table, so a group room had no report
  // control at all. Resolved by `ReportSubjectResolverService` to the room's
  // poster (`posted_by_user_id`) with its title as the excerpt; a takedown
  // writes a `content_moderation` row that
  // `HousingGroupsService.listVisibleListings` filters on.
  //
  // Backed by `AddGroupListingReportSubject1829500200000` (adds the value to
  // `reports_subject_type_enum`).
  GroupListing = 'group_listing',

  // Studio v1. ONE Studio release (`studio_releases`), addressed by the
  // release's uuid; filing needs a published release. Resolved by
  // `ReportSubjectResolverService` to the persona's creator, with
  // "<title> by <artist>" as the excerpt. Staff act through
  // `POST /admin/studio/releases/:id/takedown`, so this subject stays out of
  // `ModerationService.CONTENT_TAKEDOWN_SUBJECT_TYPES`: a generic
  // `hide_content` on it would write a row no Studio read consults.
  //
  // Backed by `AddStudioReportAndSavedKinds1830900100000` (adds the value to
  // `reports_subject_type_enum`).
  StudioRelease = 'studio_release',

  // Studio v3. ONE persona post (`subprofile_posts`), addressed by the
  // post's uuid. Resolved by `ReportSubjectResolverService` to the persona's
  // creator, with "<persona name>: <body>" as the excerpt. Staff act through
  // `POST /admin/persona-posts/:postId/remove`, so this subject stays out of
  // `ModerationService.CONTENT_TAKEDOWN_SUBJECT_TYPES`.
  //
  // Backed by `AddStudioArtistToolsEnumValues1832000000000` (adds the value
  // to `reports_subject_type_enum`).
  PersonaPost = 'persona_post',

  // Studio safety and moderation. ONE Studio track (`studio_tracks`),
  // addressed by the track's uuid; filing needs a track a listener can play
  // (published release, listenable persona, audio in place, a published
  // episode, no copyright claim holding it). Resolved by `ReportSubjectResolverService` to
  // the persona's creator, with "<track> on <release> by <artist>" as the
  // excerpt. Staff act through `POST /admin/studio/tracks/:id/mark-explicit`,
  // `.../content-warnings` and the release takedown, so this subject stays
  // out of `ModerationService.CONTENT_TAKEDOWN_SUBJECT_TYPES`. A `copyright`
  // report on it is refused (the claim form handles copyright).
  //
  // Backed by `AddStudioSafetyEnumValues1834000000000`.
  StudioTrack = 'studio_track',

  // Pulse Live. ONE revealed party answer (`quizshow_answers`), addressed by
  // the answer's uuid. Resolved by `ReportSubjectResolverService` to the
  // answer's author, with "<screen name>: <text>" as the excerpt. Hosts hide
  // an answer in the room and staff act on the account, so this subject stays
  // out of `ModerationService.CONTENT_TAKEDOWN_SUBJECT_TYPES`.
  //
  // Backed by `AddQuizshowReportSubject1836000000000`.
  QuizshowAnswer = 'quizshow_answer',

  // Pulse Live. ONE game session (`quizshow_sessions` row of a game with no
  // event), addressed by the session uuid. Resolved by
  // `ReportSubjectResolverService` to the game owner, with the game title as
  // the excerpt. Staff act on the account and through the admin Pulse Live
  // routes, so this subject stays out of
  // `ModerationService.CONTENT_TAKEDOWN_SUBJECT_TYPES`.
  //
  // Backed by `AddQuizshowGameReportSubject1837000000000`.
  QuizshowGame = 'quizshow_game',

  // Community badges. ONE staff gift (`community_gifts`), addressed by the
  // gift's uuid; only its recipient may file (anyone else, or a malformed id,
  // gets 404 `gift_not_found`). Resolved by `ReportSubjectResolverService` to
  // the sender, with the note (or the gift key) as the excerpt. Platform
  // moderation only: the subject is absent from every community routing list,
  // so it sends no `community_report_filed` and never counts toward community
  // auto-freeze. A takedown sets `removed_at`, which every gift read honours.
  //
  // Backed by `AddCommunityBadges1840700000000`.
  CommunityGift = 'community_gift',

  // Cinema films. ONE Cinema film (`cinema_titles`), addressed by its uuid.
  // Filing needs a visible title and a reporter holding a Cinema grant;
  // anything else gets 404 `cinema_title_not_found`, so filing never confirms
  // a hidden film. Resolved by `ReportSubjectResolverService` to no author
  // (films are staff-owned, so a sanction never lands on a staff member),
  // with the film title as the excerpt. Staff act through
  // `POST /admin/cinema/titles/:id/take-down` with `reportId`, so this subject
  // stays out of `ModerationService.CONTENT_TAKEDOWN_SUBJECT_TYPES`.
  //
  // Backed by `AddCinemaV1EnumValues1841100100000`.
  CinemaTitle = 'cinema_title',
}

// Mirrors the frontend's `ReportDTO`/`ModReportDTO` status union
// (`queerpulse/src/features/safety/api/reports.api.ts`,
// `queerpulse/src/features/admin/api/moderation.api.ts`): open|resolved|escalated.
export enum ReportStatus {
  Open = 'open',
  Resolved = 'resolved',
  Escalated = 'escalated',
}

// Mirrors `ModSeverity` (`moderation.api.ts`). Derived server-side from
// `reasonCode` at creation time — the reporter never chooses it (see
// `../report-severity.ts`).
export enum ReportSeverity {
  Emergency = 'emergency',
  High = 'high',
  Medium = 'medium',
  Low = 'low',
}

/**
 * A member-filed report against some subject (a member, a post, a reply, a
 * venue, a message, or a community). `subjectId` is stored as `varchar`
 * rather than `uuid` because subjects are addressed differently across
 * domains (uuid for members/messages, slug for members/communities, content
 * id for posts/replies, safe-space id for venues) — this table doesn't own or
 * validate the referenced row, it just records what was reported.
 *
 * Read by the `moderation` module (`ModerationModule` imports `ReportsModule`
 * to get `Repository<Report>` via the re-exported `TypeOrmModule`, mirroring
 * `UsersModule`'s `exports: [TypeOrmModule, UsersService]` precedent) — the
 * moderation queue, detail, actions, and audit trail all operate on this same
 * table.
 */
@Entity('reports')
// De-dupe guard for `ReportsService.create`: at most one OPEN report per
// (reporter, subject, reasonCode). Partial (`WHERE status = 'open'`) so a member
// can file afresh once a prior report is resolved/escalated. `reasonCode` is
// part of the key so two DISTINCT reasons on the same subject (e.g. a
// `listing_dispute` then a higher-severity abuse report on the same listing)
// are both allowed — only same-reason duplicates collapse. Backs the
// check-then-insert against a concurrent-duplicate race — matches
// `UQ_reports_open_reporter_subject` as rebuilt in
// `1785902300000-AddReasonCodeToReportsOpenDedupeIndex` (superseding the
// reasonCode-less shape created in `1785003000000-AddReportsOpenDedupeIndex`).
@Index(
  'UQ_reports_open_reporter_subject',
  ['reporterId', 'subjectType', 'subjectId', 'reasonCode'],
  {
    unique: true,
    where: `"status" = 'open'`,
  },
)
// The rolling anonymous flood caps (`ReportsService
// .assertAnonymousReportingWindowIsClear`) run TWO counts on the filing path,
// and this is what keeps both off a full table scan. Shaped exactly like
// `IDX_reports_reporter_created_at`, which does the same job for the per-member
// caps: the daily count is a clean range scan over (key, created_at), and the
// per-subject count reuses the same range and filters the subject columns over
// what the daily cap has already bounded to a couple of hundred tuples at the
// very worst. A subject-bearing index of its own would buy nothing over that.
//
// PARTIAL (`WHERE "anonymous_reporter_key" IS NOT NULL`) because the column is
// NULL on every signed-in report and those rows are the bulk of the table:
// including them would cost an index entry per insert and serve no read.
//
// NOT unique. Two anonymous filings under one key are exactly what the caps
// count, so they have to be allowed to exist in order to be counted, and
// collapsing them would silently discard one stranger's report into another's
// (see `ReportsService.create` on why the anonymous path does not dedupe).
//
// Backed by `AddVolunteeringReportSubjectAndAnonymousFloodKey1813000000000`.
@Index(
  'IDX_reports_anonymous_reporter_key',
  ['anonymousReporterKey', 'createdAt'],
  { where: `"anonymous_reporter_key" IS NOT NULL` },
)
export class Report {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index('IDX_reports_subject')
  @Column({
    type: 'enum',
    enum: ReportSubjectType,
    enumName: 'reports_subject_type_enum',
  })
  subjectType!: ReportSubjectType;

  @Column({ type: 'varchar' })
  subjectId!: string;

  // Server-owned reason taxonomy code (see `../reason-catalogue.ts`) — renamed
  // from the stale `reason` free-string column (C2).
  @Column({ type: 'varchar' })
  reasonCode!: string;

  @Column({ type: 'text', nullable: true })
  detail!: string | null;

  // Shields the reporter's identity from mods + the reported party.
  @Column({ type: 'boolean', default: false })
  anonymous!: boolean;

  // An off-platform address a SIGNED-OUT reporter chose to leave, so a human
  // on the safety team can decide to reach out by hand. Nothing sends to it:
  // QueerPulse delivers no email and never will, so this is a note in a
  // moderator's file rather than an address in a queue.
  //
  // Only ever populated when `reporterId` is NULL, and the rule is enforced on
  // the WRITE path (`ReportsService.create`), never left to the client. A
  // signed-in member is already reachable through the notification bell, and
  // `GET /reports/mine` shows them their own report's status without anyone
  // contacting them at all, so an address stored beside their account buys
  // nothing and costs a second copy of their personal data sitting on a
  // moderation row. A signed-in filing that carries `contactEmail` therefore
  // stores NULL here; the field is accepted and dropped rather than refused,
  // because the report itself is the thing that matters.
  @Column({ type: 'varchar', nullable: true })
  contactEmail!: string | null;

  /**
   * The durable flood-cap key for a SIGNED-OUT filing: an HMAC-SHA256 digest
   * of the reporter's client IP under a server-held pepper, never the address
   * itself. See `../anonymous-reporter-key.ts` for how it is derived and
   * `../report-flood-limits.ts` for what it bounds and how weak it is.
   *
   * NULL on every signed-in report, because those are capped per MEMBER off
   * `reporterId` and nothing here would add to that. NULL is also what a
   * signed-out filing stores when no client address could be read at all, and
   * the caps treat that as "uncapped by this layer" rather than refusing: a
   * report from somebody the server cannot key is still a report.
   *
   * Served by the PARTIAL index `IDX_reports_anonymous_reporter_key` declared
   * on the class below. Partial because the column is NULL on every signed-in
   * row, and those are the overwhelming majority: indexing them would be dead
   * weight on every insert for no read.
   */
  @Column({ type: 'varchar', length: 64, nullable: true })
  anonymousReporterKey!: string | null;

  // `ReportEvidence[]` as sent by the frontend (`{type:'url',value} |
  // {type:'screenshot',uploadId}`), stored verbatim. Typed `unknown[]` (not
  // `Record<string, unknown>[]`) so TypeORM's `create()` doesn't reject the
  // concrete `ReportEvidenceInput` shape for lacking an index signature.
  @Column({ type: 'jsonb', nullable: true })
  evidence!: unknown[] | null;

  // Derived server-side from `reasonCode` at creation (see
  // `../report-severity.ts`) — drives `slaDueAt` and the moderation queue's
  // priority sort/filter.
  @Index('IDX_reports_severity')
  @Column({
    type: 'enum',
    enum: ReportSeverity,
    enumName: 'reports_severity_enum',
  })
  severity!: ReportSeverity;

  // Computed at creation from `severity` (see `../report-severity.ts`).
  //
  // Millisecond precision (not Postgres's microsecond default), like
  // `createdAt` below: the moderation queue's `sort=priority` page is a keyset
  // over this raw column, and `cursorPaginate` carries a millisecond-resolution
  // JS `Date` cursor — a microsecond tail would re-serve the boundary row on
  // the next page. See `1793520300000-NarrowReportCursorPrecision.ts`.
  @Column({ type: 'timestamptz', precision: 3 })
  slaDueAt!: Date;

  @Index('IDX_reports_status')
  @Column({
    type: 'enum',
    enum: ReportStatus,
    enumName: 'reports_status_enum',
    default: ReportStatus.Open,
  })
  status!: ReportStatus;

  // Nullable since `AddDeletionErasureSupport1782800700000`: when the reporter
  // erases their account this is NULLed (FK is `ON DELETE SET NULL`) so the
  // report itself SURVIVES. Reports a member filed against other people are
  // moderation history about those people — erasing your own account must not
  // wipe the evidence trail against everyone you reported. Always non-null at
  // write time (`ReportsService.create`); only erasure produces a NULL.
  @Index('IDX_reports_reporter_id')
  @Column({ type: 'uuid', nullable: true })
  reporterId!: string | null;

  // The moderator who has claimed this report (COM-5). Nullable — NULL means
  // unassigned. `ON DELETE SET NULL` (see `AddReportAssignee`): the report
  // reverts to unassigned rather than blocking the erasure sweep when the
  // assigning moderator erases their account.
  @Index('IDX_reports_assigned_moderator_id')
  @Column({ type: 'uuid', nullable: true })
  assignedModeratorId!: string | null;

  // Set together with `assignedModeratorId`, cleared together on unassign —
  // mirrors `forum_thread.pinnedAt`'s pin-watermark pattern.
  @Column({ type: 'timestamptz', nullable: true })
  assignedAt!: Date | null;

  // --- resolution (COM-7): denormalized onto the row at the moment
  // `actOnReport`/`bulkActOnReports` resolves the report, so the resolved-tab
  // queue never needs a join to show the outcome. NULL `resolvedAt` = never
  // resolved (open/escalated). See `AddReportResolution` for the erasure-safe
  // shape of `resolutionActorId`. ---

  @Column({ type: 'timestamptz', nullable: true })
  resolvedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  resolutionActorId!: string | null;

  // The `ModActionCode` that resolved the report (e.g. "restrict"/"suspend").
  @Column({ type: 'varchar', nullable: true })
  resolutionAction!: string | null;

  // e.g. "7d" — only set for a duration-bearing resolution (restrict/suspend).
  @Column({ type: 'varchar', nullable: true })
  resolutionDuration!: string | null;

  // The exact member-facing text the resolving moderator wrote.
  @Column({ type: 'text', nullable: true })
  resolutionNote!: string | null;

  // Which parties the outcome was actually communicated to —
  // `ResolutionNotifiedParty[]` ("member" | "reporter" | "affected").
  @Column({ type: 'varchar', array: true, nullable: true })
  resolutionNotified!: string[] | null;

  // Millisecond precision — see `slaDueAt` above and
  // `1793520300000-NarrowReportCursorPrecision.ts`. Backs both the default
  // newest-first cursor page and `sort=age`.
  @CreateDateColumn({ type: 'timestamptz', precision: 3 })
  createdAt!: Date;
}
