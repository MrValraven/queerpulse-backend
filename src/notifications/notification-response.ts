import { toImageUrl } from '../common/image-url';
import { CommunityKind } from '../communities/entities/community.entity';
import { Profile } from '../users/entities/profile.entity';
import { Notification, NotificationType } from './entities/notification.entity';

/**
 * The member whose action triggered a notification, resolved for display so the
 * bell can name and link to them (and show their avatar) instead of an
 * anonymous "someone …". `null` for system notifications (waitlist/promotion)
 * and for any row whose actor can no longer be resolved.
 */
export interface NotificationActor {
  slug: string;
  firstName: string;
  lastName: string;
  avatarUrl: string | null;
}

/**
 * A notification as served to the client: the stored row plus the resolved
 * `actor`. Mirrors the entity 1:1 (there is no global serializer — every
 * endpoint hand-maps, see the API-response-mapping notes) and only adds `actor`.
 */
export interface NotificationResponse {
  id: string;
  userId: string;
  type: NotificationType;
  payload: Record<string, unknown>;
  read: boolean;
  createdAt: Date;
  actor: NotificationActor | null;
  /**
   * How many FURTHER members did the same thing to the same subject after this
   * row was written, so the client can render "Ana and 39 others replied" from
   * one row. `0` on an ordinary row. `actor` is always the most recent of them,
   * which is why the copy names them and counts the rest.
   */
  otherActorCount: number;
  /**
   * `true` once the member cleared this row from the bell dropdown
   * (`POST /notifications/:id/hide`). The dropdown leaves such a row out and
   * the /notifications page still lists it. Derived from the row's
   * `hiddenFromBellAt`, so the timestamp itself stays on the server.
   */
  isHiddenFromBell: boolean;
}

/**
 * Per-type payload key holding the acting member's user id. This is the same
 * per-type key `NotificationsListener` writes and `NotificationsService.create`
 * filters blocks on, reused here to resolve the actor for display.
 *
 * A missing entry (system types, or any future type) simply yields
 * `actor: null`, never an error, so the enrichment degrades gracefully. The
 * actor id in `payload` stays the source of truth: name/slug/avatar are
 * resolved fresh on every read, so a renamed member or a new avatar is never
 * stale and a changed slug never links to a dead profile.
 *
 * Exported for PRD-403: `visibleThroughActorBlocks` reads the same key per
 * type to hide a row whose actor is blocked either way at read time.
 */
export const ACTOR_PAYLOAD_KEY: Partial<Record<NotificationType, string>> = {
  [NotificationType.ConnectionRequest]: 'fromUserId',
  [NotificationType.ConnectionAccepted]: 'byUserId',
  // The voucher, resolved for the bell + push. An ANONYMOUS vouch omits
  // `voucherId` from the payload entirely (`onVouchCreated` only writes it for
  // a named vouch), so this yields `null` and the row/push read as "Someone",
  // while the listener still passes the voucher as the block/mute `actorId`
  // argument, keeping that safety gate intact.
  [NotificationType.VouchReceived]: 'voucherId',
  [NotificationType.IntroductionMade]: 'requesterId',
  [NotificationType.EventInvite]: 'inviterId',
  [NotificationType.Mention]: 'actorId',
  [NotificationType.ForumReply]: 'actorId',
  // Member-driven coverage-sweep types. The system-driven ones
  // (JoinRequestApproved/Declined, ListingApproved, ReportResolved,
  // AppealResolved, RoadmapStatus) carry no actor — the platform is telling
  // you about your own status — so they are intentionally absent here and
  // resolve to `actor: null`, exactly like PromotedToMember/WaitlistPromoted.
  [NotificationType.EventRsvp]: 'actorId',
  [NotificationType.CommunityReply]: 'actorId',
  [NotificationType.ForumThreadReply]: 'actorId',
  [NotificationType.JoinRequestReceived]: 'actorId',
  [NotificationType.JobApplication]: 'actorId',
  [NotificationType.InviteAccepted]: 'actorId',
  [NotificationType.ListingReview]: 'actorId',
  // The listing OWNER who sent the co-manager invitation, resolved for the
  // invited member's bell so the ask has a face on it.
  [NotificationType.ListingCoManagerInvite]: 'actorId',
  // The invited member, resolved for the owner's bell on their answer.
  [NotificationType.ListingCoManagerInviteAccepted]: 'actorId',
  [NotificationType.ListingCoManagerInviteDeclined]: 'actorId',
  // The offering admin, resolved for the member's bell so the offer has a
  // face on it.
  [NotificationType.ListingOwnerOffer]: 'actorId',
  // PRD-514. The owner offering the community, and the member who declined
  // it, each resolved so the row has a face on it.
  [NotificationType.CommunityOwnershipOffered]: 'actorId',
  [NotificationType.CommunityOwnershipOfferDeclined]: 'actorId',
  [NotificationType.SubprofileInvite]: 'invitedByUserId',
  [NotificationType.SubprofileCoOwnerJoined]: 'joinedUserId',
  [NotificationType.MagazinePieceMessage]: 'authorId',
  // PRD-121. The EDITOR who commissioned, moved or published the piece,
  // resolved for the writer's bell so the desk has a face on it. The emit site
  // (`MagazinePieceService.notifyWriterOfPiece`) passes the same id as
  // `create`'s `actorId` argument, so block/mute filtering applies either way.
  [NotificationType.MagazinePieceCommissioned]: 'actorId',
  [NotificationType.MagazinePieceStageChanged]: 'actorId',
  [NotificationType.MagazinePiecePublished]: 'actorId',
  // The host or co-host who posted the announcement, so the bell shows
  // whose gathering just changed and who said so (LOC-06).
  [NotificationType.EventAnnouncement]: 'actorId',
  [NotificationType.VolunteerApplicationReceived]: 'actorId',
  // SEC-112. The poster who named the member on their team.
  [NotificationType.VolunteerTeamInvite]: 'actorId',
  // ENG-740. The invitee who answered, resolved for the poster's bell.
  [NotificationType.VolunteerTeamAccepted]: 'actorId',
  [NotificationType.VolunteerTeamDeclined]: 'actorId',
  [NotificationType.VolunteerTeamLeft]: 'actorId',
  // Lineup invites. The organizer who sent the invite, resolved for the
  // performer's bell, and the performer who answered, resolved for the
  // organizer's bell. Each emit site passes the same id as `create`'s
  // `actorId` argument, so block and mute apply either way.
  [NotificationType.EventLineupInvite]: 'actorId',
  // The inviter on a request to the organisers, and the invitee on an accepted
  // reply. The declined reply names no one.
  [NotificationType.EventInviteRequest]: 'actorId',
  [NotificationType.EventInviteAccepted]: 'actorId',
  [NotificationType.EventLineupAccepted]: 'actorId',
  [NotificationType.EventLineupDeclined]: 'actorId',
  // Guest communities. The organiser who invited the community, resolved for
  // the guest team's bell, and the team member who answered, resolved for
  // the organisers' bell. Each emit site passes the same id as the trailing
  // `actorId` argument, so block and mute apply either way.
  [NotificationType.EventCommunityInvite]: 'actorId',
  [NotificationType.EventCommunityInviteResponse]: 'actorId',
  // The voucher, resolved for the bell + push. An ANONYMOUS safe-space vouch
  // omits `voucherId` from the payload entirely (the emit site only spreads it
  // for a named vouch), so this yields `null` and the row/push read as
  // "Someone" — while the emit site still passes the voucher as the block/mute
  // `actorId` argument, keeping that safety gate intact.
  [NotificationType.SafeSpaceVouch]: 'voucherId',
  // The posting member — `TopicFollowNotificationsListener` writes this
  // alongside `topicSlug`/`topicLabel`/`threadSlug`/`threadTitle`.
  [NotificationType.TopicNewPost]: 'actorId',
  // The member proposing the swap — `BarterService.createProposal` writes this
  // alongside `barterListingId`/`listingOffer`.
  [NotificationType.BarterProposalReceived]: 'actorId',
  // PRD-48. The SUBJECT of a review who publicly answered it: the business
  // owner, the employer, the housing lister. Listed here (and `SubmissionDecided`
  // deliberately is not) because this is one member answering another member in
  // public, so it is member-driven and has to sit behind the same block/mute
  // gate `ListingReview` sits behind. The actor is CONDITIONAL: a
  // MODERATOR-written reply omits `actorId` from the payload entirely, because
  // staff are never named on a public page, and on the business
  // directory so does a CO-MANAGER's reply and an owner whose public page does
  // not link their profile. Those rows yield `null` here and read as the
  // platform speaking. The block/mute gate is unaffected in every case: the
  // notifier passes the real replier as `create`'s `actorId` argument through
  // its separate `blockGateActorId` field.
  [NotificationType.ReviewReplied]: 'actorId',
  // PRD-240. The three member-driven halves of the viewing lifecycle: the
  // requester on a request, the lister on a decision, and whoever cancelled on
  // a cancellation. Each emit site passes the same id as `create`'s `actorId`
  // argument, so block and mute apply either way.
  //
  // `HousingJoinDecided` and `HousingListingExpiring` are deliberately ABSENT:
  // the first is a staff triage decision and the bell never names which admin
  // made it (matching `HousingListingDecision`), the second is the platform
  // reporting a clock. Both yield `actor: null` and read as the platform.
  [NotificationType.HousingViewingRequested]: 'actorId',
  [NotificationType.HousingViewingDecided]: 'actorId',
  [NotificationType.HousingViewingCancelled]: 'actorId',
  // PRD-334. The owner or admin who added this member to a group, the same id
  // `GroupNotificationsListener` passes as `createForRecipients`' `actorId`, so
  // the bell names them and block and mute apply.
  [NotificationType.GroupAdded]: 'actorId',
  // PRD-353. The inviter, mirroring `GroupAdded` exactly: the same id
  // `GroupNotificationsListener` passes as `actorId` for a `GROUP_INVITE_CREATED`
  // event, so the bell names them and block/mute apply the same way.
  [NotificationType.GroupInvite]: 'actorId',
  // `ForumThreadReviewed` is deliberately ABSENT, on the same rule as
  // `HousingJoinDecided` directly above: it is a staff triage verdict, and the
  // bell never names which moderator returned it. Naming them would turn a
  // review into a person for the author to answer, while the review queue
  // exists so a sensitive thread is read before it is published rather than so
  // its reader is exposed. It yields `actor: null` and reads as the platform,
  // and its emit site passes no `actorId` to `create` either, so there is no
  // block or mute gate to lose.
  // Go together. The friend who sent the pair invite, and the other member of
  // a mutual "meet again", so the bell names them and block and mute apply.
  [NotificationType.GoTogetherPairInvite]: 'actorId',
  [NotificationType.GoTogetherMutual]: 'actorId',
  // PRD-408. The thread author who credited this member as co-author. The
  // emit site spreads `actorId` only when the byline names the author, so an
  // anonymous or QueerPulse Official thread yields `null` here. The emit site
  // passes no `actorId` argument to `create` (see the type's own doc), so a
  // mute never silences this notice.
  [NotificationType.ForumCoAuthorCredit]: 'actorId',
  // Collaborative playlists. The playlist owner who invited or picked this
  // member, and the member who answered an invitation, resolved for the
  // other side's bell. Each emit site passes the same id as the trailing
  // `actorId` argument, so block and mute apply either way.
  [NotificationType.StudioPlaylistEditorInvite]: 'actorId',
  [NotificationType.StudioPlaylistEditorInviteAccepted]: 'actorId',
  [NotificationType.StudioPlaylistEditorInviteDeclined]: 'actorId',
  [NotificationType.StudioPlaylistEditorAdded]: 'actorId',
  // The staff member who made the assignment. The emit site passes no
  // `actorId` argument to `create`, so a mute never silences it.
  [NotificationType.LeadAssigned]: 'assignedById',
  // The staff member who assigned the task or the guide batch. The emit site
  // passes no `actorId` argument to `create`, so a mute never silences either.
  [NotificationType.CulturalTaskAssigned]: 'assignedById',
  [NotificationType.CulturalTaskBatchAssigned]: 'assignedById',
  // The sender of a community gift. The emit passes `actorId`, so a mute
  // silences the row and a block hides it. The badge notice has no actor.
  [NotificationType.CommunityGiftReceived]: 'senderId',
};

/** The acting member's user id for a notification, or `null` when its type
 *  carries no actor (or the payload is missing the expected id). */
export function actorIdOf(notification: Notification): string | null {
  const key = ACTOR_PAYLOAD_KEY[notification.type];
  if (!key) return null;
  const value = notification.payload?.[key];
  return typeof value === 'string' ? value : null;
}

/**
 * Routing + branch keys the client reads on almost every notification type:
 * `sourceHrefFromPayload` (frontend) reads `source` then one slug field to
 * build the deep-link. A type's own allowlist entry is UNIONED with these, and
 * a type with no entry forwards ONLY these — so a newly-added notification
 * type is safe-by-default (structural keys only) until someone lists the
 * display fields its copy needs.
 */
const COMMON_PAYLOAD_KEYS: readonly string[] = [
  'source',
  'threadSlug',
  'communitySlug',
  'postId',
  'eventSlug',
  'inviteId',
  'jobSlug',
  'listingSlug',
];

/**
 * The exact payload keys each notification type is rendered from on the client
 * (its i18n copy tokens + deep-link fields), UNIONED with `COMMON_PAYLOAD_KEYS`
 * at map time.
 *
 * This is the M6 fix: the notification `payload` is opaque jsonb written by
 * many listeners, and forwarding it verbatim (as `toNotificationResponse` once
 * did) shipped whatever any writer put there straight to the client. That is
 * what let a community post/reply `excerpt` — up to 140 chars of gated-space
 * body — reach a mention recipient (finding H3). Content-bearing keys
 * (`excerpt`, `body`, `text`, `message`, …) appear in NO entry here, so they
 * are dropped at this boundary for every type. The one deliberate exception
 * is `persona_post`, whose `excerpt` is public post text the wire contract
 * mandates, already cut to 80 characters. Raw acting-member user ids are
 * likewise not forwarded: the actor is resolved into `actor` separately.
 * The community gift `note` is forwarded because the recipient is the person it
 * was written to.
 */
const PAYLOAD_ALLOWLIST: Partial<Record<NotificationType, readonly string[]>> =
  {
    // PRD-15. The connection this row is about, so the bell can carry a real
    // Accept action instead of only deep-linking to a profile that (before
    // PRD-03) could not accept either. The id is already in the payload
    // `NotificationsListener.onConnectionRequested` writes; it was simply
    // stripped at this boundary, so the client had nothing to PATCH.
    //
    // Safe to forward: the recipient is the addressee of this very request, so
    // `PATCH /connections/:id` is a route they already hold. The requester's
    // own `requestMessage` is member-authored prose and appears in no entry
    // here, so it still cannot reach the bell.
    [NotificationType.ConnectionRequest]: ['connectionId'],
    // PRD-18, "last few spots". The gathering's own public title for the copy,
    // and how many seats are left. `seatsRemaining` is a NUMBER the copy is
    // CLDR-pluralised on, and it is absent when the host hid the attendee
    // count (`Event.showAttendeeCount`), since with a public capacity it
    // spells out the seats taken. `source` + `eventSlug` ride in COMMON_PAYLOAD_KEYS
    // and are what the deep link is built from. Nothing about who is attending
    // rides along: a roster is read on the gathering's own page, under the
    // member's own authentication.
    [NotificationType.EventNearlyFull]: ['title', 'seatsRemaining'],
    // PRD-221. `conversationId` + `messageId` are the two ids a mention written
    // inside a DM or group thread needs to become a link to the message itself
    // (`/messages?c=<conversationId>&m=<messageId>`, the deep-link contract
    // `useMessageDeepLinks` already reads). Without them a `source: 'message'`
    // mention row could build no destination at all and opened the sender's
    // profile instead of the thing they were told about.
    //
    // Safe to forward, on the same reasoning as `ConnectionRequest`'s
    // `connectionId`: both are opaque ids the recipient already holds a route
    // to. A message mention only ever reaches a PARTICIPANT of that
    // conversation (`MentionNotificationService.recipientsAllowedForSource`
    // fails closed for a `message` source), so neither id discloses a room the
    // recipient is not already in. The message's `excerpt` stays off this wire
    // like every other content-bearing key.
    [NotificationType.Mention]: [
      'entityKind',
      'entityRef',
      'conversationId',
      'messageId',
    ],
    [NotificationType.ForumReply]: ['threadTitle'],
    [NotificationType.ForumThreadReply]: ['threadTitle'],
    [NotificationType.TopicNewPost]: ['topicSlug', 'topicLabel', 'threadTitle'],
    // Funding & Grants. `threadTitle` names the call, `deadline` is the ISO
    // instant the copy renders as a Lisbon date, and `stage` (`7d` | `1d`)
    // picks the sentence. `source` and `threadSlug` ride in
    // COMMON_PAYLOAD_KEYS and build the deep link.
    [NotificationType.FundingDeadlineSoon]: [
      'threadTitle',
      'deadline',
      'stage',
    ],
    [NotificationType.FundingDeadlineChanged]: ['threadTitle', 'deadline'],
    // `actionId` (ENG-480) is the `mod_audit_logs` row id of the decision, so
    // the bell can open the appeal form on that exact decision. It is the
    // recipient's own sanction, which `POST /appeals` already accepts by id
    // only when the row names them, so it discloses nothing new.
    [NotificationType.ModerationOutcome]: ['action', 'note', 'actionId'],
    [NotificationType.ConcernUpdate]: ['status', 'category'],
    // The outcome of a non-concern intake form, read back to the member. Only
    // `status` (the terminal outcome the copy branches on) and `kind` (the
    // FORM's own name, a closed vocabulary from `INTAKE_KINDS`, which the copy
    // turns into "your playlist submission"). Everything the member actually
    // typed lives in the submission's opaque `payload` jsonb and appears in no
    // entry here, so none of it can reach the bell.
    [NotificationType.IntakeReviewed]: ['status', 'kind'],
    // The outcome of a data-subject request. `reference` is the member's OWN
    // case number, already shown to them on the data-request page when they
    // filed, and it is the only thing that tells one request from another. The
    // request's scope, its free-text detail and any operator note stay off this
    // wire: they are read behind the member's own authentication.
    [NotificationType.DsarResolved]: ['status', 'reference'],
    // The new-device sign-in alert (ID-06). Both fields are the copy's
    // interpolation tokens: the coarse server-composed device name, never the
    // raw User-Agent, and the ISO instant the frontend formats in the member's
    // own language. Without this entry the alert reaches the bell reading "a
    // device we don't recognise, recently", which is the fallback wording for a
    // broken payload rather than an answerable alert. `familyId` stays off the
    // wire: the deep link to /account/sessions needs no id, and a session
    // identifier is not something a bell payload has to carry.
    [NotificationType.SecurityNewSignIn]: ['deviceLabel', 'signedInAt'],
    // The countdown on a scheduled account deletion. `daysRemaining` is a
    // NUMBER and the copy is CLDR-pluralised on it, so without this entry the
    // row would forward no count and fall back to the vague flat string.
    [NotificationType.AccountDeletionFinalWarning]: ['daysRemaining'],
    // The countdown on a membership card about to expire (SUS-07).
    // `daysRemaining` is a NUMBER the copy is CLDR-pluralised on, `communityName`
    // names the issuer, and `canSelfRenew` decides between "renew it here" and
    // "your community issues the new one" — without it the bell would offer an
    // action the member's programme does not allow. The card's serial and its
    // scannable token stay off this wire: a notification payload is the wrong
    // place for a credential, and the member reads both on /account/cards under
    // their own authentication. `communitySlug` rides in COMMON_PAYLOAD_KEYS.
    [NotificationType.CardExpiring]: [
      'communityName',
      'daysRemaining',
      'canSelfRenew',
    ],
    [NotificationType.VerificationUpdate]: [
      'fromLevel',
      'toLevel',
      'requestedLevel',
      'decision',
      'reason',
    ],
    [NotificationType.EventUpdated]: ['changes', 'title'],
    [NotificationType.EventCohostInvite]: ['title'],
    // Lineup invites. `role` is the craft the organizer picked, for the copy:
    // the client offers a closed set of labels while the server accepts any
    // short label. The invite deep link uses
    // `inviteId` (the lineup row id) from COMMON_PAYLOAD_KEYS.
    // The host's own event title, so the bell names which event got the RSVP.
    // `actorId` stays off the wire; the actor resolves separately.
    [NotificationType.EventRsvp]: ['eventTitle'],
    // Member-sent event invites: the event title for the copy. `actorId` stays
    // off the wire; the actor resolves separately.
    [NotificationType.EventInviteRequest]: ['eventTitle'],
    [NotificationType.EventInviteRequestDeclined]: ['eventTitle'],
    [NotificationType.EventInviteAccepted]: ['eventTitle'],
    [NotificationType.EventLineupInvite]: ['role'],
    [NotificationType.EventLineupAccepted]: ['role'],
    [NotificationType.EventLineupDeclined]: ['role'],
    // Guest communities. The gathering's own title and the guest
    // community's name for the copy, plus `leadCommunityName` when the emit
    // site carried it (a private lead is left off there). `decision` picks the
    // answer's sentence. `inviteId`, `eventSlug`, `communitySlug` and `source`
    // ride in COMMON_PAYLOAD_KEYS and build `/collab-invites/:inviteId` or
    // the gathering link.
    [NotificationType.EventCommunityInvite]: [
      'eventTitle',
      'communityName',
      'leadCommunityName',
    ],
    [NotificationType.EventCommunityInviteResponse]: [
      'eventTitle',
      'communityName',
      'decision',
    ],
    // LOC-06, a host's announcement to the people coming. `title` is the
    // GATHERING's own title (announcements have none of their own), and every
    // recipient holds a live RSVP or a standing invite to it, so they already
    // read that title on the event page the row opens. `source` + `eventSlug`
    // ride in COMMON_PAYLOAD_KEYS and build the deep link. The announcement
    // `body` appears in no entry, like every content-bearing key.
    [NotificationType.EventAnnouncement]: ['title'],
    // PRD-404. The reminder names the gathering it is about: `eventTitle` is
    // the gathering's own public title for the copy, and `source` +
    // `eventSlug` build the deep link. The two routing keys also ride in
    // COMMON_PAYLOAD_KEYS; they are listed here so the reminder's full
    // contract with the client reads in one place. `eventId` and `startAt`
    // stay server-side: the copy formats no time, and the link needs no id.
    [NotificationType.EventReminder]: ['source', 'eventSlug', 'eventTitle'],
    [NotificationType.XpLevelUp]: ['level', 'name'],
    // `badgeKey` is the badge's stable catalogue id, the same one persisted in
    // `recognition_awards.badge_key`. The writer has always put it in the
    // payload; this allowlist dropped it, so the bell was left with only
    // `badgeName`, an English word from the backend catalogue that the client
    // had no way to translate. Forwarding the id lets the client resolve the
    // name itself and keeps `badgeName` as the fallback for an id its build
    // does not know. Neither field is content-bearing: a badge and its name
    // are the recipient's own, and already public on their badge case. A quiz
    // badge win also carries the badge's Portuguese name and the event title,
    // both the recipient's own (contract 9).
    [NotificationType.BadgeEarned]: [
      'badgeKey',
      'badgeName',
      'badgeNamePt',
      'eventName',
    ],
    [NotificationType.SubprofileCredit]: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'itemTitle',
      'deepLink',
    ],
    // PRD-208, new work from a persona you follow. The persona's own public
    // name and address, the title of the newest item, and how many items
    // landed in this save (a NUMBER the copy is CLDR-pluralised on).
    //
    // `itemTitle` is the item's own heading, which is public on the persona
    // page every recipient can already open, so it discloses nothing the link
    // does not. The item's DESCRIPTION and every other body-bearing field stay
    // off this wire like all content-bearing keys. So does the persona owner's
    // identity: the fan-out passes the owner id to `createForRecipients` for
    // block/mute filtering only, `PersonaUpdate` appears under no key in
    // `ACTOR_PAYLOAD_KEY`, and an unlinked persona stays pseudonymous.
    [NotificationType.PersonaUpdate]: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'itemTitle',
      'newItemCount',
      'deepLink',
    ],
    // Studio v2, a release from a persona you follow. The persona's public
    // name and address and the release's own id, title and type, all public
    // on the release page every recipient can open. `subprofileId` stays off
    // the wire (it only keys the bundle), and so does the owner.
    [NotificationType.StudioReleasePublished]: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'releaseId',
      'releaseTitle',
      'releaseType',
    ],
    // Studio v3, an update from a persona you follow. The persona's public
    // name and address, the post id and the first words of the post, all
    // readable on the persona page every recipient can open. `subprofileId`
    // keys the bundle and stays off the wire, and so does the author.
    [NotificationType.PersonaPost]: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'postId',
      'excerpt',
    ],
    // Studio artist kinds, a new episode of a show you follow. The persona's
    // public name and address, the show and the episode ids and titles, all
    // public on the show page every recipient can open. `subprofileId` stays
    // off the wire, and so does the owner.
    [NotificationType.StudioEpisodePublished]: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'releaseId',
      'trackId',
      'releaseTitle',
      'trackTitle',
    ],
    // Studio open demo pages: a takedown of the owner's own release, and
    // the decision on their dispute. The release's id (the deep link) and
    // its title, plus the two-value `outcome` for the decision. The
    // takedown reason and the staff reply are owner-only prose read on the
    // release page, so neither rides the bell.
    [NotificationType.StudioReleaseTakenDown]: ['releaseId', 'releaseTitle'],
    // Studio safety and moderation: the claim id (the claims page link) and
    // the track title for the claimant; owners also get the track and
    // release ids (the track page link). Notes, counter-notices and the
    // claimant never ride the bell.
    [NotificationType.StudioCopyrightClaimAccepted]: [
      'claimId',
      'trackId',
      'releaseId',
      'trackTitle',
    ],
    [NotificationType.StudioCopyrightClaimDeclined]: ['claimId', 'trackTitle'],
    [NotificationType.StudioCopyrightClaimCountered]: ['claimId', 'trackTitle'],
    [NotificationType.StudioCopyrightClaimDecided]: [
      'claimId',
      'trackId',
      'releaseId',
      'trackTitle',
      'outcome',
      'recipientRole',
    ],
    [NotificationType.StudioCopyrightClaimWithdrawn]: [
      'claimId',
      'trackId',
      'releaseId',
      'trackTitle',
    ],
    [NotificationType.StudioTrackMarked]: [
      'trackId',
      'releaseId',
      'trackTitle',
      'change',
    ],
    [NotificationType.StudioReleaseDisputeDecided]: [
      'releaseId',
      'releaseTitle',
      'outcome',
    ],
    // Studio discovery: a credit request on a persona the recipient runs.
    // Persona names and the requesting handle, the track and release titles
    // and the role, which the credited side reads in its inbox anyway. The
    // credit, persona, track and release ids stay server-side (the bundle
    // and the inbox link need none of them), and no member is stored.
    [NotificationType.StudioCreditRequested]: [
      'creditedPersonaName',
      'requestingPersonaName',
      'requestingPersonaHandle',
      'trackTitle',
      'releaseTitle',
      'role',
    ],
    // Studio discovery: a persona accepted a credit the recipient's release
    // gave it. `trackId` rides along for the track page link, a page every
    // recipient already opens as an owner. No member is stored.
    [NotificationType.StudioCreditAccepted]: [
      'requestingPersonaName',
      'creditedPersonaName',
      'creditedPersonaHandle',
      'trackId',
      'trackTitle',
      'releaseTitle',
      'role',
    ],
    // Studio landing page: a track preview of a persona the recipient runs.
    // The persona id is the dashboard link of a persona the recipient runs,
    // the names are already public, and no member is stored. The preview id
    // stays server-side. The access grant notice carries no payload.
    [NotificationType.StudioLandingPreviewRequested]: [
      'subprofileId',
      'personaName',
      'trackTitle',
    ],
    [NotificationType.StudioLandingPreviewLive]: [
      'subprofileId',
      'mainPersonaName',
      'trackTitle',
    ],
    // Cinema: the verdict on the recipient's own submission. The submission
    // id opens the note on the submissions page; the staff member who decided
    // is never stored. The access grant notice carries no payload.
    [NotificationType.CinemaSubmissionDecided]: [
      'submissionId',
      'filmTitle',
      'decision',
    ],
    // Cinema: a film credits a persona the recipient runs. The film slug is
    // public, the persona name is already public, and the persona id
    // (`subprofileId`) stays server-side.
    [NotificationType.CinemaCredited]: [
      'creditId',
      'titleSlug',
      'filmTitle',
      'role',
      'personaName',
    ],
    // Studio purchases: a payment claim on a persona the recipient runs. The
    // persona id rides along for the Payments link; the purchase id stays
    // server-side and the buyer is never stored.
    [NotificationType.StudioPurchaseClaimed]: [
      'subprofileId',
      'artistName',
      'itemKind',
      'itemTitle',
      'amountCents',
    ],
    // Studio purchases: the buyer's own payment record. The purchase id opens
    // "Your purchases"; the decline note stays off the bell and the push.
    [NotificationType.StudioPurchaseConfirmed]: [
      'purchaseId',
      'artistName',
      'itemKind',
      'itemTitle',
    ],
    [NotificationType.StudioPurchaseDeclined]: [
      'purchaseId',
      'artistName',
      'itemKind',
      'itemTitle',
      'declineReason',
    ],
    [NotificationType.StudioPurchaseExpired]: [
      'purchaseId',
      'artistName',
      'itemKind',
      'itemTitle',
    ],
    // Collaborative playlists: the playlist id (the deep link) and its name,
    // which the recipient can already open. A pick also names the persona
    // the playlist shows as, which the recipient co-owns.
    [NotificationType.StudioPlaylistEditorInvite]: [
      'playlistId',
      'playlistName',
    ],
    [NotificationType.StudioPlaylistEditorInviteAccepted]: [
      'playlistId',
      'playlistName',
    ],
    [NotificationType.StudioPlaylistEditorInviteDeclined]: [
      'playlistId',
      'playlistName',
    ],
    [NotificationType.StudioPlaylistEditorAdded]: [
      'playlistId',
      'playlistName',
      'personaName',
    ],
    [NotificationType.SubprofileInvite]: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'deepLink',
    ],
    [NotificationType.SubprofileCoOwnerJoined]: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'deepLink',
    ],
    // Persona feed import: new podcast episodes are waiting for review. The
    // recipient is a member of the persona, so its id and the feed's id are
    // routes they already hold (the review list is
    // `/subprofiles/:subprofileId/feeds/:feedId/entries`). `feedTitle` is the
    // show's public channel title; `newItemCount` is a NUMBER the copy is
    // CLDR-pluralised on. No episode title or description rides along.
    [NotificationType.PersonaImportReady]: [
      'subprofileId',
      'subprofileName',
      'subprofileSlugOrHandle',
      'feedId',
      'feedTitle',
      'newItemCount',
    ],
    [NotificationType.SubprofileDeleted]: ['subprofileName'],
    [NotificationType.SubprofileMemberRemoved]: ['subprofileName'],
    // The persona creator handoff (Phase 2, option A). `subprofileName` and
    // `newCreatorName` are read back so the row says which persona and who
    // the creator is now; `isYou` is the discriminator the client branches
    // its copy on ("You are now the creator of X" vs "Ana is now the creator
    // of X") for the one row shape this type writes to every remaining
    // member. Nothing about the departing creator rides along, matching the
    // enum member's own doc.
    [NotificationType.SubprofileCreatorChanged]: [
      'subprofileName',
      'newCreatorName',
      'isYou',
    ],
    // A new endorsement or follower on a persona. The recipient is the
    // persona's creator, so `subprofileName` is their own persona's name. The
    // endorser and the follower are in no payload and have no
    // `ACTOR_PAYLOAD_KEY` entry, so the row names the persona only.
    [NotificationType.PersonaEndorsed]: ['subprofileName'],
    [NotificationType.PersonaFollowed]: ['subprofileName'],
    [NotificationType.SafeSpaceVouch]: ['spaceName', 'spaceSlug'],
    // DES-417. A safe-space review step. `action` and `audience` are closed
    // codes the client picks its sentence from; `placeName` is the venue's
    // public name; `reason` is the moderator's own word to a nominator on a
    // declined nomination (moderator-authored prose written TO this recipient,
    // like `HousingListingDecision`'s `reason`). `source` and `listingSlug`
    // ride in COMMON_PAYLOAD_KEYS and build the deep link. No flagger id or
    // flag text ever rides along.
    [NotificationType.SafeSpaceReview]: [
      'action',
      'audience',
      'placeName',
      'reason',
    ],
    [NotificationType.HousingListingMatch]: ['title', 'area', 'slug'],
    // The moderator's decision on the member's OWN housing listing, plus the
    // reason they were given. `reason` is moderator-authored prose written TO
    // this recipient (the same class of value `CommunityBanned`'s `reason` and
    // `ModerationOutcome`'s `note` already forward), never member content, and
    // it is the substance of the notification: without it the bell can only say
    // "a decision was made". `slug` carries the deep link to the listing.
    [NotificationType.HousingListingDecision]: [
      'title',
      'slug',
      'decision',
      'reason',
    ],
    // PRD-240. The housing viewing lifecycle. `slug` deep-links the listing and
    // `viewingId` the row on /local/housing/viewings; `title` is the listing's
    // own public heading, so it discloses nothing the link does not.
    //
    // The requester's MESSAGE is deliberately absent from all three: it is
    // member-authored prose written TO the recipient, the same class of value
    // kept off the bell for `ReviewReplied` too, and it is already on the page
    // this row opens.
    [NotificationType.HousingViewingRequested]: ['title', 'slug', 'viewingId'],
    // `decision` is the discriminator the frontend copy branches on:
    // `accepted` | `declined` | `proposed`.
    [NotificationType.HousingViewingDecided]: [
      'title',
      'slug',
      'viewingId',
      'decision',
    ],
    [NotificationType.HousingViewingCancelled]: ['title', 'slug', 'viewingId'],
    // PRD-242. `kind` (`coop` | `group`) picks which noun the copy uses and
    // which route the deep link builds; `decision` (`accepted` | `declined`)
    // picks the sentence. `name` is the co-op or group's public display name.
    [NotificationType.HousingJoinDecided]: ['kind', 'slug', 'name', 'decision'],
    // PRD-244. `expiresAt` is an ISO date the copy renders as a deadline. It is
    // the member's OWN listing, so nothing here is another member's data.
    [NotificationType.HousingListingExpiring]: ['title', 'slug', 'expiresAt'],
    [NotificationType.WriterApplicationApproved]: ['reviewNote'],
    [NotificationType.WriterApplicationDeclined]: ['reviewNote'],
    [NotificationType.ChangemakerNominationApproved]: [
      'nomineeName',
      'reviewNote',
    ],
    [NotificationType.ChangemakerNominationDismissed]: [
      'nomineeName',
      'reviewNote',
    ],
    [NotificationType.VolunteerApplicationReceived]: ['opportunitySlug'],
    // SEC-112. The slug builds the deep link; `opportunityRole` is the
    // posting's own public role title, so the row says which opportunity.
    [NotificationType.VolunteerTeamInvite]: [
      'opportunitySlug',
      'opportunityRole',
    ],
    // ENG-740. The poster's own opportunity, so the row says which team.
    [NotificationType.VolunteerTeamAccepted]: [
      'opportunitySlug',
      'opportunityRole',
    ],
    [NotificationType.VolunteerTeamDeclined]: [
      'opportunitySlug',
      'opportunityRole',
    ],
    [NotificationType.VolunteerTeamLeft]: [
      'opportunitySlug',
      'opportunityRole',
    ],
    [NotificationType.VolunteerApplicationDecided]: [
      'status',
      'opportunitySlug',
    ],
    [NotificationType.ListingReview]: ['field'],
    // The verdict on a thread the author sent to review. `decision`
    // (`approved` | `rejected`) is the discriminator the copy branches on,
    // `title` is the author's OWN thread title so the row says which thread,
    // and `reviewNote` is the moderator's optional word to them — the whole
    // point of a rejection, and the same field `WriterApplicationDeclined` and
    // the changemaker verdicts already forward. `threadSlug` needs no entry: it
    // rides in `COMMON_PAYLOAD_KEYS` and is what the deep link is built from.
    [NotificationType.ForumThreadReviewed]: ['decision', 'title', 'reviewNote'],
    // PRD-408. The credited thread's own title, so the row says which thread.
    // `source` and `threadSlug` ride in `COMMON_PAYLOAD_KEYS` and build the
    // deep link to the thread, where the "remove my name" action lives.
    [NotificationType.ForumCoAuthorCredit]: ['threadTitle'],
    // PRD-334. `conversationId` builds the `/messages?c=<conversationId>` deep
    // link (with `source: 'message'` from `COMMON_PAYLOAD_KEYS`), the same
    // opaque id `Mention` already forwards. `groupTitle` names the group in the
    // copy; the recipient is now a participant and reads that title in their
    // own inbox, so it discloses nothing the link does not.
    [NotificationType.GroupAdded]: ['conversationId', 'groupTitle'],
    // PRD-353. Mirrors `GroupAdded` exactly (same payload shape, see
    // `NotificationType.GroupInvite`'s own doc): `conversationId` builds the
    // deep link, `groupTitle` names the group. The bell routes this one to
    // the Messages Requests tab instead of the conversation itself, since the
    // recipient is not a participant yet, but that is a client-side routing
    // choice, not an extra payload field.
    [NotificationType.GroupInvite]: ['conversationId', 'groupTitle'],
    // The verdict on a reader's story, plus the member's OWN working title so
    // the row says which one. The decider's reply note stays off the wire here
    // on purpose: it is staff-authored prose, and the member reads it on their
    // tracker card, which they fetch under their own authentication.
    [NotificationType.StorySubmissionDecided]: ['decision', 'workingTitle'],
    // The issue-shipped announcement. `issueNumber` is both the copy token and
    // the deep-link segment (`/magazine/issue/:number`) — it rides here rather
    // than in `COMMON_PAYLOAD_KEYS` because no other type uses it. Both fields
    // are desk-authored editorial headline text that went public the instant
    // the issue shipped, so neither is content this boundary has to withhold.
    [NotificationType.MagazineIssuePublished]: ['issueNumber', 'issueTitle'],
    // PRD-121, the three writer-facing desk signals. `pieceId` is the deep
    // link (the writer's own workspace, `/magazine/writer`), `title` is the
    // piece's own working title, which the writer wrote or was commissioned
    // with and already reads on every desk surface, and `stage` is the closed
    // `PieceStage` vocabulary the copy branches on. `href` on the published
    // row is the READER path the piece just went live at, so the bell can open
    // the published piece itself.
    //
    // Nothing editorial rides along: the brief, the care record, the editor's
    // notes and the draft body all appear in no entry here, so none of them
    // can reach a bell.
    [NotificationType.MagazinePieceCommissioned]: ['pieceId', 'title'],
    [NotificationType.MagazinePieceStageChanged]: ['pieceId', 'title', 'stage'],
    [NotificationType.MagazinePiecePublished]: ['pieceId', 'title', 'href'],
    // `MagazinePieceMessage` predates the three rows above and had NO entry
    // here at all, which meant `toClientPayload` kept only COMMON_PAYLOAD_KEYS
    // and silently stripped its `pieceId`. The bell has therefore been unable
    // to link an editor-to-writer message back to its piece since that type
    // shipped, which is why the frontend rendered it as the generic unknown
    // fallback. The message BODY stays absent on purpose: it is author-written
    // prose, and this allowlist is the guarantee it can never reach a bell.
    [NotificationType.MagazinePieceMessage]: ['pieceId'],
    // ENG-462, the pitch verdict. `pitchId` is the deep link (the writer's
    // tracker card), `title` is the pitch's own working title. The pass note
    // is staff-authored prose and stays on the tracker card the member reads
    // under their own authentication, the same boundary `StorySubmissionDecided`
    // draws around its own decision note.
    [NotificationType.MagazinePitchPassed]: ['pitchId', 'title'],
    // The business's own public name, for copy like "Ana asked you to help
    // manage Lux Cafe". `listingSlug` and `inviteId` already ride along in
    // `COMMON_PAYLOAD_KEYS`, which is what the accept/decline deep link is
    // built from. `listingRef` is deliberately absent: it is the key to every
    // management route, and it belongs in the invite response the member
    // fetches under their own authentication, not in a bell payload.
    [NotificationType.ListingCoManagerInvite]: ['listingName'],
    [NotificationType.ListingCoManagerInviteAccepted]: ['listingName'],
    [NotificationType.ListingCoManagerInviteDeclined]: ['listingName'],
    // Meet the team. Each payload names no member. The invite carries the
    // persona id its recipient already co-owns, and the request carries the
    // listing ref its recipient already manages.
    [NotificationType.ListingTeamInvite]: [
      'subprofileId',
      'personaName',
      'listingName',
      'listingSlug',
      'roleLabel',
    ],
    [NotificationType.ListingTeamRequest]: [
      'listingRef',
      'listingName',
      'personaName',
      'personaHandle',
    ],
    // Only the starting side receives it, and that side already holds the
    // listing ref (listing started) or the persona id (persona started).
    [NotificationType.ListingTeamAccepted]: [
      'initiatedBy',
      'listingName',
      'listingSlug',
      'personaName',
      'personaHandle',
      'listingRef',
      'subprofileId',
    ],
    // Meet the team, members. The invite goes to the invited member alone and
    // carries only the business's public name and slug plus the role label the
    // manager typed. The acceptance goes to the listing's managers, who already
    // hold the listing ref, and names the member who just accepted. Neither
    // names an actor.
    [NotificationType.ListingTeamMemberInvite]: [
      'listingName',
      'listingSlug',
      'roleLabel',
    ],
    [NotificationType.ListingTeamMemberAccepted]: [
      'listingRef',
      'listingName',
      'listingSlug',
      'memberName',
      'memberSlug',
    ],
    // The business's own public name, for copy like "an admin has offered you
    // ownership of Lux Cafe". `listingSlug` already rides along in
    // `COMMON_PAYLOAD_KEYS`, which is what the deep link is built from.
    [NotificationType.ListingOwnerOffer]: ['listingName'],
    // The answer to the member's OWN ownership claim. `listingName` is the
    // business's public name, so the row says which claim was answered. The
    // decline carries no reviewer reason: `ListingClaimsService.review` takes
    // none. The claimant's own note stays in the claim row.
    [NotificationType.ListingClaimApproved]: ['listingName'],
    [NotificationType.ListingClaimDeclined]: ['listingName'],
    [NotificationType.ListingEditSuggestionAccepted]: ['field'],
    // LOC-16, "a gathering has been listed at your venue". The business's own
    // public name and the gathering's own public title, which is exactly what
    // the owner needs to decide whether to confirm the attachment or detach
    // it. Both are already public on the two pages this row links between, and
    // this type is only ever raised for a PUBLISHED gathering scoped `public`
    // or `members`, so neither field can carry a private gathering's title.
    //
    // The deep link is built from `source` + `listingSlug` + `eventSlug`, all
    // three already in `COMMON_PAYLOAD_KEYS`. There is no actor entry for this
    // type in `ACTOR_PAYLOAD_KEY` above and no `actorId` in the payload: see
    // the enum member's own doc for why naming the host here would let a block
    // suppress the warning.
    [NotificationType.VenueEventAttachment]: ['listingName', 'eventTitle'],
    [NotificationType.CommunityTagRequestResolved]: ['label'],
    [NotificationType.CommunitySpaceRequestApproved]: ['communityName'],
    [NotificationType.CommunitySpaceRequestDeclined]: ['communityName'],
    // The ambassador's own focus key and the circle's slug for the deep link.
    // The internal grant and revoke reasons are never on a notification.
    [NotificationType.AmbassadorGranted]: ['focusArea', 'communitySlug'],
    [NotificationType.AmbassadorRevoked]: [],
    [NotificationType.CommunityRoleChanged]: ['communityName', 'role'],
    [NotificationType.CommunityMemberRemoved]: ['communityName'],
    // `youAreNowOwner` is a boolean the copy branches on, telling the incoming
    // owner apart from the outgoing one. Each recipient only learns their own
    // side of a transfer they are party to.
    [NotificationType.CommunityOwnershipTransferred]: [
      'communityName',
      'youAreNowOwner',
    ],
    // PRD-514. `communitySlug` rides along in `COMMON_PAYLOAD_KEYS` for the
    // deep link; the name is for the copy.
    [NotificationType.CommunityOwnershipOffered]: ['communityName'],
    [NotificationType.CommunityOwnershipOfferDeclined]: ['communityName'],
    [NotificationType.CommunityArchived]: ['communityName'],
    [NotificationType.CommunityFrozen]: ['communityName'],
    [NotificationType.CommunityUnfrozen]: ['communityName'],
    [NotificationType.CommunityInviteReceived]: ['communityName'],
    // The community post fan-out. `postId` already rides along in
    // `COMMON_PAYLOAD_KEYS` for the deep link, so only the name is needed for
    // the copy. The writer also puts an `excerpt` in the payload and it is
    // deliberately absent here: it is member-authored post content, and this
    // allowlist is the guarantee it never reaches the bell.
    [NotificationType.CommunityNewPost]: ['communityName'],
    [NotificationType.CommunityAnnouncement]: ['communityName'],
    // Sent to the member who was barred. No actor field is listed, so the bell
    // never names the moderator who acted.
    //
    // `reason` is moderator-authored prose written TO this recipient, the same
    // class of value `HousingListingDecision.reason` forwards. `expiresAt` and
    // `ruleText` are the terms of the sanction: without them the member cannot
    // tell a week's timeout from a life ban, and cannot see which house rule
    // they are said to have broken. There is no other surface they can read any
    // of it from, because QueerPulse sends no email and the product offers no
    // way to message a community's moderators.
    [NotificationType.CommunityBanned]: [
      'communityName',
      'reason',
      'expiresAt',
      'ruleText',
      'ruleIndex',
      'ruleVersion',
    ],
    // PRD-147, to the AUTHOR of a post or reply a moderator took down. No
    // actor field is listed, so the bell never names the moderator who acted.
    //
    // `reason` is moderator-authored prose written TO this recipient, the same
    // class of value `CommunityBanned`'s `reason` forwards from a column with
    // the same posture. `ruleText`/`ruleIndex`/`ruleVersion` are the cited
    // house rule as it read at the moment of the action, and `subject`
    // (`post` | `reply`) is the closed two-value vocabulary the copy branches
    // on. Without the reason and the rule the bell can only say "something of
    // yours was removed", which is the silence this type exists to end, and
    // there is no other surface the member can read it from: QueerPulse sends
    // no email and there is no way to message a community's moderators.
    //
    // The removed content's own body is in NO payload and must never be: the
    // author is the one person who does not need it quoted back. The
    // moderators' `internalNote` is likewise absent, it stops at the
    // community's own governance log. `communitySlug` and `postId` ride in
    // COMMON_PAYLOAD_KEYS and are what the deep link is built from; a post
    // takedown deliberately writes no `postId`, so it resolves to the
    // community page rather than a blank tombstone.
    [NotificationType.CommunityPostRemoved]: [
      'communityName',
      'subject',
      'reason',
      'ruleText',
      'ruleIndex',
      'ruleVersion',
    ],
    // The resource's own title, which is owner-authored and already public on
    // the community's shelf to anyone who can see this notification.
    [NotificationType.CommunityResourceAdded]: ['communityName', 'title'],
    // Platform staff offering a community support (OPS-05). The community's
    // own name, for copy like "Someone from QueerPulse has offered Trans
    // Friends some support"; `communitySlug` already rides along in
    // `COMMON_PAYLOAD_KEYS` and is what the mod-tools deep link is built from.
    //
    // The staff member's NOTE is deliberately absent, unlike
    // `CommunityOwnerReviewRequested`'s `reason` above. That one is listed
    // because a staff alert has no other surface to be read from; this one
    // does — the offer sits in the community's own mod-tools console, fetched
    // under the moderator's own authentication, which is also where they
    // answer it. Nothing is lost by keeping the prose off the bell.
    [NotificationType.CommunitySupportOffered]: ['communityName'],
    // Platform-staff operational mail only (the write site restricts
    // recipients to Moderator/Admin). `reason` is listed on purpose, unlike
    // `BarterProposalReceived`'s `message` above: the reason IS the actionable
    // content of a staff alert, and there is no other surface a responder
    // would read it from before deciding whether to reassign the community.
    [NotificationType.CommunityOwnerReviewRequested]: [
      'communityName',
      'reason',
    ],
    // The listing id the bell deep-links to, plus the listing's OWN public
    // headline for the copy — the same kind of field as `ForumReply`'s
    // `threadTitle`. The proposal's `message` is deliberately NOT listed: it
    // is member-authored private text, it lives in the DM thread the proposal
    // also opened, and this allowlist is what guarantees it can never reach
    // the bell even if a future writer puts it in the payload.
    [NotificationType.BarterProposalReceived]: [
      'barterListingId',
      'listingOffer',
    ],
    // Staff duty mail on a newly filed report (TS-04). The write sites
    // restrict recipients to platform `Moderator`/`Admin` and to a
    // community's own owner/co-owners/mods, so these keys never reach an
    // ordinary member.
    //
    // `severity` is what the bell keys its urgent presentation off (the
    // 1-hour outing/doxxing SLA), `reasonCode` is the server-derived taxonomy
    // code the queue filters on, and `subjectType` says what kind of thing was
    // reported. `reportId` rides along so a future queue deep-link can select
    // the row.
    //
    // What is absent matters as much: the reporter's id appears in NO payload
    // (the bell never names who filed, anonymously or not) and the reporter's
    // free-text `detail` appears in none either. Both live behind the
    // moderation queue's own authentication, which is where a responder reads
    // them.
    [NotificationType.ReportFiled]: [
      'reportId',
      'severity',
      'reasonCode',
      'subjectType',
    ],
    // PRD-289. The reporter's OWN receipt for the report they just filed, so
    // the bell can name the case instead of a bare "we got it". `reference` is
    // the human-friendly code `formatReportReference` builds, which is the one
    // string a reporter can quote back; `subjectType` and `severity` let the
    // copy say what was reported and which review window it fell into.
    //
    // This is a strip-by-default boundary: a type absent from this map forwards
    // only `COMMON_PAYLOAD_KEYS`, silently, with no type error. So the entry is
    // required for the copy to interpolate at all.
    //
    // `reasonCode` is deliberately absent, unlike `ReportFiled` above. A
    // responder needs it to triage; the reporter chose it and re-stating their
    // own accusation in a bell row is not a receipt.
    [NotificationType.ReportReceived]: [
      'reportId',
      'reference',
      'subjectType',
      'severity',
    ],
    // Same fields plus the community's own public name for the copy;
    // `communitySlug` already rides along in `COMMON_PAYLOAD_KEYS` and is what
    // the mod-tools deep link is built from.
    [NotificationType.CommunityReportFiled]: [
      'reportId',
      'severity',
      'reasonCode',
      'subjectType',
      'communityName',
    ],
    // Staff duty mail on a moderation queue crossing a threshold (TS-04). The
    // write site is a cron whose recipient list is a `moderator`/`admin` role
    // query, so these keys never reach an ordinary member.
    //
    // All five are the copy's interpolation tokens: `queue` is the stable
    // `ModerationQueueKey` the client keys its own label off, `severity`
    // (`ok | warning | critical`) is what the copy and the bell's urgent
    // presentation branch on, and `depth`/`overdueCount`/`oldestItemHours` are
    // the three numbers that say what kind of trouble the queue is in.
    // `oldestItemHours` and `overdueCount` are NUMBERS, so the client can
    // CLDR-pluralise on them.
    //
    // What is absent: nothing about any individual moderator, and nothing
    // about any individual item in the queue. This alert is about a QUEUE, and
    // the row that made it deep is read behind the moderation console's own
    // authentication.
    [NotificationType.ModerationQueueAlert]: [
      'queue',
      'severity',
      'depth',
      'overdueCount',
      'oldestItemHours',
    ],
    // The queue this row is about, and nothing else. `source` rides in
    // COMMON_PAYLOAD_KEYS and is what the deep link is built from.
    //
    // `itemId` is stored on the row for correlation and is deliberately NOT
    // forwarded: the bell links to the QUEUE, and the item that landed is read
    // behind the console's own authentication. This is the same line
    // `ModerationQueueAlert` draws, for the same reason.
    [NotificationType.AdminQueueItem]: ['queue'],
    // The deep link's lead id and nothing else. `assignedById` stays server
    // side and travels as `actor`.
    [NotificationType.LeadAssigned]: ['leadId'],
    // The deep link's ids and the title the row names, shown to staff only.
    // `assignedById` stays server side and travels as `actor`.
    [NotificationType.CulturalTaskAssigned]: ['taskId', 'taskTitle'],
    [NotificationType.CulturalTaskBatchAssigned]: [
      'guideId',
      'guideTitle',
      'taskCount',
    ],

    // --- The four approval queues (LOC-19) ---------------------------------
    // Each carries the `decision` its copy branches on, the member's own
    // submitted title read back to them, and the moderator's `reason` where one
    // was given. `reason` is listed for the same reason `CommunityBanned` and
    // `CommunityOwnerReviewRequested` list theirs: a refusal with no sentence
    // attached is exactly what these queues exist to stop being. Nothing else
    // the member wrote (a listing's description, price or accessibility text,
    // an intro request's note) appears in any of them.
    [NotificationType.ReadingGroupProposalDecided]: [
      'decision',
      'book',
      'communityName',
      'reason',
    ],
    [NotificationType.GroupListingDecided]: [
      'decision',
      'groupSlug',
      'groupName',
      'listingTitle',
      'reason',
    ],
    [NotificationType.LandlordSuggestionDecided]: [
      'decision',
      'landlordSlug',
      'landlordName',
      'reason',
    ],
    [NotificationType.LandlordIntroRequestDecided]: [
      'decision',
      'landlordSlug',
      'landlordName',
      'reason',
    ],
    // A community moderator handing platform staff a ban-evasion question
    // (PRD-31). The write site's recipient list is a `moderator`/`admin` role
    // query, so these keys never reach an ordinary member. `communityName` is
    // the copy's only interpolation token and `escalationId` lets the console
    // select the row; `communitySlug` and `source` ride in
    // `COMMON_PAYLOAD_KEYS`.
    //
    // What is absent is the point of the whole feature: NOTHING about the
    // applicant (no id, no name, no slug, no assessment, no tier, no score) and
    // nothing about the escalating moderator, including their free-text note.
    // Staff read all of that on `/admin/ban-evasion`, behind that console's own
    // authentication, one click from this row.
    [NotificationType.BanEvasionEscalationRaised]: [
      'escalationId',
      'communityName',
    ],
    // Staff closing that escalation, sent to the moderator who raised it and to
    // nobody else (PRD-31).
    //
    // EVERY KEY HERE IS SOMETHING THIS RECIPIENT ALREADY HOLDS from
    // `GET /communities/:slug/join-requests/escalations`, which is the test any
    // future addition has to pass. Absent, and never to be added: the
    // `resolutionNote`, the resolving staff member, the resolution timestamp,
    // and any part of the assessment (tier, score, matched signals). That is a
    // cross-community judgement, and this recipient is exactly the person
    // `CommunityBanEvasionFlagDTO` withholds it from. Widening this entry would
    // hand it to them through the bell.
    [NotificationType.BanEvasionEscalationResolved]: [
      'escalationId',
      'joinRequestId',
      'communityName',
    ],

    // --- Member motions (GOV-01) --------------------------------------------
    //
    // `title` is the motion's own title. On the two decisions it is read back
    // to the member who filed it; on ready-for-review the recipients are
    // platform `Moderator`/`Admin` accounts screening it as their duty. On the
    // rejection, `note` is the admin's required reason written TO the proposer
    // (`RejectGovernanceMotionDto`), the same class of value `CommunityBanned`'s
    // `reason` forwards, and it is the substance of the answer. `source` rides
    // in COMMON_PAYLOAD_KEYS and builds the deep link.
    [NotificationType.GovernanceMotionApproved]: ['title'],
    [NotificationType.GovernanceMotionRejected]: ['title', 'note'],
    [NotificationType.GovernanceMotionReadyForReview]: ['title'],

    // --- The shared submission-decision row (PRD-48) ------------------------
    //
    // `kind` and `outcome` are the two discriminators the client branches its
    // copy on: which intake this was (`SubmissionKind`) and how it ended
    // (`SubmissionOutcome`). Both are closed, code-defined vocabularies from
    // `src/submissions/submission-kinds.ts`, never free text.
    //
    // `subjectLabel` is the submission's own headline read back to the member,
    // so the row says WHICH submission — the same class of field as
    // `StorySubmissionDecided`'s `workingTitle` and
    // `ReadingGroupProposalDecided`'s `book`. Without it a member with two
    // pending suggestions cannot tell which one was answered.
    //
    // `reviewNote` IS FORWARDED, and that was the judgement call on this entry.
    // It is REVIEWER-authored prose written TO this recipient, the same class of
    // value `WriterApplicationApproved`'s `reviewNote`, `CommunityBanned`'s
    // `reason` and all four LOC-19 queues' `reason` already forward, and never
    // member-authored content. It is forwarded because the note is the
    // SUBSTANCE of the answer and the member should be able to read it wherever
    // the answer reaches them. All three kinds also carry the same note on the
    // member's own submissions index at `/account/submissions`; carrying it in
    // both costs nothing and means the row is complete on its own, instead of
    // the reasonless refusal PRD-48 exists to stop.
    // `StorySubmissionDecided` is the counter-precedent and withholds its note
    // because that note genuinely belongs somewhere else: a full editorial
    // critique is a document rather than a notification line. That is why the
    // choice is per-kind on
    // `SUBMISSION_KIND_NOTIFICATION.isReviewNoteDelivered` rather than settled
    // once here.
    //
    // Nothing the member themself wrote into the submission body rides along:
    // their application text, their proposal message, the URL and description
    // on a suggested resource. All of it stays in the intake's own row.
    [NotificationType.SubmissionDecided]: [
      'kind',
      'outcome',
      'subjectLabel',
      'reviewNote',
    ],
    // The subject of a review answering it in public (PRD-48). `subjectLabel`
    // is the reviewed thing's own PUBLIC name (the business, the employer, the
    // home), so the row can say which review was answered; the deep link is
    // built from `source` plus a slug, both in `COMMON_PAYLOAD_KEYS`.
    //
    // THE REPLY TEXT IS DELIBERATELY ABSENT, and no future writer may add it.
    // It is subject-authored prose, and it is already published on the page one
    // click away. The member's own review text is absent for the stronger reason
    // that this allowlist carries no member-authored content at all.
    [NotificationType.ReviewReplied]: ['subjectLabel'],
    // Go together (design spec 2026-09-28). Ids and the gathering's own public
    // title only: no member-authored text, no questionnaire answers, no match
    // reasons. `eventSlug` rides in `COMMON_PAYLOAD_KEYS` and is what the deep
    // link is built from.
    [NotificationType.GoTogetherPairInvite]: ['eventId', 'eventTitle'],
    [NotificationType.GoTogetherGroupReady]: [
      'eventId',
      'eventTitle',
      'groupId',
      'conversationId',
    ],
    // `reason` is a fixed code with no member-authored text: its one writer
    // (`GoTogetherHostService.notifySwitchedOff`) sends only
    // `'hostSwitchedOff'`, and the bell reads only that value.
    [NotificationType.GoTogetherUnmatched]: [
      'eventId',
      'eventTitle',
      'isFinal',
      'reason',
    ],
    [NotificationType.GoTogetherMemberLeft]: [
      'eventId',
      'eventTitle',
      'groupId',
      'mergeOfferGroupId',
    ],
    [NotificationType.GoTogetherMeetAgain]: [
      'eventId',
      'eventTitle',
      'groupId',
    ],
    [NotificationType.GoTogetherMutual]: ['eventId', 'eventTitle', 'groupId'],
    // PRD-433. A member's suggested listing, told to them in their own
    // language. `listingName` is the business's public name and the copy's
    // only token; `listingSlug` (in `COMMON_PAYLOAD_KEYS`) opens the live
    // listing, and `listingRef` builds the prefilled correction link on the
    // three rows with no public page. `reason` is moderator-authored prose
    // written TO this recipient, the same class of value
    // `HousingListingDecision.reason` forwards, and the DM these replace
    // already carried it. Nothing else about the listing rides along.
    [NotificationType.ListingSuggestionLive]: ['listingName'],
    [NotificationType.ListingSuggestionNeedsInfo]: [
      'listingName',
      'listingRef',
      'reason',
    ],
    [NotificationType.ListingSuggestionSentBack]: [
      'listingName',
      'listingRef',
      'reason',
    ],
    [NotificationType.ListingSuggestionRemoved]: [
      'listingName',
      'listingRef',
      'reason',
    ],
    // Community badges. `communitySlug` rides in `COMMON_PAYLOAD_KEYS`. The
    // badge fields are display tokens for the bell copy and icon.
    [NotificationType.CommunityBadgeEarned]: [
      'communityName',
      'badgeId',
      'badgeName',
      'starterKey',
      'iconKey',
      'tint',
    ],
    [NotificationType.CommunityGiftReceived]: [
      'communityName',
      'giftId',
      'giftKey',
      'note',
    ],
  };

/** Studio safety: the decided notice reaches the claimant and the owners
 *  under one type, and only an owner row may carry these. */
const OWNER_ONLY_DECIDED_KEYS: ReadonlySet<string> = new Set([
  'trackId',
  'releaseId',
]);

/**
 * The client-safe projection of a notification's opaque `payload` jsonb: only
 * the per-type allowlisted keys (plus `COMMON_PAYLOAD_KEYS`) that are actually
 * present. Everything else — content-bearing fields like `excerpt`, raw user
 * ids, and any future field a listener adds — is stripped, so the raw blob can
 * never reach the client through `payload`. Shared by the HTTP response mapper
 * and the socket relay so both go through the same allowlist.
 */
export function toClientPayload(
  notification: Notification,
): Record<string, unknown> {
  const payload = notification.payload ?? {};
  const allowedKeys = new Set<string>([
    ...COMMON_PAYLOAD_KEYS,
    ...(PAYLOAD_ALLOWLIST[notification.type] ?? []),
  ]);
  const isNonOwnerDecidedRow =
    notification.type === NotificationType.StudioCopyrightClaimDecided &&
    payload.recipientRole !== 'owner';
  const projected: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (isNonOwnerDecidedRow && OWNER_ONLY_DECIDED_KEYS.has(key)) {
      continue;
    }
    if (payload[key] !== undefined) {
      projected[key] = payload[key];
    }
  }
  return projected;
}

/**
 * The community slug a notification names, or `null` when its payload holds
 * none (or an empty or non-string value). The list read resolves the kind of
 * every slug on a page with one lookup.
 */
export function communitySlugOf(notification: Notification): string | null {
  const communitySlug = notification.payload?.communitySlug;
  return typeof communitySlug === 'string' && communitySlug.length > 0
    ? communitySlug
    : null;
}

/**
 * The slug of the event an `event_reminder` row is about, or `null` for any
 * other type or a payload with no usable `eventSlug`. Only reminder rows
 * resolve a cover photo (see `toNotificationResponse`), so the list read
 * collects slugs through this and loads no event for any other row.
 */
export function eventReminderSlugOf(notification: Notification): string | null {
  if (notification.type !== NotificationType.EventReminder) {
    return null;
  }
  const eventSlug = notification.payload?.eventSlug;
  return typeof eventSlug === 'string' && eventSlug.length > 0
    ? eventSlug
    : null;
}

/**
 * `communityKind` is resolved at read time and handed in. It stays out of
 * `COMMON_PAYLOAD_KEYS`, so a value stored in the payload is never forwarded,
 * and it is added only beside a `communitySlug` the payload projection kept.
 *
 * `eventCoverUrl` follows the same rule: the event reminder tile shows the
 * event's cover photo, and the caller resolves it at read time from the
 * event's current row, so a cover the host changed and a reminder written
 * before this field existed both show the current photo. It is in no
 * allowlist, so a value stored in a payload is never forwarded, and it is
 * added to `event_reminder` rows only. The recipient holds an RSVP to the
 * event and already sees this cover on the event page the row opens, so the
 * photo discloses nothing new to them.
 */
export function toNotificationResponse(
  notification: Notification,
  actorProfile: Profile | undefined,
  communityKind?: CommunityKind,
  eventCoverUrl?: string,
): NotificationResponse {
  // PRD-423: a mention written inside a Go together chat names the mentioner
  // the way the chat does, by first name alone, and with an empty `slug` the
  // bell links to no profile. `MessagesService` writes the server-side
  // `isGoTogetherChat` payload key, which the client allowlist leaves out.
  const isGoTogetherChatMention =
    notification.type === NotificationType.Mention &&
    notification.payload?.isGoTogetherChat === true;
  const clientPayload = toClientPayload(notification);
  if (
    communityKind !== undefined &&
    clientPayload.communitySlug !== undefined
  ) {
    clientPayload.communityKind = communityKind;
  }
  if (
    eventCoverUrl !== undefined &&
    notification.type === NotificationType.EventReminder
  ) {
    clientPayload.eventCoverUrl = eventCoverUrl;
  }
  return {
    id: notification.id,
    userId: notification.userId,
    type: notification.type,
    payload: clientPayload,
    read: notification.read,
    createdAt: notification.createdAt,
    otherActorCount: notification.otherActorCount ?? 0,
    // A row inserted in this process carries no value in memory, which reads
    // as "shows in the bell", the column's state for every new row.
    isHiddenFromBell: Boolean(notification.hiddenFromBellAt),
    actor: actorProfile
      ? {
          slug: isGoTogetherChatMention ? '' : actorProfile.slug,
          firstName: isGoTogetherChatMention
            ? actorProfile.firstName.trim()
            : actorProfile.firstName,
          lastName: isGoTogetherChatMention ? '' : actorProfile.lastName,
          // ENG-412: an actor who hid their photo shows no avatar on the bell,
          // the same `photoVisible` gate every profile surface applies
          // (`ListingsService`'s asker summary is the house pattern). Name
          // and profile link stay. PRD-423: a Go together chat mention shows
          // none either, since the stored URL names the member's account.
          avatarUrl:
            actorProfile.photoVisible && !isGoTogetherChatMention
              ? toImageUrl(actorProfile.avatarUrl)
              : null,
        }
      : null,
  };
}
