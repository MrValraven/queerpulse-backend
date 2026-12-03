import { NotificationType } from './entities/notification.entity';

/**
 * The member-facing preference categories, one per genuinely-backed toggle row
 * in the frontend's Notifications settings pane. A category groups every
 * `NotificationType` that the same toggle should silence, so the UI stays a
 * short list of intent ("gathering invites", "replies to my threads") while the
 * write path can gate any number of concrete types behind it.
 *
 * Stored as a plain string (not a Postgres enum): adding a category is then a
 * code-only change with no `ALTER TYPE` migration, and the value never has to
 * round-trip through a DB enum the way `NotificationType` does. The DTO's
 * `@IsIn(NOTIFICATION_PREFERENCE_CATEGORIES)` is the write-time guard instead.
 */
export enum NotificationPreferenceCategory {
  /** "New gathering announced" — you were invited to an event. */
  EventInvites = 'event_invites',
  /** "RSVP reminder" — the lead-time reminder before an event you're attending. */
  EventReminders = 'event_reminders',
  /** "Someone RSVP'd" / "co-host invite" — activity on gatherings you run. */
  EventActivity = 'event_activity',
  /**
   * "Last few spots" — a gathering you saved, or said maybe to, is nearly full.
   *
   * Its own category rather than a share of `EventReminders`: that one is the
   * lead-time nudge before a gathering you are ALREADY attending, and this one
   * reaches people who have not decided yet. A member who wants the reminder
   * and not the scarcity nudge (or the other way round) can have exactly that.
   */
  EventCapacity = 'event_capacity',
  /**
   * "Pulse Live": the one push when an event you are going to opens its live
   * game. Push only, so the settings row shows the push switch alone. No
   * `NotificationType` maps to it: the push is sent straight by the game.
   */
  Quizshow = 'quizshow',
  /** "New message" — a new direct message (delivered as push only, see below). */
  NewMessages = 'new_messages',
  /** "Connection request" — someone asked to connect, or accepted your request. */
  Connections = 'connections',
  /** "Reply to a thread I'm in" — forum/community replies. */
  CommunityReplies = 'community_replies',
  /** "New post in a community" — ordinary posts and shared resources. */
  CommunityPosts = 'community_posts',
  /** "Community announcements" — what an owner or mod marked as one. */
  CommunityAnnouncements = 'community_announcements',
  /** "Topics I follow" — a new post under a topic you follow. */
  TopicFollows = 'topic_follows',
  /** "Mentions" — someone @-mentioned you in a post or discussion. */
  Mentions = 'mentions',
  /** "Vouches" — someone vouched for you, or for a space you own. */
  Vouches = 'vouches',
  /** "Recognition" — XP, badges, endorsements, credits, new followers. */
  Recognition = 'recognition',
  /** "Personas" — invitations to co-own a persona and who joined one. */
  Personas = 'personas',
  /**
   * "Personas you follow" — a persona you follow published new work.
   *
   * Its own category rather than a share of `Personas`, which is about the
   * personas you RUN (an invitation to co-own one, somebody joining one). This
   * one is about somebody else's, and it is the only thing following a persona
   * ever sends you, so it is also the switch that makes following safe to try:
   * a member who wants the list without the buzz turns this off and keeps
   * every persona they follow.
   */
  PersonaFollows = 'persona_follows',
  /** "Invitations and introductions" — invites accepted, intros made. */
  Invitations = 'invitations',
  /** "Listings I manage" — questions, accepted edits, co-manager invites. */
  Listings = 'listings',
  /** "Opportunities" — job/volunteer applications, swaps, housing matches. */
  Opportunities = 'opportunities',
  /** "The magazine" — desk messages and a shipped issue. */
  Magazine = 'magazine',
}

/** Every category, in the order the settings pane lists them. */
export const NOTIFICATION_PREFERENCE_CATEGORIES = Object.values(
  NotificationPreferenceCategory,
);

/**
 * Which categories the member may toggle. Both channels default ON, so a member
 * who never opens settings keeps every notification exactly as before.
 */
export const DEFAULT_PREFERENCE_ENABLED = true;

/**
 * Maps a concrete `NotificationType` to the toggle that governs it. A type that
 * is ABSENT here has no member switch and is always delivered.
 *
 * The absent set is not an accident: see `ALWAYS_DELIVERED_NOTIFICATION_TYPES`
 * below, which names the unmutable types and the reason each one stays that way.
 * Every type a member could reasonably describe as noise now sits behind one of
 * the categories above, so turning the volume down never means leaving a
 * community; what is left unmutable is safety, account lifecycle, governance,
 * and the outcome of something the member themself asked for.
 *
 * Deliberately a `Partial`, not a total `Record`: a type added tomorrow that
 * nobody has classified yet must keep being delivered rather than fail the
 * build, and classification is a follow-up edit here plus a line in the list
 * below.
 *
 * `NewMessage` is listed so its category exists for the push path, even though
 * no in-app `new_message` row is ever written in live mode (the Messages inbox
 * is that surface); the push listener is where this category actually bites.
 */
export const NOTIFICATION_TYPE_CATEGORY: Partial<
  Record<NotificationType, NotificationPreferenceCategory>
> = {
  // --- Gatherings -----------------------------------------------------------
  [NotificationType.EventInvite]: NotificationPreferenceCategory.EventInvites,
  [NotificationType.EventReminder]:
    NotificationPreferenceCategory.EventReminders,
  [NotificationType.EventRsvp]: NotificationPreferenceCategory.EventActivity,
  [NotificationType.EventCohostInvite]:
    NotificationPreferenceCategory.EventActivity,
  [NotificationType.EventLineupInvite]:
    NotificationPreferenceCategory.EventActivity,
  // Member-sent event invites: the organiser request and the inviter's replies.
  [NotificationType.EventInviteRequest]:
    NotificationPreferenceCategory.EventActivity,
  [NotificationType.EventInviteRequestDeclined]:
    NotificationPreferenceCategory.EventActivity,
  [NotificationType.EventInviteAccepted]:
    NotificationPreferenceCategory.EventActivity,
  [NotificationType.EventLineupAccepted]:
    NotificationPreferenceCategory.EventActivity,
  [NotificationType.EventLineupDeclined]:
    NotificationPreferenceCategory.EventActivity,
  // Guest communities: the same switch as the co-host invite.
  [NotificationType.EventCommunityInvite]:
    NotificationPreferenceCategory.EventActivity,
  [NotificationType.EventCommunityInviteResponse]:
    NotificationPreferenceCategory.EventActivity,
  [NotificationType.EventNearlyFull]:
    NotificationPreferenceCategory.EventCapacity,
  // Go together. The pair invite is an invitation; the group lifecycle is the
  // same lead-time nudge as a reminder for a gathering you are attending; a
  // mutual "meet again" is a new connection.
  [NotificationType.GoTogetherPairInvite]:
    NotificationPreferenceCategory.EventInvites,
  [NotificationType.GoTogetherGroupReady]:
    NotificationPreferenceCategory.EventReminders,
  [NotificationType.GoTogetherUnmatched]:
    NotificationPreferenceCategory.EventReminders,
  [NotificationType.GoTogetherMemberLeft]:
    NotificationPreferenceCategory.EventReminders,
  [NotificationType.GoTogetherMeetAgain]:
    NotificationPreferenceCategory.EventReminders,
  [NotificationType.GoTogetherMutual]:
    NotificationPreferenceCategory.Connections,

  // --- Messages and connections --------------------------------------------
  [NotificationType.NewMessage]: NotificationPreferenceCategory.NewMessages,
  [NotificationType.ConnectionRequest]:
    NotificationPreferenceCategory.Connections,
  [NotificationType.ConnectionAccepted]:
    NotificationPreferenceCategory.Connections,
  // PRD-334. Being added to a group is messaging activity, so it answers to the
  // same "New message" switch: a member who turned message alerts down has
  // asked for this buzz to stop too. The group still appears in their inbox.
  [NotificationType.GroupAdded]: NotificationPreferenceCategory.NewMessages,
  // PRD-353. A group invite is the same messaging activity as `GroupAdded`,
  // just routed through an accept step instead of a direct seat, so it answers
  // to the same switch. The invite itself still appears on `GET
  // /group-invites` regardless of this category's push/in-app state.
  [NotificationType.GroupInvite]: NotificationPreferenceCategory.NewMessages,

  // --- Discussion -----------------------------------------------------------
  [NotificationType.ForumReply]:
    NotificationPreferenceCategory.CommunityReplies,
  [NotificationType.ForumThreadReply]:
    NotificationPreferenceCategory.CommunityReplies,
  [NotificationType.CommunityReply]:
    NotificationPreferenceCategory.CommunityReplies,
  [NotificationType.CommunityNewPost]:
    NotificationPreferenceCategory.CommunityPosts,
  [NotificationType.CommunityResourceAdded]:
    NotificationPreferenceCategory.CommunityPosts,
  [NotificationType.CommunityAnnouncement]:
    NotificationPreferenceCategory.CommunityAnnouncements,
  [NotificationType.TopicNewPost]: NotificationPreferenceCategory.TopicFollows,
  [NotificationType.Mention]: NotificationPreferenceCategory.Mentions,

  // --- Trust ----------------------------------------------------------------
  [NotificationType.VouchReceived]: NotificationPreferenceCategory.Vouches,
  // A safe-space vouch is a vouch: the same member-facing toggle governs both.
  [NotificationType.SafeSpaceVouch]: NotificationPreferenceCategory.Vouches,

  // --- Recognition ----------------------------------------------------------
  [NotificationType.XpLevelUp]: NotificationPreferenceCategory.Recognition,
  [NotificationType.BadgeEarned]: NotificationPreferenceCategory.Recognition,
  [NotificationType.PersonaEndorsed]:
    NotificationPreferenceCategory.Recognition,
  [NotificationType.PersonaFollowed]:
    NotificationPreferenceCategory.Recognition,
  [NotificationType.SubprofileCredit]:
    NotificationPreferenceCategory.Recognition,
  // Community badges and staff gifts answer to the Recognition switch. Neither
  // joins the always delivered list.
  [NotificationType.CommunityBadgeEarned]:
    NotificationPreferenceCategory.Recognition,
  [NotificationType.CommunityGiftReceived]:
    NotificationPreferenceCategory.Recognition,

  // --- Personas -------------------------------------------------------------
  [NotificationType.SubprofileInvite]: NotificationPreferenceCategory.Personas,
  [NotificationType.SubprofileCoOwnerJoined]:
    NotificationPreferenceCategory.Personas,
  // New podcast episodes waiting for review on a persona you run: about the
  // personas you RUN, so it answers to the same toggle as the two above.
  [NotificationType.PersonaImportReady]:
    NotificationPreferenceCategory.Personas,
  // Studio discovery: credit requests and acceptances are about the
  // personas you RUN, so they answer to the same toggle as the invites.
  [NotificationType.StudioCreditRequested]:
    NotificationPreferenceCategory.Personas,
  [NotificationType.StudioCreditAccepted]:
    NotificationPreferenceCategory.Personas,
  // Cinema: a film credits a persona you run, so it answers to the same
  // toggle as the Studio credit notices.
  [NotificationType.CinemaCredited]: NotificationPreferenceCategory.Personas,
  // Studio purchases: a payment claim on a persona you run answers to the
  // same toggle as the invites.
  [NotificationType.StudioPurchaseClaimed]:
    NotificationPreferenceCategory.Personas,
  // Collaborative playlists: a pick as editor of a playlist shown as a
  // persona you run, behind the same toggle.
  [NotificationType.StudioPlaylistEditorAdded]:
    NotificationPreferenceCategory.Personas,
  // Studio landing page: a track preview of a persona you run, behind the
  // same toggle. The access grant notice is an answer to something the
  // member asked for (reason 4 of the always-delivered list).
  [NotificationType.StudioLandingPreviewRequested]:
    NotificationPreferenceCategory.Personas,
  [NotificationType.StudioLandingPreviewLive]:
    NotificationPreferenceCategory.Personas,
  // Meet the team: a listing invited a persona you run to join its team.
  [NotificationType.ListingTeamInvite]: NotificationPreferenceCategory.Personas,

  // --- Personas you follow --------------------------------------------------
  // The only type a FOLLOWER ever receives, and the reason the category exists
  // separately from `Personas` above.
  [NotificationType.PersonaUpdate]:
    NotificationPreferenceCategory.PersonaFollows,
  // Studio v2: a release from a persona you follow, behind the same switch.
  [NotificationType.StudioReleasePublished]:
    NotificationPreferenceCategory.PersonaFollows,
  // Studio v3: a persona update, behind the same switch.
  [NotificationType.PersonaPost]: NotificationPreferenceCategory.PersonaFollows,
  // Studio artist kinds: a new episode of a show you follow, behind the
  // same switch.
  [NotificationType.StudioEpisodePublished]:
    NotificationPreferenceCategory.PersonaFollows,

  // --- Invitations and introductions ----------------------------------------
  [NotificationType.InviteAccepted]: NotificationPreferenceCategory.Invitations,
  [NotificationType.IntroductionMade]:
    NotificationPreferenceCategory.Invitations,
  [NotificationType.CommunityInviteReceived]:
    NotificationPreferenceCategory.Invitations,
  // Collaborative playlists: an invitation to edit a playlist and the answer
  // the owner hears back.
  [NotificationType.StudioPlaylistEditorInvite]:
    NotificationPreferenceCategory.Invitations,
  [NotificationType.StudioPlaylistEditorInviteAccepted]:
    NotificationPreferenceCategory.Invitations,
  [NotificationType.StudioPlaylistEditorInviteDeclined]:
    NotificationPreferenceCategory.Invitations,

  // --- Listings you manage --------------------------------------------------
  [NotificationType.ListingEditSuggestionAccepted]:
    NotificationPreferenceCategory.Listings,
  [NotificationType.ListingCoManagerInvite]:
    NotificationPreferenceCategory.Listings,
  [NotificationType.ListingCoManagerInviteAccepted]:
    NotificationPreferenceCategory.Listings,
  [NotificationType.ListingCoManagerInviteDeclined]:
    NotificationPreferenceCategory.Listings,
  // Meet the team: a persona asked to join a listing you manage.
  [NotificationType.ListingTeamRequest]:
    NotificationPreferenceCategory.Listings,
  // Meet the team: the other side confirmed a team link you started.
  [NotificationType.ListingTeamAccepted]:
    NotificationPreferenceCategory.Listings,
  // Meet the team, members: a listing you manage invited you to its team.
  [NotificationType.ListingTeamMemberInvite]:
    NotificationPreferenceCategory.Listings,
  // Meet the team, members: a member accepted your listing's team invite.
  [NotificationType.ListingTeamMemberAccepted]:
    NotificationPreferenceCategory.Listings,
  [NotificationType.ListingOwnerOffer]: NotificationPreferenceCategory.Listings,

  // --- Opportunities --------------------------------------------------------
  [NotificationType.JobApplication]:
    NotificationPreferenceCategory.Opportunities,
  [NotificationType.VolunteerApplicationReceived]:
    NotificationPreferenceCategory.Opportunities,
  // SEC-112. A poster named you on their opportunity's team.
  [NotificationType.VolunteerTeamInvite]:
    NotificationPreferenceCategory.Opportunities,
  // ENG-740. Someone you named on your team accepted, declined or left.
  [NotificationType.VolunteerTeamAccepted]:
    NotificationPreferenceCategory.Opportunities,
  [NotificationType.VolunteerTeamDeclined]:
    NotificationPreferenceCategory.Opportunities,
  [NotificationType.VolunteerTeamLeft]:
    NotificationPreferenceCategory.Opportunities,
  [NotificationType.BarterProposalReceived]:
    NotificationPreferenceCategory.Opportunities,
  [NotificationType.HousingListingMatch]:
    NotificationPreferenceCategory.Opportunities,
  // PRD-240. Inbound interest in a home you listed, the same shape as
  // `JobApplication` and `VolunteerApplicationReceived` above it: somebody
  // wants the thing you posted. A busy lister may legitimately want this turned
  // down, which is what makes it a category rather than always-delivered.
  //
  // Its three siblings are NOT here. `HousingViewingDecided` and
  // `HousingViewingCancelled` are always-delivered below, because they answer
  // something the recipient personally asked for and because somebody is
  // otherwise about to travel to a viewing that is not happening.
  [NotificationType.HousingViewingRequested]:
    NotificationPreferenceCategory.Opportunities,
  // Funding & Grants. A reminder about an open call the member saved, and the
  // notice that its deadline moved. Both answer a bookmark the member chose to
  // make, and somebody saving a dozen calls may want them quieter, so they sit
  // behind the same switch as the other opportunity signals.
  [NotificationType.FundingDeadlineSoon]:
    NotificationPreferenceCategory.Opportunities,
  [NotificationType.FundingDeadlineChanged]:
    NotificationPreferenceCategory.Opportunities,

  // --- The magazine ---------------------------------------------------------
  [NotificationType.MagazinePieceMessage]:
    NotificationPreferenceCategory.Magazine,
  [NotificationType.MagazineIssuePublished]:
    NotificationPreferenceCategory.Magazine,
  // PRD-121, the writer's own desk signals. Same category as the desk message
  // they already sit beside: a writer who silences "the magazine" means all of
  // it, and this deliberately invents no new toggle for three types that only
  // ever reach the handful of members who write.
  [NotificationType.MagazinePieceCommissioned]:
    NotificationPreferenceCategory.Magazine,
  [NotificationType.MagazinePieceStageChanged]:
    NotificationPreferenceCategory.Magazine,
  [NotificationType.MagazinePiecePublished]:
    NotificationPreferenceCategory.Magazine,
  // ENG-462, the pitch verdict. Same category as the desk's other writer
  // signals beside it: a writer who silences "the magazine" means the pitch
  // outcome too.
  [NotificationType.MagazinePitchPassed]:
    NotificationPreferenceCategory.Magazine,
};

/** Studio safety and moderation: the six in-app claim and track notices,
 *  in the order the enum migration adds them. None has a category, none
 *  bundles, none is pushed. */
export const STUDIO_SAFETY_NOTICE_TYPES: readonly NotificationType[] = [
  NotificationType.StudioCopyrightClaimAccepted,
  NotificationType.StudioCopyrightClaimDeclined,
  NotificationType.StudioCopyrightClaimCountered,
  NotificationType.StudioCopyrightClaimDecided,
  NotificationType.StudioCopyrightClaimWithdrawn,
  NotificationType.StudioTrackMarked,
];

/**
 * The `NotificationType`s that deliberately have NO member switch, grouped by
 * the reason. This list is documentation with teeth: it is the answer to "what
 * can this platform still put in front of me that I did not ask for?", and
 * `notification-preferences.spec.ts` asserts that nothing appears both here and
 * in `NOTIFICATION_TYPE_CATEGORY`, so a type can never be classified twice.
 *
 * A type in NEITHER place is still always delivered (see the map above). That is
 * the safe default for a decision or outcome type added after this list was
 * written, and the reason the two are not asserted to be exhaustive together.
 *
 * Four reasons, and nothing else qualifies:
 *  1. **Safety and moderation.** A moderation outcome, an appeal or report
 *     result, a ban, a security sign-in alert. The platform's word about what
 *     happened to you, always delivered.
 *  2. **Account lifecycle.** An export that is ready to download, a deletion
 *     about to finalise, promotion to full member. Time-bounded, and
 *     irreversible if missed.
 *  3. **Governance of something you belong to or run.** Your role changed, the
 *     community was archived, frozen or handed to someone else, you were removed
 *     from a roster or a shared persona.
 *  4. **A decision on something you asked for.** An application, claim,
 *     nomination or join request that was approved or declined, or a gathering
 *     you are attending that moved or was cancelled.
 */
export const ALWAYS_DELIVERED_NOTIFICATION_TYPES: readonly NotificationType[] =
  [
    // 1. Safety and moderation.
    NotificationType.ModerationOutcome,
    NotificationType.ReportFiled,
    NotificationType.CommunityReportFiled,
    NotificationType.ReportResolved,
    // PRD-289. The reporter's receipt on filing. Always delivered for the same
    // reason `ReportResolved` is: it is the platform's own word about a case
    // the member opened, and it is the only in-app record they hold until a
    // moderator closes it (up to 7 days at the low severity band). A volume
    // control that could silence it would recreate the silence this row exists
    // to end.
    NotificationType.ReportReceived,
    // PRD-240/242/244, the housing lifecycle. Four values, three reasons, all
    // of them the platform answering something the member themself started:
    //
    // `HousingViewingDecided` is the lister's yes, no or counter-offer on a
    // viewing this member asked for. Same rule as `VolunteerApplicationDecided`
    // and `JoinRequestApproved`: a decision on your own request is always
    // written. It also carries real weight beyond the words, because acceptance
    // is one of the three gates that unlock the exact address.
    //
    // `HousingViewingCancelled` is need-to-know in the `EventCancelled` sense:
    // without it somebody travels across the city to a viewing that is no
    // longer happening. No volume control may swallow that.
    //
    // `HousingJoinDecided` is staff triage on a co-op or housing-group
    // application the member filed, and until it existed there was no bell AND
    // no "my join requests" page, so silencing it would restore a dead end.
    //
    // `HousingListingExpiring` is a deadline on the member's OWN listing, and
    // the only warning that arrives before the home drops off the board. Every
    // other expiry signal is post-mortem.
    NotificationType.HousingViewingDecided,
    NotificationType.HousingViewingCancelled,
    NotificationType.HousingJoinDecided,
    NotificationType.HousingListingExpiring,
    NotificationType.AppealResolved,
    NotificationType.CommunityBanned,
    // A moderator's takedown of your post or reply (PRD-147). The platform's
    // word on an action taken against you, and the only channel that carries
    // the reason and the rule it rested on, so no content-volume category may
    // swallow it. It is not gated by the per-community `notificationLevel`
    // either: `COMMUNITY_LEVELS_WANTING` is a whitelist and this type is
    // absent from it, so a muted community still delivers it.
    NotificationType.CommunityPostRemoved,
    // Studio open demo pages: staff took a release down, or decided the
    // artist's dispute about it. The platform's word on an action taken
    // against something the member publishes, and the only place its owners
    // learn it, so no content-volume switch may swallow it.
    NotificationType.StudioReleaseTakenDown,
    NotificationType.StudioReleaseDisputeDecided,
    // Studio purchases: group 4, a decision on something the member asked for
    // (their own payment claim), and the only in-app record besides "Your
    // purchases". No volume control may swallow it.
    NotificationType.StudioPurchaseConfirmed,
    NotificationType.StudioPurchaseDeclined,
    NotificationType.StudioPurchaseExpired,
    // Studio safety and moderation: our team's word on a copyright claim or
    // a track the member runs or filed against, and the claimant's only
    // record of the counter-notice. Group 1 (safety and moderation) and
    // group 4 (a decision on something the member asked for).
    ...STUDIO_SAFETY_NOTICE_TYPES,
    NotificationType.ConcernUpdate,
    NotificationType.SecurityNewSignIn,
    // A moderation queue crossing its warning or critical threshold, and its
    // recovery notice (TS-04). Reaches platform `moderator`/`admin` accounts
    // only (a member can never receive one), and it is duty mail about the
    // platform's own published review windows. A volume control that could
    // silence it would defeat the only thing it exists to do, and the alert is
    // already deduplicated at source (one per queue per state change, not one
    // per hourly tick), so there is no volume here for a switch to control.
    NotificationType.ModerationQueueAlert,
    // An item landing in an admin review queue (one value for all twenty-six
    // queues; see `notification.entity.ts`). It is staff duty mail with no
    // member-facing switch: a member can never receive one, so there is no
    // volume here for a switch to control.
    NotificationType.AdminQueueItem,
    // A lead handed to this staff member by somebody else. Staff duty mail a
    // member can never receive: a switch that silenced it would leave a lead
    // with nobody following it up. One per assignment.
    NotificationType.LeadAssigned,
    // A Cultural Production task, or a guide batch of them, handed to this
    // staff member by somebody else. Staff duty mail a member can never
    // receive: a switch that silenced it would leave a task with nobody
    // knowing it was theirs. One per assignment, or one per person for a guide
    // batch.
    NotificationType.CulturalTaskAssigned,
    NotificationType.CulturalTaskBatchAssigned,
    // A community moderator handing platform staff a ban-evasion question
    // (PRD-31). Reaches platform `moderator`/`admin` accounts only (a member
    // can never receive one), and it is duty mail on a question somebody asked
    // the platform: a volume control that could silence it would put the case
    // back where it started, findable only by whoever happens to open the
    // queue. It arrives at most once per open escalation, so there is no volume
    // here for a switch to control.
    NotificationType.BanEvasionEscalationRaised,
    // PRD-408. Somebody put this member's name on their forum thread as its
    // co-author. A consent notice: it is how the member learns their name is
    // on somebody else's words, and the "remove my name" action it links to
    // is their opt-out, so a volume switch that silenced it would leave the
    // credit standing unseen. It arrives once per credited thread.
    NotificationType.ForumCoAuthorCredit,

    // 2. Account lifecycle.
    NotificationType.PromotedToMember,
    NotificationType.VerificationUpdate,
    NotificationType.AccountExportReady,
    NotificationType.AccountDeletionFinalWarning,
    // An operator's decision on a statutory data right. It carries the member's
    // own case reference and there is no other channel it arrives on, so it is
    // not something a volume control may swallow.
    NotificationType.DsarResolved,
    // A membership card thirty days from expiry (SUS-07). Time-bounded and
    // irreversible if missed in the plainest sense this list has: miss it and
    // the card stops working at a door, in front of people. It arrives once per
    // term, so there is no volume for a switch to control.
    NotificationType.CardExpiring,
    // A change to the member's own standing on the platform, arriving at most
    // once per grant, so there is no volume for a switch to control.
    NotificationType.AmbassadorGranted,
    NotificationType.AmbassadorRevoked,

    // 3. Governance of a community or persona you belong to.
    NotificationType.CommunityRoleChanged,
    NotificationType.CommunityMemberRemoved,
    NotificationType.CommunityOwnershipTransferred,
    // PRD-514. An ownership offer is a consent request with a 14-day
    // window, and the decline is the owner's only word on it, so neither is
    // something a volume switch may swallow.
    NotificationType.CommunityOwnershipOffered,
    NotificationType.CommunityOwnershipOfferDeclined,
    NotificationType.CommunityArchived,
    NotificationType.CommunityFrozen,
    NotificationType.CommunityUnfrozen,
    NotificationType.CommunityOwnerReviewRequested,
    NotificationType.CommunityTagRequestResolved,
    NotificationType.CommunitySpaceRequestApproved,
    NotificationType.CommunitySpaceRequestDeclined,
    // Platform staff offering a community that is struggling some help
    // (OPS-05). It reaches only the people running the room, it arrives at
    // most once until they answer it, and it is the platform reaching out
    // rather than community chatter, so there is no volume here for a switch
    // to control.
    NotificationType.CommunitySupportOffered,
    NotificationType.SubprofileDeleted,
    NotificationType.SubprofileMemberRemoved,
    // The persona creator handoff (Phase 2, option A): every remaining member
    // learns who the creator is now, when the transfer came from the creator
    // leaving or an account erasure. The orphan repair migrations
    // (`1821500400000` and its rerun `1821700000000`) send none.
    // Reaches everyone regardless of a block or mute between any of them and
    // the departing creator, so no content-volume category may swallow it.
    NotificationType.SubprofileCreatorChanged,

    // 4. A decision on something you asked for, or a gathering that changed.
    NotificationType.EventUpdated,
    NotificationType.EventCancelled,
    NotificationType.WaitlistPromoted,
    NotificationType.JoinRequestReceived,
    NotificationType.JoinRequestApproved,
    NotificationType.JoinRequestDeclined,
    NotificationType.StudioAccessGranted,
    // Cinema: the access grant and the verdict on a submission are answers to
    // something the member asked for.
    NotificationType.CinemaAccessGranted,
    NotificationType.CinemaSubmissionDecided,
    NotificationType.ListingApproved,
    NotificationType.ListingReview,
    NotificationType.ListingClaimApproved,
    NotificationType.ListingClaimDeclined,
    // PRD-433. The fate of a business listing the member suggested, the
    // suggester's twin of `ListingApproved`. It replaced a DM the member could
    // not have turned off either, it arrives once per moderator decision, and
    // with no email the bell is the whole channel. Bell-only, like
    // `ListingApproved`: none of the four is in the push switch.
    NotificationType.ListingSuggestionLive,
    NotificationType.ListingSuggestionNeedsInfo,
    NotificationType.ListingSuggestionSentBack,
    NotificationType.ListingSuggestionRemoved,
    NotificationType.WriterApplicationApproved,
    NotificationType.WriterApplicationDeclined,
    NotificationType.VolunteerApplicationDecided,
    // The verdict on a forum thread the author held back for review. It maps to
    // NO `NotificationPreferenceCategory` at all, and that is the mapping
    // decision rather than an omission: while a thread sits at `pending` it is
    // invisible to every member-facing read path, so this row is the only word
    // its author gets that their own thread is now live (or never will be). A
    // content-volume switch able to silence it would restore exactly the
    // silence it exists to end. Same reading as `VolunteerApplicationDecided`
    // directly above: a decision on something you personally asked for.
    NotificationType.ForumThreadReviewed,
    NotificationType.ChangemakerNominationApproved,
    NotificationType.ChangemakerNominationDismissed,
    // DES-417. Every step of a safe-space review: a nomination the member
    // made, a badge on the venue they own, a flag they raised, or (for staff)
    // a queue past its deadline. Each is the platform answering something the
    // recipient started or owns, it arrives once per review step, and with no
    // email the bell is the whole channel. These rows used to ride on
    // `ModerationOutcome` in group 1, so they keep its always-delivered
    // standing under their own type.
    NotificationType.SafeSpaceReview,
    NotificationType.RoadmapStatus,
    // The outcome of any non-concern intake form the member filled in, split off
    // from `ConcernUpdate` above so the copy names the form rather than calling
    // everything a concern. Same reasoning as `ConcernUpdate`: a decision on
    // something you personally sent in is always delivered.
    NotificationType.IntakeReviewed,
    // Staff closing the ban-evasion escalation this moderator raised (PRD-31).
    // It answers a question they asked by hand, one per escalation, and there
    // is no other channel it arrives on: reopening the community's own
    // escalation list is the only way to notice otherwise. It carries the fact
    // of the closure and nothing about what staff found, so there is nothing
    // here a member would want turned down.
    NotificationType.BanEvasionEscalationResolved,
    // The outcome of a partner application, a swap proposal or a resource
    // suggestion (PRD-48), routed through `SubmissionDecisionNotifier`. Group 4
    // in the plainest form this list has: a person weighed something the member
    // sent in and said yes or no. None of the three intakes has a member-facing
    // tracker page and QueerPulse sends no email, so the bell is the entire
    // channel, and it arrives once per submission.
    NotificationType.SubmissionDecided,
    // The subject of a review the member wrote has answered it in public
    // (PRD-47): a business owner, an employer, a housing lister. Group 4 read
    // one step wider, because what the member asked for here was to be heard
    // rather than to be decided about, and this is the answer.
    //
    // It arrives AT MOST ONCE PER REVIEW. Every emit site fires on the first
    // reply only and stays silent on an edit, because a reply is overwritten in
    // place and notifying per save would let the subject of a review ring the
    // reviewer's bell as often as they cared to retype it. So there is no
    // volume here for a switch to control, and the reviewer is the less
    // powerful party in the exchange: the platform owes them the one answer.
    NotificationType.ReviewReplied,
  ];

/**
 * BOTH OF THE TWO TYPES ABOVE ARE IN-APP ONLY, on purpose. Neither appears in
 * `PushNotificationListener`'s switch, so neither buzzes a phone (PRD-47/48).
 *
 * The push whitelist is not "everything unmutable". Every other decision on
 * something a member sent in is already bell-only: `intake_reviewed`,
 * `writer_application_approved`/`_declined`, `volunteer_application_decided`,
 * `listing_claim_approved`/`_declined`, `join_request_approved`/`_declined`,
 * both changemaker nomination outcomes and `listing_approved`. The four LOC-19
 * queues and `housing_listing_decision` that DO push are the minority, and they
 * push because each unblocks something a member is waiting on to act.
 *
 * `review_replied` has a second reason on top of that one. A push is the
 * subject of a review buzzing the phone of the person who reviewed them, which
 * is the more powerful party reaching the less powerful one on their lock
 * screen. A bell row they find when they next look says the same thing without
 * the reach, and the reply is public on the page either way.
 *
 * Changing this is a one-case addition to that switch plus a
 * `sendSplitByPreviewPreference` handler; it is written down here so the
 * omission reads as a decision rather than as something nobody got to.
 */

/** The category a type belongs to, or `null` when it has no member switch. */
export function categoryForType(
  type: NotificationType,
): NotificationPreferenceCategory | null {
  return NOTIFICATION_TYPE_CATEGORY[type] ?? null;
}

/** One category's per-channel state, as served to and accepted from the client. */
export interface NotificationPreferenceState {
  inApp: boolean;
  push: boolean;
}

/**
 * The full preference map: every category with its effective state (a category
 * with no stored override reports the default ON for both channels). Mirrors the
 * entity by hand — there is no global serializer (see the API-response-mapping
 * notes), and the raw row's `userId`/timestamps are never leaked.
 */
export interface NotificationPreferencesResponse {
  preferences: Record<string, NotificationPreferenceState>;
}
