import { NotificationType } from '../entities/notification.entity';
import { NotificationPreferenceCategory } from '../notification-preference-category';
import { kind, type NotificationKindSpec } from './notification-kind-spec';

/**
 * The people kinds: connections, vouches, messages and groups, mentions,
 * invitations, personas and recognition.
 */
export const PEOPLE_KINDS = {
  [NotificationType.ConnectionRequest]: kind({
    delivery: NotificationPreferenceCategory.Connections,
    actorKey: 'fromUserId',
    // PRD-15. The connection this row is about, so the bell can carry a real
    // Accept action beside the deep link to a profile that (before PRD-03)
    // could not accept either. The id is already in the payload
    // `NotificationsListener.onConnectionRequested` writes; it was simply
    // stripped at this boundary, so the client had nothing to PATCH.
    //
    // Safe to forward: the recipient is the addressee of this very request, so
    // `PATCH /connections/:id` is a route they already hold. The requester's
    // own `requestMessage` is member-authored prose and appears in no entry
    // here, so it still cannot reach the bell.
    clientPayloadKeys: ['connectionId'],
    push: {
      copy: {
        'push:connection.request.title': {
          en: 'New connection request',
          pt: 'Novo pedido de conexão',
        },
        'push:connection.request.body': {
          en: '{name} wants to connect with you.',
          pt: '{name} quer ligar-se a ti.',
        },
      },
      render: ({ actor, actorName }) => ({
        // Deep-link to the actor's profile; fall back to the connections list
        // when the actor can no longer be resolved (never a broken/empty link).
        url: actor ? `/members/${actor.slug}` : '/account/connections',
        titleKey: 'push:connection.request.title',
        bodyKey: 'push:connection.request.body',
        params: { name: actorName },
      }),
    },
  }),
  [NotificationType.ConnectionAccepted]: kind({
    delivery: NotificationPreferenceCategory.Connections,
    actorKey: 'byUserId',
    push: {
      copy: {
        'push:connection.accepted.title': {
          en: 'Connection accepted',
          pt: 'Conexão aceite',
        },
        'push:connection.accepted.body': {
          en: '{name} accepted your connection request.',
          pt: '{name} aceitou o teu pedido de conexão.',
        },
      },
      render: ({ actor, actorName }) => ({
        // Deep-link to the actor's profile; fall back to the connections list
        // when the actor can no longer be resolved (never a broken/empty link).
        url: actor ? `/members/${actor.slug}` : '/account/connections',
        titleKey: 'push:connection.accepted.title',
        bodyKey: 'push:connection.accepted.body',
        params: { name: actorName },
      }),
    },
  }),
  [NotificationType.VouchReceived]: kind({
    delivery: NotificationPreferenceCategory.Vouches,
    // The voucher, resolved for the bell + push. An ANONYMOUS vouch omits
    // `voucherId` from the payload entirely (`onVouchCreated` only writes it for
    // a named vouch), so this yields `null` and the row/push read as "Someone",
    // while the listener still passes the voucher as the block/mute `actorId`
    // argument, keeping that safety gate intact.
    actorKey: 'voucherId',
    push: {
      copy: {
        'push:vouch.received.title': {
          en: 'You received a vouch',
          pt: 'Recebeste um aval',
        },
        'push:vouch.received.body': {
          en: '{name} vouched for you.',
          pt: '{name} avalizou-te.',
        },
      },
      render: ({ actor, actorName }) => ({
        // Deep-link to the voucher's profile; the notifications centre otherwise.
        url: actor ? `/members/${actor.slug}` : '/notifications',
        titleKey: 'push:vouch.received.title',
        bodyKey: 'push:vouch.received.body',
        params: { name: actorName },
      }),
    },
  }),
  [NotificationType.PromotedToMember]: kind({
    delivery: 'always:lifecycle',
  }),
  [NotificationType.NewMessage]: kind({
    // Listed so its category exists for the push path, even though no in-app
    // `new_message` row is ever written in live mode (the Messages inbox is
    // that surface); the push listener is where this category actually bites.
    delivery: NotificationPreferenceCategory.NewMessages,
    isShownInBell: false,
    // Pushes from `push.listener.ts`; the generic path would double-send.
    push: 'elsewhere',
  }),
  [NotificationType.IntroductionMade]: kind({
    delivery: NotificationPreferenceCategory.Invitations,
    actorKey: 'requesterId',
  }),
  [NotificationType.PersonaEndorsed]: kind({
    delivery: NotificationPreferenceCategory.Recognition,
    // A new endorsement or follower on a persona. The recipient is the
    // persona's creator, so `subprofileName` is their own persona's name. The
    // endorser and the follower are in no payload and have no
    // `ACTOR_PAYLOAD_KEY` entry, so the row names the persona only.
    clientPayloadKeys: ['subprofileName'],
  }),
  [NotificationType.PersonaFollowed]: kind({
    delivery: NotificationPreferenceCategory.Recognition,
    clientPayloadKeys: ['subprofileName'],
    // A new follower collapses onto the persona that was followed.
    bundleOn: ['subprofileId', 'personaId'],
  }),
  [NotificationType.Mention]: kind({
    delivery: NotificationPreferenceCategory.Mentions,
    actorKey: 'actorId',
    // PRD-221. `conversationId` + `messageId` are the two ids a mention written
    // inside a DM or group thread needs to become a link to the message itself
    // (`/messages?c=<conversationId>&m=<messageId>`, the deep-link contract
    // `useMessageDeepLinks` already reads). Without them a `source: 'message'`
    // mention row could build no destination at all and opened the sender's
    // profile, away from the thing they were told about.
    //
    // Safe to forward, on the same reasoning as `ConnectionRequest`'s
    // `connectionId`: both are opaque ids the recipient already holds a route
    // to. A message mention only ever reaches a PARTICIPANT of that
    // conversation (`MentionNotificationService.recipientsAllowedForSource`
    // fails closed for a `message` source), so neither id discloses a room the
    // recipient is not already in. The message's `excerpt` stays off this wire
    // like every other content-bearing key.
    clientPayloadKeys: [
      'entityKind',
      'entityRef',
      'conversationId',
      'messageId',
    ],
    // The `mention` hook folds out the recipients the message push already
    // covers (PRD-336) and names the actor by first name in a matched Go
    // together chat (PRD-423).
    push: {
      copy: {
        'push:mention.title': {
          en: 'You were mentioned',
          pt: 'Foste mencionado',
        },
        'push:mention.body': {
          en: '{name} mentioned you.',
          pt: '{name} mencionou-te.',
        },
      },
      hook: 'mention',
      render: async ({ payload, actorName, links }) => {
        const { url, communityKind } = await links.threadTarget();
        return {
          url,
          titleKey: 'push:mention.title',
          bodyKey: 'push:mention.body',
          params: { name: actorName },
          communityKind,
          // PRD-423: a Go together chat mention carries no icon, since the
          // stored avatar URL names the member's account.
          ...(payload.raw('isGoTogetherChat') === true
            ? { isIconShown: false }
            : {}),
        };
      },
    },
  }),
  [NotificationType.InviteAccepted]: kind({
    delivery: NotificationPreferenceCategory.Invitations,
    actorKey: 'actorId',
  }),
  [NotificationType.SubprofileInvite]: kind({
    delivery: NotificationPreferenceCategory.Personas,
    actorKey: 'invitedByUserId',
    clientPayloadKeys: ['subprofileName', 'subprofileSlugOrHandle', 'deepLink'],
  }),
  [NotificationType.SubprofileCoOwnerJoined]: kind({
    delivery: NotificationPreferenceCategory.Personas,
    actorKey: 'joinedUserId',
    clientPayloadKeys: ['subprofileName', 'subprofileSlugOrHandle', 'deepLink'],
  }),
  [NotificationType.SubprofileDeleted]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['subprofileName'],
  }),
  [NotificationType.SubprofileMemberRemoved]: kind({
    delivery: 'always:governance',
    clientPayloadKeys: ['subprofileName'],
  }),
  [NotificationType.SubprofileCredit]: kind({
    delivery: NotificationPreferenceCategory.Recognition,
    clientPayloadKeys: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'itemTitle',
      'deepLink',
    ],
  }),
  [NotificationType.XpLevelUp]: kind({
    delivery: NotificationPreferenceCategory.Recognition,
    clientPayloadKeys: ['level', 'name'],
  }),
  [NotificationType.BadgeEarned]: kind({
    delivery: NotificationPreferenceCategory.Recognition,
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
    clientPayloadKeys: ['badgeKey', 'badgeName', 'badgeNamePt', 'eventName'],
  }),
  [NotificationType.AmbassadorGranted]: kind({
    // A change to the member's own standing on the platform, arriving at most
    // once per grant, so there is no volume for a switch to control.
    delivery: 'always:lifecycle',
    // The ambassador's own focus key and the circle's slug for the deep link.
    // The internal grant and revoke reasons are never on a notification.
    clientPayloadKeys: ['focusArea', 'communitySlug'],
  }),
  [NotificationType.AmbassadorRevoked]: kind({
    delivery: 'always:lifecycle',
  }),
  [NotificationType.PersonaUpdate]: kind({
    // The only type a FOLLOWER ever receives, and the reason the category
    // exists separately from `Personas`.
    delivery: NotificationPreferenceCategory.PersonaFollows,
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
    clientPayloadKeys: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'itemTitle',
      'newItemCount',
      'deepLink',
    ],
    // New work from a persona you follow collapses onto that PERSONA
    // (PRD-208). An owner filling in a section publishes a run of items in one
    // sitting, and "GRAIN posted a new photo" twenty times over is one act of
    // attention said twenty ways. The bundle carries the newest item's title
    // and floats back to the top, so the row stays worth opening.
    bundleOn: ['subprofileId'],
    // A persona this member follows published new work (PRD-208). Gated by
    // the member's own `PersonaFollows` category, so the push and the bell
    // answer to one switch.
    //
    // "A persona you follow published something new" (PRD-208).
    //
    // NAMES ONLY THE PERSONA. `resolveActor` is not called and no avatar rides
    // along: `PersonaUpdate` carries no actor key, and a lock screen reading a
    // pseudonymous persona's owner's name would undo the whole point of an
    // unlinked persona. The copy is the persona's own public display name and
    // the title of the newest item, both already readable by anyone who opens
    // the link.
    //
    // Deep-links to the persona's own page through the `deepLink` the fan-out
    // resolved, falling back to the persona directory so the destination is
    // never empty.
    push: {
      copy: {
        // PRD-208: a persona you follow published something. `{persona}` is
        // the persona's own public display name; there is no actor, no avatar
        // and no member name anywhere in this path.
        'push:personaUpdate.title': {
          en: 'New work from a persona you follow',
          pt: 'Novidades de uma persona que segues',
        },
        'push:personaUpdate.body': {
          en: '{persona} published something new.',
          pt: '{persona} publicou algo novo.',
        },
        'push:personaUpdate.bodyWithTitle': {
          en: '{persona} published {itemTitle}.',
          pt: '{persona} publicou {itemTitle}.',
        },
      },
      render: ({ payload }) => {
        const persona = payload.string('subprofileName') ?? 'A persona';
        const itemTitle = payload.string('itemTitle');
        return {
          url: payload.string('deepLink') ?? '/subprofiles',
          titleKey: 'push:personaUpdate.title',
          bodyKey: itemTitle
            ? 'push:personaUpdate.bodyWithTitle'
            : 'push:personaUpdate.body',
          params: { persona, itemTitle: itemTitle ?? '' },
        };
      },
    },
  }),
  [NotificationType.GroupAdded]: kind({
    // PRD-334. Being added to a group is messaging activity, so it answers to
    // the same "New message" switch: a member who turned message alerts down
    // has asked for this buzz to stop too. The group still appears in their
    // inbox.
    delivery: NotificationPreferenceCategory.NewMessages,
    // PRD-334. The owner or admin who added this member to a group, the same id
    // `GroupNotificationsListener` passes as `createForRecipients`' `actorId`,
    // so the bell names them and block and mute apply.
    actorKey: 'actorId',
    // PRD-334. `conversationId` builds the `/messages?c=<conversationId>` deep
    // link (with `source: 'message'` from `COMMON_PAYLOAD_KEYS`), the same
    // opaque id `Mention` already forwards. `groupTitle` names the group in the
    // copy; the recipient is now a participant and reads that title in their
    // own inbox, so it discloses nothing the link does not.
    clientPayloadKeys: ['conversationId', 'groupTitle'],
    // PRD-334. Somebody added this member to a group. Gated by the member's
    // own `NewMessages` category, so the push and the bell answer to one
    // switch.
    //
    // "Added to a group" (PRD-334): an owner or admin put this member into a
    // group conversation, at creation or through "Add members".
    //
    // Sent through the preview split with the generic NOTIFICATION copy: the
    // adder's name and the group's title are exactly what a lock screen must
    // not show to somebody hiding previews.
    //
    // Opens the conversation itself (`/messages?c=<conversationId>`). A group
    // title is required at creation and on rename, so the untitled branch is
    // defensive only; it drops `{group}` and invents no name.
    push: {
      copy: {
        'push:groupAdded.title': {
          en: 'Added to a group',
          pt: 'Adicionaram-te a um grupo',
        },
        'push:groupAdded.body': {
          en: '{name} added you to {group}.',
          pt: '{name} adicionou-te a {group}.',
        },
        // A group with no title yet, so there is no {group} to name.
        'push:groupAdded.bodyUntitled': {
          en: '{name} added you to a group.',
          pt: '{name} adicionou-te a um grupo.',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ payload, actorName }) => {
        const groupTitle = payload.string('groupTitle')?.trim();
        const conversationId = payload.string('conversationId');
        const params: Record<string, string> = groupTitle
          ? { name: actorName, group: groupTitle }
          : { name: actorName };
        return {
          url: conversationId
            ? `/messages?c=${encodeURIComponent(conversationId)}`
            : '/messages',
          titleKey: 'push:groupAdded.title',
          bodyKey: groupTitle
            ? 'push:groupAdded.body'
            : 'push:groupAdded.bodyUntitled',
          params,
        };
      },
    },
  }),
  [NotificationType.GroupInvite]: kind({
    // PRD-353. A group invite is the same messaging activity as `GroupAdded`,
    // routed through an accept step where `GroupAdded` seats the member
    // directly, so it answers to the same switch. The invite itself still
    // appears on `GET /group-invites` regardless of this category's
    // push/in-app state.
    delivery: NotificationPreferenceCategory.NewMessages,
    // PRD-353. The inviter, mirroring `GroupAdded` exactly: the same id
    // `GroupNotificationsListener` passes as `actorId` for a
    // `GROUP_INVITE_CREATED` event, so the bell names them and block/mute apply
    // the same way.
    actorKey: 'actorId',
    // PRD-353. Mirrors `GroupAdded` exactly (same payload shape, see
    // `NotificationType.GroupInvite`'s own doc): `conversationId` builds the
    // deep link, `groupTitle` names the group. The bell routes this one to the
    // Messages Requests tab, since the recipient is not a participant yet; that
    // routing is a client-side choice and adds no payload field.
    clientPayloadKeys: ['conversationId', 'groupTitle'],
    // PRD-353. An add could not seat this member directly and became an
    // invite instead. Same `NewMessages` gate as `GroupAdded`; the invite
    // itself still appears on `GET /group-invites` regardless of push/bell
    // preferences.
    //
    // "Invited to a group" (PRD-353): an add could not seat this member
    // directly (their own `group_add_policy` is `invite_only`, or they have a
    // prior left/removed row in this exact group) and became an invite
    // instead.
    //
    // Sent through the same preview split as `GroupAdded`, with the generic
    // NOTIFICATION copy: the inviter's name and the group's title are exactly
    // what a lock screen must not show to somebody hiding previews.
    //
    // Opens `/messages?tab=requests`: unlike the `GroupAdded` recipient, this
    // member is not yet a participant, so `GET :id/messages` would 403 them.
    // The Requests tab is where `GET /group-invites` renders the
    // accept/decline actions.
    push: {
      copy: {
        'push:groupInvite.title': {
          en: 'New group invite',
          pt: 'Novo convite de grupo',
        },
        'push:groupInvite.body': {
          en: '{name} invited you to {group}.',
          pt: '{name} convidou-te para {group}.',
        },
        // A group with no title yet, so there is no {group} to name.
        'push:groupInvite.bodyUntitled': {
          en: '{name} invited you to a group.',
          pt: '{name} convidou-te para um grupo.',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ payload, actorName }) => {
        const groupTitle = payload.string('groupTitle')?.trim();
        const params: Record<string, string> = groupTitle
          ? { name: actorName, group: groupTitle }
          : { name: actorName };
        return {
          url: '/messages?tab=requests',
          titleKey: 'push:groupInvite.title',
          bodyKey: groupTitle
            ? 'push:groupInvite.body'
            : 'push:groupInvite.bodyUntitled',
          params,
        };
      },
    },
  }),
  [NotificationType.SubprofileCreatorChanged]: kind({
    // The persona creator handoff (Phase 2, option A): every remaining member
    // learns who the creator is now, when the transfer came from the creator
    // leaving or an account erasure. The orphan repair migrations
    // (`1821500400000` and its rerun `1821700000000`) send none.
    // Reaches everyone regardless of a block or mute between any of them and
    // the departing creator, so no content-volume category may swallow it.
    delivery: 'always:governance',
    // `subprofileName` and `newCreatorName` are read back so the row says which
    // persona and who the creator is now; `isYou` is the discriminator the
    // client branches its copy on ("You are now the creator of X" vs "Ana is
    // now the creator of X") for the one row shape this type writes to every
    // remaining member. Nothing about the departing creator rides along,
    // matching the enum member's own doc.
    clientPayloadKeys: ['subprofileName', 'newCreatorName', 'isYou'],
  }),
  [NotificationType.PersonaImportReady]: kind({
    // New podcast episodes waiting for review on a persona you run: about the
    // personas you RUN, so it answers to the same toggle as the persona
    // invites.
    delivery: NotificationPreferenceCategory.Personas,
    // Persona feed import: new podcast episodes are waiting for review. The
    // recipient is a member of the persona, so its id and the feed's id are
    // routes they already hold (the review list is
    // `/subprofiles/:subprofileId/feeds/:feedId/entries`). `feedTitle` is the
    // show's public channel title; `newItemCount` is a NUMBER the copy is
    // CLDR-pluralised on. No episode title or description rides along.
    clientPayloadKeys: [
      'subprofileId',
      'subprofileName',
      'subprofileSlugOrHandle',
      'feedId',
      'feedTitle',
      'newItemCount',
    ],
    // New podcast episodes waiting for review collapse onto the PERSONA, so
    // several feeds on one persona syncing within the window stay one row.
    bundleOn: ['subprofileId'],
  }),
} satisfies Partial<Record<NotificationType, NotificationKindSpec>>;
