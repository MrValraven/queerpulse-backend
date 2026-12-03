import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export enum NotificationType {
  ConnectionRequest = 'connection_request',
  ConnectionAccepted = 'connection_accepted',
  VouchReceived = 'vouch_received',
  PromotedToMember = 'promoted_to_member',
  NewMessage = 'new_message',
  EventInvite = 'event_invite',
  EventReminder = 'event_reminder',
  WaitlistPromoted = 'waitlist_promoted',
  EventCancelled = 'event_cancelled',
  IntroductionMade = 'introduction_made',
  PersonaEndorsed = 'persona_endorsed',
  PersonaFollowed = 'persona_followed',
  Mention = 'mention',
  ForumReply = 'forum_reply',
  // Platform-wide coverage sweep (P3/§K) — see migration
  // `AddMissingNotificationTypes1785004000000`. Each is emitted best-effort at
  // its owning service point and (where a member drove the action) carries that
  // actor's id under the per-type key in `ACTOR_PAYLOAD_KEY`.
  EventRsvp = 'event_rsvp',
  CommunityReply = 'community_reply',
  ForumThreadReply = 'forum_thread_reply',
  JoinRequestReceived = 'join_request_received',
  JoinRequestApproved = 'join_request_approved',
  JoinRequestDeclined = 'join_request_declined',
  JobApplication = 'job_application',
  ListingApproved = 'listing_approved',
  ReportResolved = 'report_resolved',
  AppealResolved = 'appeal_resolved',
  InviteAccepted = 'invite_accepted',
  ListingReview = 'listing_review',
  RoadmapStatus = 'roadmap_status',
  // Co-owned subprofiles (see migration
  // `AddSubprofileInviteNotificationTypes1785800500000`).
  SubprofileInvite = 'subprofile_invite',
  SubprofileCoOwnerJoined = 'subprofile_co_owner_joined',
  // Sent to a persona's co-owners when its CREATOR deletes it, so they learn
  // the shared persona is gone (the creator who deleted it is excluded). No
  // preference toggle (like `ModerationOutcome`) — the persona no longer
  // exists, so this is need-to-know; block/mute still applies via the deleting
  // creator as the `actorId`. See migration
  // `AddSubprofileDeletedNotificationType1787700000000`.
  SubprofileDeleted = 'subprofile_deleted',
  // Sent to a co-owner when the persona's CREATOR removes them from it
  // (`SubprofilesService.removeMember`), so they learn they no longer co-own
  // the shared persona (a creator kick previously notified no one). Like
  // `SubprofileDeleted` it carries the persona name in its payload and no
  // preference toggle — need-to-know — while block/mute still applies via the
  // removing creator as the `actorId`. See migration
  // `AddSubprofileMemberRemovedNotificationType1787700100000`.
  SubprofileMemberRemoved = 'subprofile_member_removed',
  // Volunteering applicant review (SDD 2026-08-18 "volunteer applications").
  // `VolunteerApplicationReceived` goes to the poster when someone applies
  // (carries `actorId`, the applicant); `VolunteerApplicationDecided` goes to
  // the applicant when the poster accepts/declines (no actor — the platform
  // reporting your own status, like `JoinRequestApproved`/`Declined`). See
  // migration `AddVolunteerApplicationNotificationTypes1790700000000`.
  VolunteerApplicationReceived = 'volunteer_application_received',
  VolunteerApplicationDecided = 'volunteer_application_decided',
  // SEC-112. Sent to a member a poster named on a volunteering opportunity's
  // team: the invite they accept or decline before "Who's already in" names
  // them. Carries the poster as `actorId`, so block and mute apply. See
  // migration `AddVolunteerTeamInviteNotificationType1841520100000`.
  VolunteerTeamInvite = 'volunteer_team_invite',
  // ENG-740. Sent to the poster when a team invitee accepts, declines or
  // leaves, the way lineup answers reach the organizer. Carries the invitee as
  // `actorId`, so block and mute apply. In-app only, like every volunteering
  // type. See migration `AddVolunteerTeamAnswerNotificationTypes1841740100000`.
  VolunteerTeamAccepted = 'volunteer_team_accepted',
  VolunteerTeamDeclined = 'volunteer_team_declined',
  VolunteerTeamLeft = 'volunteer_team_left',
  // Sent to the member a moderation action lands on (warn/suspend/ban) so they
  // learn the outcome and why — the exact gap the audit named. Delivered with
  // no actor and no preference toggle: a moderation outcome is the platform's
  // word, always written. See migration
  // `AddModerationOutcomeNotificationType1785900000000`.
  ModerationOutcome = 'moderation_outcome',
  // Sent to an event's RSVP'd + invited members when the organizer makes a
  // MATERIAL edit (start time or location) — so nobody shows up at the wrong
  // time or place. Carries no actor and no preference toggle, like
  // `EventCancelled`: a schedule/venue change is need-to-know. See migration
  // `AddEventUpdatedNotificationType1786001600000`.
  EventUpdated = 'event_updated',
  // Sent to a member the FIRST time a persona's `replaceSection` save newly
  // credits their @handle as a collaborator (Personas discovery Phase 5,
  // Moment 6). `replaceSection` deletes-and-recreates a section on every
  // save with no stable item ids, so the emit site diffs the persona's WHOLE
  // collaborator set (across every section) before vs. after the save and
  // only fires for handles that are genuinely new — resaving with the same
  // collaborators never re-fires. No preference toggle (like
  // `ModerationOutcome`/`EventUpdated`), but block/mute IS honoured via the
  // crediting persona's owner as the `actorId` on `notifications.create`.
  // See migration `AddSubprofileCreditNotificationType1786700100000`.
  SubprofileCredit = 'subprofile_credit',
  // Sent to the OTHER party (editor → writer, or writer → editor) when
  // someone posts to a magazine piece's editor↔writer message thread
  // (Magazine Desk Phase 7, Task F1). Carries an actor (`authorId`) so
  // block/mute filtering applies like any member-driven type. See migration
  // `AddMagazinePieceMessageNotificationType1787300100000`.
  MagazinePieceMessage = 'magazine_piece_message',
  /**
   * PRD-121. Sent to a WRITER when an editor commissions a piece to them, or
   * moves an existing piece onto them. Before this the desk told the writer
   * nothing: commissioning, assigning and every stage change were silent, and
   * a writer learned they had been given a piece only by opening
   * `/magazine/writer` on a hunch.
   *
   * Carries the acting editor as the actor (`actorId`), like
   * `MagazinePieceMessage`, so block/mute filtering applies. Never sent to
   * yourself: an editor who commissions a piece to themselves (the desk's
   * "I write this one", `writerId === editorId`) gets no row.
   *
   * See migration `AddMagazinePieceWriterNotificationTypes1806200000000`.
   */
  MagazinePieceCommissioned = 'magazine_piece_commissioned',
  /**
   * PRD-121. Sent to a piece's writer when an editor moves it to a new stage,
   * so "your piece is in edit" reaches the person waiting on it. Same actor
   * and same self-action rule as `MagazinePieceCommissioned`.
   */
  MagazinePieceStageChanged = 'magazine_piece_stage_changed',
  /**
   * PRD-121. Sent to a piece's writer the moment their article or deck
   * actually goes live to readers, carrying the reader path so the bell can
   * deep-link straight to the published piece. A SCHEDULE (a publish instant
   * in the future) sends nothing: the notification fires on the transition to
   * live, never on the transition to "pending".
   */
  MagazinePiecePublished = 'magazine_piece_published',
  /**
   * ENG-462. Sent to the WRITER who submitted a pitch from the writer
   * workspace when an editor passes on it, so they learn the desk's answer
   * without opening `/magazine/writer` on a hunch.
   *
   * System-driven, no actor: a verdict on the member's own submission is the
   * platform's word, the same posture as `StorySubmissionDecided`.
   *
   * Payload carries `{ source: 'magazine', pitchId, title }`; the pass note
   * itself stays on the pitch's tracker card, off the bell payload.
   *
   * See migration `AddMagazinePitchPassedNotificationType1826000100000`.
   */
  MagazinePitchPassed = 'magazine_pitch_passed',
  // Sent to a safe space's listing OWNER when a member vouches for their space
  // (`SafeSpaceVouchesService.createVouch`) — before this, a safe-space vouch
  // notified no one. Carries the voucher (`voucherId`) as the actor so
  // block/mute filtering applies like any member-driven type; the id is OMITTED
  // from the payload for an ANONYMOUS vouch so the bell/push never names them,
  // while the block/mute gate still fires via the `actorId` argument. Push is
  // gated on the `Vouches` category. See migration
  // `AddSafeSpaceVouchNotificationType1787500000000`.
  SafeSpaceVouch = 'safe_space_vouch',
  // Sent to a member when a NEW housing listing goes live that matches one of
  // their saved searches with alerts on (Wave B3 P2.5,
  // `HousingSavedSearchAlertsListener`). System-driven — no actor and no
  // preference toggle (the saved search's `alertsEnabled` flag IS the member's
  // consent); the payload carries the listing slug/title/area for the bell,
  // push, and deep link. See migration
  // `AddHousingListingMatchNotificationType1788300200000`.
  HousingListingMatch = 'housing_listing_match',
  // Sent to the submitter of a governance concern when an admin moves it to a
  // terminal outcome (resolved/dismissed) on the /admin/concerns dashboard, so
  // the "you'll get an update when it's resolved" promise is kept. System-driven
  // — no actor and no preference toggle: it's the platform's word on a concern
  // they raised. A logged-out submitter is emailed instead (no account to
  // notify). Payload carries `{ source: 'concern', status, category? }` for the
  // bell copy. See migration `AddConcernUpdateNotificationType1788600000000`.
  ConcernUpdate = 'concern_update',
  // Sent to the submitter of any non-concern intake form (`intake_submissions`)
  // when an admin moves it to a terminal status. System-driven, no actor, no
  // preference toggle, mirroring `ConcernUpdate`.
  //
  // Exists because `ConcernUpdate` was carrying every intake kind: a Culture
  // playlist submission, a micro-grant application and a sober-host listing all
  // reached the member's bell reading "The concern you raised has been
  // reviewed", which is both wrong and, for a member who never raised a
  // concern, alarming. `IntakesService.notifySubmitter` now branches on
  // `submission.kind`, so only `governance_concern` keeps `ConcernUpdate`.
  //
  // Payload carries `{ source: 'intake', kind, status }`: `kind` names the form
  // back to the member ("your playlist submission"), `status` is the terminal
  // outcome (`resolved`/`dismissed`) the copy branches on. The submitted
  // payload itself never rides along: see the kind's `clientPayloadKeys`
  // (`src/notifications/kinds/`). No deep link:
  // there is no member-facing page for an intake submission. See migration
  // `AddIntakeAndDsarNotificationTypes1794660000000`.
  IntakeReviewed = 'intake_reviewed',
  // Sent to a member when an admin overrides their verification level
  // (`VerificationService.override`, /admin/verifications) — raising,
  // holding, or lowering it — so a change to their standing is never silent.
  // System-driven — no actor and no preference toggle: like `ConcernUpdate`,
  // an admin review outcome is the platform's word, always delivered.
  // Skipped entirely when the override is a no-op (level unchanged). Payload
  // carries `{ fromLevel, toLevel }` for the bell copy. See migration
  // `AddVerificationUpdateNotificationType1789100100000`.
  VerificationUpdate = 'verification_update',
  // Sent to a member when the (forthcoming) XP/badge awarding engine credits
  // them with enough XP to cross a level threshold. System-driven, no actor,
  // no preference toggle: like `VerificationUpdate`, it is the platform
  // reporting on the member's own standing. Payload carries `{ level, name }`
  // for the bell copy. See migration
  // `AddRecognitionNotificationTypes1789600000000`.
  XpLevelUp = 'xp_level_up',
  // Sent to a member when the (forthcoming) XP/badge awarding engine grants
  // them a badge. System-driven, no actor, no preference toggle. Payload
  // carries `{ badgeKey, badgeName }` for a code badge, and
  // `{ badgeKey, badgeName, badgeNamePt, eventName }` for a quiz badge win
  // (`quiz:` key). In-app only: the push listener skips the type. See
  // migration `AddRecognitionNotificationTypes1789600000000`.
  BadgeEarned = 'badge_earned',
  // Community governance audit sweep (owner/mod cascade-fix effort). Enum
  // values only here — no emit site wired yet; that belongs to a follow-up
  // task that also wires `CommunityGovernanceLogService.log()` calls into
  // `CommunitiesService`. See migration
  // `AddCommunityGovernanceNotificationTypes1790200000000`.
  //
  // Sent to a member when a community owner/mod changes their roster role.
  CommunityRoleChanged = 'community_role_changed',
  // Sent to a member when a community owner/mod removes them from the roster.
  CommunityMemberRemoved = 'community_member_removed',
  // Sent to the outgoing and incoming owner when a community's ownership is
  // transferred (including the automatic owner→mod promotion on owner
  // account erasure).
  CommunityOwnershipTransferred = 'community_ownership_transferred',
  /**
   * PRD-514. A community's owner (or, on a space, the parent's owner) has
   * offered this member ownership of it. Nothing moves until the member
   * accepts. Emitted by `CommunitiesService.offerOwnership`. Actor: the
   * offering owner (`actorId`). Payload: `{ actorId, source: 'community',
   * communitySlug, communityName }`. Always delivered, like the other
   * community governance types. Migration:
   * CreateCommunityOwnershipOffers1840820000000.
   */
  CommunityOwnershipOffered = 'community_ownership_offered',
  /**
   * PRD-514. The member offered a community declined it, so ownership stays
   * where it was. Sent to the owner who made the offer. Emitted by
   * `CommunitiesService.respondToOwnershipOffer`. Actor: the member who
   * declined (`actorId`). Payload: `{ actorId, source: 'community',
   * communitySlug, communityName }`. Always delivered. An accept is told
   * through `CommunityOwnershipTransferred` (`youAreNowOwner: false`).
   * Migration: CreateCommunityOwnershipOffers1840820000000.
   */
  CommunityOwnershipOfferDeclined = 'community_ownership_offer_declined',
  // Sent to a community's roster when its owner archives it.
  CommunityArchived = 'community_archived',
  // Sent to a community's roster when it is frozen (auto or manual).
  CommunityFrozen = 'community_frozen',
  // Sent to a community's roster when a freeze is lifted.
  CommunityUnfrozen = 'community_unfrozen',
  // Sent to each member slug resolved from `CreateCommunityInput.invites` when
  // a community is created — closes the gap where an invite accepted by the
  // founding flow was silently discarded. NOT a roster add (see
  // `CommunitiesService.seedExtraRoster`'s "no consent-less roster adds"
  // note) — this is purely "you were invited", so the recipient still has to
  // `POST /communities/:slug/join` themselves.
  CommunityInviteReceived = 'community_invite_received',
  // Sent to the invitee when a host/co-host invites them to co-host a
  // gathering (the real invite→accept flow, SDD 2026-08-18 "cohost invite
  // flow"). Carries an actor (the inviter), so block/mute filtering applies
  // like any member-driven type. See migration
  // `AddEventCohostInviteNotificationType1790500000000`.
  EventCohostInvite = 'event_cohost_invite',
  // Lineup invites (2026-10-06). `EventLineupInvite` reaches the invited
  // member, actor = the organizer who invited them. The two replies reach
  // that organizer (or the host when the inviter's account is gone), actor =
  // the performer. See migration `AddLineupNotificationTypes1830100100000`.
  EventLineupInvite = 'event_lineup_invite',
  EventLineupAccepted = 'event_lineup_accepted',
  EventLineupDeclined = 'event_lineup_declined',
  // Guest communities (2026-10-08). `EventCommunityInvite` reaches every
  // owner, co-owner and mod of the invited community, actor = the organiser
  // who invited it. `EventCommunityInviteResponse` reaches the gathering's
  // organisers when the guest's team accepts or declines, actor = whoever
  // answered. See migration `AddEventCommunityNotificationTypes1831300100000`.
  EventCommunityInvite = 'event_community_invite',
  EventCommunityInviteResponse = 'event_community_invite_response',
  // Member-sent event invites. `EventInviteRequest` reaches the organisers of
  // an invite-only event, `EventInviteRequestDeclined` the inviter, and
  // `EventInviteAccepted` the inviter when their invitee says yes. See
  // migration `AddMemberEventInvites1837041000000`.
  EventInviteRequest = 'event_invite_request',
  EventInviteRequestDeclined = 'event_invite_request_declined',
  EventInviteAccepted = 'event_invite_accepted',
  // Sent to a magazine writer applicant when an admin approves or declines
  // their application (SDD 2026-08-18 "magazine writer applications").
  // System-driven — no actor — payload carries `{ reviewNote }`. See
  // migration `AddWriterApplicationNotificationTypes1790700000000`.
  WriterApplicationApproved = 'writer_application_approved',
  WriterApplicationDeclined = 'writer_application_declined',
  // Sent to the claimant once a moderator reviews their claim on an existing
  // business listing (`ListingClaimsService.review`). System-driven — no
  // actor, mirroring `ListingApproved`'s precedent (the platform is telling
  // the claimant about their own claim). See migration
  // `AddListingClaimNotificationTypes1790800200000`.
  ListingClaimApproved = 'listing_claim_approved',
  ListingClaimDeclined = 'listing_claim_declined',
  // Sent to a listing's owner when a moderator ACCEPTS a non-owner member's
  // suggested correction (`ListingEditSuggestionsService.resolve`) — before
  // this, accepting a suggestion silently updated only the suggestion row
  // itself and told the owner nothing. System-driven — no actor and no
  // preference toggle, like `ListingApproved`: it's the platform reporting a
  // change to the owner's own listing, not "moderator X did this". Payload
  // carries `{ source: 'listing', listingSlug, field }` for the bell copy.
  // See migration `AddListingEditSuggestionAcceptedNotificationType1791900000000`.
  ListingEditSuggestionAccepted = 'listing_edit_suggestion_accepted',

  // Co-manager seats on a business directory listing
  // (`ListingCoManagersService`). A listing has exactly one `owner_id`, so a
  // venue run by two people shares its page through an invited, accepted
  // co-manager seat instead.
  //
  // `ListingCoManagerInvite` goes to the INVITED member: it is the only way
  // they learn an owner has asked them, and nothing happens to their access
  // until they answer it, so it is member-driven and carries the owner as
  // `actorId`. `ListingCoManagerInviteAccepted`/`...Declined` go back to the
  // OWNER with the member as `actorId`, closing the loop on an invitation the
  // owner sent by hand.
  //
  // None of the three has a preference toggle, matching every other listing
  // type here: they are consequences of an act one of the two parties
  // performed, not a feed. Payloads carry `listingSlug`/`listingName` (and
  // `inviteId` on the invite), never a note or any other prose. See migration
  // `AddListingCoManagerEnumValues1794530000000`.
  ListingCoManagerInvite = 'listing_co_manager_invite',
  ListingCoManagerInviteAccepted = 'listing_co_manager_invite_accepted',
  ListingCoManagerInviteDeclined = 'listing_co_manager_invite_declined',

  /**
   * An admin has offered a member ownership of a listing that has none.
   * Emitted by `ListingOwnerOffersService.offer`. Actor is the offering
   * admin. Payload: `listingSlug`, `listingName`. Preference category:
   * listings. Migration: AddListingOwnerOfferNotificationType1821300300000.
   */
  ListingOwnerOffer = 'listing_owner_offer',
  // Sent to a business listing's OWNER when a member's gathering attaches
  // itself to their venue (LOC-16). The attachment starts `pending`, and this
  // is the ask: until the owner confirms it, the gathering is withheld from
  // the anonymous, CDN-cached version of their public page.
  //
  // NO ACTOR, deliberately, and no `actorId` argument at the emit site. The
  // block/mute filter on `NotificationsService.create` would otherwise let a
  // host the owner has blocked attach a gathering to that owner's business
  // page and suppress the only warning they would ever get. The bell names
  // the venue and the gathering; who organised it is on the gathering's own
  // page, where the owner reads it under their own authentication.
  //
  // Never raised for a draft, nor for a gathering scoped tighter than
  // `members`: neither can reach the venue's public page, so there is nothing
  // to consent to and naming it would disclose a private gathering to
  // somebody outside its audience. Publishing or widening it raises the ask
  // then, exactly once (`events.venue_owner_notified_at`).
  //
  // Payload: `{ source: 'listing', listingSlug, listingName, eventSlug,
  // eventTitle }`. The `notifications_type_enum` label is added by
  // `AddEventVenueConfirmation1794790000000`, alongside the columns the state
  // itself lives in.
  VenueEventAttachment = 'venue_event_attachment',
  // Sent to a member who follows a topic (`topic_follows`) when a new post
  // lands on it — a forum thread created with a tag matching that topic
  // (`TopicPostLinkService`, content module). Carries the posting member as
  // `payload.actorId` (block/mute applies), plus `topicSlug`/`topicLabel`/
  // `source: 'forum'`/`threadSlug`/`threadTitle` for the bell copy + deep
  // link. No `NotificationPreferenceCategory` gates it — the topic FOLLOW
  // itself is the member's consent, mirroring `HousingListingMatch`'s
  // `alertsEnabled` precedent (see `TopicFollowNotificationsListener`'s
  // docstring). See migration `AddTopicNewPostNotificationType1792400100000`.
  TopicNewPost = 'topic_new_post',
  // Sent to the nominator when an admin approves or dismisses their Change
  // Makers nomination (`AdminChangemakerNominationsService.triage`, COM-17:
  // nominations used to be a one-way black hole — a submit toast, then
  // silence forever). System-driven — no actor — payload carries
  // `{ nomineeName, reviewNote }`. Mirrors `WriterApplicationApproved`/
  // `WriterApplicationDeclined`. See migration
  // `AddChangemakerNominationTriage1792500100000`.
  ChangemakerNominationApproved = 'changemaker_nomination_approved',
  ChangemakerNominationDismissed = 'changemaker_nomination_dismissed',
  // Sent to the owner/mod who submitted a "suggest a tag" feedback request
  // when an admin marks it resolved from the `admin/community-tag-requests`
  // inbox (`AdminCommunityTagRequestsService.resolve`). System-driven — no
  // actor and no preference toggle, mirroring `ListingEditSuggestionAccepted`/
  // `ConcernUpdate`: it's the platform reporting on the requester's own
  // submission, not "admin X did this". INFORMATIONAL ONLY — resolving never
  // adds the label to the live `COMMUNITY_TAGS` vocabulary; see
  // `CommunityTagRequest`'s docstring. Payload carries
  // `{ source: 'community', communitySlug, label }` for the bell copy + deep
  // link back to the community. See migration
  // `AddCommunityTagRequestResolvedNotificationType1793400100000`.
  CommunityTagRequestResolved = 'community_tag_request_resolved',
  /**
   * Platform staff approved a community's request to host spaces, which also
   * switched `allowsSubcommunities` on. Sent to the requester. Payload:
   * `{ source: 'community', communitySlug, communityName }`.
   */
  CommunitySpaceRequestApproved = 'community_space_request_approved',
  /**
   * Platform staff declined a community's request to host spaces. Sent to the
   * requester; the reason, if any, shows in the community's Spaces pane.
   * Payload: `{ source: 'community', communitySlug, communityName }`.
   */
  CommunitySpaceRequestDeclined = 'community_space_request_declined',
  /**
   * Staff named this member a QueerPulse Ambassador. Sent to the member.
   * Payload: `{ focusArea, communitySlug }`, the slug of the ambassadors'
   * circle, so the bell can open it.
   */
  AmbassadorGranted = 'ambassador_granted',
  /** Staff ended this member's QueerPulse Ambassador status. No payload. */
  AmbassadorRevoked = 'ambassador_revoked',
  // Sent to a barter listing's OWNER when a member proposes a swap on it
  // (`BarterService.createProposal`). Before this, a proposal reached the
  // owner ONLY as a DM through `MessagingService.deliverEnquiry`, so the bell
  // showed nothing at all. Both channels are kept: the DM is the conversation
  // (and the channel that carries push), this is the bell.
  //
  // Carries the proposer as `payload.actorId` so block/mute filtering applies
  // like any member-driven type. The payload deliberately carries only
  // `barterListingId` + `listingOffer` (the listing's OWN public headline,
  // directly analogous to `ForumReply`'s allowed `threadTitle`) — the
  // proposal's `message` is member-authored private text and belongs in the DM
  // thread, never in the notification payload. No preference toggle: a swap
  // proposal on your own listing is need-to-know, like
  // `VolunteerApplicationReceived`. See migration
  // `AddBarterProposalReceivedNotificationType1793720000000`.
  BarterProposalReceived = 'barter_proposal_received',
  // Communities build (2026-08-23). Every value below is appended to
  // `notifications_type_enum` by migration
  // `AddCommunityNotificationTypes1793940000000`.
  //
  // Sent to a community's members whose `community_members.notification_level`
  // is `all` when a new post lands in the community, excluding the author. The
  // per-member level IS the consent here, the same shape as
  // `HousingListingMatch`'s `alertsEnabled` and `TopicNewPost`'s follow, so no
  // `NotificationPreferenceCategory` gates it. Carries the poster as
  // `payload.actorId` so block/mute filtering applies like any member-driven
  // type, plus the community slug and post id for the deep link.
  CommunityNewPost = 'community_new_post',
  // Sent to a community's members when an owner/mod marks a post as an
  // ANNOUNCEMENT. Reaches everyone above `muted` (levels `all`,
  // `announcements` and `mentions`), because an announcement is the one thing
  // a member who turned the volume down still asked to hear. Carries the
  // announcing owner/mod as `payload.actorId`.
  CommunityAnnouncement = 'community_announcement',
  // Sent to the member an owner/mod bans from a community
  // (`community_bans`), so a removal is never silent and they are not left
  // guessing why the room vanished. System-driven, no preference toggle, like
  // `ModerationOutcome`: it is the platform's word on an action taken against
  // them. Deliberately carries NO actor id, so the ban does not name which
  // moderator applied it; the payload carries the community name plus the
  // moderator's `reason` where one was given.
  CommunityBanned = 'community_banned',
  /**
   * PRD-147. Sent to the AUTHOR of a post or reply that a community's owner,
   * co-owner or moderator has taken down. Appended to
   * `notifications_type_enum` by migration
   * `AddCommunityPostRemovedNotificationType1799010000000`.
   *
   * Only a MODERATOR takedown writes one. An author deleting their own post
   * sends nothing: nobody needs telling what they just did. Before this, both
   * cases looked identical from the outside, so somebody whose post was
   * removed found a tombstone and could not tell whether they had broken a
   * rule, which one, or whether anything had been decided about them at all.
   * Unexplained removals are what make a later bar feel arbitrary.
   *
   * `reason` is MODERATOR-AUTHORED PROSE WRITTEN FOR THIS MEMBER TO READ, the
   * same class of value `CommunityBanned.reason` already forwards and the same
   * 500-character column posture. `ruleText`/`ruleIndex`/`ruleVersion` are the
   * cited house rule snapshotted at the moment of the action, exactly as a ban
   * carries it. The removed content's own body is NOT in the payload and never
   * may be: the author is the one person who does not need it quoted back, and
   * member-authored content reaches no bell anywhere on this platform. The
   * moderators' `internalNote` is likewise absent; it stops at the community's
   * own governance log.
   *
   * NO ACTOR ID, in the payload or as the block/mute argument, and the two
   * absences are separate decisions:
   *  - Out of the PAYLOAD, following `CommunityBanned`. Naming the moderator
   *    who removed a post puts that moderator in front of whoever is angriest
   *    about it. The bell names the community and the rule, which is what the
   *    member needs, and the community's own staff know internally who acted
   *    because the governance log records it.
   *  - Out of the BLOCK GATE too, which is where this departs from
   *    `CommunityBanned`. `NotificationsService.create` drops a notification
   *    whose actor the recipient has blocked, and a member blocking the
   *    moderator they are in conflict with is the ordinary case here, not an
   *    exotic one. Passing the actor would mean the takedowns most in need of
   *    explaining are exactly the ones delivered in silence, which is the
   *    defect this type exists to close. `CommunityReportFiled` and
   *    `CommunitySupportOffered` already leave the actor out for this reason.
   *
   * ALWAYS DELIVERED: no `NotificationPreferenceCategory`, listed under safety
   * and moderation in `ALWAYS_DELIVERED_NOTIFICATION_TYPES`. It is the
   * platform's word on an action taken against you, so no content-volume
   * switch may swallow it, and the per-community `notificationLevel` cannot
   * either (`COMMUNITY_LEVELS_WANTING` is a whitelist this type is absent
   * from, so a muted community still delivers it).
   *
   * IN-APP ONLY. Deliberately absent from `PushNotificationListener`'s push
   * whitelist, matching `CommunityBanned`, which is the heavier act: "your
   * post in Trans Parents Lisboa was removed" on a lock screen outs the
   * member's membership of that community to anyone stood next to them. And
   * QueerPulse sends no email, so no copy for this type may say anything is on
   * its way.
   *
   * DEEP LINK. A removed POST carries no `postId`, so the bell resolves to the
   * community page: the post is a blank tombstone, and the community is where
   * the house rules the notification cites can actually be read. A removed
   * REPLY does carry the `postId` of the thread it sat in, because that thread
   * still stands and is the context the member needs. Both targets render for
   * the recipient, who is still on the roster: a takedown is not a removal.
   */
  CommunityPostRemoved = 'community_post_removed',
  // Sent to PLATFORM STAFF when a community's moderators file an owner-review
  // request (`community_owner_review_requests`), reporting an owner who has
  // gone unreachable. The same stamp
  // (`communities.needs_owner_review_at`) the automatic orphan path sets, so
  // both routes land on one admin surface. Carries the requesting moderator as
  // `payload.actorId` and the community slug plus their reason.
  CommunityOwnerReviewRequested = 'community_owner_review_requested',
  // Sent to a community's members whose notification level is `all` when an
  // owner/mod pins a new resource to the community's shelf
  // (`community_resources`), because a shelf nobody is told about is a shelf
  // nobody reads. Carries the adding owner/mod as `payload.actorId` plus the
  // resource title and community slug.
  CommunityResourceAdded = 'community_resource_added',
  // Sent to a community's owner, co-owners and moderators when PLATFORM STAFF
  // offer that community support (OPS-05, `community_support_offers`). The
  // admin health modal's "Offer support" button wrote nothing at all until
  // this existed: it showed a success toast and the community never heard
  // from anyone.
  //
  // System-driven in the same sense as `CommunityReportFiled`: it carries NO
  // actor id, so a moderator's personal block of whichever staff member typed
  // the offer cannot swallow it, and the bell reads as the platform speaking.
  // The payload carries the community's own name and slug and nothing else —
  // the staff member's note is member-authored prose that lives behind the
  // community's own mod-tools authentication, which is where it is read.
  //
  // Always delivered, like the other governance types: it is the platform
  // reaching a room that is having a hard time, which is not a volume a
  // category switch may turn down. IN-APP is the channel; QueerPulse sends no
  // email, so no copy for this type may say anything is on its way. Appended
  // to `notifications_type_enum` by migration
  // `AddCommunitySupportOfferedNotificationType1795660200000`.
  CommunitySupportOffered = 'community_support_offered',

  // "Tell a moderator a report has landed" (TS-04). Until these existed,
  // filing a report fired no notification of any kind: the only signal was a
  // count pill you had to already be inside the admin console to see, which
  // left the platform's 1-hour outing/doxxing SLA uncovered every night and
  // weekend. Both values are appended to `notifications_type_enum` by
  // migration `AddReportFiledNotificationTypes1794600000000` and written by
  // `ReportNotificationsListener` off the existing `REPORT_CREATED` event.
  //
  // `ReportFiled` goes to platform staff (`users.role` of `moderator` or
  // `admin`) and deep-links to the platform moderation queue.
  // `CommunityReportFiled` goes to the owner, co-owners and mods of the
  // community a reported post or reply belongs to (or of a reported community
  // itself) and deep-links to that community's mod tools.
  //
  // Neither carries an actor id, deliberately: the bell must never name the
  // reporter, whether or not the report was filed anonymously, and a staff
  // alert must not be suppressible by a block or mute between the reporter and
  // the moderator on duty. Neither has a `NotificationPreferenceCategory`
  // either, matching `ModerationOutcome`: this is duty mail, always written.
  //
  // Emergency severity is NOT a separate enum value. `reports.severity` is
  // already a four-value axis (emergency/high/medium/low) and the payload has
  // to carry it for the other three regardless, so the payload's `severity`
  // field is the single place urgency lives: the bell keys its urgent copy and
  // icon off it, and the push transport pushes only on `emergency`.
  ReportFiled = 'report_filed',
  CommunityReportFiled = 'community_report_filed',

  // --- Security and account lifecycle (ID-06) -------------------------------
  //
  // The first values in this enum that are about the ACCOUNT rather than about
  // something happening inside the community. All three are appended to
  // `notifications_type_enum` by migration
  // `AddSecurityAlertsAndDeviceLabel1794610100000`.
  //
  // Three properties they share:
  //  - System-driven. No `actorId`, ever: there is no other member involved,
  //    so there is nothing for the block/mute gate to act on. It is the
  //    platform telling you about your own account.
  //  - No `NotificationPreferenceCategory`. Those categories are content
  //    volume controls and these are not content. `SecurityNewSignIn` gets its
  //    own dedicated member switch instead (`member_preferences.
  //    login_alerts_enabled`), gated at the EMIT site in `AuthService` rather
  //    than in `NotificationsService`, so turning it off silences the bell and
  //    the push together.
  //  - The payload never carries anything that could out somebody. A coarse
  //    device name and a timestamp are the whole of it.

  /**
   * Sent to a member when a refresh-token FAMILY is created for a device they
   * have not signed in from before (`AuthService.issueTokens`). Payload carries
   * `{ source: 'security', deviceLabel, signedInAt, familyId }` — the coarse
   * device name from `auth/device-label.ts`, never the raw User-Agent — and
   * deep-links to `/account/sessions`, the one place the member can act on it.
   *
   * Never fired for a member's FIRST-EVER session: an alert about the browser
   * they are looking at as they read it is noise, and a noisy security alert is
   * an ignored security alert.
   */
  SecurityNewSignIn = 'security_new_sign_in',

  /**
   * Sent to a member when the data export they asked for has finished building
   * and is ready to download.
   *
   * NO EMIT SITE YET. `AccountExportService` is where it belongs, and that
   * module is out of scope for the change that added this value; the enum
   * value, the migration and the frontend renderer land together so wiring it
   * later is a one-line call rather than a second `ALTER TYPE`.
   *
   * IMPORTANT: this is an in-app notification (plus push). QueerPulse sends no
   * email and never will, so nothing about this type may be described as one.
   */
  AccountExportReady = 'account_export_ready',

  /**
   * Sent to a member whose account-deletion grace period is about to end,
   * while cancelling is still possible.
   *
   * Emitted by `AccountDeletionProcessorService.warnUpcomingDeletions`, the
   * same daily cron that runs the erasure sweep, once per member at roughly
   * three days out. Fires ONCE: the row is claimed with a conditional UPDATE on
   * `deletion_request.final_warning_sent_at`, the same way the erasure sweep
   * claims a row, so a second replica ticking at the same moment cannot
   * double-send.
   *
   * Payload carries `{ source: 'account', daysRemaining }` — a NUMBER, which
   * the frontend mirrors onto `count` for CLDR pluralisation — so the copy
   * counts down on the frontend and the backend never composes a sentence.
   * `source: 'account'` deep-links to the delete-account page, where cancelling
   * still lives.
   */
  AccountDeletionFinalWarning = 'account_deletion_final_warning',

  /**
   * Sent to a member when an admin reaches a terminal decision on the GDPR
   * data-subject request they filed (`AdminDsarService.updateStatus`, both the
   * `resolved` and the `rejected` outcome).
   *
   * Exists because that emit site was borrowing `ConcernUpdate`, so a member
   * who asked for a copy of their data got a bell reading "The concern you
   * raised has been reviewed and resolved" — a different promise about a
   * different thing.
   *
   * System-driven, no actor and no preference toggle: an operator's decision on
   * a statutory right is the platform's word, so block/mute must never suppress
   * it. Payload carries `{ source: 'account_dsar', status, reference }` — the
   * `reference` is the member's own case number, which is how they match the
   * row to what they filed, and `source` deep-links to the data-request page
   * where their reference history is listed.
   */
  DsarResolved = 'dsar_resolved',

  /**
   * Sent to every active member when the desk ships a magazine issue
   * (`MagazinePieceService.shipIssue`, gated on the issue's
   * `digestSendOnPublish` toggle).
   *
   * This REPLACES the members'-digest mailing. Shipping used to queue one
   * email per confirmed newsletter subscriber and drain that queue on a cron;
   * QueerPulse delivers no email, so the send path is gone and this bell is
   * the announcement. The curated running order and per-piece blurbs the desk
   * wrote for the digest now render on the issue's own page
   * (`GET /magazine/issues/:number/contents`), which is where this row deep-
   * links.
   *
   * System-driven — no actor. Payload carries `{ source: 'magazine',
   * issueNumber, issueTitle }`; the two issue fields are desk-authored
   * editorial headline text, already public the moment the issue ships. No
   * preference toggle: an issue is quarterly, so this is at most four rows a
   * year.
   *
   * See migration `AddMagazineIssuePublishedNotificationType1794833000000`.
   */
  MagazineIssuePublished = 'magazine_issue_published',

  /**
   * Sent to a housing listing's LISTER when a moderator decides on it:
   * approved, changes requested, rejected, or taken down after publication
   * (`HousingListingModerationService.decide`, LOC-01).
   *
   * Before this, a member could submit a home and never hear anything again:
   * every listing was forced to `review`, the only transition endpoint had no
   * client, and no decision notified anybody.
   *
   * System-driven and deliberately carries NO actor id, like `CommunityBanned`
   * and `ModerationOutcome`: the bell must never name which moderator acted,
   * and a decision about a member's own listing must not be suppressible by a
   * block between the two of them. No `NotificationPreferenceCategory` either,
   * because this is the platform's word on the member's own submission rather
   * than content volume.
   *
   * Payload carries `{ source: 'housing', slug, title, decision, reason? }`.
   * `reason` is MODERATOR-authored (the same class of value `CommunityBanned`
   * and `VerificationUpdate` already forward), stripped of markup at the write
   * boundary, and it is the substance: a refusal with no sentence attached is
   * exactly what this path exists to prevent. `decision` is one of `approve` /
   * `request_changes` / `reject` / `take_down`, which the client keys its copy
   * off. Nothing member-authored is ever in this payload.
   *
   * IN-APP PLUS PUSH. QueerPulse sends no email and never will, so nothing
   * about this type may be described as one.
   *
   * See migration `AddHousingModerationDecisionEnums1794720100000`.
   */
  HousingListingDecision = 'housing_listing_decision',

  /**
   * Sent to the member who submitted a story when staff decide on it
   * (`AdminStorySubmissionsService.decide`). Before this existed, a submission
   * sat at "submitted" forever and the member was never told anything (CON-01).
   *
   * System-driven, no actor: the bell never names which staff member decided.
   * Payload carries `{ decision, workingTitle }` — `decision`
   * (`accepted | declined | commissioned | reopened`) branches the copy, and
   * `reopened` is the odd one out: it CLEARS a verdict rather than recording
   * one, fired when an admin puts a declined story back in the queue. It rides
   * this type deliberately, so it inherits the same preference gate, no-actor
   * rule and delivery, and needs no new Postgres enum label. The frontend
   * formatter must branch on it explicitly; falling through to the flat copy
   * would tell the member their story had been decided at the moment it
   * stopped being decided.
   * `workingTitle` is the member's OWN headline read back to them so the row
   * says which story. The decider's reply note is deliberately absent: it is
   * staff-authored prose, and it belongs on the tracker card the member opens
   * rather than in a bell payload.
   *
   * QueerPulse sends no email and never will, so this bell plus the note on
   * the tracker IS how a submitter hears back.
   *
   * See migration `AddStorySubmissionDecision1794833100000`.
   */
  StorySubmissionDecided = 'story_submission_decided',
  // --- The four approval queues that used to go nowhere (LOC-19) ------------
  //
  // Each value below is one queue's answer to the same question: a member did
  // real work into a submission surface, so what were they told about it? The
  // answer was nothing at all, in all four cases.
  //
  // The four share four properties, documented once here:
  //  - SYSTEM-DRIVEN, no actor id. The platform is reporting on the member's
  //    OWN submission, like `ListingApproved`. The bell never names which
  //    moderator decided, and a block between the member and the moderator on
  //    duty must not suppress the answer to their own submission.
  //  - No `NotificationPreferenceCategory` (all four map to `null`): this is
  //    the outcome of something the member asked for, never content volume.
  //  - ONE value per queue covering every outcome, with a `decision` field the
  //    client keys its copy off. Same shape as `VolunteerApplicationDecided`
  //    and `HousingListingDecision`.
  //  - IN-APP PLUS PUSH. QueerPulse sends no email and never will, so nothing
  //    about any of these may be described as one.
  //
  // All four are appended to `notifications_type_enum` by migration
  // `AddApprovalQueueNotificationTypes1794740000000`.

  /**
   * The member whose reading-group proposal an admin decided on
   * (`AdminReadingGroupProposalsService`). An approval creates a real community
   * the proposer OWNS and this is how they find it; a decline carries the
   * reviewer's required reason.
   *
   * Payload: `{ source: 'community', decision: 'approved' | 'declined', book,
   * communitySlug?, communityName?, reason? }`. `book` is the member's own
   * submitted title read back to them; `reason` is moderator-authored (the
   * class of value `CommunityBanned` already forwards). `source` +
   * `communitySlug` are the structural deep-link pair the client resolves.
   */
  ReadingGroupProposalDecided = 'reading_group_proposal_decided',

  /**
   * The member who submitted a listing into a vetted housing group
   * (`POST /housing-groups/:slug/listings`), when a housing moderator decides.
   * Every group listing is forced to `review` on create and stayed invisible
   * until someone approved it, with no word to the poster either way.
   *
   * Payload: `{ source: 'housing_group', decision: 'live' | 'question' |
   * 'declined' | 'hidden', groupSlug, groupName, listingTitle, reason? }`.
   * `hidden` is a moderator taking a published listing down for a norm
   * violation (PRD-463) and always carries `reason`; un-hiding a live listing
   * sends `live` again. The listing's description, price and accessibility
   * text never ride along: they live on the page the deep link opens.
   */
  GroupListingDecided = 'group_listing_decided',

  /**
   * The member who suggested a landlord directory entry, when a moderator
   * publishes it, sends it back to review, or removes it.
   *
   * Payload: `{ source: 'landlord', decision: 'live' | 'review' | 'removed',
   * landlordSlug, landlordName, reason? }`. A landlord is a THIRD PARTY, never
   * a member, so `landlordName` is directory content rather than personal data.
   */
  LandlordSuggestionDecided = 'landlord_suggestion_decided',

  /**
   * The member who asked for an introduction to a landlord, when the
   * facilitator team accepts or declines it. They passed a phone-verification
   * step-up and the affirming pledge to ask, and then heard nothing.
   *
   * Payload: `{ source: 'landlord', decision: 'accepted' | 'declined',
   * landlordSlug, landlordName, reason? }`. An ACCEPT deliberately carries no
   * contact details: the introduction is made by a person, and a landlord's
   * contact information is not something a bell payload hands out.
   */
  LandlordIntroRequestDecided = 'landlord_intro_request_decided',
  /**
   * Sent to everyone holding a stake in a gathering (a live RSVP of any kind,
   * or a standing invite) when its host or a co-host posts an announcement
   * (`EventAnnouncementsService.create`, LOC-06). "We moved to the back
   * room", "the door code is 4471", "the tram is out, walk up from Martim
   * Moniz".
   *
   * Carries the sending organiser as `payload.actorId`, so block/mute
   * filtering applies like any member-driven type. The payload also stores
   * the announcement's own `body` for the record. The bell omits it by
   * allowlist decision (`notification-response.ts` forwards the gathering's
   * `title` only): the row names the gathering and opens its page, where the
   * announcement is shown in full.
   *
   * No `NotificationPreferenceCategory` gates it: the member's RSVP is the
   * consent, the same shape `HousingListingMatch`'s `alertsEnabled` and
   * `TopicNewPost`'s follow use.
   *
   * IMPORTANT: in-app plus push. QueerPulse sends no email and never will, so
   * nothing about this type may be described as one.
   *
   * See migration `AddEventAnnouncementNotificationType1794702000000`.
   */
  EventAnnouncement = 'event_announcement',

  // --- Member motions (GOV-01) ---------------------------------------------
  //
  // A member-filed governance motion gathers co-signatures, then goes to
  // platform staff for screening, then either gets a voting window or a
  // reasoned refusal. All three values are appended to
  // `notifications_type_enum` by migration
  // `AddGovernanceMemberMotions1794780000000`.

  /**
   * Sent to PLATFORM STAFF (`users.role` of `moderator` or `admin`) the moment
   * a motion's co-signature threshold is reached and it moves to `screening`,
   * so a motion ten members put their names to reaches the queue the same day
   * rather than whenever somebody next opens the console.
   *
   * Deliberately carries NO actor id: this is an operational alert, and the
   * `actorId` argument of `NotificationsService.createForRecipients` applies
   * the recipient's own block/mute list. A staff duty alert must not be
   * droppable because a moderator once muted the member who happened to cast
   * the tenth signature.
   *
   * Payload: `{ source: 'governance', proposalId, title, cosignatureCount }`.
   */
  GovernanceMotionReadyForReview = 'governance_motion_ready_for_review',

  /**
   * Sent to the member who FILED the motion when an admin approves it and sets
   * its voting window. System-driven, no actor: the proposer is owed the
   * decision, not the name of the admin who signed off on it.
   *
   * Payload: `{ source: 'governance', proposalId, title, opensAt, closesAt,
   * note? }`.
   */
  GovernanceMotionApproved = 'governance_motion_approved',

  /**
   * Sent to the member who FILED the motion when an admin declines to put it
   * to a vote. System-driven, no actor, same reasoning as the approval.
   *
   * The `note` is REQUIRED on a rejection (see `RejectGovernanceMotionDto`)
   * and rides along in the payload: a motion declined without a word is
   * exactly the opaque decision this module exists to rule out.
   *
   * Payload: `{ source: 'governance', proposalId, title, note }`.
   */
  GovernanceMotionRejected = 'governance_motion_rejected',

  /**
   * Sent to a card HOLDER thirty days before their membership card expires
   * (SUS-07). Emitted by `CardExpiryWarningService`, a daily cron in the
   * membership-cards module.
   *
   * The gap it closes: a card expires on the programme's `validityMonths`
   * clock and nothing said so. The only route back in date was an owner
   * remembering to run the roster bulk issue, so members found out their card
   * was dead standing at a door.
   *
   * Fires ONCE per term. The daily tick is what makes that the hard part, so
   * the row is CLAIMED with a conditional UPDATE on
   * `membership_cards.expiry_warning_sent_at`, the same shape
   * `deletion_request.final_warning_sent_at` uses, and every path that puts the
   * card back in date clears the marker so the NEXT term earns its own warning.
   *
   * System-driven: no actor, and no `NotificationPreferenceCategory`. A
   * credential running out is not content volume, and there is no other channel
   * it arrives on. QueerPulse sends no email, so nothing about this type may be
   * described as one.
   *
   * Payload carries `{ source: 'card', communitySlug, communityName,
   * daysRemaining, canSelfRenew }`. `daysRemaining` is a NUMBER, which the
   * frontend mirrors onto `count` for CLDR pluralisation, exactly like
   * `AccountDeletionFinalWarning`. `canSelfRenew` is the programme's
   * `allows_self_renew` read at send time, so the copy either points at the
   * member's own Renew button or tells them their community issues the new
   * card. `source: 'card'` deep-links to /account/cards. See migration
   * `AddCardSelfRenewAndExpiryWarning1795620000000`.
   */
  CardExpiring = 'card_expiring',

  /**
   * Sent to PLATFORM STAFF (`users.role` of `moderator` or `admin`) when a
   * moderation queue crosses its warning or critical threshold, and once more
   * when that queue comes back to `ok` (TS-04). Raised by
   * `ModerationQueueAlertService`, an hourly cron in
   * `admin-moderation-health`.
   *
   * The gap it closes: `join-request-sla.ts` computed a due date and the admin
   * dashboard carried `medianResponseHours`, and nothing anywhere raised its
   * voice when a queue got deep or a published window passed. On a
   * volunteer-run platform that means the first sign of moderator burnout is a
   * queue nobody has opened in a fortnight.
   *
   * ONE VALUE COVERS ALL THREE LEVELS. `severity` in the payload is
   * `ok | warning | critical`, and the copy branches on it, the same choice
   * `ReportFiled` makes for its four urgency levels rather than minting an
   * enum value per level. A queue added tomorrow needs no migration either:
   * `queue` is a code-defined `ModerationQueueKey`.
   *
   * STAFF ONLY, AND UNMUTABLE. The recipient list is a role query, so a member
   * can never receive one. No `NotificationPreferenceCategory`, matching
   * `ReportFiled`/`ModerationOutcome`: this is duty mail about the platform's
   * own promises, and a volume control that could swallow it would defeat the
   * point of having it. Carries NO actor id: there is no person involved, and
   * an operational alert must never be droppable by a block or mute between
   * two staff members.
   *
   * IN-APP ONLY. Deliberately absent from `PushNotificationListener`'s push
   * whitelist: queue depth is not worth waking somebody for, and the person it
   * is for opens the console anyway. QueerPulse sends no email, so nothing
   * about this type may be described as one.
   *
   * Payload carries `{ source: 'moderation', queue, severity, depth,
   * overdueCount, oldestItemHours }`. `source: 'moderation'` deep-links to the
   * moderation console, the same value `ReportResolved` and `ModerationOutcome`
   * already use. `oldestItemHours` is a NUMBER (or null on an empty queue). See
   * migration `AddModerationQueueAlertNotificationType1795720200000`.
   */
  ModerationQueueAlert = 'moderation_queue_alert',

  /**
   * Sent to members holding an INTEREST in a gathering (a `maybe` RSVP, or a
   * saved/bookmarked event) when the last few seats go (PRD-18). Raised by
   * `EventCapacityAlertsService` off a successful `going` RSVP.
   *
   * The gap it closes: capacity, the waitlist and bookmarks all existed, and
   * nothing ever told the member weighing up whether to go that the room was
   * about to close. A settings row called "Last few spots" advertised this and
   * was wired to nothing at all.
   *
   * WHO IS EXCLUDED, and why. Anyone already `going` has a seat, so the news is
   * noise to them; anyone `waitlisted` learned the event was full by being put
   * on the waitlist. What is left is exactly the members who might still act.
   *
   * FIRES ONCE per gathering. The daily/every-RSVP tick is what makes that the
   * hard part, so the row is CLAIMED with a conditional UPDATE on
   * `events.nearly_full_notified_at`, the same shape
   * `membership_cards.expiry_warning_sent_at` uses.
   *
   * System-driven: no actor. The room filling up is not one member's act, and
   * naming the person whose RSVP crossed the line would let a block between
   * those two swallow the alert.
   *
   * Gated on the `event_capacity` preference category, so a member who does not
   * want to be told a gathering is filling can turn it off in one place for
   * both channels. IN-APP PLUS PUSH: QueerPulse sends no email and never will,
   * so nothing about this type may be described as one.
   *
   * Payload carries `{ source: 'event', eventSlug, title, seatsRemaining }`.
   * `seatsRemaining` is a NUMBER, which the frontend mirrors onto `count` for
   * CLDR pluralisation, exactly like `AccountDeletionFinalWarning`. It is left
   * out when the host turned `Event.showAttendeeCount` off, since capacity is
   * public and the seats left would give back the headcount; the frontend then
   * renders the flat "nearly full" line. See
   * migration `AddEventNearlyFullNotification1796020000000`.
   */
  EventNearlyFull = 'event_nearly_full',

  /**
   * Sent to PLATFORM STAFF (`users.role` of `moderator` or `admin`) when a
   * community's owner, co-owner or moderator escalates a join-request applicant
   * as a possible ban evasion (PRD-31). Raised by
   * `BanEvasionNotificationsListener` off `ban_evasion.escalation_raised`.
   *
   * The gap it closes: the escalation appeared on
   * `GET /admin/ban-evasion/escalations` and pinged nobody, so it was found only
   * if a staff member happened to open the queue. A community moderator has
   * somebody standing at their door and is waiting on an answer.
   *
   * STAFF ONLY, AND UNMUTABLE. The recipient list is a role query, exactly the
   * roles `BanEvasionController` is guarded by, so a member can never receive
   * one. No `NotificationPreferenceCategory`, matching
   * `ReportFiled`/`ModerationQueueAlert`: this is duty mail on a question
   * somebody asked the platform, and a volume control that could swallow it
   * would defeat the only thing it exists to do. Carries NO actor id: the bell
   * must not name the escalating moderator, and a block or mute between two
   * staff accounts must never drop an operational alert.
   *
   * IN-APP ONLY. Deliberately absent from `PushNotificationListener`'s push
   * whitelist, like `ModerationQueueAlert`: the queue is worked at a console,
   * and quiet hours therefore never come into it (they gate the push channel
   * only, see `notification-delivery.service.ts`). QueerPulse sends no email, so
   * nothing about this type may be described as one.
   *
   * WHAT THE PAYLOAD DOES NOT CARRY, and why it matters here more than usual.
   * Nothing about the APPLICANT: no user id, no name, no slug, no assessment,
   * no tier, no score. Nothing about the escalating moderator either, and not
   * their free-text `note`, which is member-authored prose. Staff read all of
   * it on `/admin/ban-evasion`, under that console's own authentication, one
   * click from this row. A bell payload is the wrong place for a ban history.
   *
   * Payload carries `{ source: 'moderation', escalationId, communitySlug,
   * communityName }`. `communityName` is the copy's only interpolation token;
   * `escalationId` lets the console select the row. See migration
   * `AddBanEvasionEscalationNotificationTypes1796200000000`.
   */
  BanEvasionEscalationRaised = 'ban_evasion_escalation_raised',

  /**
   * Sent to the COMMUNITY MODERATOR WHO RAISED an escalation, and to nobody
   * else, once platform staff close it (PRD-31). Raised by
   * `BanEvasionNotificationsListener` off `ban_evasion.escalation_resolved`.
   *
   * The gap it closes: the raiser could see `status` flip to `resolved` by
   * reopening the queue, and nothing ever pushed it. They asked a question and
   * were never told it had been answered.
   *
   * IT CARRIES THE FACT AND NOTHING ELSE. No `resolutionNote`, no `resolvedBy`,
   * no `resolvedAt`, no assessment, no tier, no score, no matched signal: not
   * in the payload, not in the copy, not anywhere. What staff found is a
   * CROSS-COMMUNITY judgement, and this recipient is precisely the person the
   * one-bit design of `CommunityBanEvasionFlagDTO` exists to withhold it from.
   * A notification is the easiest place on the platform to leak it by accident,
   * so the rule is stated at the event
   * (`BanEvasionEscalationResolvedEvent`), at the listener, and here. The
   * moderator learns that somebody looked and the case is closed. Do not
   * enrich this.
   *
   * Every key it does carry is something this recipient already holds from
   * `GET /communities/:slug/join-requests/escalations`, which is the test any
   * future field has to pass.
   *
   * Unmutable, for the reason group 4 of `ALWAYS_DELIVERED_NOTIFICATION_TYPES`
   * names: it is the answer to something the member themself asked for. Carries
   * NO actor id, which is the same rule as the paragraph above seen from the
   * other side: naming the staff member who closed it would say who looked, and
   * would let a block between those two swallow the answer.
   *
   * IN-APP ONLY, so quiet hours never apply. QueerPulse sends no email.
   *
   * Payload carries `{ source: 'community', escalationId, joinRequestId,
   * communitySlug, communityName }`. See migration
   * `AddBanEvasionEscalationNotificationTypes1796200000000`.
   */
  BanEvasionEscalationResolved = 'ban_evasion_escalation_resolved',

  // --- One shared "you submitted something, here is the answer" row (PRD-48) -
  //
  // Every intake on this platform grew its own entity, its own status
  // vocabulary and its own decision endpoint, and whether the submitter ever
  // heard back was decided one intake at a time. That is why partner
  // applications, barter proposals and resource suggestions each had to be
  // found as a separate silent-black-hole finding rather than fixed once.
  // `SubmissionDecided` is the shared answer, and `src/submissions/` is the one
  // place a new intake plugs into it.
  //
  // NOT A REWRITE OF THE INTAKES THAT ALREADY SPEAK. `VolunteerApplicationDecided`,
  // `WriterApplicationApproved`/`Declined`, `ChangemakerNominationApproved`/
  // `Dismissed` and `IntakeReviewed` all keep their own values. They have
  // shipped copy, shipped enum labels and rows already in members' bells;
  // folding them in would mean a data migration and a copy rewrite to gain
  // nothing a member can see. `SubmissionKind` in `src/submissions/` says the
  // same thing where the next person will look, so this is not re-litigated.

  /**
   * Sent to the member who submitted something for review when the reviewing
   * side reaches a terminal outcome on it (PRD-48). Written in exactly one
   * place, `SubmissionDecisionNotifier` in `src/submissions/`.
   *
   * ONE VALUE FOR EVERY INTAKE THAT USES THE SHARED PRIMITIVE, with two
   * discriminators in the payload rather than an enum label per intake:
   * `kind` (a `SubmissionKind`: which intake this was) and `outcome` (a
   * `SubmissionOutcome`: `accepted` / `declined` / `archived`). Same choice
   * `IntakeReviewed` makes with its `kind`, and `ReportFiled` with its
   * `severity`: the fourth intake to adopt this is then a code-only change
   * with no `ALTER TYPE` at all.
   *
   * System-driven. NO ACTOR ID, like `VolunteerApplicationDecided` and
   * `HousingListingDecision`: the bell never names which admin or owner
   * decided, and a block between the submitter and whoever was on the rota
   * must never swallow the answer to the submitter's own submission. No
   * `NotificationPreferenceCategory` either: this is the outcome of something
   * the member themself asked for, never content volume.
   *
   * Payload carries `{ kind, outcome, subjectLabel, reviewNote?, source? }`.
   * `subjectLabel` is the submission's own headline read back to the member
   * ("Casa Trans", the swap they proposed against), the same class of field as
   * `StorySubmissionDecided`'s `workingTitle` and `ReadingGroupProposalDecided`'s
   * `book`. `reviewNote` is REVIEWER-authored prose written TO this recipient,
   * the same class of value `CommunityBanned`'s `reason` and
   * `WriterApplicationApproved`'s `reviewNote` already forward, and it is
   * carried because the note is the SUBSTANCE of the answer: a member should be
   * able to read it wherever the answer reaches them. All three kinds now also
   * appear on the member's own submissions index at `/account/submissions`,
   * which holds the same note; carrying it in both costs nothing and means this
   * row is complete on its own rather than a bare refusal the member has to go
   * and look up. The per-kind `isReviewNoteDelivered` flag in
   * `SUBMISSION_KIND_NOTIFICATION` is where a kind whose note genuinely belongs
   * somewhere else turns it off, which is the `StorySubmissionDecided`
   * precedent: a full editorial critique is a document rather than a
   * notification line.
   *
   * IN-APP (plus push where the push whitelist takes it). QueerPulse sends no
   * email and never will, so nothing about this type may be described as one.
   *
   * See migration `AddSubmissionAndReviewNotificationTypes1796400000000`.
   */
  SubmissionDecided = 'submission_decided',

  /**
   * Sent to the AUTHOR of a review when the SUBJECT of that review answers it
   * in public (PRD-48). Written in exactly one place, `ReviewReplyNotifier` in
   * `src/submissions/`.
   *
   * The gap it closes, and the precedent the whole row is built on: a business
   * owner posting their single public reply to a member's review
   * (`ListingsService.replyToReview`) notified that reviewer of nothing at all,
   * so the member who wrote it only ever found out by going back to the page.
   * The same silence was about to be shipped twice more, on employer reviews
   * and on reviews of a housing listing.
   *
   * IT CARRIES AN ACTOR (`payload.actorId`, the replying subject), unlike
   * `SubmissionDecided` above. That is the deliberate difference between the
   * two: this is one MEMBER answering another member in public, so it is
   * member-driven and `NotificationsService.create`'s block/mute gate has to
   * apply to it exactly as it applies to `ListingReview` and every other
   * member-to-member row. A reviewer who has blocked the owner must not be
   * reached by them through the bell.
   *
   * Where a MODERATOR rather than the subject writes the reply, the emit site
   * omits `actorId` entirely and the row reads as the platform speaking: staff
   * are never named on a public page, so the reviewer is owed the answer and
   * not the name of whoever wrote it.
   *
   * No `NotificationPreferenceCategory`, matching every other listing type:
   * this is the answer to something the member personally wrote.
   *
   * Payload carries `{ actorId, source, subjectLabel }` plus whichever slug the
   * deep link needs (`listingSlug` for the business directory). `subjectLabel`
   * is the reviewed thing's own PUBLIC name, so the row can say which review
   * was answered. THE REPLY TEXT NEVER RIDES ALONG: it is owner-authored prose
   * and it is already published on the page this row links to, so it stays off
   * the bell.
   *
   * IN-APP. QueerPulse sends no email and never will, so nothing about this
   * type may be described as one.
   *
   * See migration `AddSubmissionAndReviewNotificationTypes1796400000000`.
   */
  ReviewReplied = 'review_replied',

  /**
   * Sent to the staff who can work an admin review queue when an item lands in
   * it. One value for all twenty-six queues; which queue is in
   * `payload.queue`, a key from `AdminQueueKey`.
   *
   * No actor, so no block or mute between the submitting member and whoever is
   * on shift can swallow it, and the bell never names the submitter. No
   * preference category: duty mail, always written. Absent from the push
   * whitelist, matching `ModerationQueueAlert`.
   *
   * The one always-delivered type that BUNDLES. Its subject is the queue, so
   * twelve invite requests inside the bundling window collapse into one unread
   * row. See `notification-bundling.ts` for why that exception is sound here
   * and nowhere else in this group.
   *
   * See migration `AddAdminQueueItemNotificationType1798000000000`.
   */
  AdminQueueItem = 'admin_queue_item',
  /**
   * PRD-208. Sent to everyone FOLLOWING a persona when that persona publishes
   * genuinely new work: one or more items added to a content section of a
   * persona that is live (published + open visibility).
   *
   * This is the only thing a follower ever hears. Before it, following gave
   * the follower nothing at all: the owner got one "you have a new follower"
   * row and the follower got a pill, so the button taught members that a core
   * affordance was decorative.
   *
   * WHAT IS DELIBERATELY NOT AN UPDATE: an edit to an existing item, a
   * reorder, a change to the persona's own name/tagline/avatar, and anything
   * in the `links` section. See `SubprofileUpdatesService`, which computes the
   * diff and owns those exclusions.
   *
   * NO ACTOR IN THE PAYLOAD, ON PURPOSE. The fan-out passes the persona
   * OWNER's user id to `createForRecipients` so block and mute still filter
   * per recipient, but the owner appears under no key in `ACTOR_PAYLOAD_KEY`,
   * so no owner identity is ever resolved onto the bell. An unlinked persona
   * is pseudonymous, and a notification that named the human behind it would
   * undo that for every follower at once.
   *
   * BUNDLES on `subprofileId`, so a persona uploading a whole section's worth
   * of new work inside the bundling window is one unread row rather than
   * twenty, and gated by the member's own `persona_follows` preference
   * category in both channels.
   *
   * See migration `AddPersonaUpdateNotificationType1810000000000`.
   */
  PersonaUpdate = 'persona_update',
  /**
   * PRD-289. The REPORTER's own receipt, written to the member who filed a
   * report at the moment they file it.
   *
   * WHY IT EXISTS. `ReportFiled` and `CommunityReportFiled` are duty mail for
   * responders and explicitly EXCLUDE the reporter, so until this value the
   * reporter's first in-app word about their own filing was `ReportResolved`,
   * which arrives when a moderator closes the case: up to seven days later on
   * the low band. A reporter who dismissed the submit confirmation had nothing
   * left to look at. This is the durable half of that confirmation.
   *
   * WHO GETS IT. Exactly one person, `reports.reporter_id`, and only when that
   * column holds an account. A signed-out filing (POST /reports is public)
   * leaves it null and writes nothing: there is no bell to ring.
   *
   * ANONYMITY DOES NOT SUPPRESS IT. `reports.anonymous` shields the reporter
   * from moderators and from the reported party; it says nothing about what the
   * reporter may see about their own report. `ReportResolved` already reads the
   * flag that way (`ModerationService.notifyReporterOfOutcomeBestEffort` skips
   * only on a missing `reporterId`), and this value matches it.
   *
   * NO ACTOR, NO PREFERENCE CATEGORY, NO PUSH. It is the platform answering
   * something the member themself did, so it passes no actor id (block and mute
   * cannot swallow it) and sits in `ALWAYS_DELIVERED_NOTIFICATION_TYPES`. It is
   * absent from the push whitelist, matching every other report type: the
   * member is holding the phone that just filed it.
   *
   * IN-APP ONLY. QueerPulse sends no email and never will, so no copy for this
   * type may describe a message going anywhere.
   *
   * See migration `AddReportReceivedNotificationType1813010000000`.
   */
  ReportReceived = 'report_received',

  /**
   * PRD-240. Sent to a housing listing's LISTER when a member asks to view the
   * home (`HousingViewingsService.request`).
   *
   * WHY IT EXISTS. Until this value the entire viewing lifecycle was silent:
   * `HousingViewingsService` held no `NotificationsService` at all, so the only
   * way a lister learned somebody wanted to see their home was to open
   * `/local/housing/viewings`, which is reachable from one small text link on
   * the listing page. A request that nobody opens the page for expires unread.
   *
   * ACTOR: the requester, passed both in the payload and as `create`'s
   * `actorId`, so a block between the two members suppresses it.
   *
   * PAYLOAD: `{ source: 'housing', slug, title, viewingId }`. The requester's
   * MESSAGE never rides along: it is member-authored prose addressed to this
   * recipient, and the row this links to already shows it.
   *
   * IN-APP and PUSH. A viewing request is time-boxed by the proposed slot, so
   * it earns a phone buzz the way `HousingListingDecision` does.
   *
   * See migration `AddHousingLifecycleNotificationTypes1817000000000`.
   */
  HousingViewingRequested = 'housing_viewing_requested',

  /**
   * PRD-240. Sent to the OTHER party when one side answers a viewing proposal:
   * accepted, declined, or a different time proposed back. `payload.decision`
   * carries which, so one value covers all three rather than three
   * near-identical enum members.
   *
   * THE RECIPIENT IS NOT A FIXED SIDE. It is tempting to write this down as
   * "lister answers requester", and that is wrong. Each of `accept`, `propose`
   * and `decline` is guarded by `if (viewing.proposedBy === role) throw`, so
   * the acting party is always whoever did NOT make the proposal currently on
   * the table: the lister on the first pass, and the REQUESTER once the lister
   * has counter-proposed. The emit site computes the counterparty rather than
   * assuming a direction, and the bell copy is direction-neutral for the same
   * reason ("The viewing of X was declined", never "your request").
   *
   * WHY IT MATTERS MOST OF THE FIVE. Acceptance is the moment the exact address
   * unlocks (`HousingViewingsService.hasUnlockedViewing` is one of the three
   * gates in `housing-directory.service.ts`), so a requester who never learns
   * they were accepted never learns the address was released to them either.
   * PRD-241 fixes the address; this is what tells them to go and look. The copy
   * does NOT say so, because on the counter-proposal path this row lands on the
   * lister, to whom their own address is not news.
   *
   * ACTOR: whoever answered, so the bell shows their face and a block applies.
   *
   * PAYLOAD: `{ source: 'housing', slug, title, viewingId, decision }`, where
   * `decision` is one of `accepted` | `declined` | `proposed`. No decline
   * REASON rides along: the model does not collect one.
   *
   * IN-APP and PUSH, for the same time-sensitivity reason as the request.
   *
   * See migration `AddHousingLifecycleNotificationTypes1817000000000`.
   */
  HousingViewingDecided = 'housing_viewing_decided',

  /**
   * PRD-240. Sent to the OTHER participant when either side cancels a viewing
   * that was already arranged. Whoever cancelled is the actor; the recipient is
   * always the counterparty.
   *
   * Split from `HousingViewingDecided` because the recipient is not fixed: a
   * decision always travels lister to requester, a cancellation travels in
   * whichever direction the canceller did not.
   *
   * PAYLOAD: `{ source: 'housing', slug, title, viewingId }`.
   *
   * IN-APP and PUSH: somebody is otherwise about to travel to a viewing that is
   * no longer happening.
   *
   * See migration `AddHousingLifecycleNotificationTypes1817000000000`.
   */
  HousingViewingCancelled = 'housing_viewing_cancelled',

  /**
   * PRD-242. Sent to an applicant when their request to join a housing co-op or
   * a vetted housing group is accepted or declined.
   *
   * WHY IT EXISTS. Both triage methods (`HousingService.triageJoinRequest` and
   * `HousingGroupsService.triageJoinRequest`) wrote the status, returned the
   * ADMIN DTO and stopped, and neither controller exposed a "my join requests"
   * read. So a member asked to join a vetted group, saw a success panel, and
   * then nothing ever: no bell, and no page to check. The community tier has
   * carried `JoinRequestApproved`/`JoinRequestDeclined` for this since launch;
   * housing had no equivalent.
   *
   * ONE VALUE FOR BOTH SURFACES. `payload.kind` is `'coop' | 'group'` and
   * `payload.decision` is `'accepted' | 'declined'`, so the copy names the
   * right thing without four enum members for one idea.
   *
   * NO ACTOR. Triage is a staff action and the bell never names which admin
   * decided, matching `HousingListingDecision`. It therefore also sits in
   * `ALWAYS_DELIVERED_NOTIFICATION_TYPES`: a decision on something you
   * personally applied for is always written.
   *
   * NULLABLE APPLICANT. Both `CoopJoinRequest.userId` and
   * `GroupJoinRequest.userId` are nullable (`ON DELETE SET NULL`, and the co-op
   * form accepts a non-member by name), so the emit site must skip a null
   * recipient rather than assume one.
   *
   * PAYLOAD: `{ source: 'housing', kind, slug, name, decision }`.
   *
   * See migration `AddHousingLifecycleNotificationTypes1817000000000`.
   */
  HousingJoinDecided = 'housing_join_decided',

  /**
   * PRD-244. Sent to a housing listing's OWNER a week before the listing
   * lapses, so they can extend it while it is still on the board.
   *
   * WHY IT EXISTS. Listings expire 60 days after they go live
   * (`DEFAULT_LISTING_LIFETIME_DAYS`). `HousingDirectoryService.browse` and
   * `.detail` already filter on `expires_at > now()`, so the home vanishes from
   * public browse the moment it lapses, and the midnight sweep
   * (`HousingListingExpirySweeperService`) only persists that state, silently.
   * Every existing signal is either neutral (a flat "Expires {date}" line) or
   * post-mortem (an "Expired" pill and hint), and all of them require the owner
   * to open My Listings. There was no pre-expiry warning of any kind.
   *
   * FIRES ONCE PER LISTING LIFETIME, guarded by
   * `housing_listings.expiry_warning_sent_at`, which `renew()` clears so an
   * extended listing warns again at the end of its new term. Same
   * once-per-lifetime shape as `membership_cards.expiry_warning_sent_at` and
   * `events.nearly_full_notified_at`.
   *
   * NO ACTOR: the platform reporting the clock. Always delivered, because it is
   * a deadline on the member's own content and there is no other channel.
   *
   * PAYLOAD: `{ source: 'housing', slug, title, expiresAt }`.
   *
   * See migration `AddHousingLifecycleNotificationTypes1817000000000` and
   * `AddHousingListingExpiryWarningSentAt1817010000000`.
   */
  HousingListingExpiring = 'housing_listing_expiring',

  /**
   * The verdict on a forum thread its AUTHOR sent to review
   * (`CreateThreadDto.submitForReview`), written by
   * `ForumThreadsService.reviewThread`.
   *
   * WHY IT EXISTS. A thread held back for review is invisible to every
   * member-facing read path until somebody approves it, so until this value the
   * author had no channel for the answer at all: their thread simply stayed
   * dark, and the only way to learn it had been approved (or that it never
   * would be) was to reopen its own link and read the state off the page.
   *
   * FIRES AT MOST ONCE PER THREAD. `reviewThread` refuses any thread that is
   * not still `pending`, so a second decision cannot be made and a second row
   * cannot be written.
   *
   * NO ACTOR, deliberately: the bell never names which moderator decided,
   * matching `HousingJoinDecided` and every other staff-triage verdict. Naming
   * them turns a review into a person for the author to answer, and the queue
   * exists so a sensitive thread is READ before it is published, not so its
   * reader is exposed. With no actor passed to `create`, no block or mute can
   * swallow it either.
   *
   * ALWAYS DELIVERED (group 4, "a decision on something you asked for") and it
   * DOES push, unlike the report types: the answer lands whenever a moderator
   * reaches the queue, which can be days later and is never a moment the author
   * is watching for.
   *
   * PAYLOAD: `{ source: 'forum', threadSlug, title, decision, reviewNote }`,
   * where `decision` is `approved` | `rejected` and `reviewNote` is the
   * moderator's optional word to the author. Nothing about the thread's own
   * body rides along: it is the author's text and they are holding it.
   *
   * See migration `AddForumThreadReviewedNotificationType1817320000000`.
   */
  ForumThreadReviewed = 'forum_thread_reviewed',
  /**
   * PRD-334. A group owner or admin added this member to a group conversation,
   * either when the group was created or later through "Add members". Written
   * by `GroupNotificationsListener` on `GROUP_MEMBERS_ADDED`, one row per added
   * member, after the membership has committed.
   *
   * WHY IT EXISTS. Being added used to be silent outside the Messages inbox: the
   * group appeared in the list, but no bell row and no push told the member
   * somebody had put them in a room with other people. Consent-sensitive by
   * nature, so the member hears about it the moment it happens.
   *
   * MEMBER-DRIVEN. `actorId` is the adder, passed to `createForRecipients` so a
   * recipient who blocked or muted them gets no row (and so no push).
   *
   * CATEGORY `NewMessages`: it is messaging activity, and a member who turned
   * message alerts down has asked for exactly this kind of buzz to stop.
   *
   * PAYLOAD: `{ source: 'message', conversationId, groupTitle, actorId }`.
   * `source` + `conversationId` build the `/messages?c=<conversationId>` deep
   * link on both the bell and the push.
   *
   * See migration `AddGroupAddedNotificationType1818700000000`.
   */
  GroupAdded = 'group_added',
  /**
   * PRD-353. Sent to a member when an owner/admin's add cannot seat them
   * directly and becomes an invite instead: their own `group_add_policy` is
   * `invite_only`, or they have a prior left/removed row in that exact group
   * (never silently re-seated). Written off `GROUP_INVITE_CREATED`, the same
   * shape `GroupAdded` uses.
   *
   * MEMBER-DRIVEN. `actorId` is the inviter, so a recipient who blocked or
   * muted them gets no row, mirroring `GroupAdded`.
   *
   * CATEGORY `NewMessages`, same reasoning as `GroupAdded`: this is messaging
   * activity, and the member who turned message alerts down asked for this
   * buzz to stop too. The invite itself still appears on `GET /group-invites`
   * regardless.
   *
   * PAYLOAD: `{ source: 'message', conversationId, groupTitle, actorId }`,
   * mirroring `GroupAdded`. The bell deep-links to the Messages Requests tab
   * rather than the conversation itself, since the recipient is not yet a
   * participant.
   *
   * See migration `AddGroupConsentInvitesAndDissolve1819000000000`.
   */
  GroupInvite = 'group_invite',
  /**
   * Persona creator handoff (Phase 2, option A). Sent to every remaining
   * member of a persona (`subprofile_members`) when its creator role
   * transfers to the longest-standing co-owner, whether that happens because
   * the creator left (`SubprofileMembershipService.leave`) or their account
   * was erased (`handOverCreatedPersonasFor`). The orphan repair migrations
   * (`1821500400000` and its rerun `1821700000000`) hand orphaned personas
   * over and send none. Written by
   * `NotificationsListener.onSubprofileCreatorChanged` off
   * `SUBPROFILE_CREATOR_CHANGED`.
   *
   * NO ACTOR, deliberately, and no `actorId` argument at the emit site: this
   * must reach every remaining member regardless of a block or mute between
   * any of them and the departing creator, the same reasoning
   * `CommunityOwnershipTransferred` and `ModerationOutcome` already carry. The
   * departing creator is never named in the payload either, matching the
   * product decision to keep this focused on the role change itself.
   *
   * ONE VALUE, TWO ROWS PER TRANSFER. The successor gets `isYou: true`, every
   * other remaining member gets `isYou: false`, so the copy can read "You are
   * now the creator of X" for one recipient and "Ana is now the creator of X"
   * for the rest, from the same enum member.
   *
   * PAYLOAD: `{ subprofileName, newCreatorName, isYou }`. `subprofileName` and
   * `newCreatorName` are read back so the row is complete without a second
   * lookup; neither is member-authored prose, both are already public on the
   * persona's own page. Governance of a persona you co-own, matching
   * `SubprofileDeleted`/`SubprofileMemberRemoved` directly above:
   * always-delivered, no `NotificationPreferenceCategory`.
   *
   * See migration `AddSubprofileCreatorChangedNotificationType1821500300000`.
   */
  SubprofileCreatorChanged = 'subprofile_creator_changed',
  // Go together (design spec 2026-09-28). Payloads carry eventId, eventSlug,
  // eventTitle and, where relevant, groupId, conversationId, isFinal,
  // mergeOfferGroupId, actorId.
  GoTogetherPairInvite = 'go_together_pair_invite',
  GoTogetherGroupReady = 'go_together_group_ready',
  GoTogetherUnmatched = 'go_together_unmatched',
  GoTogetherMemberLeft = 'go_together_member_left',
  GoTogetherMeetAgain = 'go_together_meet_again',
  GoTogetherMutual = 'go_together_mutual',
  /**
   * PRD-433. The platform's word to a member about a business listing they
   * SUGGESTED, the kind the platform holds (`owner_id IS NULL`,
   * `suggested_by_user_id` set). Written by `ListingsService` from the single
   * and bulk status paths and the single and bulk removal paths, once the
   * moderator's change has committed, and by `askQuestion`, where the row IS
   * the moderator's question. Before these, the acting moderator's
   * personal account sent the suggester a plain-English DM, which reached a
   * Portuguese-speaking member in English, from a stranger, with no link.
   *
   * `ListingSuggestionLive`: it went live. Payload
   * `{ source: 'listing', listingSlug, listingName }`, so the row opens the
   * public directory page. `ListingApproved` stays owner-only, because its copy
   * says "your listing" and a suggester holds nothing.
   *
   * `ListingSuggestionNeedsInfo`, `ListingSuggestionSentBack`,
   * `ListingSuggestionRemoved`: a moderator moved it to `question`, moved it
   * back to `review`, or deleted it. Payload
   * `{ source: 'listing', listingRef, listingName, reason? }`. No slug: none of
   * the three has a public page to open, so the row opens the contact form
   * prefilled for a correction to `listingRef`, which is also how a suggester
   * answers "needs more information". `reason` is the moderator's optional
   * word to the member, the same text the DM used to append; on a
   * `ListingSuggestionNeedsInfo` written by `askQuestion` it is the question.
   *
   * NO ACTOR, matching `ListingApproved` and every other staff decision: the
   * bell never names which moderator acted. Always delivered (group 4, a
   * decision on something you sent in) and bell-only, like `ListingApproved`.
   * Owners keep their existing DM path unchanged.
   *
   * See migration `AddListingSuggestionNotificationTypes1824100000000`.
   */
  ListingSuggestionLive = 'listing_suggestion_live',
  ListingSuggestionNeedsInfo = 'listing_suggestion_needs_info',
  ListingSuggestionSentBack = 'listing_suggestion_sent_back',
  ListingSuggestionRemoved = 'listing_suggestion_removed',
  /**
   * Funding & Grants (design spec 2026-10-05).
   *
   * `FundingDeadlineSoon`: a member saved an open call and it closes in 7 days
   * or tomorrow, by Lisbon calendar day (`FundingDeadlineReminderService`, a
   * daily 09:00 Lisbon sweep). Payload
   * `{ source: 'forum', threadSlug, threadTitle, deadline, stage: '7d' | '1d' }`.
   *
   * `FundingDeadlineChanged`: a call the member saved moved its deadline
   * (`FundingDeadlineChangedListener`). Payload
   * `{ source: 'forum', threadSlug, threadTitle, deadline }`.
   *
   * No actor on either: the call's own clock is speaking. In-app only.
   *
   * See migration `AddFundingNotificationTypes1828600200000`.
   */
  FundingDeadlineSoon = 'funding_deadline_soon',
  FundingDeadlineChanged = 'funding_deadline_changed',
  /**
   * A persona's connected podcast feed brought in new episodes that are
   * waiting for review (persona feed import). Written to EVERY member of the
   * persona (creator and accepted co-owners) by the scheduled sync in
   * `SubprofileFeedsService`, only when a check found new episodes that are
   * still PENDING. Never on the first connect (the owner is looking at the
   * import right then), never on a manual sync (same reason), and never for
   * episodes an `autoPublish` feed published straight away: those reach
   * followers through the ordinary `PersonaUpdate` path instead.
   *
   * Payload `{ subprofileId, subprofileName, subprofileSlugOrHandle, feedId,
   * feedTitle, newItemCount }`. `feedTitle` is the show's own public
   * `<channel><title>`; no episode text rides along.
   *
   * NO ACTOR: the platform's scheduler did this, not a member. BUNDLES on
   * `subprofileId`, so three feeds on one persona syncing inside the bundling
   * window leave one unread row. Gated by the owner-facing `personas`
   * category, alongside `SubprofileCoOwnerJoined`. Bell-only (no push), like
   * the other owner-facing persona types.
   *
   * See migration `AddPersonaImportReadyNotificationType1827800200000`.
   */
  PersonaImportReady = 'persona_import_ready',
  /**
   * DES-417. Every step of the safe-space review process, told to the member
   * it concerns: a nominator whose nomination was acknowledged, declined or
   * awarded; a venue owner whose badge was awarded, paused or restored; a
   * member whose flag opened a review or was resolved; and moderators when
   * the review queue runs past its deadlines. Written only by
   * `SafeSpaceNotifierService.tell`.
   *
   * Payload `{ source: 'safe-space', action, audience, placeName?, reason?,
   * listingSlug? }`. `action` is a `SafeSpaceNotificationActionCode`,
   * `audience` (`nominator` | `owner` | `flagger` | `staff`) picks the
   * sentence, and the frontend writes every word of the copy in the member's
   * own language from those codes.
   *
   * NO ACTOR, which is what keeps a flagger anonymous to the owner. Always
   * delivered (group 4, a decision on something you asked for or own).
   * These rows used to ride on `ModerationOutcome` with an English sentence,
   * which made a nomination thank-you read like a sanction.
   *
   * See migration `AddSafeSpaceReviewNotificationType1829500400000`.
   */
  SafeSpaceReview = 'safe_space_review',
  /**
   * PRD-408. A forum thread's author credited this member as its co-author
   * (`forum_thread.co_author_id`). Written by
   * `ForumThreadsService.notifyCoAuthorOfCredit` as part of the thread's
   * fan-out, so a scheduled or pending-review thread tells its co-author on
   * the instant it becomes visible and the link always opens a thread they can
   * read. The thread page carries the "remove my name" action, which is the
   * member's opt-out.
   *
   * MEMBER-DRIVEN, WITH NO MUTE GATE. A block between the pair is refused at
   * credit time and drops the credit later (`ForumCoAuthorBlockListener`), and
   * the emit site holds the row to the thread's readers. It passes NO
   * `actorId` argument to `create`, because that argument would only add the
   * mute gate, and a mute must not silence the notice a member's opt-out
   * depends on. The payload names the author (`actorId`) only when the byline
   * shows them: an anonymous thread or a QueerPulse Official one leaves the
   * key out and the row reads as "You were credited".
   *
   * ALWAYS DELIVERED: this row is how a member learns their name is on
   * somebody else's thread, and the removal it points to depends on it. In-app
   * only (no push).
   *
   * PAYLOAD: `{ source: 'forum', threadSlug, threadTitle, actorId? }`.
   *
   * See migration `AddForumCoAuthorCreditNotificationType1830000000000`.
   */
  ForumCoAuthorCredit = 'forum_co_author_credit',

  /**
   * Studio v2. A persona this member follows put out a Studio release.
   *
   * ONCE PER RELEASE. `StudioReleaseAlertsListener` claims
   * `studio_releases.followers_notified_at` with one conditional update, so
   * a republish, a restore after a takedown or a repeated event sends
   * nothing more. Only followers holding a Studio grant receive it, and the
   * persona's own creator and co-owners are left out.
   *
   * NO ACTOR IN THE PAYLOAD, like `PersonaUpdate`: the fan-out passes the
   * persona owner's id to `createForRecipients` for block and mute filtering
   * only, and this type appears under no key in `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES on `subprofileId` and answers to the `persona_follows` category
   * in both channels.
   *
   * PAYLOAD: `{ subprofileName, subprofileSlugOrHandle, subprofileId,
   * releaseId, releaseTitle, releaseType }`.
   *
   * See migration `AddStudioV2EnumValues1831500200000`.
   */
  StudioReleasePublished = 'studio_release_published',

  /**
   * Studio open demo pages (`QUEERPULSE-STUDIO-OPEN-DEMO-PAGES-DESIGN-2026-10-13.md`,
   * section 5.3). Sent to a Studio release's owners, the persona's creator
   * and every co-owner, when staff take the release down.
   *
   * NO ACTOR, in the payload or as the block and mute argument, following
   * `CommunityPostRemoved`: the bell names no staff member, and an owner who
   * blocked that person still hears about their own release.
   *
   * ALWAYS DELIVERED (group 1 of `ALWAYS_DELIVERED_NOTIFICATION_TYPES`) and
   * IN-APP ONLY: a lock screen reading "<title> was taken down" would tell
   * anyone nearby which artist persona this member runs.
   *
   * PAYLOAD: `{ releaseId, releaseTitle }`. The takedown reason stays off
   * it; owners read the reason on the release page the bell opens
   * (`/studio/album?id=<releaseId>`). Unbundled: one row per takedown.
   *
   * See migration `AddStudioTakedownNotificationTypes1831700200000`.
   */
  StudioReleaseTakenDown = 'studio_release_taken_down',

  /**
   * Studio open demo pages. Sent to the same owners when staff decide the
   * artist's dispute about a takedown: upheld (the release is back) or
   * rejected. Same posture as `StudioReleaseTakenDown`: no actor, always
   * delivered, in-app only, unbundled.
   *
   * PAYLOAD: `{ releaseId, releaseTitle, outcome }`, with `outcome` one of
   * `upheld` and `rejected`. The staff reply stays off it; owners read the
   * reply on the release page.
   *
   * See migration `AddStudioTakedownNotificationTypes1831700200000`.
   */
  StudioReleaseDisputeDecided = 'studio_release_dispute_decided',

  /**
   * Studio discovery. A release credited a persona this member runs on one
   * of its tracks, and the credit waits for an answer in the credits inbox.
   *
   * RECIPIENTS: members of the credited persona who hold a Studio grant, the
   * requesting member left out. A request a block silences is stored and
   * reaches nobody the block covers.
   *
   * NO ACTOR IN THE PAYLOAD, like `PersonaUpdate`: the requesting member's id
   * reaches `createForRecipients` for block and mute filtering only, and this
   * type appears under no key in `ACTOR_PAYLOAD_KEY`. The row names personas.
   *
   * BUNDLES on `creditedSubprofileId` and answers to the `personas` category
   * in both channels, beside `SubprofileInvite`.
   *
   * PAYLOAD: `{ creditId, creditedSubprofileId, creditedPersonaName,
   * creditedPersonaHandle, requestingPersonaName, requestingPersonaHandle,
   * trackId, trackTitle, releaseId, releaseTitle, role }`.
   *
   * See migration `AddStudioCreditNotificationTypes1831800100000`.
   */
  StudioCreditRequested = 'studio_credit_requested',

  /**
   * Studio discovery. A persona accepted the credit a release this member
   * runs gave it.
   *
   * RECIPIENTS: members of the requesting persona who hold a Studio grant,
   * the accepting member left out. The accepting member's id reaches
   * `createForRecipients` for block and mute filtering only; no
   * `ACTOR_PAYLOAD_KEY` entry. A decline sends nothing.
   *
   * BUNDLES on `trackId` and answers to the `personas` category.
   *
   * PAYLOAD: `{ creditId, requestingSubprofileId, requestingPersonaName,
   * creditedPersonaName, creditedPersonaHandle, trackId, trackTitle,
   * releaseId, releaseTitle, role }`.
   *
   * See migration `AddStudioCreditNotificationTypes1831800100000`.
   */
  StudioCreditAccepted = 'studio_credit_accepted',

  /**
   * Studio v3. A persona of a Studio artist kind this member follows posted an
   * update (`subprofile_posts`).
   *
   * At most the first three posts of a persona in any 24 hours alert, and
   * only while the persona is published, open, present and clear of a
   * moderator takedown. Edits never alert. The persona's creator and
   * co-owners are left out.
   *
   * NO ACTOR IN THE PAYLOAD, like `PersonaUpdate`: the fan-out passes the
   * persona owner's id to `createForRecipients` for block and mute
   * filtering only, and this type appears under no key in
   * `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES on `subprofileId` and answers to the `persona_follows`
   * category in both channels.
   *
   * PAYLOAD: `{ subprofileName, subprofileSlugOrHandle, subprofileId,
   * postId, excerpt }`.
   *
   * See migration `AddStudioArtistToolsEnumValues1832000000000`.
   */
  PersonaPost = 'persona_post',

  /**
   * Studio artist kinds. A podcast show of a persona this member follows
   * published a new episode.
   *
   * ONCE PER EPISODE. `StudioEpisodeAlertsListener` claims
   * `studio_tracks.followers_notified_at` with one conditional update. A
   * show publish stamps that column on every episode it carries, so the
   * show's own `StudioReleasePublished` alert covers them and they send
   * nothing more. Only followers holding a Studio grant receive it, and the
   * persona's creator and co-owners are left out.
   *
   * NO ACTOR IN THE PAYLOAD, like `StudioReleasePublished`: the fan-out
   * passes the persona owner's id to `createForRecipients` for block and
   * mute filtering only, and this type appears under no key in
   * `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES on `releaseId` (one row per show) and answers to the
   * `persona_follows` category in both channels.
   *
   * PAYLOAD: `{ subprofileName, subprofileSlugOrHandle, subprofileId,
   * releaseId, trackId, releaseTitle, trackTitle }`.
   *
   * See migration `AddStudioArtistKindEnumValues1833000000000`.
   */
  StudioEpisodePublished = 'studio_episode_published',

  /**
   * Collaborative playlists. The owner of a member-credited Studio playlist
   * invited this member to edit it. The member answers on the playlist page
   * (`/studio/collection?id=<playlistId>`).
   *
   * ACTOR: the owner, under `actorId` (`ACTOR_PAYLOAD_KEY`), passed to
   * `createForRecipients` for block and mute filtering too.
   *
   * Unbundled, `invitations` category, pushes.
   *
   * PAYLOAD: `{ playlistId, playlistName, actorId }`.
   *
   * See migration `AddStudioPlaylistEditorNotificationTypes1833100000000`.
   */
  StudioPlaylistEditorInvite = 'studio_playlist_editor_invite',

  /**
   * Collaborative playlists. The invited member accepted. Sent to the
   * owner; the actor is the member who answered. Unbundled, `invitations`,
   * bell only. PAYLOAD: `{ playlistId, playlistName, actorId }`.
   *
   * See migration `AddStudioPlaylistEditorNotificationTypes1833100000000`.
   */
  StudioPlaylistEditorInviteAccepted = 'studio_playlist_editor_invite_accepted',

  /**
   * Collaborative playlists. The invited member declined. Same shape and
   * posture as the acceptance.
   *
   * See migration `AddStudioPlaylistEditorNotificationTypes1833100000000`.
   */
  StudioPlaylistEditorInviteDeclined = 'studio_playlist_editor_invite_declined',

  /**
   * Collaborative playlists. The owner of a persona-credited playlist picked
   * this co-owner of the persona as an editor. Co-owners already share the
   * persona, so there is nothing to accept.
   *
   * ACTOR: the owner, under `actorId`. Unbundled, `personas` category,
   * pushes. PAYLOAD: `{ playlistId, playlistName, personaName, actorId }`.
   *
   * See migration `AddStudioPlaylistEditorNotificationTypes1833100000000`.
   */
  StudioPlaylistEditorAdded = 'studio_playlist_editor_added',

  /**
   * Studio safety and moderation. Our team accepted a copyright claim about
   * a track of a persona this member runs, so the track is offline for
   * listeners while the claim is reviewed.
   *
   * RECIPIENTS: the persona's creator and every co-owner, resolved at send
   * time (`TRACK_NOTICE_SQL`). NO ACTOR and nothing about the claimant:
   * `createForRecipients` gets no actor id and the payload names the claim
   * and the track only.
   *
   * ALWAYS DELIVERED and IN-APP ONLY, like `StudioReleaseTakenDown`: a lock
   * screen naming the track would tell anyone nearby which persona the
   * member runs. Unbundled.
   *
   * PAYLOAD: `{ claimId, trackId, releaseId, trackTitle }`.
   *
   * See migration `AddStudioSafetyEnumValues1834000000000`.
   */
  StudioCopyrightClaimAccepted = 'studio_copyright_claim_accepted',

  /**
   * Studio safety. Our team declined the member's own copyright claim at
   * the first check. To the claimant alone; always delivered, in-app only,
   * unbundled, no actor.
   *
   * PAYLOAD: `{ claimId, trackTitle }`. The staff note stays on the claim.
   */
  StudioCopyrightClaimDeclined = 'studio_copyright_claim_declined',

  /**
   * Studio safety. The artist sent a counter-notice to the member's claim.
   * To the claimant alone; always delivered, in-app only, unbundled, no
   * actor. Nothing names the artist's member.
   *
   * PAYLOAD: `{ claimId, trackTitle }`. The counter-notice stays on the
   * claim.
   */
  StudioCopyrightClaimCountered = 'studio_copyright_claim_countered',

  /**
   * Studio safety. Our team upheld or rejected a claim. Two writes under one
   * type: one to the claimant, one to the track's owners, each row naming
   * its audience in `recipientRole`. Always delivered, in-app only,
   * unbundled, no actor.
   *
   * PAYLOAD: owner rows `{ claimId, trackId, releaseId, trackTitle, outcome,
   * recipientRole: 'owner' }`; claimant rows `{ claimId, trackTitle,
   * outcome, recipientRole: 'claimant' }`, and `toClientPayload` drops a
   * track or release id from any row that is not an owner row.
   */
  StudioCopyrightClaimDecided = 'studio_copyright_claim_decided',

  /**
   * Studio safety. The claimant withdrew an accepted or countered claim, so
   * the track may be back online. To the track's owners; always delivered,
   * in-app only, unbundled, no actor. A submitted claim withdraws silently.
   *
   * PAYLOAD: `{ claimId, trackId, releaseId, trackTitle }`.
   */
  StudioCopyrightClaimWithdrawn = 'studio_copyright_claim_withdrawn',

  /**
   * Studio safety. Our team marked a track explicit or added a content
   * warning to it. To the track's owners, only when the action changed the
   * track; always delivered, in-app only, unbundled, no actor.
   *
   * PAYLOAD: `{ trackId, releaseId, trackTitle, change }`, `change` one of
   * `explicit` and `content_warning`.
   */
  StudioTrackMarked = 'studio_track_marked',

  /**
   * Meet the team. A listing's managers invited a persona to join the
   * listing's team. To the persona's co-owners; no actor, unbundled. Category
   * Personas; pushed, opening the persona's Works at pane.
   *
   * PAYLOAD: `{ subprofileId, personaName, listingName, listingSlug,
   * roleLabel }`.
   *
   * Migration: `AddListingTeamNotificationTypes1835100000000`.
   */
  ListingTeamInvite = 'listing_team_invite',

  /**
   * Meet the team. A persona asked to join a listing's team. To the listing's
   * managers; no actor, unbundled. Category Listings; pushed, opening the
   * listing editor's Team section.
   *
   * PAYLOAD: `{ listingRef, listingName, personaName, personaHandle }`.
   *
   * Migration: `AddListingTeamNotificationTypes1835100000000`.
   */
  ListingTeamRequest = 'listing_team_request',

  /**
   * Meet the team. The other side answered yes, so the link is confirmed. To
   * the side that started it; no actor, unbundled. Category Listings; pushed,
   * opening that side's own surface.
   *
   * PAYLOAD: `{ initiatedBy, listingName, listingSlug, personaName,
   * personaHandle }` plus `listingRef` when `initiatedBy` is `listing` and
   * `subprofileId` when it is `persona`.
   *
   * Migration: `AddListingTeamNotificationTypes1835100000000`.
   */
  ListingTeamAccepted = 'listing_team_accepted',

  /**
   * Meet the team, members. A listing's managers invited a member to join the
   * listing's team. To the invited member only; no actor, unbundled. Category
   * Listings; pushed, opening the member's own profile at `#places`.
   *
   * PAYLOAD: `{ listingName, listingSlug, roleLabel }`.
   *
   * Migration: `AddListingTeamMemberNotificationTypes1838500100000`.
   */
  ListingTeamMemberInvite = 'listing_team_member_invite',

  /**
   * Meet the team, members. An invited member accepted. To the listing's
   * owner and active co-managers, not the accepting member; no actor,
   * unbundled. Category Listings; pushed, opening the listing editor's Team
   * section.
   *
   * PAYLOAD: `{ listingRef, listingName, listingSlug, memberName,
   * memberSlug }`.
   *
   * Migration: `AddListingTeamMemberNotificationTypes1838500100000`.
   */
  ListingTeamMemberAccepted = 'listing_team_member_accepted',

  /**
   * Studio landing page. Our team granted this member Studio access, from
   * Waiting for Studio or the member drawer.
   *
   * RECIPIENTS: the member granted access, from Waiting for Studio or the
   * member drawer, once per new grant.
   *
   * NO ACTOR IN THE PAYLOAD: the staff member who granted it is never stored,
   * and this type appears under no key in `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES: never. One grant is one row.
   *
   * PAYLOAD: `{}`.
   *
   * See migration `AddStudioLandingNotificationTypes1838100100000`.
   */
  StudioAccessGranted = 'studio_access_granted',

  /**
   * Studio landing page. Our team asked to show one of a persona's tracks on
   * the Studio page, and the request waits for an answer in the dashboard.
   *
   * RECIPIENTS: members of the release persona who hold a Studio grant.
   *
   * NO ACTOR IN THE PAYLOAD: the staff member who filed the request is never
   * stored, and this type appears under no key in `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES on `subprofileId` and answers to the `personas` category in both
   * channels, beside `StudioCreditRequested`.
   *
   * PAYLOAD: `{ previewId, subprofileId, personaName, trackTitle }`. The
   * preview id stays server-side.
   *
   * See migration `AddStudioLandingNotificationTypes1838100100000`.
   */
  StudioLandingPreviewRequested = 'studio_landing_preview_requested',

  /**
   * Studio landing page. An owner approved a track preview, and it plays on
   * the Studio page while it stays eligible.
   *
   * RECIPIENTS: members who hold a Studio grant of the release persona and of
   * each persona with an accepted credit on the track, the approver left out.
   * One fan-out per persona, release persona first; a member reached twice
   * keeps the first row only.
   *
   * NO ACTOR IN THE PAYLOAD: the approver's id reaches `createForRecipients`
   * nowhere, and this type appears under no key in `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES on `subprofileId` and answers to the `personas` category in both
   * channels, beside `StudioCreditAccepted`.
   *
   * PAYLOAD: `{ previewId, subprofileId, mainPersonaName, trackTitle }`. The
   * preview id stays server-side.
   *
   * See migration `AddStudioLandingNotificationTypes1838100100000`.
   */
  StudioLandingPreviewLive = 'studio_landing_preview_live',

  /**
   * Cinema. Our team granted this member Cinema access, from Waiting for
   * Cinema or the member drawer.
   *
   * RECIPIENTS: the member granted access, once per new grant.
   *
   * NO ACTOR IN THE PAYLOAD: the staff member who granted it is never stored,
   * and this type appears under no key in `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES: never. One grant is one row.
   *
   * PAYLOAD: `{}`.
   *
   * See migration `AddCinemaV1EnumValues1841100100000`.
   */
  CinemaAccessGranted = 'cinema_access_granted',

  /**
   * Cinema. Our team accepted or declined a film submission.
   *
   * RECIPIENTS: the member who sent the submission.
   *
   * NO ACTOR IN THE PAYLOAD: the staff member who decided is never stored,
   * and this type appears under no key in `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES: never. One decision is one row.
   *
   * PAYLOAD: `{ submissionId, filmTitle, decision: 'accepted' | 'declined' }`.
   * The note from our team is read on `/cinema/submit/mine`, never here.
   *
   * See migration `AddCinemaV1EnumValues1841100100000`.
   */
  CinemaSubmissionDecided = 'cinema_submission_decided',

  /**
   * Cinema. A film credits a persona this member runs.
   *
   * RECIPIENTS: owners and co-owners of the linked persona.
   *
   * NO ACTOR IN THE PAYLOAD: the staff member who added the credit is never
   * stored, and this type appears under no key in `ACTOR_PAYLOAD_KEY`.
   *
   * BUNDLES: never. One credit is one row. It answers to the `personas`
   * category in both channels, beside `StudioCreditRequested`.
   *
   * PAYLOAD: `{ creditId, titleSlug, filmTitle, role, subprofileId,
   * personaName }`. The persona id stays server-side.
   *
   * See migration `AddCinemaV1EnumValues1841100100000`.
   */
  CinemaCredited = 'cinema_credited',

  /**
   * Studio purchases. A buyer filed a payment claim on an item of a persona
   * this member runs, and it waits for an answer in "Sales".
   *
   * RECIPIENTS: members of the persona who hold a Studio grant, no member
   * left out.
   *
   * NO ACTOR IN THE PAYLOAD (no `actorId`), so neither a mute nor a later
   * block silences a payment record. The buyer is never named.
   *
   * BUNDLES on `subprofileId` and answers to the `personas` category in both
   * channels, beside `SubprofileInvite`.
   *
   * PAYLOAD: `{ purchaseId, subprofileId, artistName, itemKind, itemTitle,
   * amountCents }`. The purchase id stays server-side.
   *
   * See migration `AddStudioPurchaseNotificationTypes1838000100000`.
   */
  StudioPurchaseClaimed = 'studio_purchase_claimed',

  /**
   * Studio purchases. The artist confirmed the payment, so the item is the
   * buyer's.
   *
   * RECIPIENTS: the buyer.
   *
   * NO ACTOR IN THE PAYLOAD (no `actorId`), so neither a mute nor a later
   * block silences a payment record.
   *
   * UNBUNDLED and always delivered.
   *
   * PAYLOAD: `{ purchaseId, artistName, itemKind, itemTitle }`.
   *
   * See migration `AddStudioPurchaseNotificationTypes1838000100000`.
   */
  StudioPurchaseConfirmed = 'studio_purchase_confirmed',

  /**
   * Studio purchases. The artist declined the payment claim.
   *
   * RECIPIENTS: the buyer.
   *
   * NO ACTOR IN THE PAYLOAD (no `actorId`), so neither a mute nor a later
   * block silences a payment record.
   *
   * UNBUNDLED and always delivered.
   *
   * PAYLOAD: `{ purchaseId, artistName, itemKind, itemTitle, declineReason }`.
   * The decline note stays off the bell and the push; the buyer reads it in
   * "Your purchases".
   *
   * See migration `AddStudioPurchaseNotificationTypes1838000100000`.
   */
  StudioPurchaseDeclined = 'studio_purchase_declined',

  /**
   * Studio purchases. A payment claim lapsed unanswered (the expiry cron) or
   * was closed when the persona unlinked.
   *
   * RECIPIENTS: the buyer.
   *
   * NO ACTOR IN THE PAYLOAD (no `actorId`), so neither a mute nor a later
   * block silences a payment record.
   *
   * UNBUNDLED and always delivered; in-app only, with no push.
   *
   * PAYLOAD: `{ purchaseId, artistName, itemKind, itemTitle }`.
   *
   * See migration `AddStudioPurchaseNotificationTypes1838000100000`.
   */
  StudioPurchaseExpired = 'studio_purchase_expired',

  /**
   * Leads. Somebody else put this staff member in charge of a lead.
   *
   * RECIPIENTS: the staff member someone else put in charge of a lead.
   *
   * ACTOR: `assignedById`, resolved for the bell. The emit site passes no
   * `actorId` argument, so a mute never silences it while a block hides the
   * row at read time.
   *
   * PAYLOAD: `{ leadId, assignedById }` and nothing about the lead itself
   * (name, email, notes), since the bell can show on a locked phone.
   *
   * UNBUNDLED and always delivered; in-app only, with no push and no email.
   *
   * See migration `AddLeadAssignees1840300000000`.
   */
  LeadAssigned = 'lead_assigned',

  /**
   * One Cultural Production task that somebody else assigned to a staff member
   * (the assign route or creating a task with assignees).
   *
   * RECIPIENTS: each assignee other than the caller.
   *
   * ACTOR: `assignedById`, resolved for the bell. The emit site passes no
   * `actorId` argument, so a mute never silences it while a block hides the
   * row at read time.
   *
   * PAYLOAD: `{ taskId, taskTitle, assignedById }`; the bell forwards the task
   * id and title only. The title is staff content shown to staff.
   *
   * UNBUNDLED and always delivered; in-app only, with no push and no email.
   *
   * See migration `AddCulturalProduction1840600000000`.
   */
  CulturalTaskAssigned = 'cultural_task_assigned',

  /**
   * A guide batch of Cultural Production tasks assigned to a staff member in
   * one action.
   *
   * RECIPIENTS: each assignee of the batch other than the caller, one row per
   * person however many tasks they received.
   *
   * ACTOR: `assignedById`, resolved for the bell. The emit site passes no
   * `actorId` argument, so a mute never silences it while a block hides the
   * row at read time.
   *
   * PAYLOAD: `{ guideId, guideTitle, taskCount, assignedById }`; the bell
   * forwards the guide id, title and task count only.
   *
   * UNBUNDLED and always delivered; in-app only, with no push and no email.
   *
   * See migration `AddCulturalProduction1840600000000`.
   */
  CulturalTaskBatchAssigned = 'cultural_task_batch_assigned',

  /**
   * Community badges. A member earned one of their community's badges.
   *
   * RECIPIENTS: the member who earned the badge.
   *
   * ACTOR: none. The row is a system notice, written only for an award caused
   * by the member's own new activity or by a daily sweep crossing. History
   * awards (seeding, create, enable, a lowered threshold, the backfill) write
   * no row.
   *
   * PAYLOAD: `{ communitySlug, communityName, badgeId, badgeName, starterKey,
   * iconKey, tint }`; the bell forwards all of them.
   *
   * UNBUNDLED; in-app only, with no push and no email; suppressed only by a
   * muted community level.
   *
   * See migration `AddCommunityBadges1840700000000`.
   */
  CommunityBadgeEarned = 'community_badge_earned',

  /**
   * Community badges. A staff member sent the recipient a gift with a short
   * note.
   *
   * RECIPIENTS: the member the gift is addressed to.
   *
   * ACTOR: `senderId`, resolved for the bell. The emit site passes `actorId`,
   * so a mute of the sender silences the row and a block hides it.
   *
   * PAYLOAD: `{ communitySlug, communityName, giftId, giftKey, note,
   * senderId }`; the bell forwards the community fields, the gift id, the gift
   * key and the note.
   *
   * UNBUNDLED; in-app only, with no push and no email; suppressed only by a
   * muted community level.
   *
   * See migration `AddCommunityBadges1840700000000`.
   */
  CommunityGiftReceived = 'community_gift_received',
}

@Entity('notifications')
@Index('IDX_notifications_user_id_created_at', ['userId', 'createdAt'])
@Index('IDX_notifications_user_id_read', ['userId', 'read'])
// Serves the bundle lookup on every notification write: "does this recipient
// already have an unread row for this subject?". Partial, because only unread
// bundling rows can ever absorb anything, which keeps the index a small
// fraction of the table.
@Index('IDX_notifications_bundle', ['userId', 'bundleKey'], {
  where: '"bundle_key" IS NOT NULL AND "read" = false',
})
@Index('IDX_notifications_pushed_bundle', ['userId', 'bundleKey', 'pushedAt'], {
  where: '"pushed_at" IS NOT NULL',
})
export class Notification {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index('IDX_notifications_user_id')
  @Column({ type: 'uuid' })
  userId!: string;

  @Column({
    type: 'enum',
    enum: NotificationType,
    enumName: 'notifications_type_enum',
  })
  type!: NotificationType;

  @Column({ type: 'jsonb', default: {} })
  payload!: Record<string, unknown>;

  @Column({ type: 'boolean', default: false })
  read!: boolean;

  /**
   * The subject this row collapses same-subject events onto, or `null` for a
   * type that never bundles. See `notification-bundling.ts` for which types
   * bundle and why the key identifies the subject rather than the actor.
   */
  @Column({ type: 'varchar', length: 200, nullable: true })
  bundleKey!: string | null;

  /**
   * How many FURTHER members did the same thing to the same subject after this
   * row was written. Zero on an ordinary row, so "Ana replied" and "Ana and 39
   * others replied" are the same row shape with a different count. The actor in
   * `payload` is always the most recent one, which is why the copy names them.
   */
  @Column({ type: 'int', default: 0 })
  otherActorCount!: number;

  /**
   * When the member cleared this row from the bell dropdown with its X, or
   * `null` while it still shows there. Hiding is bell-only: the row stays on
   * the /notifications page, and `NotificationsService.hide` marks it read in
   * the same write, so the unread badge only counts rows the dropdown shows.
   * Stored on the row so the bell matches on every device.
   *
   * Optional on the type because a row this process just inserted carries no
   * value for it in memory (the column has no default to read back), so the
   * mapper treats a missing value as "shows in the bell".
   */
  @Column({ type: 'timestamptz', nullable: true })
  hiddenFromBellAt?: Date | null;

  /**
   * Set on insert, and bumped again every time this row absorbs another event,
   * so a bundle returns to the top of the feed as it grows. The feed orders on
   * this column, so it has to move; the first event's time is not kept, because
   * "when did this conversation last happen" is the useful fact and the one the
   * row's relative timestamp claims to show.
   */
  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  /**
   * When a push went out for this row's recipient, or `null` while none has.
   * The Studio new-release push stamps it to hold its one-push-per-artist-per-
   * UTC-day limit. Bundle absorption never writes it, so it survives a later
   * release folding into the row. Server-side only: no response DTO carries it.
   */
  @Column({ type: 'timestamptz', nullable: true })
  pushedAt?: Date | null;
}
