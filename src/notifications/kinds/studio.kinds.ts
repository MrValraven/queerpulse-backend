import {
  CINEMA_CREDIT_ROLES,
  type CinemaCreditRole,
} from '../../cinema/cinema.constants';
import { pushSafeCutExcerpt } from '../../push/push-text-redaction';
import { studioShareOrigins } from '../../studio/studio-share-link';
import { NotificationType } from '../entities/notification.entity';
import { NotificationPreferenceCategory } from '../notification-preference-category';
import {
  kind,
  type NotificationKindSpec,
  type PayloadReader,
} from './notification-kind-spec';

/** Whether a payload role is one of the Cinema credit roles. */
function isCinemaCreditRole(role: string): role is CinemaCreditRole {
  return (CINEMA_CREDIT_ROLES as readonly string[]).includes(role);
}

/**
 * The dashboard previews section of the persona the notice names, or of
 * the dashboard itself when the payload carries no persona id.
 */
function studioLandingPreviewsUrl(payload: PayloadReader): string {
  const subprofileId = payload.string('subprofileId');
  return subprofileId
    ? `/studio/dashboard?persona=${encodeURIComponent(subprofileId)}#landing-previews`
    : '/studio/dashboard#landing-previews';
}

export const STUDIO_KINDS = {
  // --- The magazine ---------------------------------------------------------
  [NotificationType.MagazinePieceMessage]: kind({
    delivery: NotificationPreferenceCategory.Magazine,
    actorKey: 'authorId',
    // `MagazinePieceMessage` predates the three writer desk kinds below and
    // had NO entry in the allowlist at all, which meant `toClientPayload`
    // kept only COMMON_PAYLOAD_KEYS and silently stripped its `pieceId`. The
    // bell has therefore been unable to link an editor-to-writer message back
    // to its piece since that type shipped, which is why the frontend
    // rendered it as the generic unknown fallback. The message BODY stays
    // absent on purpose: it is author-written prose, and this allowlist is
    // the guarantee it can never reach a bell.
    clientPayloadKeys: ['pieceId'],
  }),
  [NotificationType.MagazinePieceCommissioned]: kind({
    // PRD-121, the writer's own desk signals. Same category as the desk
    // message they already sit beside: a writer who silences "the magazine"
    // means all of it, and this deliberately invents no new toggle for three
    // types that only ever reach the handful of members who write.
    delivery: NotificationPreferenceCategory.Magazine,
    // PRD-121. The EDITOR who commissioned, moved or published the piece,
    // resolved for the writer's bell so the desk has a face on it. The emit
    // site (`MagazinePieceService.notifyWriterOfPiece`) passes the same id as
    // `create`'s `actorId` argument, so block/mute filtering applies either
    // way.
    actorKey: 'actorId',
    // PRD-121, the three writer-facing desk signals. `pieceId` is the deep
    // link (the writer's own workspace, `/magazine/writer`), `title` is the
    // piece's own working title, which the writer wrote or was commissioned
    // with and already reads on every desk surface, and `stage` is the closed
    // `PieceStage` vocabulary the copy branches on. `href` on the published
    // row is the READER path the piece just went live at, so the bell can
    // open the published piece itself.
    //
    // Nothing editorial rides along: the brief, the care record, the
    // editor's notes and the draft body all appear in no entry here, so none
    // of them can reach a bell.
    clientPayloadKeys: ['pieceId', 'title'],
  }),
  [NotificationType.MagazinePieceStageChanged]: kind({
    delivery: NotificationPreferenceCategory.Magazine,
    actorKey: 'actorId',
    clientPayloadKeys: ['pieceId', 'title', 'stage'],
  }),
  [NotificationType.MagazinePiecePublished]: kind({
    delivery: NotificationPreferenceCategory.Magazine,
    actorKey: 'actorId',
    clientPayloadKeys: ['pieceId', 'title', 'href'],
  }),
  [NotificationType.MagazinePitchPassed]: kind({
    // ENG-462, the pitch verdict. Same category as the desk's other writer
    // signals beside it: a writer who silences "the magazine" means the pitch
    // outcome too.
    delivery: NotificationPreferenceCategory.Magazine,
    // ENG-462, the pitch verdict. `pitchId` is the deep link (the writer's
    // tracker card), `title` is the pitch's own working title. The pass note
    // is staff-authored prose and stays on the tracker card the member reads
    // under their own authentication, the same boundary
    // `StorySubmissionDecided` draws around its own decision note.
    clientPayloadKeys: ['pitchId', 'title'],
  }),
  [NotificationType.WriterApplicationApproved]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['reviewNote'],
  }),
  [NotificationType.WriterApplicationDeclined]: kind({
    delivery: 'always:decision',
    clientPayloadKeys: ['reviewNote'],
  }),
  [NotificationType.MagazineIssuePublished]: kind({
    delivery: NotificationPreferenceCategory.Magazine,
    // The issue-shipped announcement. `issueNumber` is both the copy token
    // and the deep-link segment (`/magazine/issue/:number`). It rides here
    // and stays out of `COMMON_PAYLOAD_KEYS` because no other type uses it.
    // Both fields are desk-authored editorial headline text that went public
    // the instant the issue shipped, so neither is content this boundary has
    // to withhold.
    clientPayloadKeys: ['issueNumber', 'issueTitle'],
  }),
  [NotificationType.StorySubmissionDecided]: kind({
    delivery: 'always:unlisted',
    // The verdict on a reader's story, plus the member's OWN working title so
    // the row says which one. The decider's reply note stays off the wire
    // here on purpose: it is staff-authored prose, and the member reads it on
    // their tracker card, which they fetch under their own authentication.
    clientPayloadKeys: ['decision', 'workingTitle'],
  }),

  // --- Studio ---------------------------------------------------------------
  [NotificationType.StudioReleasePublished]: kind({
    // Studio v2: a release from a persona you follow, behind the same switch
    // as `PersonaUpdate`.
    delivery: NotificationPreferenceCategory.PersonaFollows,
    // Studio v2, a release from a persona you follow. The persona's public
    // name and address and the release's own id, title and type, all public
    // on the release page every recipient can open. `subprofileId` stays off
    // the wire (it only keys the bundle), and so does the owner.
    clientPayloadKeys: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'releaseId',
      'releaseTitle',
      'releaseType',
    ],
    // Studio v2: releases from a persona you follow collapse onto that
    // persona, so a label putting out three singles in an evening is one row.
    bundleOn: ['subprofileId'],
    // Studio v2: a persona this member follows put out a release. Same
    // `PersonaFollows` switch as the update push.
    /**
     * "A persona you follow put out a release" (Studio v2).
     *
     * NAMES THE PERSONA AND THE RELEASE AND LEAVES THE OWNER OUT: `resolveActor`
     * is not called and no avatar rides along, for the reason
     * `pushPersonaUpdate` gives. Opens the release page; a recipient whose grant
     * has gone lands on the Studio teaser there.
     *
     * Persona name and release title are both required to publish, so a
     * notification missing either is malformed and sends no push. The bell row
     * is unaffected. No English fallback text feeds the localized params.
     */
    push: {
      copy: {
        'push:studioReleasePublished.title': {
          en: 'New from an artist you follow',
          pt: 'Novidade de quem segues',
        },
        'push:studioReleasePublished.body': {
          en: '{persona} released {title}',
          pt: '{persona} lançou {title}',
        },
      },
      requiredPayloadKeys: ['subprofileName', 'releaseTitle'],
      // At most one new-release push per recipient per artist per UTC day,
      // claimed after the gate.
      hook: 'releaseDailyClaim',
      render: ({ payload }) => {
        const persona = payload.string('subprofileName');
        const title = payload.string('releaseTitle');
        if (!persona || !title) return null;
        const releaseId = payload.string('releaseId');
        const url = releaseId
          ? `/studio/album?id=${encodeURIComponent(releaseId)}`
          : '/studio';
        return {
          url,
          titleKey: 'push:studioReleasePublished.title',
          bodyKey: 'push:studioReleasePublished.body',
          params: { persona, title },
        };
      },
    },
  }),
  [NotificationType.StudioReleaseTakenDown]: kind({
    // Studio open demo pages: staff took a release down, or decided the
    // artist's dispute about it. The platform's word on an action taken
    // against something the member publishes, and the only place its owners
    // learn it, so no content-volume switch may swallow it.
    delivery: 'always:safety',
    // Studio open demo pages: a takedown of the owner's own release, and
    // the decision on their dispute. The release's id (the deep link) and
    // its title, plus the two-value `outcome` for the decision. The
    // takedown reason and the staff reply are owner-only prose read on the
    // release page, so neither rides the bell.
    clientPayloadKeys: ['releaseId', 'releaseTitle'],
  }),
  [NotificationType.StudioReleaseDisputeDecided]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: ['releaseId', 'releaseTitle', 'outcome'],
  }),
  [NotificationType.StudioCreditRequested]: kind({
    // Studio discovery: credit requests and acceptances are about the
    // personas you RUN, so they answer to the same toggle as the invites.
    delivery: NotificationPreferenceCategory.Personas,
    // Studio discovery: a credit request on a persona the recipient runs.
    // Persona names and the requesting handle, the track and release titles
    // and the role, which the credited side reads in its inbox anyway. The
    // credit, persona, track and release ids stay server-side (the bundle
    // and the inbox link need none of them), and no member is stored.
    clientPayloadKeys: [
      'creditedPersonaName',
      'requestingPersonaName',
      'requestingPersonaHandle',
      'trackTitle',
      'releaseTitle',
      'role',
    ],
    // Studio discovery: several credit requests to one persona in an evening
    // (a whole album crediting the same producer) are one row, and several
    // roles accepted on one track are one row.
    bundleOn: ['creditedSubprofileId'],
    // Studio discovery: credit requests and acceptances, behind the
    // `Personas` switch the persona invites use.
    /**
     * "A release credited a persona you run" (Studio discovery). Names both
     * personas and the track; `resolveActor` is never called, so no member's
     * face or name rides along. Opens the credits inbox. A notification
     * missing any of the three params is malformed and sends no push; the
     * bell row is unaffected. The role stays in the bell copy only, since the
     * push params carry no translated label.
     */
    push: {
      copy: {
        'push:studioCreditRequested.title': {
          en: 'New credit request',
          pt: 'Novo pedido de crédito',
        },
        'push:studioCreditRequested.body': {
          en: '{requester} credited {persona} on {track}',
          pt: '{requester} creditou {persona} em {track}',
        },
      },
      requiredPayloadKeys: [
        'requestingPersonaName',
        'creditedPersonaName',
        'trackTitle',
      ],
      render: ({ payload }) => {
        const requester = payload.string('requestingPersonaName');
        const persona = payload.string('creditedPersonaName');
        const track = payload.string('trackTitle');
        if (!requester || !persona || !track) return null;
        return {
          url: '/studio/credits',
          titleKey: 'push:studioCreditRequested.title',
          bodyKey: 'push:studioCreditRequested.body',
          params: { requester, persona, track },
        };
      },
    },
  }),
  [NotificationType.StudioCreditAccepted]: kind({
    delivery: NotificationPreferenceCategory.Personas,
    // Studio discovery: a persona accepted a credit the recipient's release
    // gave it. `trackId` rides along for the track page link, a page every
    // recipient already opens as an owner. No member is stored.
    clientPayloadKeys: [
      'requestingPersonaName',
      'creditedPersonaName',
      'creditedPersonaHandle',
      'trackId',
      'trackTitle',
      'releaseTitle',
      'role',
    ],
    bundleOn: ['trackId'],
    /**
     * "A persona accepted your credit" (Studio discovery). Opens the track
     * page, or the credits inbox when the payload carries no track id.
     * Persona name and track title are required; the accepting member is
     * never resolved.
     */
    push: {
      copy: {
        'push:studioCreditAccepted.title': {
          en: 'Credit accepted',
          pt: 'Crédito aceite',
        },
        'push:studioCreditAccepted.body': {
          en: '{persona} accepted your credit on {track}',
          pt: '{persona} aceitou o teu crédito em {track}',
        },
      },
      requiredPayloadKeys: ['creditedPersonaName', 'trackTitle'],
      render: ({ payload }) => {
        const persona = payload.string('creditedPersonaName');
        const track = payload.string('trackTitle');
        if (!persona || !track) return null;
        const trackId = payload.string('trackId');
        const url = trackId
          ? `/studio/track?id=${encodeURIComponent(trackId)}`
          : '/studio/credits';
        return {
          url,
          titleKey: 'push:studioCreditAccepted.title',
          bodyKey: 'push:studioCreditAccepted.body',
          params: { persona, track },
        };
      },
    },
  }),
  [NotificationType.PersonaPost]: kind({
    // Studio v3: a persona update, behind the same switch.
    delivery: NotificationPreferenceCategory.PersonaFollows,
    // Studio v3, an update from a persona you follow. The persona's public
    // name and address, the post id and the first words of the post, all
    // readable on the persona page every recipient can open. `subprofileId`
    // keys the bundle and stays off the wire, and so does the author.
    clientPayloadKeys: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'postId',
      'excerpt',
    ],
    // Studio v3: updates from a persona you follow collapse onto that
    // persona, so three posts in an evening are one row.
    bundleOn: ['subprofileId'],
    // Studio v3: the first words of a persona's post, written by the persona.
    exportWithheldTextKeys: ['excerpt'],
    // Studio v3: a persona this member follows posted an update. Same
    // `PersonaFollows` switch as the two above.
    /**
     * "A persona you follow posted an update" (Studio v3).
     *
     * Titled with the persona's own name, the body is the post's first words,
     * and it opens the persona page's Updates block. `resolveActor` is not
     * called and no avatar rides along, for the reason `pushPersonaUpdate`
     * gives. A payload missing the name, the excerpt or the address is
     * malformed and sends no push; the bell row is unaffected. The body is
     * member-written text, so it goes through the preview split like every
     * other message-like push.
     */
    push: {
      copy: {
        'push:personaPost.title': { en: '{persona}', pt: '{persona}' },
        'push:personaPost.body': { en: '{excerpt}', pt: '{excerpt}' },
      },
      requiredPayloadKeys: [
        'subprofileName',
        'excerpt',
        'subprofileSlugOrHandle',
      ],
      render: ({ payload }) => {
        const persona = payload.string('subprofileName');
        // SEC-119 + SEC-121: a film slug or a preview token in the post, whole
        // or cut at the excerpt's tail, never reaches the lock screen. A post
        // that was only such a link leaves no excerpt and sends no push.
        const rawExcerpt = payload.string('excerpt');
        const excerpt = rawExcerpt
          ? pushSafeCutExcerpt(rawExcerpt, studioShareOrigins())
          : '';
        const personaAddress = payload.string('subprofileSlugOrHandle');
        if (!persona || !excerpt || !personaAddress) return null;
        return {
          url: `/p/${encodeURIComponent(personaAddress)}#updates`,
          titleKey: 'push:personaPost.title',
          bodyKey: 'push:personaPost.body',
          params: { persona, excerpt },
        };
      },
    },
  }),
  [NotificationType.StudioEpisodePublished]: kind({
    // Studio artist kinds: a new episode of a show you follow, behind the
    // same switch.
    delivery: NotificationPreferenceCategory.PersonaFollows,
    // Studio artist kinds, a new episode of a show you follow. The persona's
    // public name and address, the show and the episode ids and titles, all
    // public on the show page every recipient can open. `subprofileId` stays
    // off the wire, and so does the owner.
    clientPayloadKeys: [
      'subprofileName',
      'subprofileSlugOrHandle',
      'releaseId',
      'trackId',
      'releaseTitle',
      'trackTitle',
    ],
    // Studio artist kinds: episodes of one show collapse onto the show, so
    // a back catalogue released in an evening is one row.
    bundleOn: ['releaseId'],
    // Studio artist kinds: a new episode of a show this member follows.
    // Same `PersonaFollows` switch as the release alert.
    /**
     * "A show you follow published an episode" (Studio artist kinds).
     *
     * NAMES THE PERSONA, THE SHOW AND THE EPISODE AND LEAVES THE OWNER OUT:
     * `resolveActor` is not called and no avatar rides along, for the reason
     * `pushPersonaUpdate` gives. Opens the episode page. The persona name, the
     * show and episode titles, the persona address and the episode id are all
     * required: a payload missing one is malformed and sends no push, and the
     * bell row is unaffected. Titles are member-written, so it goes through
     * the preview split like every other message-like push.
     */
    push: {
      copy: {
        'push:studioEpisodePublished.title': {
          en: 'New episode of {show}',
          pt: 'Novo episódio de {show}',
        },
        'push:studioEpisodePublished.body': {
          en: '{persona}: {episode}',
          pt: '{persona}: {episode}',
        },
      },
      requiredPayloadKeys: [
        'subprofileName',
        'releaseTitle',
        'trackTitle',
        'subprofileSlugOrHandle',
        'trackId',
      ],
      render: ({ payload }) => {
        const persona = payload.string('subprofileName');
        const show = payload.string('releaseTitle');
        const episode = payload.string('trackTitle');
        const trackId = payload.string('trackId');
        if (!persona || !show || !episode || !trackId) return null;
        return {
          url: `/studio/track?id=${encodeURIComponent(trackId)}`,
          titleKey: 'push:studioEpisodePublished.title',
          bodyKey: 'push:studioEpisodePublished.body',
          params: { persona, show, episode },
        };
      },
    },
  }),
  [NotificationType.StudioPlaylistEditorInvite]: kind({
    // Collaborative playlists: an invitation to edit a playlist and the
    // answer the owner hears back.
    delivery: NotificationPreferenceCategory.Invitations,
    // Collaborative playlists. The playlist owner who invited or picked this
    // member, and the member who answered an invitation, resolved for the
    // other side's bell. Each emit site passes the same id as the trailing
    // `actorId` argument, so block and mute apply either way.
    actorKey: 'actorId',
    // Collaborative playlists: the playlist id (the deep link) and its name,
    // which the recipient can already open. A pick also names the persona
    // the playlist shows as, which the recipient co-owns.
    clientPayloadKeys: ['playlistId', 'playlistName'],
    // Collaborative playlists: an invitation to edit a member's
    // playlist answers to Invitations, a pick as editor of a persona's
    // playlist to Personas. The answers to an invitation stay in the
    // bell.
    /**
     * "Ana Silva invited you to edit Night bus" (collaborative playlists).
     * Names the inviting owner, carries their face when it is public, and
     * opens the playlist, where the invite banner waits. A payload missing the
     * playlist id or name sends no push; the bell row is unaffected.
     */
    push: {
      copy: {
        'push:studioPlaylistEditorInvite.title': {
          en: 'Playlist invite',
          pt: 'Convite para playlist',
        },
        'push:studioPlaylistEditorInvite.body': {
          en: '{name} invited you to edit {playlist}',
          pt: '{name} convidou-te para editar {playlist}',
        },
      },
      requiredPayloadKeys: ['playlistId', 'playlistName'],
      hiddenPreviewCopy: 'notification',
      render: ({ payload, actorName }) => {
        const playlistId = payload.string('playlistId');
        const playlist = payload.string('playlistName');
        if (!playlistId || !playlist) return null;
        return {
          url: `/studio/collection?id=${encodeURIComponent(playlistId)}`,
          titleKey: 'push:studioPlaylistEditorInvite.title',
          bodyKey: 'push:studioPlaylistEditorInvite.body',
          params: { name: actorName, playlist },
        };
      },
    },
  }),
  [NotificationType.StudioPlaylistEditorInviteAccepted]: kind({
    delivery: NotificationPreferenceCategory.Invitations,
    actorKey: 'actorId',
    clientPayloadKeys: ['playlistId', 'playlistName'],
  }),
  [NotificationType.StudioPlaylistEditorInviteDeclined]: kind({
    delivery: NotificationPreferenceCategory.Invitations,
    actorKey: 'actorId',
    clientPayloadKeys: ['playlistId', 'playlistName'],
  }),
  [NotificationType.StudioPlaylistEditorAdded]: kind({
    // Collaborative playlists: a pick as editor of a playlist shown as a
    // persona you run, behind the same toggle as the persona invites.
    delivery: NotificationPreferenceCategory.Personas,
    actorKey: 'actorId',
    clientPayloadKeys: ['playlistId', 'playlistName', 'personaName'],
    /**
     * "Ana Silva added you as an editor of Night bus (Night Shift)"
     * (collaborative playlists). The recipient co-owns the persona, so the
     * owner's name and the persona name are both theirs to read. Playlist id,
     * playlist name and persona name are required.
     */
    push: {
      copy: {
        'push:studioPlaylistEditorAdded.title': {
          en: 'You can edit a playlist',
          pt: 'Podes editar uma playlist',
        },
        'push:studioPlaylistEditorAdded.body': {
          en: '{name} added you as an editor of {playlist} ({persona})',
          pt: '{name} deu-te acesso para editar {playlist} ({persona})',
        },
      },
      requiredPayloadKeys: ['playlistId', 'playlistName', 'personaName'],
      hiddenPreviewCopy: 'notification',
      render: ({ payload, actorName }) => {
        const playlistId = payload.string('playlistId');
        const playlist = payload.string('playlistName');
        const persona = payload.string('personaName');
        if (!playlistId || !playlist || !persona) return null;
        return {
          url: `/studio/collection?id=${encodeURIComponent(playlistId)}`,
          titleKey: 'push:studioPlaylistEditorAdded.title',
          bodyKey: 'push:studioPlaylistEditorAdded.body',
          params: { name: actorName, playlist, persona },
        };
      },
    },
  }),

  // --- Studio safety and moderation -----------------------------------------
  [NotificationType.StudioCopyrightClaimAccepted]: kind({
    // Studio safety and moderation: our team's word on a copyright claim or
    // a track the member runs or filed against, and the claimant's only
    // record of the counter-notice. Group 1 (safety and moderation) and
    // group 4 (a decision on something the member asked for).
    delivery: 'always:safety',
    // Studio safety and moderation: the claim id (the claims page link) and
    // the track title for the claimant; owners also get the track and
    // release ids (the track page link). Notes, counter-notices and the
    // claimant never ride the bell.
    clientPayloadKeys: ['claimId', 'trackId', 'releaseId', 'trackTitle'],
    // Studio safety and moderation: the six in-app claim and track notices,
    // in the order the enum migration adds them. None has a category, none
    // bundles, none is pushed.
    isStudioSafetyNotice: true,
  }),
  [NotificationType.StudioCopyrightClaimDeclined]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: ['claimId', 'trackTitle'],
    isStudioSafetyNotice: true,
  }),
  [NotificationType.StudioCopyrightClaimCountered]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: ['claimId', 'trackTitle'],
    isStudioSafetyNotice: true,
  }),
  [NotificationType.StudioCopyrightClaimDecided]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: [
      'claimId',
      'trackId',
      'releaseId',
      'trackTitle',
      'outcome',
      'recipientRole',
    ],
    // Studio safety: the decided notice reaches the claimant and the owners
    // under one type, and only an owner row may carry these.
    ownerOnlyClientPayloadKeys: ['trackId', 'releaseId'],
    isStudioSafetyNotice: true,
  }),
  [NotificationType.StudioCopyrightClaimWithdrawn]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: ['claimId', 'trackId', 'releaseId', 'trackTitle'],
    isStudioSafetyNotice: true,
  }),
  [NotificationType.StudioTrackMarked]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: ['trackId', 'releaseId', 'trackTitle', 'change'],
    isStudioSafetyNotice: true,
  }),

  // --- Studio landing page --------------------------------------------------
  [NotificationType.StudioAccessGranted]: kind({
    // The access grant notice is an answer to something the member asked
    // for (reason 4 of the always-delivered list). It carries no payload.
    delivery: 'always:decision',
    // Studio landing page: the access grant answers a request, so it
    // pushes unconditionally like the approval queues.
    /**
     * "You have Studio access" (Studio landing page). Goes to the member
     * granted access, from Waiting for Studio or the member drawer, with no
     * category gate, since the grant is about their own account; quiet hours
     * already ran for the batch. The payload is empty and no
     * member is resolved. Opens Studio.
     */
    push: {
      copy: {
        'push:studioAccessGranted.title': {
          en: 'You have Studio access',
          pt: 'Tens acesso ao Studio',
          isInServiceWorkerCatalog: false,
        },
        'push:studioAccessGranted.body': {
          en: 'Studio is open for you. Tap to start listening.',
          pt: 'O Studio está aberto para ti. Toca para começar a ouvir.',
          isInServiceWorkerCatalog: false,
        },
      },
      render: () => ({
        url: '/studio',
        titleKey: 'push:studioAccessGranted.title',
        bodyKey: 'push:studioAccessGranted.body',
      }),
    },
  }),
  [NotificationType.StudioLandingPreviewRequested]: kind({
    // Studio landing page: a track preview of a persona you run, behind the
    // same toggle as the persona invites.
    delivery: NotificationPreferenceCategory.Personas,
    // Studio landing page: a track preview of a persona the recipient runs.
    // The persona id is the dashboard link of a persona the recipient runs,
    // the names are already public, and no member is stored. The preview id
    // stays server-side.
    clientPayloadKeys: ['subprofileId', 'personaName', 'trackTitle'],
    // Studio landing page: requests and live notices on one persona in an
    // evening are one row. The access grant notice stays unbundled.
    bundleOn: ['subprofileId'],
    // Studio landing page: the preview notices answer to the `Personas`
    // switch like the credit ones.
    /**
     * "Our team would like to play a track on the Studio page" (Studio
     * landing page). Goes to the members of the release persona that hold a
     * Studio grant, behind the `Personas` switch, and opens the dashboard
     * previews. A payload missing the persona name or the track title is
     * malformed and sends no push; the bell row is unaffected. No member is
     * resolved.
     */
    push: {
      copy: {
        'push:studioLandingPreviewRequested.title': {
          en: 'A Studio page preview request',
          pt: 'Pedido da página do Studio',
          isInServiceWorkerCatalog: false,
        },
        'push:studioLandingPreviewRequested.body': {
          en: '{persona}: our team would like to play {track} on the Studio page',
          pt: '{persona}: a nossa equipa gostava de tocar {track} na página do Studio',
          isInServiceWorkerCatalog: false,
        },
      },
      requiredPayloadKeys: ['personaName', 'trackTitle'],
      render: ({ payload }) => {
        const persona = payload.string('personaName');
        const track = payload.string('trackTitle');
        if (!persona || !track) return null;
        return {
          url: studioLandingPreviewsUrl(payload),
          titleKey: 'push:studioLandingPreviewRequested.title',
          bodyKey: 'push:studioLandingPreviewRequested.body',
          params: { persona, track },
        };
      },
    },
  }),
  [NotificationType.StudioLandingPreviewLive]: kind({
    delivery: NotificationPreferenceCategory.Personas,
    clientPayloadKeys: ['subprofileId', 'mainPersonaName', 'trackTitle'],
    bundleOn: ['subprofileId'],
    /**
     * "Approved for the Studio page" (Studio landing page). Goes to the
     * members of the release persona and of each credited persona that hold a
     * Studio grant, behind the `Personas` switch, and opens the dashboard
     * previews. The payload carries the main persona name; a payload missing
     * it or the track title sends no push. No member is resolved.
     */
    push: {
      copy: {
        'push:studioLandingPreviewLive.title': {
          en: 'Approved for the Studio page',
          pt: 'Aprovação para a página do Studio',
          isInServiceWorkerCatalog: false,
        },
        'push:studioLandingPreviewLive.body': {
          en: '{track} by {persona} is approved for the Studio page',
          pt: '{track} de {persona} está aprovada para a página do Studio',
          isInServiceWorkerCatalog: false,
        },
      },
      requiredPayloadKeys: ['mainPersonaName', 'trackTitle'],
      render: ({ payload }) => {
        const persona = payload.string('mainPersonaName');
        const track = payload.string('trackTitle');
        if (!persona || !track) return null;
        return {
          url: studioLandingPreviewsUrl(payload),
          titleKey: 'push:studioLandingPreviewLive.title',
          bodyKey: 'push:studioLandingPreviewLive.body',
          params: { persona, track },
        };
      },
    },
  }),

  // --- Cinema ---------------------------------------------------------------
  [NotificationType.CinemaAccessGranted]: kind({
    // Cinema: the access grant and the verdict on a submission are answers
    // to something the member asked for.
    delivery: 'always:decision',
    // Cinema: the access grant and the verdict on a submission answer
    // something the member asked for, so both push unconditionally.
    /**
     * "You have Cinema access". Goes to the member granted access, from
     * Waiting for Cinema or the member drawer, with no category gate, since
     * the grant is about their own account; quiet hours already ran for the
     * batch. The payload is empty and no member is resolved. Opens Cinema.
     */
    push: {
      copy: {
        'push:cinemaAccessGranted.title': {
          en: 'You have Cinema access',
          pt: 'Tens acesso ao Cinema',
        },
        'push:cinemaAccessGranted.body': {
          en: 'Cinema is open for you. Tap to start watching.',
          pt: 'O Cinema está aberto para ti. Toca para começar a ver.',
        },
      },
      render: () => ({
        url: '/cinema',
        titleKey: 'push:cinemaAccessGranted.title',
        bodyKey: 'push:cinemaAccessGranted.body',
      }),
    },
  }),
  [NotificationType.CinemaSubmissionDecided]: kind({
    delivery: 'always:decision',
    // Cinema: the verdict on the recipient's own submission. The submission
    // id opens the note on the submissions page; the staff member who
    // decided is never stored.
    clientPayloadKeys: ['submissionId', 'filmTitle', 'decision'],
    /**
     * "Your submission was accepted" or "A decision on your submission"
     * (Cinema). Goes to the submitter with no category gate, since it answers
     * something the member asked for. The body never carries the note: the
     * member reads it on the submissions page. A payload without a film title,
     * or with a decision other than `accepted` or `declined`, is malformed and
     * sends no push; the bell row is unaffected. No member is resolved.
     */
    push: {
      copy: {
        'push:cinemaSubmissionDecided.accepted.title': {
          en: 'Your submission was accepted',
          pt: 'A tua submissão foi aceite',
        },
        'push:cinemaSubmissionDecided.declined.title': {
          en: 'A decision on your submission',
          pt: 'Uma decisão sobre a tua submissão',
        },
        'push:cinemaSubmissionDecided.body': {
          en: '{film}: tap to read the note from our team',
          pt: '{film}: toca para ler a nota da nossa equipa',
        },
      },
      requiredPayloadKeys: ['filmTitle', 'decision'],
      render: ({ payload }) => {
        const film = payload.string('filmTitle');
        const decision = payload.string('decision');
        if (!film || (decision !== 'accepted' && decision !== 'declined')) {
          return null;
        }
        const isAccepted = decision === 'accepted';
        return {
          url: '/cinema/submit/mine',
          titleKey: isAccepted
            ? 'push:cinemaSubmissionDecided.accepted.title'
            : 'push:cinemaSubmissionDecided.declined.title',
          bodyKey: 'push:cinemaSubmissionDecided.body',
          params: { film },
        };
      },
    },
  }),
  [NotificationType.CinemaCredited]: kind({
    // Cinema: a film credits a persona you run, so it answers to the same
    // toggle as the Studio credit notices.
    delivery: NotificationPreferenceCategory.Personas,
    // Cinema: a film credits a persona the recipient runs. The film slug is
    // public, the persona name is already public, and the persona id
    // (`subprofileId`) stays server-side.
    clientPayloadKeys: [
      'creditId',
      'titleSlug',
      'filmTitle',
      'role',
      'personaName',
    ],
    // A film credit answers to the `Personas` switch like the Studio ones.
    /**
     * "A film credits a persona you run" (Cinema). Names the persona, the film
     * and the role through one body line per role, behind the `Personas`
     * switch, and opens the credits page. A payload missing the persona name or
     * the film title, or carrying a role outside the catalogue, is malformed and
     * sends no push; the bell row is unaffected. No member is resolved.
     */
    push: {
      copy: {
        'push:cinemaCredited.title': {
          en: 'You have a new film credit',
          pt: 'Tens um novo crédito num filme',
        },
        'push:cinemaCredited.body.director': {
          en: '{persona} is credited as director on {film}',
          pt: '{persona} tem crédito de realização em {film}',
        },
        'push:cinemaCredited.body.co_director': {
          en: '{persona} is credited as co-director on {film}',
          pt: '{persona} tem crédito de correalização em {film}',
        },
        'push:cinemaCredited.body.writer': {
          en: '{persona} is credited as writer on {film}',
          pt: '{persona} tem crédito de argumento em {film}',
        },
        'push:cinemaCredited.body.producer': {
          en: '{persona} is credited as producer on {film}',
          pt: '{persona} tem crédito de produção em {film}',
        },
        'push:cinemaCredited.body.cinematographer': {
          en: '{persona} is credited as cinematographer on {film}',
          pt: '{persona} tem crédito de direção de fotografia em {film}',
        },
        'push:cinemaCredited.body.editor': {
          en: '{persona} is credited as editor on {film}',
          pt: '{persona} tem crédito de montagem em {film}',
        },
        'push:cinemaCredited.body.composer': {
          en: '{persona} is credited as composer on {film}',
          pt: '{persona} tem crédito de música em {film}',
        },
        'push:cinemaCredited.body.cast': {
          en: '{persona} is in the cast of {film}',
          pt: '{persona} faz parte do elenco de {film}',
        },
        'push:cinemaCredited.body.other': {
          en: '{persona} is credited on {film}',
          pt: '{persona} tem crédito em {film}',
        },
      },
      requiredPayloadKeys: ['personaName', 'filmTitle', 'role'],
      isPushable: (payload) => isCinemaCreditRole(payload.string('role') ?? ''),
      render: ({ payload }) => {
        const persona = payload.string('personaName');
        const film = payload.string('filmTitle');
        const role = payload.string('role');
        if (!persona || !film || !role || !isCinemaCreditRole(role)) {
          return null;
        }
        return {
          url: '/cinema/credits',
          titleKey: 'push:cinemaCredited.title',
          bodyKey: `push:cinemaCredited.body.${role}`,
          params: { persona, film },
        };
      },
    },
  }),

  // --- Studio purchases -----------------------------------------------------
  [NotificationType.StudioPurchaseClaimed]: kind({
    // Studio purchases: a payment claim on a persona you run answers to the
    // same toggle as the invites.
    delivery: NotificationPreferenceCategory.Personas,
    // Studio purchases: a payment claim on a persona the recipient runs. The
    // persona id rides along for the Payments link; the purchase id stays
    // server-side and the buyer is never stored.
    clientPayloadKeys: [
      'subprofileId',
      'artistName',
      'itemKind',
      'itemTitle',
      'amountCents',
    ],
    // Studio purchases: several claims on one persona in an evening are one
    // row. The three buyer types stay unbundled.
    bundleOn: ['subprofileId'],
    // Studio purchases: a claim answers to the `Personas` switch, the
    // buyer's confirmation and decline always arrive. An expired claim
    // stays in the bell.
    /**
     * "Lisbon at four: a buyer says they paid Night Shift. Confirm it in
     * Studio." (Studio
     * purchases). Goes to the members of the persona that hold a Studio grant,
     * behind the `Personas` switch, and opens the payments page on that
     * persona. No member is resolved, so no face or name rides along; the
     * amount stays in the app. A payload missing the persona id, the artist
     * name or the item title is malformed and sends no push; the bell row is
     * unaffected.
     */
    push: {
      copy: {
        'push:studioPurchaseClaimed.title': {
          en: 'New payment to confirm',
          pt: 'Novo pagamento para confirmar',
        },
        'push:studioPurchaseClaimed.body': {
          en: '{item}: a buyer says they paid {artist}. Confirm it in Studio.',
          pt: '{item}: alguém diz que pagou a {artist}. Confirma no Studio.',
        },
      },
      requiredPayloadKeys: ['subprofileId', 'artistName', 'itemTitle'],
      render: ({ payload }) => {
        const subprofileId = payload.string('subprofileId');
        const artist = payload.string('artistName');
        const item = payload.string('itemTitle');
        if (!subprofileId || !artist || !item) return null;
        return {
          url: `/studio/payments?persona=${encodeURIComponent(subprofileId)}`,
          titleKey: 'push:studioPurchaseClaimed.title',
          bodyKey: 'push:studioPurchaseClaimed.body',
          params: { artist, item },
        };
      },
    },
  }),
  [NotificationType.StudioPurchaseConfirmed]: kind({
    // Studio purchases: group 4, a decision on something the member asked
    // for (their own payment claim), and the only in-app record besides
    // "Your purchases". No volume control may swallow it.
    delivery: 'always:safety',
    // Studio purchases: the buyer's own payment record. The purchase id opens
    // "Your purchases"; the decline note stays off the bell and the push.
    clientPayloadKeys: ['purchaseId', 'artistName', 'itemKind', 'itemTitle'],
    /**
     * "Night Shift confirmed your payment for Lisbon at four. Your download
     * is ready." (Studio
     * purchases). Goes to the buyer with no category gate, since the buyer
     * asked for the purchase; quiet hours already ran for the batch. No member
     * is resolved and the amount stays in the app. Opens the purchases page.
     */
    push: {
      copy: {
        'push:studioPurchaseConfirmed.title': {
          en: 'Payment confirmed',
          pt: 'Pagamento confirmado',
        },
        'push:studioPurchaseConfirmed.body': {
          en: '{artist} confirmed your payment for {item}. Your download is ready.',
          pt: '{artist} confirmou o teu pagamento de {item}. O teu download está pronto.',
        },
      },
      requiredPayloadKeys: ['artistName', 'itemTitle'],
      render: ({ payload }) => {
        const artist = payload.string('artistName');
        const item = payload.string('itemTitle');
        if (!artist || !item) return null;
        return {
          url: '/account/music-purchases',
          titleKey: 'push:studioPurchaseConfirmed.title',
          bodyKey: 'push:studioPurchaseConfirmed.body',
          params: { artist, item },
        };
      },
    },
  }),
  [NotificationType.StudioPurchaseDeclined]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: [
      'purchaseId',
      'artistName',
      'itemKind',
      'itemTitle',
      'declineReason',
    ],
    /**
     * "Night Shift could not confirm your payment for Lisbon at four. Open
     * Studio to see why." (Studio
     * purchases). Goes to the buyer with no category gate; quiet hours already
     * ran for the batch. The decline reason and the amount stay in the app,
     * and no member is resolved. Opens the purchases page.
     */
    push: {
      copy: {
        'push:studioPurchaseDeclined.title': {
          en: 'Payment not confirmed',
          pt: 'Pagamento não confirmado',
        },
        'push:studioPurchaseDeclined.body': {
          en: '{artist} could not confirm your payment for {item}. Open Studio to see why.',
          pt: '{artist} não conseguiu confirmar o teu pagamento de {item}. Abre o Studio para ver porquê.',
        },
      },
      requiredPayloadKeys: ['artistName', 'itemTitle'],
      render: ({ payload }) => {
        const artist = payload.string('artistName');
        const item = payload.string('itemTitle');
        if (!artist || !item) return null;
        return {
          url: '/account/music-purchases',
          titleKey: 'push:studioPurchaseDeclined.title',
          bodyKey: 'push:studioPurchaseDeclined.body',
          params: { artist, item },
        };
      },
    },
  }),
  [NotificationType.StudioPurchaseExpired]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: ['purchaseId', 'artistName', 'itemKind', 'itemTitle'],
  }),
} satisfies Partial<Record<NotificationType, NotificationKindSpec>>;
