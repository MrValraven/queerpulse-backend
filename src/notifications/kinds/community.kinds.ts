import { communityPathFor } from '../../communities/community-paths';
import { CommunityKind } from '../../communities/entities/community.entity';
import { NotificationType } from '../entities/notification.entity';
import { NotificationPreferenceCategory } from '../notification-preference-category';
import {
  kind,
  type NotificationKindSpec,
  type PushCopyEntries,
} from './notification-kind-spec';

/**
 * The reply push copy, sent by both `ForumReply` and `ForumThreadReply` with
 * identical text.
 */
const FORUM_REPLY_COPY: PushCopyEntries = {
  'push:forumReply.title': {
    en: 'New reply',
    pt: 'Nova resposta',
  },
  'push:forumReply.body': {
    en: '{name} replied to you.',
    pt: '{name} respondeu-te.',
  },
};

export const COMMUNITY_KINDS = {
  // --- Discussion -----------------------------------------------------------
  [NotificationType.ForumReply]: kind({
    delivery: NotificationPreferenceCategory.CommunityReplies,
    actorKey: 'actorId',
    clientPayloadKeys: ['threadTitle'],
    // Replies collapse onto the thread or post they are replies to.
    bundleOn: ['threadSlug', 'threadId'],
    // `excerpt` on the reply types: 140 characters of the reply body, copied
    // at send time. The post itself stays readable where it lives.
    exportWithheldTextKeys: ['excerpt'],
    push: {
      copy: FORUM_REPLY_COPY,
      render: async ({ actorName, links }) => {
        const { url, communityKind } = await links.threadTarget();
        return {
          url,
          titleKey: 'push:forumReply.title',
          bodyKey: 'push:forumReply.body',
          params: { name: actorName },
          communityKind,
        };
      },
    },
  }),
  [NotificationType.CommunityReply]: kind({
    delivery: NotificationPreferenceCategory.CommunityReplies,
    actorKey: 'actorId',
    bundleOn: ['postId', 'threadId'],
    exportWithheldTextKeys: ['excerpt'],
  }),
  [NotificationType.ForumThreadReply]: kind({
    delivery: NotificationPreferenceCategory.CommunityReplies,
    actorKey: 'actorId',
    clientPayloadKeys: ['threadTitle'],
    bundleOn: ['threadSlug', 'threadId'],
    exportWithheldTextKeys: ['excerpt'],
    push: {
      copy: FORUM_REPLY_COPY,
      render: async ({ actorName, links }) => {
        const { url, communityKind } = await links.threadTarget();
        return {
          url,
          titleKey: 'push:forumReply.title',
          bodyKey: 'push:forumReply.body',
          params: { name: actorName },
          communityKind,
        };
      },
    },
  }),

  // --- Join requests --------------------------------------------------------
  [NotificationType.JoinRequestReceived]: kind({
    delivery: 'always:decision',
    actorKey: 'actorId',
  }),
  [NotificationType.JoinRequestApproved]: kind({
    delivery: 'always:decision',
  }),
  [NotificationType.JoinRequestDeclined]: kind({
    delivery: 'always:decision',
  }),

  // --- Governance of a community you belong to ------------------------------
  [NotificationType.CommunityRoleChanged]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['communityName', 'role'],
  }),
  [NotificationType.CommunityMemberRemoved]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['communityName'],
  }),
  [NotificationType.CommunityOwnershipTransferred]: kind({
    delivery: 'always:governance',
    // `youAreNowOwner` is a boolean the copy branches on, telling the incoming
    // owner apart from the outgoing one. Each recipient only learns their own
    // side of a transfer they are party to.
    clientPayloadKeys: ['communityName', 'youAreNowOwner'],
    // The member is a party to the transfer, so the person who made it is
    // part of their own record, as is the other party in `counterpartId`,
    // which the export keeps on the same ground as
    // `IntroductionMade.addresseeId`.
    isExportActorKept: true,
  }),
  [NotificationType.CommunityOwnershipOffered]: kind({
    // PRD-514. An ownership offer is a consent request with a 14-day
    // window, and the decline is the owner's only word on it, so neither is
    // something a volume switch may swallow.
    delivery: 'always:governance',
    // PRD-514. The owner offering the community, and the member who declined
    // it, each resolved so the row has a face on it.
    actorKey: 'actorId',
    // PRD-514. `communitySlug` rides along in `COMMON_PAYLOAD_KEYS` for the
    // deep link; the name is for the copy.
    clientPayloadKeys: ['communityName'],
    // PRD-514: a community owner offered this member the ownership, and
    // the answer to that offer when the recipient declined. Both are
    // always delivered, so no category gate.
    /** PRD-514: "<name> offered you ownership of <community>". Always
     *  delivered, so no category gate. */
    push: {
      copy: {
        'push:communityOwnershipOffered.title': {
          en: 'Ownership offer',
          pt: 'Oferta de gestão',
        },
        'push:communityOwnershipOffered.body': {
          en: '{name} has offered you ownership of {communityName}.',
          pt: '{name} ofereceu-te a gestão de {communityName}.',
        },
        'push:communityOwnershipOffered.bookClub.title': {
          en: 'Book club ownership offer',
          pt: 'Oferta de gestão de um clube de leitura',
          ptOnServer: null,
        },
        'push:communityOwnershipOffered.bookClub.body': {
          en: '{name} has offered you ownership of the book club {communityName}.',
          pt: '{name} ofereceu-te a gestão do clube de leitura {communityName}.',
          ptOnServer: null,
        },
      },
      hiddenPreviewCopy: 'notification',
      render: async ({ payload, actorName, links }) => {
        const communityName = payload.string('communityName') ?? 'a community';
        const { url, communityKind } = await links.communityTarget();
        return {
          url,
          titleKey: 'push:communityOwnershipOffered.title',
          bodyKey: 'push:communityOwnershipOffered.body',
          params: { name: actorName, communityName },
          communityKind,
        };
      },
    },
  }),
  [NotificationType.CommunityOwnershipOfferDeclined]: kind({
    delivery: 'always:governance',
    actorKey: 'actorId',
    clientPayloadKeys: ['communityName'],
    /** PRD-514: "<name> declined your offer of <community>", to the owner who
     *  made the offer. Always delivered, so no category gate. */
    push: {
      copy: {
        'push:communityOwnershipOfferDeclined.title': {
          en: 'Offer declined',
          pt: 'Oferta recusada',
        },
        'push:communityOwnershipOfferDeclined.body': {
          en: '{name} declined your offer of {communityName}.',
          pt: '{name} recusou a tua oferta de {communityName}.',
        },
        'push:communityOwnershipOfferDeclined.bookClub.title': {
          en: 'Offer declined',
          pt: 'Oferta recusada',
          ptOnServer: null,
        },
        'push:communityOwnershipOfferDeclined.bookClub.body': {
          en: '{name} declined your offer of the book club {communityName}.',
          pt: '{name} recusou a tua oferta do clube de leitura {communityName}.',
          ptOnServer: null,
        },
      },
      hiddenPreviewCopy: 'notification',
      render: async ({ payload, actorName, links }) => {
        const communityName = payload.string('communityName') ?? 'a community';
        const { url, communityKind } = await links.communityTarget();
        return {
          url,
          titleKey: 'push:communityOwnershipOfferDeclined.title',
          bodyKey: 'push:communityOwnershipOfferDeclined.body',
          params: { name: actorName, communityName },
          communityKind,
        };
      },
    },
  }),
  [NotificationType.CommunityArchived]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['communityName'],
  }),
  [NotificationType.CommunityFrozen]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['communityName'],
  }),
  [NotificationType.CommunityUnfrozen]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['communityName'],
  }),
  [NotificationType.CommunityInviteReceived]: kind({
    delivery: NotificationPreferenceCategory.Invitations,
    clientPayloadKeys: ['communityName'],
    // The invite is addressed to the member, the My invites page names the
    // inviter (`CommunityInvitesService`, the `invitedByUserId` it resolves
    // for each listed invite), and no other export section records received
    // invites.
    isExportActorKept: true,
  }),

  // --- Topics you follow ----------------------------------------------------
  [NotificationType.TopicNewPost]: kind({
    delivery: NotificationPreferenceCategory.TopicFollows,
    // The posting member, which `TopicFollowNotificationsListener` writes
    // alongside `topicSlug`/`topicLabel`/`threadSlug`/`threadTitle`.
    actorKey: 'actorId',
    clientPayloadKeys: ['topicSlug', 'topicLabel', 'threadTitle'],
    // A followed topic's new posts collapse onto the topic.
    bundleOn: ['topicSlug', 'topicLabel'],
    push: {
      copy: {
        'push:topic.newPost.title': {
          en: 'New post in a topic you follow',
          pt: 'Nova publicação num tópico que segues',
        },
        'push:topic.newPost.body': {
          en: '{name} posted in #{topic}.',
          pt: '{name} publicou em #{topic}.',
        },
      },
      // Takes the default gate: the member's Topics you follow push switch
      // (`topic_follows`), which `delivery` names.
      render: async ({ payload, actorName, links }) => {
        const topic = payload.string('topicLabel') ?? 'a topic';
        const { url, communityKind } = await links.threadTarget();
        return {
          url,
          titleKey: 'push:topic.newPost.title',
          bodyKey: 'push:topic.newPost.body',
          params: { name: actorName, topic },
          communityKind,
        };
      },
    },
  }),

  // --- Community requests ---------------------------------------------------
  [NotificationType.CommunityTagRequestResolved]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['label'],
  }),
  [NotificationType.CommunitySpaceRequestApproved]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['communityName'],
  }),
  [NotificationType.CommunitySpaceRequestDeclined]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['communityName'],
  }),

  // --- Community posts ------------------------------------------------------
  [NotificationType.CommunityNewPost]: kind({
    delivery: NotificationPreferenceCategory.CommunityPosts,
    // The community post fan-out. `postId` already rides along in
    // `COMMON_PAYLOAD_KEYS` for the deep link, so only the name is needed for
    // the copy. The writer also puts an `excerpt` in the payload and it is
    // deliberately absent here: it is member-authored post content, and this
    // allowlist is the guarantee it never reaches the bell.
    clientPayloadKeys: ['communityName'],
    // Posts and resources collapse onto the community they landed in.
    bundleOn: ['communitySlug'],
    // `excerpt` on the new-post types: 140 characters of the post body
    // (`CommunityPostsService.notifyRosterOfPost` for the roster fan-out).
    exportWithheldTextKeys: ['excerpt'],
  }),
  [NotificationType.CommunityAnnouncement]: kind({
    delivery: NotificationPreferenceCategory.CommunityAnnouncements,
    clientPayloadKeys: ['communityName'],
    exportWithheldTextKeys: ['excerpt'],
  }),

  // --- Community moderation -------------------------------------------------
  [NotificationType.CommunityBanned]: kind({
    delivery: 'always:safety',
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
    clientPayloadKeys: [
      'communityName',
      'reason',
      'expiresAt',
      'ruleText',
      'ruleIndex',
      'ruleVersion',
    ],
  }),
  [NotificationType.CommunityPostRemoved]: kind({
    // A moderator's takedown of your post or reply (PRD-147). The platform's
    // word on an action taken against you, and the only channel that carries
    // the reason and the rule it rested on, so no content-volume category may
    // swallow it. It is not gated by the per-community `notificationLevel`
    // either: `COMMUNITY_LEVELS_WANTING` is a whitelist and this type is
    // absent from it, so a muted community still delivers it.
    delivery: 'always:safety',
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
    // community page and never to a blank tombstone.
    clientPayloadKeys: [
      'communityName',
      'subject',
      'reason',
      'ruleText',
      'ruleIndex',
      'ruleVersion',
    ],
  }),
  [NotificationType.CommunityOwnerReviewRequested]: kind({
    delivery: 'always:governance',
    // Platform-staff operational mail only (the write site restricts
    // recipients to Moderator/Admin). `reason` is listed on purpose, unlike
    // `BarterProposalReceived`'s `message`: the reason IS the actionable
    // content of a staff alert, and there is no other surface a responder
    // would read it from before deciding whether to reassign the community.
    clientPayloadKeys: ['communityName', 'reason'],
  }),
  [NotificationType.CommunityResourceAdded]: kind({
    delivery: NotificationPreferenceCategory.CommunityPosts,
    // The resource's own title, which is owner-authored and already public on
    // the community's shelf to anyone who can see this notification.
    clientPayloadKeys: ['communityName', 'title'],
    bundleOn: ['communitySlug'],
  }),
  [NotificationType.CommunitySupportOffered]: kind({
    // Platform staff offering a community that is struggling some help
    // (OPS-05). It reaches only the people running the room, it arrives at
    // most once until they answer it, and it is the platform reaching out,
    // which community chatter is not, so there is no volume here for a switch
    // to control.
    delivery: 'always:governance',
    // Platform staff offering a community support (OPS-05). The community's
    // own name, for copy like "Someone from QueerPulse has offered Trans
    // Friends some support"; `communitySlug` already rides along in
    // `COMMON_PAYLOAD_KEYS` and is what the mod-tools deep link is built from.
    //
    // The staff member's NOTE is deliberately absent, unlike
    // `CommunityOwnerReviewRequested`'s `reason` above. That one is listed
    // because a staff alert has no other surface to be read from; this one
    // does: the offer sits in the community's own mod-tools console, fetched
    // under the moderator's own authentication, which is also where they
    // answer it. Nothing is lost by keeping the prose off the bell.
    clientPayloadKeys: ['communityName'],
    // Platform staff offering a struggling community help (OPS-05).
    // Always-on, no category gate, for the same reason as the types
    // above: it is the platform reaching the people running a room that
    // is having a hard time, it arrives at most once until they answer
    // it, and the in-app bell is the only other place it lands.
    /**
     * "Someone from QueerPulse has offered your community support."
     *
     * Deep-links straight to the support pane of that community's mod tools,
     * which is where the offer is read in full and answered, the same
     * `?tab=modtools&mod=…` destination `community_report_filed` uses. The
     * staff member's note never rides on the push: it is not in the payload
     * allowlist at all, and it belongs behind the moderator's own
     * authentication.
     */
    push: {
      copy: {
        'push:community.supportOffered.title': {
          en: 'An offer of support',
          pt: 'Uma oferta de apoio',
        },
        'push:community.supportOffered.body': {
          en: 'Someone from QueerPulse has offered {communityName} a hand. Tap to read it.',
          pt: 'Alguém da QueerPulse ofereceu ajuda a {communityName}. Toca para leres.',
        },
        'push:community.supportOffered.bookClub.title': {
          en: 'An offer of support for your book club',
          pt: 'Uma oferta de apoio para o teu clube de leitura',
          ptOnServer: null,
        },
        'push:community.supportOffered.bookClub.body': {
          en: 'Someone from QueerPulse has offered your book club {communityName} a hand. Tap to read it.',
          pt: 'Alguém da QueerPulse ofereceu ajuda ao teu clube de leitura {communityName}. Toca para leres.',
          ptOnServer: null,
        },
      },
      render: async ({ payload, links }) => {
        const communityName =
          payload.string('communityName') ?? 'Your community';
        const communitySlug = payload.string('communitySlug');
        const resolvedKind = await links.communityKindOf(communitySlug);
        const url = communitySlug
          ? `${communityPathFor(resolvedKind ?? CommunityKind.Community, communitySlug)}?tab=modtools&mod=support`
          : '/communities';
        return {
          url,
          titleKey: 'push:community.supportOffered.title',
          bodyKey: 'push:community.supportOffered.body',
          params: { communityName },
          communityKind: resolvedKind,
        };
      },
    },
  }),

  // --- Book clubs -----------------------------------------------------------
  [NotificationType.ReadingGroupProposalDecided]: kind({
    delivery: 'always:unlisted',
    // --- The four approval queues (LOC-19) ---
    // Each carries the `decision` its copy branches on, the member's own
    // submitted title read back to them, and the moderator's `reason` where one
    // was given. `reason` is listed for the same reason `CommunityBanned` and
    // `CommunityOwnerReviewRequested` list theirs: a refusal with no sentence
    // attached is exactly what these queues exist to stop being. Nothing else
    // the member wrote (a listing's description, price or accessibility text,
    // an intro request's note) appears in any of them.
    clientPayloadKeys: ['decision', 'book', 'communityName', 'reason'],
    // The four approval queues (LOC-19). Each is the platform's answer to
    // a member's own submission, so all four push unconditionally: no
    // category gates them (they map to no `NotificationPreferenceCategory`
    // at all), exactly like `pushEvent`'s always-on types.
    /**
     * "Your reading group proposal was decided" (LOC-19). An approval deep-links
     * to the community the member now owns; a decline goes to the notifications
     * centre, where the reviewer's reason is readable in full.
     */
    push: {
      copy: {
        'push:readingGroupProposal.approved.title': {
          en: 'Your book club is live',
          pt: 'O teu clube de leitura está criado',
        },
        'push:readingGroupProposal.approved.body': {
          en: "{book} has its own book club now, and it's yours.",
          pt: '{book} já tem o seu clube de leitura, e é teu.',
        },
        'push:readingGroupProposal.declined.title': {
          en: 'About your book club proposal',
          pt: 'Sobre a tua proposta de clube de leitura',
        },
        'push:readingGroupProposal.declined.body': {
          en: 'We could not take {book} forward. Tap to read why.',
          pt: 'Não conseguimos avançar com {book}. Toca para leres porquê.',
        },
      },
      render: async ({ payload, links }) => {
        const isApproved = payload.string('decision') === 'approved';
        const book = payload.string('book') ?? 'your book';
        const communitySlug = payload.string('communitySlug');
        // A declined proposal names no community page, so it looks no kind up.
        const resolvedKind = isApproved
          ? await links.communityKindOf(communitySlug)
          : null;
        const url =
          isApproved && communitySlug
            ? communityPathFor(
                resolvedKind ?? CommunityKind.Community,
                communitySlug,
              )
            : '/notifications';
        return {
          url,
          titleKey: isApproved
            ? 'push:readingGroupProposal.approved.title'
            : 'push:readingGroupProposal.declined.title',
          bodyKey: isApproved
            ? 'push:readingGroupProposal.approved.body'
            : 'push:readingGroupProposal.declined.body',
          params: { book },
          communityKind: resolvedKind,
        };
      },
    },
  }),

  // --- Member motions (GOV-01) ----------------------------------------------
  [NotificationType.GovernanceMotionReadyForReview]: kind({
    delivery: 'always:unlisted',
    // `title` is the motion's own title. On the two decisions it is read back
    // to the member who filed it; on ready-for-review the recipients are
    // platform `Moderator`/`Admin` accounts screening it as their duty. On the
    // rejection, `note` is the admin's required reason written TO the proposer
    // (`RejectGovernanceMotionDto`), the same class of value `CommunityBanned`'s
    // `reason` forwards, and it is the substance of the answer. `source` rides
    // in COMMON_PAYLOAD_KEYS and builds the deep link.
    clientPayloadKeys: ['title'],
  }),
  [NotificationType.GovernanceMotionApproved]: kind({
    delivery: 'always:unlisted',
    clientPayloadKeys: ['title'],
  }),
  [NotificationType.GovernanceMotionRejected]: kind({
    delivery: 'always:unlisted',
    clientPayloadKeys: ['title', 'note'],
  }),

  // --- Forum review ---------------------------------------------------------
  [NotificationType.ForumThreadReviewed]: kind({
    // The verdict on a forum thread the author held back for review. It maps to
    // NO `NotificationPreferenceCategory` at all, and that is the mapping
    // decision, made on purpose: while a thread sits at `pending` it is
    // invisible to every member-facing read path, so this row is the only word
    // its author gets that their own thread is now live (or never will be). A
    // content-volume switch able to silence it would restore exactly the
    // silence it exists to end. Same reading as `VolunteerApplicationDecided`:
    // a decision on something you personally asked for.
    delivery: 'always:decision',
    // `ForumThreadReviewed` is deliberately without an actor, on the same rule
    // as `HousingJoinDecided`: it is a staff triage verdict, and the bell never
    // names which moderator returned it. Naming them would turn a review into a
    // person for the author to answer, while the review queue exists so a
    // sensitive thread is read before it is published, and exposing its reader
    // is no part of that. It yields `actor: null` and reads as the platform,
    // and its emit site passes no `actorId` to `create` either, so there is no
    // block or mute gate to lose.
    //
    // The verdict on a thread the author sent to review. `decision`
    // (`approved` | `rejected`) is the discriminator the copy branches on,
    // `title` is the author's OWN thread title so the row says which thread,
    // and `reviewNote` is the moderator's optional word to them: the whole
    // point of a rejection, and the same field `WriterApplicationDeclined` and
    // the changemaker verdicts already forward. `threadSlug` needs no entry: it
    // rides in `COMMON_PAYLOAD_KEYS` and is what the deep link is built from.
    clientPayloadKeys: ['decision', 'title', 'reviewNote'],
    // The verdict on a forum thread its author held back for review. Same
    // always-on reading as the four queues: it is the platform's answer to
    // something the member themself submitted, and it maps to no
    // `NotificationPreferenceCategory` at all.
    //
    // It pushes where the report types deliberately do not. Those stay off
    // this whitelist because the member is holding the phone that just
    // filed the report; this one lands whenever a moderator reaches the
    // queue, which can be days later and is never a moment the author is
    // watching for. Until it arrives their thread is simply dark.
    /**
     * "Your thread was reviewed": the verdict on a thread its author held back
     * for the editors or the council.
     *
     * An APPROVED thread deep-links to the thread itself, which is live from the
     * moment the verdict was written (or from its scheduled instant, if the
     * author also scheduled it). A rejected one goes to the notifications centre,
     * where the moderator's note is: the thread stays invisible to everyone but
     * its author and staff, so sending them to a page only they can open would
     * read as though something had gone wrong.
     *
     * Nothing of the thread's BODY is in the copy: only the title the author
     * wrote themself, which is what makes the row worth opening when several
     * threads are in the queue.
     */
    push: {
      copy: {
        'push:forumThreadReviewed.approved.title': {
          en: 'Your thread is live',
          pt: 'O teu tópico está publicado',
        },
        'push:forumThreadReviewed.approved.body': {
          en: '{title} is on the forum now.',
          pt: '{title} já está no fórum.',
        },
        'push:forumThreadReviewed.rejected.title': {
          en: 'About your thread',
          pt: 'Sobre o teu tópico',
        },
        'push:forumThreadReviewed.rejected.body': {
          en: '{title} was not published. Tap to read why.',
          pt: '{title} não foi publicado. Toca para leres porquê.',
        },
      },
      render: async ({ payload, links }) => {
        const isApproved = payload.string('decision') === 'approved';
        const title = payload.string('title') ?? 'Your thread';
        // `threadTarget` builds the same `/thread/:slug` deep link every other
        // forum push uses, off the `source: 'forum'` + `threadSlug` pair in the
        // payload. The handler sent no community kind on this push.
        const url = isApproved
          ? (await links.threadTarget()).url
          : '/notifications';
        return {
          url,
          titleKey: isApproved
            ? 'push:forumThreadReviewed.approved.title'
            : 'push:forumThreadReviewed.rejected.title',
          bodyKey: isApproved
            ? 'push:forumThreadReviewed.approved.body'
            : 'push:forumThreadReviewed.rejected.body',
          params: { title },
        };
      },
    },
  }),

  // --- Funding & Grants -----------------------------------------------------
  [NotificationType.FundingDeadlineSoon]: kind({
    // Funding & Grants. A reminder about an open call the member saved, and the
    // notice that its deadline moved. Both answer a bookmark the member chose to
    // make, and somebody saving a dozen calls may want them quieter, so they sit
    // behind the same switch as the other opportunity signals.
    delivery: NotificationPreferenceCategory.Opportunities,
    // Funding & Grants. `threadTitle` names the call, `deadline` is the ISO
    // instant the copy renders as a Lisbon date, and `stage` (`7d` | `1d`)
    // picks the sentence. `source` and `threadSlug` ride in
    // COMMON_PAYLOAD_KEYS and build the deep link.
    clientPayloadKeys: ['threadTitle', 'deadline', 'stage'],
  }),
  [NotificationType.FundingDeadlineChanged]: kind({
    delivery: NotificationPreferenceCategory.Opportunities,
    clientPayloadKeys: ['threadTitle', 'deadline'],
  }),

  // --- Forum credit ---------------------------------------------------------
  [NotificationType.ForumCoAuthorCredit]: kind({
    // PRD-408. Somebody put this member's name on their forum thread as its
    // co-author. A consent notice: it is how the member learns their name is
    // on somebody else's words, and the "remove my name" action it links to
    // is their opt-out, so a volume switch that silenced it would leave the
    // credit standing unseen. It arrives once per credited thread.
    delivery: 'always:safety',
    // PRD-408. The thread author who credited this member as co-author. The
    // emit site spreads `actorId` only when the byline names the author, so an
    // anonymous or QueerPulse Official thread yields `null` here. The emit site
    // passes no `actorId` argument to `create` (see the type's own doc), so a
    // mute never silences this notice.
    actorKey: 'actorId',
    // PRD-408. The credited thread's own title, so the row says which thread.
    // `source` and `threadSlug` ride in `COMMON_PAYLOAD_KEYS` and build the
    // deep link to the thread, where the "remove my name" action lives.
    clientPayloadKeys: ['threadTitle'],
  }),

  // --- Community recognition ------------------------------------------------
  [NotificationType.CommunityBadgeEarned]: kind({
    // Community badges and staff gifts answer to the Recognition switch. Neither
    // joins the always delivered list.
    delivery: NotificationPreferenceCategory.Recognition,
    // Community badges. `communitySlug` rides in `COMMON_PAYLOAD_KEYS`. The
    // badge fields are display tokens for the bell copy and icon.
    clientPayloadKeys: [
      'communityName',
      'badgeId',
      'badgeName',
      'starterKey',
      'iconKey',
      'tint',
    ],
  }),
  [NotificationType.CommunityGiftReceived]: kind({
    delivery: NotificationPreferenceCategory.Recognition,
    // The sender of a community gift. The emit passes `actorId`, so a mute
    // silences the row and a block hides it. The badge notice has no actor.
    actorKey: 'senderId',
    // The community gift `note` is forwarded because the recipient is the
    // person it was written to.
    clientPayloadKeys: ['communityName', 'giftId', 'giftKey', 'note'],
    // Community badges: the sender's note on a gift. The gift rows in
    // `communityGiftsReceived` carry it to the recipient already.
    exportWithheldTextKeys: ['note'],
  }),
} satisfies Partial<Record<NotificationType, NotificationKindSpec>>;
