import { personaPublicVisibilitySql } from '../subprofiles/persona-public-visibility';
import {
  StudioRelease,
  StudioReleaseStatus,
} from './entities/studio-release.entity';

/** The inner alias of the listenable rule's takedown subquery. */
const STUDIO_PERSONA_MODERATION_ALIAS = 'studio_persona_moderation';

/**
 * Studio v1: the one spelling of "this persona's releases can be heard".
 * Every listening read (home, search, release, track, artist, stream), the
 * uploadable persona list and the saved-card availability check use it, so
 * a persona that is unpublished, removed, missing its handle or under a
 * moderator takedown drops out of all of them at once. SEC-33: so does a
 * persona whose creator's account is suspended, banned, paused or pending
 * erasure (`personaCreatorActiveSql`), as `/p/<handle>` already answers 404.
 * A persona set to network or private is shown only to its chosen audience,
 * so Studio lists open personas only.
 *
 * Owners and co-owners keep managing such a persona through the ownership
 * reads (`StudioOwnershipService.isPersonaMember`), which skip this rule.
 * The one owner-side exception is `StudioOwnershipService
 * .listUploadablePersonas`, which backs the upload picker (`GET /studio/me`)
 * and the playlist "Show as" credit check: it keeps the full rule, so a
 * co-owner can neither upload to nor credit a playlist to a persona whose
 * creator's account is inactive until that account is active again.
 *
 * The `listenable` variant of `PERSONA_PUBLIC_VISIBILITY`
 * (`subprofiles/persona-public-visibility.ts`), whose row form is
 * `isPersonaPubliclyVisible('listenable', ...)`. The takedown arm is
 * `PERSONA_MODERATION_SUBJECT`: hidden and removed both count, keyed by the
 * persona's uuid as text. `personaAlias` is a literal alias from this
 * module's own query builders; member input never reaches it. Blocks are applied
 * separately with `BlockFilterService.excludeBlocked` on `"<alias>"."user_id"`,
 * since that one binds a parameter.
 */
export function listenablePersonaSql(personaAlias: string): string {
  return personaPublicVisibilitySql('listenable', personaAlias, {
    moderationAlias: STUDIO_PERSONA_MODERATION_ALIAS,
  });
}

/**
 * The persona's own half of `listenablePersonaSql`: published, present,
 * holding a handle, open and clear of a moderator takedown, whatever the
 * state of its creator's account. For the statements that change stored
 * state when a persona stops being listenable (the playlist credit release,
 * the Notify me reminder discard): a creator's account pause, suspension or
 * erasure grace can end, so those statements wait for the persona itself to
 * change, and every reader still hides the persona through
 * `listenablePersonaSql` meanwhile. The `listenableState` variant of
 * `PERSONA_PUBLIC_VISIBILITY`.
 */
export function listenablePersonaStateSql(personaAlias: string): string {
  return personaPublicVisibilitySql('listenableState', personaAlias, {
    moderationAlias: STUDIO_PERSONA_MODERATION_ALIAS,
  });
}

/**
 * Open demo pages: a release listeners once heard that staff took down. It
 * was live when it came down (`published_at` survives a takedown and only
 * an unpublish clears it) and its persona is still listenable, so the
 * release page answers 410 `studio_release_withdrawn`, a saved card reads
 * "withdrawn" and an owner's playlist row does too. Every other unavailable
 * release keeps the plain 404, so the 410 confirms nothing a listener of the
 * release did not already know. Blocks are applied separately with
 * `BlockFilterService.excludeBlocked` on `"<persona>"."user_id"`, as for
 * `listenablePersonaSql`. Both aliases are literals from this module's own
 * query builders.
 */
export function withdrawnReleaseSql(
  releaseAlias: string,
  personaAlias: string,
): string {
  return `(${releaseWithdrawnWhileLiveSql(releaseAlias)}
    AND ${listenablePersonaSql(personaAlias)})`;
}

/** The release-row half of `withdrawnReleaseSql`. Its row form is
 *  `isReleaseWithdrawnForListeners`, right below. */
function releaseWithdrawnWhileLiveSql(releaseAlias: string): string {
  const release = `"${releaseAlias}"`;
  return `${release}."status" = '${StudioReleaseStatus.TakenDown}'
    AND ${release}."published_at" IS NOT NULL`;
}

/** The row form of `releaseWithdrawnWhileLiveSql`, for a release already
 *  loaded; the persona half is a query (`isPersonaListenable`). */
export function isReleaseWithdrawnForListeners(
  release: Pick<StudioRelease, 'status' | 'publishedAt'>,
): boolean {
  return (
    release.status === StudioReleaseStatus.TakenDown &&
    release.publishedAt !== null
  );
}

/**
 * Studio v3: the persona rule a private preview link answers under. The
 * release has not come out, so the persona may still be a draft or set to
 * network or private; a link stops working once its owners remove the
 * persona or a moderator takes it down (the same hidden and removed rule
 * as `listenablePersonaSql`). Blocks are applied separately. The
 * `previewable` variant of `PERSONA_PUBLIC_VISIBILITY`.
 */
export function previewablePersonaSql(personaAlias: string): string {
  return personaPublicVisibilitySql('previewable', personaAlias, {
    moderationAlias: 'preview_persona_moderation',
  });
}
