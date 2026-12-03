import { GATHERINGS_BOARD_PATH, gatheringPath } from '../../events/event-paths';
import { HOST_SWITCHED_OFF_REASON } from '../../go-together/go-together-notice-reasons';
import { NotificationType } from '../entities/notification.entity';
import { NotificationPreferenceCategory } from '../notification-preference-category';
import {
  kind,
  type NotificationKindSpec,
  type PayloadReader,
} from './notification-kind-spec';

/** The Go together meet-again page for one group. Mirrors
 *  `routes.goTogetherFeedback` in the frontend's `routeMap.ts`, the same
 *  link the bell row opens (`notifications.adapters.ts`). */
const GO_TOGETHER_FEEDBACK_PATH = '/go-together/feedback';

/**
 * Where an event updated or cancelled push opens. `/gatherings/<slug>`: the
 * SPA's own detail route. This used to say `/events/<slug>`, which the
 * frontend router has no match for, so every reminder and cancellation push
 * landed the member on 404 (PRD-180).
 */
function eventPushUrl(payload: PayloadReader): string {
  const eventSlug = payload.string('eventSlug');
  return eventSlug ? gatheringPath(eventSlug) : GATHERINGS_BOARD_PATH;
}

/** The catalog key of one unmatched notice's body: the host switched Go
 *  together off, the final pass, or a pass that may still be followed by
 *  another. */
function goTogetherUnmatchedBodyKey(payload: PayloadReader): string {
  if (payload.string('reason') === HOST_SWITCHED_OFF_REASON) {
    return 'push:goTogether.unmatched.bodyHostSwitchedOff';
  }
  if (payload.raw('isFinal') === true) {
    return 'push:goTogether.unmatched.bodyFinal';
  }
  return 'push:goTogether.unmatched.body';
}

/** A Go together push's destination: the gathering's own page, or the
 *  notifications centre when the payload carries no slug. */
function goTogetherEventUrl(payload: PayloadReader): string {
  const eventSlug = payload.string('eventSlug');
  return eventSlug ? gatheringPath(eventSlug) : '/notifications';
}

/**
 * The event kinds: invitations, reminders, RSVPs, changes and cancellations,
 * lineups, guest communities, announcements, the venue ask and Go together.
 */
export const EVENT_KINDS = {
  [NotificationType.EventInvite]: kind({
    delivery: NotificationPreferenceCategory.EventInvites,
    actorKey: 'inviterId',
  }),
  [NotificationType.EventReminder]: kind({
    delivery: NotificationPreferenceCategory.EventReminders,
    // PRD-404. The reminder names the gathering it is about: `eventTitle` is
    // the gathering's own public title for the copy, and `source` +
    // `eventSlug` build the deep link. The two routing keys also ride in
    // COMMON_PAYLOAD_KEYS; they are listed here so the reminder's full
    // contract with the client reads in one place. `eventId` and `startAt`
    // stay server-side: the copy formats no time, and the link needs no id.
    clientPayloadKeys: ['source', 'eventSlug', 'eventTitle'],
    // Pushes from `event-reminders.service.ts`; the generic path would
    // double-send.
    push: 'elsewhere',
  }),
  [NotificationType.WaitlistPromoted]: kind({
    delivery: 'always:decision',
  }),
  [NotificationType.EventCancelled]: kind({
    delivery: 'always:decision',
    // A cancellation collapses onto its SERIES, and only onto a series
    // (ENG-141). This is the second exception to the always-delivered rule,
    // and it is narrower than `AdminQueueItem`'s: a standalone cancellation
    // has no `seriesId`, returns null here, and keeps its own row exactly as
    // every other outcome does. Two occurrences of the same weekly group
    // coming off the calendar, though, are one decision said twice, and "your
    // Tuesday group is cancelled" is not made truer by arriving thirty times.
    // `EventsService.cancel` already sends one message for a whole series;
    // this is the guard for any path that ever cancels them singly.
    bundleOn: ['seriesId'],
    // Event changed/cancelled are always-on (important + infrequent, no
    // toggle), exactly like their in-app rows: no category gate, so every
    // recipient in the batch goes straight to the send with no preference
    // query at all. The emitter already resolved and carried `title` +
    // `eventSlug` in the payload (see events.service.ts), so these are read
    // from there with no extra event lookup. A missing title degrades to a
    // neutral fallback.
    push: {
      copy: {
        'push:event.cancelled.title': {
          en: 'Event cancelled',
          pt: 'Evento cancelado',
        },
        'push:event.cancelled.body': {
          en: '{event} has been cancelled.',
          pt: '{event} foi cancelado.',
        },
        // ENG-141: a series cancellation is ONE message covering every date
        // it took off the calendar. Cancelling a weekly group thirty weeks
        // out used to send thirty separate pushes in a burst, one per
        // occurrence.
        //
        // TWO KEYS, because the service worker's catalog has no CLDR plural
        // support: `formatPushCopy` does plain `{token}` interpolation, so a
        // single "{count} later dates" string renders "1 later dates" for a
        // two-date series. The SENDER picks the key; it is the side that knows
        // the count. The singular drops the number entirely, since "1" says
        // nothing the word "next" does not. In Portuguese the chosen form also
        // avoids gender agreement: the subject mixed a masculine title with
        // "datas", which is feminine.
        'push:event.cancelled.seriesBodyOne': {
          en: '{event} has been cancelled, and so has the next date.',
          pt: '{event} foi cancelado, e a data seguinte também.',
        },
        'push:event.cancelled.seriesBody': {
          en: '{event} has been cancelled, and so have the next {count} dates.',
          pt: '{event} foi cancelado, e mais {count} datas seguintes também.',
        },
      },
      render: ({ payload }) => {
        const title = payload.string('title') ?? 'An event';
        // How many dates a cancellation took off the calendar (ENG-141). One
        // message now covers a whole series, so the copy has to say so:
        // naming a single Tuesday when thirty of them are gone leaves the
        // other twenty-nine unexplained. Absent or 1 keeps the original
        // single-gathering sentence, which is what every cancellation before
        // series support said.
        const occurrenceCount = payload.number('occurrenceCount') ?? 1;
        const isSeries = occurrenceCount > 1;
        // How many dates BESIDES the one named in the body.
        const laterCount = occurrenceCount - 1;
        const bodyKey = !isSeries
          ? 'push:event.cancelled.body'
          : laterCount === 1
            ? 'push:event.cancelled.seriesBodyOne'
            : 'push:event.cancelled.seriesBody';
        return {
          url: eventPushUrl(payload),
          titleKey: 'push:event.cancelled.title',
          bodyKey,
          // `count` rides along only for the plural series body, the one
          // string that interpolates it. A plain cancellation carries no
          // `{count}` token, so sending `count: '0'` would put a number on the
          // wire that no copy can render and that means nothing if it ever
          // were rendered.
          params: {
            event: title,
            ...(isSeries && laterCount > 1
              ? { count: String(laterCount) }
              : {}),
          },
        };
      },
    },
  }),
  [NotificationType.EventRsvp]: kind({
    delivery: NotificationPreferenceCategory.EventActivity,
    // Member-driven coverage-sweep types. The system-driven ones
    // (JoinRequestApproved/Declined, ListingApproved, ReportResolved,
    // AppealResolved, RoadmapStatus) carry no actor (the platform is telling
    // you about your own status), so they have no actor key and resolve to
    // `actor: null`, exactly like PromotedToMember/WaitlistPromoted.
    actorKey: 'actorId',
    // The host's own event title, so the bell names which event got the RSVP.
    // `actorId` stays off the wire; the actor resolves separately.
    clientPayloadKeys: ['eventTitle'],
    // "Someone RSVP'd" collapses onto the gathering.
    bundleOn: ['eventSlug', 'eventId'],
  }),
  [NotificationType.EventUpdated]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['changes', 'title'],
    // Event changed/cancelled are always-on (important + infrequent, no
    // toggle), exactly like their in-app rows: no category gate, so every
    // recipient in the batch goes straight to the send with no preference
    // query at all. The emitter already resolved and carried `title` +
    // `eventSlug` in the payload (see events.service.ts), so these are read
    // from there with no extra event lookup. A missing title degrades to a
    // neutral fallback.
    push: {
      copy: {
        'push:event.updated.title': {
          en: 'Event updated',
          pt: 'Evento atualizado',
        },
        'push:event.updated.body': {
          en: '{event} has new details. Tap to see what changed.',
          pt: '{event} tem novos detalhes. Toca para ver o que mudou.',
        },
      },
      render: ({ payload }) => ({
        url: eventPushUrl(payload),
        titleKey: 'push:event.updated.title',
        bodyKey: 'push:event.updated.body',
        params: { event: payload.string('title') ?? 'An event' },
      }),
    },
  }),
  [NotificationType.EventCohostInvite]: kind({
    delivery: NotificationPreferenceCategory.EventActivity,
    clientPayloadKeys: ['title'],
  }),
  [NotificationType.EventLineupInvite]: kind({
    delivery: NotificationPreferenceCategory.EventActivity,
    // Lineup invites. The organizer who sent the invite, resolved for the
    // performer's bell, and the performer who answered, resolved for the
    // organizer's bell. Each emit site passes the same id as `create`'s
    // `actorId` argument, so block and mute apply either way.
    actorKey: 'actorId',
    // Lineup invites. `role` is the craft the organizer picked, for the copy:
    // the client offers a closed set of labels while the server accepts any
    // short label. The invite deep link uses
    // `inviteId` (the lineup row id) from COMMON_PAYLOAD_KEYS.
    clientPayloadKeys: ['role'],
  }),
  [NotificationType.EventLineupAccepted]: kind({
    delivery: NotificationPreferenceCategory.EventActivity,
    actorKey: 'actorId',
    clientPayloadKeys: ['role'],
  }),
  [NotificationType.EventLineupDeclined]: kind({
    delivery: NotificationPreferenceCategory.EventActivity,
    actorKey: 'actorId',
    clientPayloadKeys: ['role'],
  }),
  [NotificationType.EventCommunityInvite]: kind({
    // Guest communities: the same switch as the co-host invite.
    delivery: NotificationPreferenceCategory.EventActivity,
    // Guest communities. The organiser who invited the community, resolved for
    // the guest team's bell, and the team member who answered, resolved for
    // the organisers' bell. Each emit site passes the same id as the trailing
    // `actorId` argument, so block and mute apply either way.
    actorKey: 'actorId',
    // Guest communities. The gathering's own title and the guest
    // community's name for the copy, plus `leadCommunityName` when the emit
    // site carried it (a private lead is left off there). `decision` picks the
    // answer's sentence. `inviteId`, `eventSlug`, `communitySlug` and `source`
    // ride in COMMON_PAYLOAD_KEYS and build `/collab-invites/:inviteId` or
    // the gathering link.
    clientPayloadKeys: ['eventTitle', 'communityName', 'leadCommunityName'],
  }),
  [NotificationType.EventCommunityInviteResponse]: kind({
    delivery: NotificationPreferenceCategory.EventActivity,
    actorKey: 'actorId',
    clientPayloadKeys: ['eventTitle', 'communityName', 'decision'],
  }),
  [NotificationType.EventInviteRequest]: kind({
    // Member-sent event invites: the organiser request and the inviter's
    // replies.
    delivery: NotificationPreferenceCategory.EventActivity,
    // The inviter on a request to the organisers, and the invitee on an
    // accepted reply. The declined reply names no one.
    actorKey: 'actorId',
    // Member-sent event invites: the event title for the copy. `actorId` stays
    // off the wire; the actor resolves separately.
    clientPayloadKeys: ['eventTitle'],
  }),
  [NotificationType.EventInviteRequestDeclined]: kind({
    delivery: NotificationPreferenceCategory.EventActivity,
    clientPayloadKeys: ['eventTitle'],
  }),
  [NotificationType.EventInviteAccepted]: kind({
    delivery: NotificationPreferenceCategory.EventActivity,
    actorKey: 'actorId',
    clientPayloadKeys: ['eventTitle'],
  }),
  [NotificationType.VenueEventAttachment]: kind({
    delivery: 'always:unlisted',
    // LOC-16, "a gathering has been listed at your venue". The business's own
    // public name and the gathering's own public title, which is exactly what
    // the owner needs to decide whether to confirm the attachment or detach
    // it. Both are already public on the two pages this row links between, and
    // this type is only ever raised for a PUBLISHED gathering scoped `public`
    // or `members`, so neither field can carry a private gathering's title.
    //
    // The deep link is built from `source` + `listingSlug` + `eventSlug`, all
    // three already in `COMMON_PAYLOAD_KEYS`. There is no actor key for this
    // type and no `actorId` in the payload: see the enum member's own doc for
    // why naming the host here would let a block suppress the warning.
    clientPayloadKeys: ['listingName', 'eventTitle'],
    // A gathering has named this member's venue (LOC-16). Always-on: it is
    // the platform telling a business its name has been attached to
    // somebody else's event, which is a decision about something of theirs,
    // and the only prompt to confirm or detach.
    //
    // A gathering has named this member's listing as its venue (LOC-16).
    //
    // Always-on, straight to the send: the recipient is the venue owner, and
    // this is the one prompt that lets them confirm or detach before the
    // attachment reaches the public page. The deep link goes to the listing,
    // because confirm and detach live on the owner's side of the listing.
    //
    // No actor is named anywhere here, matching the notification itself:
    // running this through the block filter would let a host the owner has
    // blocked attach a gathering to that owner's page and silently suppress
    // the only warning they would get.
    push: {
      copy: {
        // A gathering has named this member's venue (LOC-16). The one prompt
        // to confirm or detach before it reaches the venue's public page.
        'push:venue.attachment.title': {
          en: 'An event at your venue',
          pt: 'Um evento no teu espaço',
        },
        'push:venue.attachment.body': {
          en: '{listingName} has been named as the venue for "{eventTitle}".',
          pt: '{listingName} foi indicado como o espaço de "{eventTitle}".',
        },
      },
      render: ({ payload }) => {
        const listingSlug = payload.string('listingSlug');
        return {
          url: listingSlug
            ? `/local/directory/${listingSlug}`
            : '/local/directory',
          titleKey: 'push:venue.attachment.title',
          bodyKey: 'push:venue.attachment.body',
          params: {
            listingName: payload.string('listingName') ?? 'Your venue',
            eventTitle: payload.string('eventTitle') ?? 'an event',
          },
        };
      },
    },
  }),
  [NotificationType.EventAnnouncement]: kind({
    delivery: 'always:unlisted',
    // The host or co-host who posted the announcement, so the bell shows
    // whose gathering just changed and who said so (LOC-06).
    actorKey: 'actorId',
    // LOC-06, a host's announcement to the people coming. `title` is the
    // GATHERING's own title (announcements have none of their own), and every
    // recipient holds a live RSVP or a standing invite to it, so they already
    // read that title on the event page the row opens. `source` + `eventSlug`
    // ride in COMMON_PAYLOAD_KEYS and build the deep link. The announcement
    // `body` appears in no entry, like every content-bearing key.
    clientPayloadKeys: ['title'],
    // `body`: the host's announcement (`EventAnnouncementsService`), shown in
    // full on the event page.
    exportWithheldTextKeys: ['body'],
  }),
  [NotificationType.EventNearlyFull]: kind({
    delivery: NotificationPreferenceCategory.EventCapacity,
    // PRD-18, "last few spots". The gathering's own public title for the copy,
    // and how many seats are left. `seatsRemaining` is a NUMBER the copy is
    // CLDR-pluralised on, and it is absent when the host hid the attendee
    // count (`Event.showAttendeeCount`), since with a public capacity it
    // spells out the seats taken. `source` + `eventSlug` ride in
    // COMMON_PAYLOAD_KEYS and are what the deep link is built from. Nothing
    // about who is attending rides along: a roster is read on the gathering's
    // own page, under the member's own authentication.
    clientPayloadKeys: ['title', 'seatsRemaining'],
  }),
  [NotificationType.GoTogetherPairInvite]: kind({
    // Go together. The pair invite is an invitation; the group lifecycle is
    // the same lead-time nudge as a reminder for a gathering you are
    // attending; a mutual "meet again" is a new connection.
    delivery: NotificationPreferenceCategory.EventInvites,
    // Go together. The friend who sent the pair invite, and the other member of
    // a mutual "meet again", so the bell names them and block and mute apply.
    actorKey: 'actorId',
    // Go together (design spec 2026-09-28). Ids and the gathering's own public
    // title only: no member-authored text, no questionnaire answers, no match
    // reasons. `eventSlug` rides in `COMMON_PAYLOAD_KEYS` and is what the deep
    // link is built from.
    clientPayloadKeys: ['eventId', 'eventTitle'],
    // Go together: a member invites a friend to go to a gathering with them
    // as a pair (Task 3). Gated by `EventInvites`, the same category an event
    // RSVP invite answers to.
    //
    // "Ana wants to go to a gathering together" (Go together, Task 3): a
    // friend who opted in to a gathering invited this member to join them as
    // a pair, so the two are matched into a group together.
    //
    // Sent through the preview split with the generic NOTIFICATION copy: the
    // inviting member's name is exactly what a lock screen must not show to
    // somebody hiding previews. The copy never names the gathering itself
    // (spec 7), so even the rich variant says only that an invite exists.
    //
    // Opens the gathering's own page via `gatheringPath`, the shared route
    // contract with the frontend (`event-paths.ts`), falling back to the
    // gatherings board when the payload carries no slug.
    //
    // ENG-750: a dormant invite the reconcile sweep woke later carries
    // `isWokenInvite: true` and `invitedAt` (`sendPairInviteNoticeOnce`). Its
    // push says the friend was asked earlier ("Ana asked you to go to an event
    // together") and is stamped with `invitedAt`, so the notification shows
    // when the invite was sent. A missing or unreadable `invitedAt` keeps the
    // row's own time.
    push: {
      copy: {
        // QueerPulse Go together (design spec 2026-09-28). None of these
        // names the gathering.
        'push:goTogether.pairInvite.title': {
          en: 'Go together',
          pt: 'Vamos juntes',
        },
        'push:goTogether.pairInvite.body': {
          en: '{name} wants to go to an event together',
          pt: '{name} quer ir contigo a um evento',
        },
        'push:goTogether.pairInvite.bodyEarlier': {
          en: '{name} asked you to go to an event together',
          pt: '{name} convidou-te para ir a um evento juntes',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ payload, actorName }) => {
        const eventSlug = payload.string('eventSlug');
        const isWokenInvite = payload.raw('isWokenInvite') === true;
        // A woken invite is stamped with `invitedAt`; a missing or unreadable
        // value keeps the row's own time (the generic path's default).
        const invitedAtTime = Date.parse(payload.string('invitedAt') ?? '');
        return {
          ...(isWokenInvite && Number.isFinite(invitedAtTime)
            ? { timestamp: invitedAtTime }
            : {}),
          url: eventSlug ? gatheringPath(eventSlug) : GATHERINGS_BOARD_PATH,
          titleKey: 'push:goTogether.pairInvite.title',
          bodyKey: isWokenInvite
            ? 'push:goTogether.pairInvite.bodyEarlier'
            : 'push:goTogether.pairInvite.body',
          params: { name: actorName },
        };
      },
    },
  }),
  [NotificationType.GoTogetherGroupReady]: kind({
    delivery: NotificationPreferenceCategory.EventReminders,
    clientPayloadKeys: ['eventId', 'eventTitle', 'groupId', 'conversationId'],
    // Go together: an opt-in window closed and this member's group is ready.
    // Gated by `EventReminders`, the same category the gathering itself uses.
    //
    // "Your group for a gathering is ready" (Go together, Task 3): the opt-in
    // window closed and this member's group was seated.
    //
    // Sent through the preview split with the generic NOTIFICATION copy.
    // There is no actor: the matching pass itself forms a group, so the copy
    // carries no name and takes no `l10n.params`. The copy never names the
    // gathering itself (spec 7).
    //
    // Opens the gathering's own page via `gatheringPath`, falling back to
    // `/notifications` when the payload carries no slug: unlike the pair
    // invite, this member is already grouped, so the gatherings board is a
    // worse fallback than the notifications centre.
    push: {
      copy: {
        'push:goTogether.groupReady.title': {
          en: 'Go together',
          pt: 'Vamos juntes',
        },
        'push:goTogether.groupReady.body': {
          en: 'Your group for an event is ready',
          pt: 'O teu grupo para um evento está pronto',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ payload }) => ({
        url: goTogetherEventUrl(payload),
        titleKey: 'push:goTogether.groupReady.title',
        bodyKey: 'push:goTogether.groupReady.body',
        params: {},
      }),
    },
  }),
  [NotificationType.GoTogetherUnmatched]: kind({
    delivery: NotificationPreferenceCategory.EventReminders,
    // `reason` is a fixed code with no member-authored text: its one writer
    // (`GoTogetherHostService.notifySwitchedOff`) sends only
    // `'hostSwitchedOff'`, and the bell reads only that value.
    clientPayloadKeys: ['eventId', 'eventTitle', 'isFinal', 'reason'],
    // Go together (PRD-420): someone left this member's group, which may
    // carry a merge offer that expires; the run could not place them; or the
    // gathering is over and the meet-again questions are open. All three are
    // gated by `EventReminders`, the category the bell already gives them.
    //
    // "We couldn't find a group for you yet" (Go together, PRD-420). A run
    // could not place this member. `isFinal: true` is the last pass before the
    // gathering, and its body says so; otherwise a later pass may still seat
    // them. `reason: HOST_SWITCHED_OFF_REASON` (sent with `isFinal: true`)
    // means the host switched Go together off for the gathering, and gets a
    // body of its own.
    //
    // Sent through the preview split with the generic NOTIFICATION copy. No
    // actor and no gathering name (spec 7). Opens the gathering's own page,
    // the same link the bell row opens; falls back to `/notifications`.
    push: {
      copy: {
        'push:goTogether.unmatched.title': {
          en: 'Go together',
          pt: 'Vamos juntes',
        },
        'push:goTogether.unmatched.body': {
          en: "We couldn't find a group for you yet. We'll keep looking",
          pt: 'Ainda não encontrámos um grupo para ti. Vamos continuar a procurar',
        },
        'push:goTogether.unmatched.bodyFinal': {
          en: "We weren't able to place you in a group this time",
          pt: 'Desta vez não foi possível juntar-te a um grupo',
        },
        'push:goTogether.unmatched.bodyHostSwitchedOff': {
          en: 'The host switched Go together off for this event',
          pt: 'Quem organiza desligou o Vamos juntes neste evento',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ payload }) => ({
        url: goTogetherEventUrl(payload),
        titleKey: 'push:goTogether.unmatched.title',
        bodyKey: goTogetherUnmatchedBodyKey(payload),
        params: {},
      }),
    },
  }),
  [NotificationType.GoTogetherMemberLeft]: kind({
    delivery: NotificationPreferenceCategory.EventReminders,
    clientPayloadKeys: [
      'eventId',
      'eventTitle',
      'groupId',
      'mergeOfferGroupId',
    ],
    // Go together (PRD-420): see `GoTogetherUnmatched`, gated by
    // `EventReminders` like it.
    //
    // "Someone left your group" (Go together, PRD-420). When the group got
    // small before the gathering, the row carries `mergeOfferGroupId`, an
    // offer to move into another group that stops being open as soon as that
    // group fills, so it is worth a buzz; the body then says there is a group
    // with room.
    //
    // Sent through the preview split with the generic NOTIFICATION copy, like
    // the group ready notice. There is no actor: the copy never says who left,
    // and never names the gathering (spec 7). Opens the gathering's own page,
    // where the group card shows the offer, the same link the bell row opens;
    // falls back to `/notifications`.
    push: {
      copy: {
        'push:goTogether.memberLeft.title': {
          en: 'Go together',
          pt: 'Vamos juntes',
        },
        'push:goTogether.memberLeft.body': {
          en: 'Someone left your group for an event',
          pt: 'Alguém saiu do teu grupo para um evento',
        },
        'push:goTogether.memberLeft.bodyMergeOffer': {
          en: 'Someone left your group. Another group has room for you',
          pt: 'Alguém saiu do teu grupo. Há outro grupo com lugar para ti',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ payload }) => ({
        url: goTogetherEventUrl(payload),
        titleKey: 'push:goTogether.memberLeft.title',
        bodyKey:
          payload.string('mergeOfferGroupId') !== undefined
            ? 'push:goTogether.memberLeft.bodyMergeOffer'
            : 'push:goTogether.memberLeft.body',
        params: {},
      }),
    },
  }),
  [NotificationType.GoTogetherMeetAgain]: kind({
    delivery: NotificationPreferenceCategory.EventReminders,
    clientPayloadKeys: ['eventId', 'eventTitle', 'groupId'],
    // Go together (PRD-420): see `GoTogetherUnmatched`, gated by
    // `EventReminders` like it.
    //
    // "Want to meet your group again?" (Go together, PRD-420): the gathering
    // is over and the meet-again questions are open for a week.
    //
    // Sent through the preview split with the generic NOTIFICATION copy. No
    // actor and no gathering name (spec 7). Opens the feedback page for that
    // one group, the same link the bell row opens; falls back to
    // `/notifications` when the payload has no group.
    push: {
      copy: {
        'push:goTogether.meetAgain.title': {
          en: 'Go together',
          pt: 'Vamos juntes',
        },
        'push:goTogether.meetAgain.body': {
          en: 'Want to meet your group again?',
          pt: 'Queres voltar a encontrar o teu grupo?',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ payload }) => {
        const groupId = payload.string('groupId');
        return {
          url: groupId
            ? `${GO_TOGETHER_FEEDBACK_PATH}/${encodeURIComponent(groupId)}`
            : '/notifications',
          titleKey: 'push:goTogether.meetAgain.title',
          bodyKey: 'push:goTogether.meetAgain.body',
          params: {},
        };
      },
    },
  }),
  [NotificationType.GoTogetherMutual]: kind({
    delivery: NotificationPreferenceCategory.Connections,
    actorKey: 'actorId',
    clientPayloadKeys: ['eventId', 'eventTitle', 'groupId'],
    // Go together: both members of a pair said they want to meet again.
    // Gated by `Connections`, the same category a mutual connection request
    // answers to.
    //
    // "You and Ana both want to meet again" (Go together, Task 3): both
    // members of a past pair said, independently, that they want to meet
    // again.
    //
    // Sent through the preview split with the generic NOTIFICATION copy: the
    // other member's name is exactly what a lock screen must not show to
    // somebody hiding previews.
    //
    // Opens `/notifications`: this event carries no gathering slug of its
    // own, only the past pairing, so the notifications centre is the one
    // destination that always reads.
    push: {
      copy: {
        'push:goTogether.mutual.title': {
          en: 'Go together',
          pt: 'Vamos juntes',
        },
        'push:goTogether.mutual.body': {
          en: 'You and {name} both want to meet again',
          pt: 'Tu e {name} querem voltar a encontrar-se',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ actorName }) => ({
        url: '/notifications',
        titleKey: 'push:goTogether.mutual.title',
        bodyKey: 'push:goTogether.mutual.body',
        params: { name: actorName },
      }),
    },
  }),
} satisfies Partial<Record<NotificationType, NotificationKindSpec>>;
