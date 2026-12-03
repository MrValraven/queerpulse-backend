import { NotificationType } from '../entities/notification.entity';
import { NotificationPreferenceCategory } from '../notification-preference-category';
import { kind, type NotificationKindSpec } from './notification-kind-spec';

/** A persona's Works at pane, where a listing team invite is answered. */
function listingTeamInviteUrl(subprofileId: string): string {
  return `/account/subprofiles/${encodeURIComponent(subprofileId)}/edit?pane=works-at`;
}

/** The listing editor's Team section, where a team request is answered. */
function listingTeamRequestUrl(listingRef: string): string {
  return `/local/directory/list/${encodeURIComponent(listingRef)}/edit#lb-editor-team`;
}

/** The housing decision copy variant for each moderator decision. */
const HOUSING_DECISION_COPY_VARIANTS: Record<string, string> = {
  approve: 'approved',
  request_changes: 'changesRequested',
  reject: 'rejected',
  take_down: 'takenDown',
};

/** The group listing copy variant for a moderator decision. */
function groupListingCopyVariant(decision: string | undefined): string {
  if (decision === 'live') return 'live';
  if (decision === 'question') return 'question';
  // PRD-463: a moderator took an already-published listing down. "Was not
  // published" would misdescribe it, so it gets its own sentence.
  if (decision === 'hidden') return 'hidden';
  return 'declined';
}

/**
 * The listing kinds: business listings and their teams, safe spaces,
 * opportunities and volunteering, barter, changemaker nominations, housing
 * and landlords.
 */
export const LISTING_KINDS = {
  [NotificationType.JobApplication]: kind({
    delivery: NotificationPreferenceCategory.Opportunities,
    actorKey: 'actorId',
  }),
  [NotificationType.ListingApproved]: kind({
    delivery: 'always:decision',
  }),
  [NotificationType.ListingReview]: kind({
    delivery: 'always:decision',
    actorKey: 'actorId',
    clientPayloadKeys: ['field'],
  }),
  [NotificationType.VolunteerApplicationReceived]: kind({
    delivery: NotificationPreferenceCategory.Opportunities,
    actorKey: 'actorId',
    clientPayloadKeys: ['opportunitySlug'],
  }),
  [NotificationType.VolunteerApplicationDecided]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['status', 'opportunitySlug'],
  }),
  [NotificationType.VolunteerTeamInvite]: kind({
    // SEC-112. A poster named you on their opportunity's team.
    delivery: NotificationPreferenceCategory.Opportunities,
    // SEC-112. The poster who named the member on their team.
    actorKey: 'actorId',
    // SEC-112. The slug builds the deep link; `opportunityRole` is the
    // posting's own public role title, so the row says which opportunity.
    clientPayloadKeys: ['opportunitySlug', 'opportunityRole'],
  }),
  [NotificationType.VolunteerTeamAccepted]: kind({
    // ENG-740. Someone you named on your team accepted, declined or left.
    delivery: NotificationPreferenceCategory.Opportunities,
    // ENG-740. The invitee who answered, resolved for the poster's bell.
    actorKey: 'actorId',
    // ENG-740. The poster's own opportunity, so the row says which team.
    clientPayloadKeys: ['opportunitySlug', 'opportunityRole'],
  }),
  [NotificationType.VolunteerTeamDeclined]: kind({
    delivery: NotificationPreferenceCategory.Opportunities,
    actorKey: 'actorId',
    clientPayloadKeys: ['opportunitySlug', 'opportunityRole'],
  }),
  [NotificationType.VolunteerTeamLeft]: kind({
    delivery: NotificationPreferenceCategory.Opportunities,
    actorKey: 'actorId',
    clientPayloadKeys: ['opportunitySlug', 'opportunityRole'],
  }),
  [NotificationType.SafeSpaceVouch]: kind({
    // A safe-space vouch is a vouch: the same member-facing toggle governs
    // both.
    delivery: NotificationPreferenceCategory.Vouches,
    // The voucher, resolved for the bell + push. An ANONYMOUS safe-space vouch
    // omits `voucherId` from the payload entirely (the emit site only spreads
    // it for a named vouch), so this yields `null` and the row/push read as
    // "Someone", while the emit site still passes the voucher as the
    // block/mute `actorId` argument, keeping that safety gate intact.
    actorKey: 'voucherId',
    clientPayloadKeys: ['spaceName', 'spaceSlug'],
    push: {
      copy: {
        'push:safeSpace.vouch.title': {
          en: 'New vouch for your safe space',
          pt: 'Novo aval para o teu espaço seguro',
        },
        'push:safeSpace.vouch.body': {
          en: '{name} vouched for {space}.',
          pt: '{name} avalizou {space}.',
        },
      },
      render: ({ payload, actorName }) => {
        // The voucher: `null` (so `name` → "Someone") for an anonymous vouch,
        // whose emit site omits `voucherId` from the payload. The space
        // name/slug are carried on the payload by the emit site (no extra
        // listing lookup here).
        const space = payload.string('spaceName') ?? 'your space';
        const spaceSlug = payload.string('spaceSlug');
        // Deep-link the owner to their space's detail page; fall back to the
        // Safe Spaces directory when the slug is somehow absent (never a
        // broken link).
        const url = spaceSlug
          ? `/local/directory/${spaceSlug}`
          : '/local/safe-spaces';
        return {
          url,
          titleKey: 'push:safeSpace.vouch.title',
          bodyKey: 'push:safeSpace.vouch.body',
          params: { name: actorName, space },
        };
      },
    },
  }),
  [NotificationType.HousingListingMatch]: kind({
    delivery: NotificationPreferenceCategory.Opportunities,
    clientPayloadKeys: ['title', 'area', 'slug'],
    push: {
      copy: {
        'push:housing.match.title': {
          en: 'A home matches your search',
          pt: 'Uma casa corresponde à tua procura',
        },
        'push:housing.match.body': {
          en: '{title} in {area} matches a search you saved.',
          pt: '{title} em {area} corresponde a uma procura que guardaste.',
        },
        'push:housing.match.bodyNoArea': {
          en: '{title} matches a search you saved.',
          pt: '{title} corresponde a uma procura que guardaste.',
        },
      },
      // Takes the default gate: the member's Opportunities push switch
      // (`opportunities`), which `delivery` names. The saved search's
      // `alertsEnabled` flag decides whether this notification exists at all.
      render: ({ payload }) => {
        const title = payload.string('title') ?? 'A new home';
        const area = payload.string('area');
        const slug = payload.string('slug');
        return {
          url: slug ? `/housing/${slug}` : '/housing',
          titleKey: 'push:housing.match.title',
          bodyKey: area
            ? 'push:housing.match.body'
            : 'push:housing.match.bodyNoArea',
          params: { title, area: area ?? '' },
        };
      },
    },
  }),
  [NotificationType.ListingClaimApproved]: kind({
    delivery: 'always:decision',
    // The answer to the member's OWN ownership claim. `listingName` is the
    // business's public name, so the row says which claim was answered. The
    // decline carries no reviewer reason: `ListingClaimsService.review` takes
    // none. The claimant's own note stays in the claim row.
    clientPayloadKeys: ['listingName'],
  }),
  [NotificationType.ListingClaimDeclined]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['listingName'],
  }),
  [NotificationType.ListingEditSuggestionAccepted]: kind({
    delivery: NotificationPreferenceCategory.Listings,
    clientPayloadKeys: ['field'],
  }),
  [NotificationType.ListingCoManagerInvite]: kind({
    delivery: NotificationPreferenceCategory.Listings,
    // The listing OWNER who sent the co-manager invitation, resolved for the
    // invited member's bell so the ask has a face on it.
    actorKey: 'actorId',
    // The business's own public name, for copy like "Ana asked you to help
    // manage Lux Cafe". `listingSlug` and `inviteId` already ride along in
    // `COMMON_PAYLOAD_KEYS`, which is what the accept/decline deep link is
    // built from. `listingRef` is deliberately absent: it is the key to every
    // management route, and it belongs only in the invite response the member
    // fetches under their own authentication.
    clientPayloadKeys: ['listingName'],
  }),
  [NotificationType.ListingCoManagerInviteAccepted]: kind({
    delivery: NotificationPreferenceCategory.Listings,
    // The invited member, resolved for the owner's bell on their answer.
    actorKey: 'actorId',
    clientPayloadKeys: ['listingName'],
  }),
  [NotificationType.ListingCoManagerInviteDeclined]: kind({
    delivery: NotificationPreferenceCategory.Listings,
    actorKey: 'actorId',
    clientPayloadKeys: ['listingName'],
  }),
  [NotificationType.ListingOwnerOffer]: kind({
    delivery: NotificationPreferenceCategory.Listings,
    // The offering admin, resolved for the member's bell so the offer has a
    // face on it.
    actorKey: 'actorId',
    // The business's own public name, for copy like "an admin has offered you
    // ownership of Lux Cafe". `listingSlug` already rides along in
    // `COMMON_PAYLOAD_KEYS`, which is what the deep link is built from.
    clientPayloadKeys: ['listingName'],
    // An admin has offered this member ownership of a listing that has
    // none. Gated by the member's own `Listings` category, so the push
    // and the bell answer to one switch.
    /**
     * "An admin has offered you ownership of Lux Cafe" (admin-authored
     * listing ownership offers).
     *
     * Gated by `Listings`, the same category the bell row sits behind, and
     * sent through the preview split with the generic NOTIFICATION copy: the
     * offering admin's name and the listing's own public name are exactly what
     * a lock screen must not show to somebody hiding previews.
     *
     * Opens the account profile's Places section (`/account/profile#places`),
     * where the accept/decline controls actually live. The listing's own
     * public page (`/local/directory/<listingSlug>`) has no accept button on
     * it at all, which is exactly the mistake this route used to make: the
     * in-app bell notification for this same event was already corrected to
     * the Places section (`notifications.adapters.ts`'s `listing_owner_offer`
     * branch), and this push route was the one place left disagreeing with it.
     */
    push: {
      copy: {
        'push:listingOwnerOffer.title': {
          en: 'Ownership offer',
          pt: 'Oferta de propriedade',
        },
        'push:listingOwnerOffer.body': {
          en: '{name} has offered you ownership of {listingName}.',
          pt: '{name} ofereceu-te a propriedade de {listingName}.',
        },
      },
      hiddenPreviewCopy: 'notification',
      render: ({ payload, actorName }) => ({
        url: '/account/profile#places',
        titleKey: 'push:listingOwnerOffer.title',
        bodyKey: 'push:listingOwnerOffer.body',
        params: {
          name: actorName,
          listingName: payload.string('listingName') ?? 'a listing',
        },
      }),
    },
  }),
  [NotificationType.ChangemakerNominationApproved]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['nomineeName', 'reviewNote'],
  }),
  [NotificationType.ChangemakerNominationDismissed]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['nomineeName', 'reviewNote'],
  }),
  [NotificationType.BarterProposalReceived]: kind({
    delivery: NotificationPreferenceCategory.Opportunities,
    // The member proposing the swap: `BarterService.createProposal` writes
    // this alongside `barterListingId`/`listingOffer`.
    actorKey: 'actorId',
    // The listing id the bell deep-links to, plus the listing's OWN public
    // headline for the copy, the same kind of field as `ForumReply`'s
    // `threadTitle`. The proposal's `message` is deliberately NOT listed: it
    // is member-authored private text, it lives in the DM thread the proposal
    // also opened, and this allowlist is what guarantees it can never reach
    // the bell even if a future writer puts it in the payload.
    clientPayloadKeys: ['barterListingId', 'listingOffer'],
  }),
  [NotificationType.HousingListingDecision]: kind({
    delivery: 'always:unlisted',
    // The moderator's decision on the member's OWN housing listing, plus the
    // reason they were given. `reason` is moderator-authored prose written TO
    // this recipient (the same class of value `CommunityBanned`'s `reason` and
    // `ModerationOutcome`'s `note` already forward) and holds no member
    // content, and it is the substance of the notification: without it the
    // bell can only say "a decision was made". `slug` carries the deep link
    // to the listing.
    clientPayloadKeys: ['title', 'slug', 'decision', 'reason'],
    /**
     * The moderator's decision on the member's OWN housing listing (LOC-01).
     *
     * Always-on, no category gate, mirroring `pushHousingMatch` and for a
     * stronger reason: this is the platform answering a submission the member
     * made, and "your home is live" or "we need you to change something" is
     * exactly the message that has to reach a phone without waiting for the
     * next time they open the app. The moderator's reason is deliberately NOT
     * in the push body: it can be long and it can be sensitive on a lock
     * screen, so the push says what happened and the notification the member
     * taps through to carries the words.
     */
    push: {
      copy: {
        'push:housing.decision.approved.title': {
          en: 'Your home is live',
          pt: 'A tua casa está publicada',
        },
        'push:housing.decision.approved.body': {
          en: '{title} is now on the housing board.',
          pt: '{title} já está no quadro de alojamento.',
        },
        'push:housing.decision.changesRequested.title': {
          en: 'Your listing needs a change',
          pt: 'O teu anúncio precisa de uma alteração',
        },
        'push:housing.decision.changesRequested.body': {
          en: 'A moderator asked for a change to {title}. Open it to see what.',
          pt: 'A moderação pediu uma alteração a {title}. Abre para veres qual.',
        },
        'push:housing.decision.rejected.title': {
          en: 'Your listing was not published',
          pt: 'O teu anúncio não foi publicado',
        },
        'push:housing.decision.rejected.body': {
          en: '{title} was not published. Open it to see why.',
          pt: '{title} não foi publicado. Abre para veres porquê.',
        },
        'push:housing.decision.takenDown.title': {
          en: 'Your listing was removed',
          pt: 'O teu anúncio foi retirado',
        },
        'push:housing.decision.takenDown.body': {
          en: '{title} was removed from the housing board. Open it to see why.',
          pt: '{title} foi retirado do quadro de alojamento. Abre para veres porquê.',
        },
      },
      render: ({ payload }) => {
        const title = payload.string('title') ?? 'Your listing';
        const decision = payload.string('decision');
        const slug = payload.string('slug');
        const copyVariant = decision
          ? HOUSING_DECISION_COPY_VARIANTS[decision]
          : undefined;
        if (!copyVariant) return null;
        // An approved listing is publicly browsable, so the member can be sent
        // straight to it; anything else lives on their own management view.
        const url =
          decision === 'approve' && slug ? `/housing/${slug}` : '/housing/mine';
        return {
          url,
          titleKey: `push:housing.decision.${copyVariant}.title`,
          bodyKey: `push:housing.decision.${copyVariant}.body`,
          params: { title },
        };
      },
    },
  }),
  [NotificationType.GroupListingDecided]: kind({
    delivery: 'always:unlisted',
    // --- The four approval queues (LOC-19) ---------------------------------
    // Each carries the `decision` its copy branches on, the member's own
    // submitted title read back to them, and the moderator's `reason` where
    // one was given. `reason` is listed for the same reason `CommunityBanned`
    // and `CommunityOwnerReviewRequested` list theirs: a refusal with no
    // sentence attached is exactly what these queues exist to stop being.
    // Nothing else the member wrote (a listing's description, price or
    // accessibility text, an intro request's note) appears in any of them.
    clientPayloadKeys: [
      'decision',
      'groupSlug',
      'groupName',
      'listingTitle',
      'reason',
    ],
    // The four approval queues (LOC-19). Each is the platform's answer to
    // a member's own submission, so all four push unconditionally: no
    // category gates them (they map to no `NotificationPreferenceCategory`
    // at all), exactly like `pushEvent`'s always-on types.
    /** "Your group listing was reviewed" (LOC-19). */
    push: {
      copy: {
        'push:groupListing.live.title': {
          en: 'Your listing is live',
          pt: 'O teu anúncio está publicado',
        },
        'push:groupListing.live.body': {
          en: "{title} is now on the group's board.",
          pt: '{title} já está no quadro do grupo.',
        },
        'push:groupListing.question.title': {
          en: 'A question about your listing',
          pt: 'Uma questão sobre o teu anúncio',
        },
        'push:groupListing.question.body': {
          en: 'Moderators need one thing cleared up about {title}.',
          pt: 'A moderação precisa de esclarecer uma coisa sobre {title}.',
        },
        'push:groupListing.hidden.title': {
          en: 'About your listing',
          pt: 'Sobre o teu anúncio',
        },
        'push:groupListing.hidden.body': {
          en: "{title} was taken off the group's board. Tap to read why.",
          pt: '{title} foi retirado do quadro do grupo. Toca para leres porquê.',
        },
        'push:groupListing.declined.title': {
          en: 'About your listing',
          pt: 'Sobre o teu anúncio',
        },
        'push:groupListing.declined.body': {
          en: '{title} was not published. Tap to read why.',
          pt: '{title} não foi publicado. Toca para leres porquê.',
        },
      },
      render: ({ payload }) => {
        const decision = payload.string('decision');
        const title = payload.string('listingTitle') ?? 'Your listing';
        const groupSlug = payload.string('groupSlug');
        // A published listing deep-links to the group page it is now on;
        // anything else goes to the notifications centre, where the
        // moderator's words are.
        const url =
          decision === 'live' && groupSlug
            ? `/local/housing/groups/${groupSlug}`
            : '/notifications';
        const copyVariant = groupListingCopyVariant(decision);
        return {
          url,
          titleKey: `push:groupListing.${copyVariant}.title`,
          bodyKey: `push:groupListing.${copyVariant}.body`,
          params: { title },
        };
      },
    },
  }),
  [NotificationType.LandlordSuggestionDecided]: kind({
    delivery: 'always:unlisted',
    clientPayloadKeys: ['decision', 'landlordSlug', 'landlordName', 'reason'],
    /** "The landlord you suggested was decided on" (LOC-19). */
    push: {
      copy: {
        'push:landlordSuggestion.live.title': {
          en: 'Your landlord suggestion is live',
          pt: 'A tua sugestão de senhorio está publicada',
        },
        'push:landlordSuggestion.live.body': {
          en: '{name} is in the directory now. Thank you.',
          pt: '{name} já está no diretório. Obrigada.',
        },
        'push:landlordSuggestion.notLive.title': {
          en: 'About your landlord suggestion',
          pt: 'Sobre a tua sugestão de senhorio',
        },
        'push:landlordSuggestion.notLive.body': {
          en: '{name} did not make it into the directory. Tap to read why.',
          pt: '{name} não entrou no diretório. Toca para leres porquê.',
        },
      },
      render: ({ payload }) => {
        const name = payload.string('landlordName') ?? 'the entry';
        const slug = payload.string('landlordSlug');
        const isLive = payload.string('decision') === 'live';
        return {
          url: isLive && slug ? `/work/landlord/${slug}` : '/notifications',
          titleKey: isLive
            ? 'push:landlordSuggestion.live.title'
            : 'push:landlordSuggestion.notLive.title',
          bodyKey: isLive
            ? 'push:landlordSuggestion.live.body'
            : 'push:landlordSuggestion.notLive.body',
          params: { name },
        };
      },
    },
  }),
  [NotificationType.LandlordIntroRequestDecided]: kind({
    delivery: 'always:unlisted',
    clientPayloadKeys: ['decision', 'landlordSlug', 'landlordName', 'reason'],
    /** "Your landlord introduction request was answered" (LOC-19). */
    push: {
      copy: {
        'push:landlordIntro.accepted.title': {
          en: 'Your introduction is being made',
          pt: 'A tua apresentação está a ser feita',
        },
        'push:landlordIntro.accepted.body': {
          en: 'Someone is putting you in touch with {name}.',
          pt: 'Alguém vai pôr-te em contacto com {name}.',
        },
        'push:landlordIntro.declined.title': {
          en: 'About your introduction request',
          pt: 'Sobre o teu pedido de apresentação',
        },
        'push:landlordIntro.declined.body': {
          en: 'We could not make the introduction to {name}. Tap to read why.',
          pt: 'Não conseguimos fazer a apresentação a {name}. Toca para leres porquê.',
        },
      },
      render: ({ payload }) => {
        const isAccepted = payload.string('decision') === 'accepted';
        const name = payload.string('landlordName') ?? 'the landlord';
        const slug = payload.string('landlordSlug');
        return {
          url: slug ? `/work/landlord/${slug}` : '/notifications',
          titleKey: isAccepted
            ? 'push:landlordIntro.accepted.title'
            : 'push:landlordIntro.declined.title',
          bodyKey: isAccepted
            ? 'push:landlordIntro.accepted.body'
            : 'push:landlordIntro.declined.body',
          params: { name },
        };
      },
    },
  }),
  [NotificationType.HousingViewingRequested]: kind({
    // PRD-240. Inbound interest in a home you listed, the same shape as
    // `JobApplication` and `VolunteerApplicationReceived` above it: somebody
    // wants the thing you posted. A busy lister may legitimately want this
    // turned down, which is what makes it a category and keeps it off the
    // always-delivered list.
    //
    // Its three siblings are NOT here. `HousingViewingDecided` and
    // `HousingViewingCancelled` are always-delivered below, because they
    // answer something the recipient personally asked for and because
    // somebody is otherwise about to travel to a viewing that is not
    // happening.
    delivery: NotificationPreferenceCategory.Opportunities,
    // PRD-240. The three member-driven halves of the viewing lifecycle: the
    // requester on a request, the lister on a decision, and whoever cancelled
    // on a cancellation. Each emit site passes the same id as `create`'s
    // `actorId` argument, so block and mute apply either way.
    //
    // `HousingJoinDecided` and `HousingListingExpiring` are deliberately
    // ABSENT: the first is a staff triage decision and the bell never names
    // which admin made it (matching `HousingListingDecision`), the second is
    // the platform reporting a clock. Both yield `actor: null` and read as the
    // platform.
    actorKey: 'actorId',
    // PRD-240. The housing viewing lifecycle. `slug` deep-links the listing
    // and `viewingId` the row on /local/housing/viewings; `title` is the
    // listing's own public heading, so it discloses nothing the link does
    // not.
    //
    // The requester's MESSAGE is deliberately absent from all three: it is
    // member-authored prose written TO the recipient, the same class of value
    // kept off the bell for `ReviewReplied` too, and it is already on the page
    // this row opens.
    clientPayloadKeys: ['title', 'slug', 'viewingId'],
  }),
  [NotificationType.HousingViewingDecided]: kind({
    // PRD-240/242/244, the housing lifecycle. Four values, three reasons, all
    // of them the platform answering something the member themself started:
    //
    // `HousingViewingDecided` is the lister's yes, no or counter-offer on a
    // viewing this member asked for. Same rule as `VolunteerApplicationDecided`
    // and `JoinRequestApproved`: a decision on your own request is always
    // written. It also carries real weight beyond the words, because
    // acceptance is one of the three gates that unlock the exact address.
    //
    // `HousingViewingCancelled` is need-to-know in the `EventCancelled` sense:
    // without it somebody travels across the city to a viewing that is no
    // longer happening. No volume control may swallow that.
    //
    // `HousingJoinDecided` is staff triage on a co-op or housing-group
    // application the member filed, and until it existed there was no bell
    // AND no "my join requests" page, so silencing it would restore a dead
    // end.
    //
    // `HousingListingExpiring` is a deadline on the member's OWN listing, and
    // the only warning that arrives before the home drops off the board.
    // Every other expiry signal is post-mortem.
    delivery: 'always:safety',
    actorKey: 'actorId',
    // `decision` is the discriminator the frontend copy branches on:
    // `accepted` | `declined` | `proposed`.
    clientPayloadKeys: ['title', 'slug', 'viewingId', 'decision'],
  }),
  [NotificationType.HousingViewingCancelled]: kind({
    delivery: 'always:safety',
    actorKey: 'actorId',
    clientPayloadKeys: ['title', 'slug', 'viewingId'],
  }),
  [NotificationType.HousingJoinDecided]: kind({
    delivery: 'always:safety',
    // PRD-242. `kind` (`coop` | `group`) picks which noun the copy uses and
    // which route the deep link builds; `decision` (`accepted` | `declined`)
    // picks the sentence. `name` is the co-op or group's public display name.
    clientPayloadKeys: ['kind', 'slug', 'name', 'decision'],
  }),
  [NotificationType.HousingListingExpiring]: kind({
    delivery: 'always:safety',
    // PRD-244. `expiresAt` is an ISO date the copy renders as a deadline. It
    // is the member's OWN listing, so nothing here is another member's data.
    clientPayloadKeys: ['title', 'slug', 'expiresAt'],
  }),
  [NotificationType.ListingSuggestionLive]: kind({
    // PRD-433. The fate of a business listing the member suggested, the
    // suggester's twin of `ListingApproved`. It replaced a DM the member could
    // not have turned off either, it arrives once per moderator decision, and
    // with no email the bell is the whole channel. Bell-only, like
    // `ListingApproved`: none of the four is in the push switch.
    delivery: 'always:decision',
    // PRD-433. A member's suggested listing, told to them in their own
    // language. `listingName` is the business's public name and the copy's
    // only token; `listingSlug` (in `COMMON_PAYLOAD_KEYS`) opens the live
    // listing, and `listingRef` builds the prefilled correction link on the
    // three rows with no public page. `reason` is moderator-authored prose
    // written TO this recipient, the same class of value
    // `HousingListingDecision.reason` forwards, and the DM these replace
    // already carried it. Nothing else about the listing rides along.
    clientPayloadKeys: ['listingName'],
  }),
  [NotificationType.ListingSuggestionNeedsInfo]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['listingName', 'listingRef', 'reason'],
  }),
  [NotificationType.ListingSuggestionSentBack]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['listingName', 'listingRef', 'reason'],
  }),
  [NotificationType.ListingSuggestionRemoved]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['listingName', 'listingRef', 'reason'],
  }),
  [NotificationType.SafeSpaceReview]: kind({
    // DES-417. Every step of a safe-space review: a nomination the member
    // made, a badge on the venue they own, a flag they raised, or (for staff)
    // a queue past its deadline. Each is the platform answering something the
    // recipient started or owns, it arrives once per review step, and with no
    // email the bell is the whole channel. These rows used to ride on
    // `ModerationOutcome` in group 1, so they keep its always-delivered
    // standing under their own type.
    delivery: 'always:decision',
    // DES-417. A safe-space review step. `action` and `audience` are closed
    // codes the client picks its sentence from; `placeName` is the venue's
    // public name; `reason` is the moderator's own word to a nominator on a
    // declined nomination (moderator-authored prose written TO this
    // recipient, like `HousingListingDecision`'s `reason`). `source` and
    // `listingSlug` ride in COMMON_PAYLOAD_KEYS and build the deep link. No
    // flagger id or flag text ever rides along.
    clientPayloadKeys: ['action', 'audience', 'placeName', 'reason'],
  }),
  [NotificationType.ListingTeamInvite]: kind({
    // Meet the team: a listing invited a persona you run to join its team.
    delivery: NotificationPreferenceCategory.Personas,
    // Meet the team. Each payload names no member. The invite carries the
    // persona id its recipient already co-owns, and the request carries the
    // listing ref its recipient already manages.
    clientPayloadKeys: [
      'subprofileId',
      'personaName',
      'listingName',
      'listingSlug',
      'roleLabel',
    ],
    // Meet the team: an invite to a persona answers to Personas, a
    // request and a confirmation to Listings.
    /**
     * "Ink House invited River Ink to join the team" (Meet the team). Opens
     * the persona's Works at pane. Persona id, persona name and listing name
     * are required; no member is looked up.
     */
    push: {
      copy: {
        'push:listingTeamInvite.title': {
          en: 'Team invite',
          pt: 'Convite para a equipa',
        },
        'push:listingTeamInvite.body': {
          en: '{listing} invited {persona} to join the team',
          pt: '{listing} convidou {persona} para a equipa',
        },
      },
      requiredPayloadKeys: ['subprofileId', 'personaName', 'listingName'],
      render: ({ payload }) => {
        const subprofileId = payload.string('subprofileId');
        const persona = payload.string('personaName');
        const listing = payload.string('listingName');
        if (!subprofileId || !persona || !listing) return null;
        return {
          url: listingTeamInviteUrl(subprofileId),
          titleKey: 'push:listingTeamInvite.title',
          bodyKey: 'push:listingTeamInvite.body',
          params: { persona, listing },
        };
      },
    },
  }),
  [NotificationType.ListingTeamRequest]: kind({
    // Meet the team: a persona asked to join a listing you manage.
    delivery: NotificationPreferenceCategory.Listings,
    clientPayloadKeys: [
      'listingRef',
      'listingName',
      'personaName',
      'personaHandle',
    ],
    /**
     * "River Ink asked to join the team at Ink House" (Meet the team). Opens
     * the listing editor's Team section. Listing ref, persona name and
     * listing name are required.
     */
    push: {
      copy: {
        'push:listingTeamRequest.title': {
          en: 'Team request',
          pt: 'Pedido para a equipa',
        },
        'push:listingTeamRequest.body': {
          en: '{persona} asked to join the team at {listing}',
          pt: '{persona} pediu para entrar na equipa de {listing}',
        },
      },
      requiredPayloadKeys: ['listingRef', 'personaName', 'listingName'],
      render: ({ payload }) => {
        const listingRef = payload.string('listingRef');
        const persona = payload.string('personaName');
        const listing = payload.string('listingName');
        if (!listingRef || !persona || !listing) return null;
        return {
          url: listingTeamRequestUrl(listingRef),
          titleKey: 'push:listingTeamRequest.title',
          bodyKey: 'push:listingTeamRequest.body',
          params: { persona, listing },
        };
      },
    },
  }),
  [NotificationType.ListingTeamAccepted]: kind({
    // Meet the team: the other side confirmed a team link you started.
    delivery: NotificationPreferenceCategory.Listings,
    // Only the starting side receives it, and that side already holds the
    // listing ref (listing started) or the persona id (persona started).
    clientPayloadKeys: [
      'initiatedBy',
      'listingName',
      'listingSlug',
      'personaName',
      'personaHandle',
      'listingRef',
      'subprofileId',
    ],
    /**
     * "River Ink is now on the team at Ink House" (Meet the team). Opens the
     * starting side's own surface: the listing editor's Team section when the
     * listing started the link, the persona's Works at pane when the persona
     * did. The id that surface needs is required alongside both names.
     */
    push: {
      copy: {
        'push:listingTeamAccepted.title': {
          en: 'Team link confirmed',
          pt: 'Ligação à equipa confirmada',
        },
        'push:listingTeamAccepted.body': {
          en: '{persona} is now on the team at {listing}',
          pt: '{persona} faz agora parte da equipa de {listing}',
        },
      },
      requiredPayloadKeys: ['personaName', 'listingName'],
      // The surface id depends on `initiatedBy`.
      isPushable: (payload) =>
        payload.string(
          payload.string('initiatedBy') === 'listing'
            ? 'listingRef'
            : 'subprofileId',
        ) !== undefined,
      render: ({ payload }) => {
        const persona = payload.string('personaName');
        const listing = payload.string('listingName');
        const isListingStarted = payload.string('initiatedBy') === 'listing';
        const surfaceId = payload.string(
          isListingStarted ? 'listingRef' : 'subprofileId',
        );
        if (!persona || !listing || !surfaceId) return null;
        return {
          url: isListingStarted
            ? listingTeamRequestUrl(surfaceId)
            : listingTeamInviteUrl(surfaceId),
          titleKey: 'push:listingTeamAccepted.title',
          bodyKey: 'push:listingTeamAccepted.body',
          params: { persona, listing },
        };
      },
    },
  }),
  [NotificationType.ListingTeamMemberInvite]: kind({
    // Meet the team, members: a listing you manage invited you to its team.
    delivery: NotificationPreferenceCategory.Listings,
    // Meet the team, members. The invite goes to the invited member alone and
    // carries only the business's public name and slug plus the role label
    // the manager typed. The acceptance goes to the listing's managers, who
    // already hold the listing ref, and names the member who just accepted.
    // Neither names an actor.
    clientPayloadKeys: ['listingName', 'listingSlug', 'roleLabel'],
    // Meet the team, members: both answer to Listings.
    /**
     * "Ink House invited you to join the team" (Meet the team, members). Sent
     * to the invited member alone; opens the Places section of their profile
     * page. The listing name is required. The payload names no member, so the
     * l10n params carry the listing alone.
     */
    push: {
      copy: {
        'push:listingTeamMemberInvite.title': {
          en: 'Team invite',
          pt: 'Convite para a equipa',
        },
        'push:listingTeamMemberInvite.body': {
          en: '{listing} invited you to join the team',
          pt: '{listing} convidou-te para a equipa',
        },
      },
      requiredPayloadKeys: ['listingName'],
      render: ({ payload }) => {
        const listing = payload.string('listingName');
        if (!listing) return null;
        return {
          url: '/account/profile#places',
          titleKey: 'push:listingTeamMemberInvite.title',
          bodyKey: 'push:listingTeamMemberInvite.body',
          params: { listing },
        };
      },
    },
  }),
  [NotificationType.ListingTeamMemberAccepted]: kind({
    // Meet the team, members: a member accepted your listing's team invite.
    delivery: NotificationPreferenceCategory.Listings,
    clientPayloadKeys: [
      'listingRef',
      'listingName',
      'listingSlug',
      'memberName',
      'memberSlug',
    ],
    /**
     * "Ana Silva accepted the team invite for Ink House" (Meet the team,
     * members). Sent to the listing's owner and co-managers; opens the listing
     * editor's Team section. Listing ref, listing name and member name are
     * required.
     */
    push: {
      copy: {
        'push:listingTeamMemberAccepted.title': {
          en: 'Team invite accepted',
          pt: 'Convite aceite',
        },
        'push:listingTeamMemberAccepted.body': {
          en: '{member} accepted the team invite for {listing}',
          pt: '{member} aceitou o convite para a equipa de {listing}',
        },
      },
      requiredPayloadKeys: ['listingRef', 'memberName', 'listingName'],
      render: ({ payload }) => {
        const listingRef = payload.string('listingRef');
        const member = payload.string('memberName');
        const listing = payload.string('listingName');
        if (!listingRef || !member || !listing) return null;
        return {
          url: listingTeamRequestUrl(listingRef),
          titleKey: 'push:listingTeamMemberAccepted.title',
          bodyKey: 'push:listingTeamMemberAccepted.body',
          params: { member, listing },
        };
      },
    },
  }),
} satisfies Partial<Record<NotificationType, NotificationKindSpec>>;
