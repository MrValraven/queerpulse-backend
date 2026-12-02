// Per-kind storage-key prefix, byte cap, and read visibility for the unified
// `/uploads/presign` endpoint. Mirrors the frontend's authoritative-on-the-client
// copy of these caps in `features/members/api/uploadProcessing.ts`
// (`UPLOAD_LIMITS`) — the frontend only gives instant feedback; this table is
// the real enforcement.
export type UploadKind =
  | 'avatar'
  | 'work-image'
  | 'story-cover'
  | 'persona-cover'
  | 'gathering-photo'
  | 'group-avatar'
  | 'listing-photo'
  | 'listing-cover'
  | 'listing-menu'
  | 'community-cover'
  | 'event-cover'
  | 'community-avatar'
  | 'message-image'
  | 'message-document'
  | 'forum-photo'
  | 'sticker'
  | 'studio_audio'
  | 'vj_clip'
  | 'vj_thumbnail'
  | 'vj_preview'
  | 'cinema-poster'
  | 'cinema-captions';

export interface UploadKindSpec {
  /** Storage-key prefix the object is namespaced under (then `/<userId>/<uuid>.<ext>`). */
  readonly prefix: string;
  /** Hard per-kind byte cap, checked against the client-declared `byteSize`. */
  readonly maxBytes: number;
  /**
   * Whether `GET /files/<key>` demands a logged-in member.
   *
   * Railway Buckets are private with no public URL, so every kind is read
   * through our API regardless — this flag only decides whether that route
   * 401s without a session. Avatars, work images, and story covers are false
   * because `public-profiles.controller.ts` is `@Public()` and social-link
   * unfurlers cannot send a cookie; gating them would break logged-out profile
   * pages and blank every shared link preview. Gathering photos are true:
   * identifiable people at real events.
   */
  readonly requiresSession: boolean;
}

const MB = 1024 * 1024;

export const UPLOAD_KIND_SPECS: Readonly<Record<UploadKind, UploadKindSpec>> = {
  // SEC-136: a new member avatar is minted under the owner-free
  // `member-avatars/<uuid>/<uuid><ext>` (`MEMBER_AVATAR_PREFIX` in
  // `storage-key.ts`, presigned by `MemberStorageKeysService.presignAvatar`).
  // `avatars` stays the prefix of the legacy `avatars/<userId>/...` keys,
  // which still parse and serve, and which the per-member sweeps
  // (`listUserObjects`, `deleteUserObjects`) still list until the re-key CLI
  // has moved them.
  avatar: { prefix: 'avatars', maxBytes: 7 * MB, requiresSession: false },
  'work-image': { prefix: 'work', maxBytes: 10 * MB, requiresSession: false },
  'story-cover': {
    prefix: 'story-covers',
    maxBytes: 10 * MB,
    requiresSession: false,
  },
  // A persona's banner. Split off from `story-cover` (which it shared until
  // now) because the two render at completely different shapes: a magazine
  // cover is a 2:1 plate, a persona banner is a full-bleed strip 4:1-7:1 wide
  // on desktop. Sharing one kind meant the reframe editor framed persona
  // banners at 2:1 and the page then sliced an arbitrary centre band out of
  // that crop. Its own kind gives it its own crop aspect, its own minimum
  // dimensions, and its own media-library label.
  //
  // `requiresSession: false` for the SAME reason as avatars/work-images: a
  // published persona page is `@Public()` and reachable signed-out, its cover
  // resolves through `toImageUrl` into `GET /files/*`, and social-link
  // unfurlers cannot send a cookie — gating it would blank the banner for
  // every logged-out visitor and every shared link preview. Ownership of the
  // SET action is unchanged: the key embeds the uploader's user id, the global
  // StorageKeyOwnershipInterceptor rejects a PATCH referencing someone else's
  // key, and the subprofile update path re-checks co-ownership before
  // persisting it. 10 MB matches the other full-bleed heroes.
  'persona-cover': {
    prefix: 'persona-covers',
    maxBytes: 10 * MB,
    requiresSession: false,
  },
  'gathering-photo': {
    prefix: 'gathering-photos',
    maxBytes: 7 * MB,
    requiresSession: true,
  },
  // A group chat's photo. Same size/type constraints as a member `avatar`, and
  // deliberately `requiresSession: false` for the SAME reason avatars are:
  // `GET /files/<key>` serves a session-gated kind ONLY to the member who
  // uploaded it (see `files.controller.ts` — no photo↔resource table to scope
  // it any wider), which would hide the group photo from every OTHER member.
  // A group avatar must be visible to the whole group, so it is served like an
  // avatar. Ownership of the SET action is not weakened by this: the storage
  // key embeds the uploader's user id, the global StorageKeyOwnershipInterceptor
  // rejects a PATCH that references someone else's key, and `updateGroup`
  // re-checks the caller is an owner/admin of the target group before it
  // persists the key — so a member can never attach a photo to a group they
  // don't administer.
  'group-avatar': {
    prefix: 'group-avatars',
    maxBytes: 7 * MB,
    requiresSession: false,
  },
  // A business listing's gallery photo. `requiresSession: false` for the SAME
  // reason as avatars/work-images: the business directory is public — every
  // route in `listings/directory.controller.ts` is `@Public()`, and listing
  // responses resolve these keys through `toImageUrl` into `GET /files/*` — so
  // gating them would blank every listing photo for logged-out directory
  // visitors and shared-link unfurlers. 7 MB matches the frontend hint
  // ("≥1200px wide · under 7 MB") and its `UPLOAD_LIMITS['listing-photo']`.
  'listing-photo': {
    prefix: 'listing-photos',
    maxBytes: 7 * MB,
    requiresSession: false,
  },
  // A business listing's cover for directory cards. Public for the same reason
  // as `listing-photo`. Capped lower: a card shows it at 392x168, so the
  // frontend downscales covers to 1200px (`MAX_DIMENSION_PX['listing-cover']`)
  // and 2 MB is generous for that.
  'listing-cover': {
    prefix: 'listing-covers',
    maxBytes: 2 * MB,
    requiresSession: false,
  },
  // A listing's menu: a PDF, or a photo of the board, opened from the public
  // listing page. Public for the same reason as `listing-photo`: logged-out
  // visitors and link unfurlers read that page. 10 MB fits a multi-page PDF
  // menu. The accepted content types are `LISTING_MENU_UPLOAD_TYPES`.
  'listing-menu': {
    prefix: 'listing-menus',
    maxBytes: 10 * MB,
    requiresSession: false,
  },
  // A community's cover image, shown on the public (logged-out) homepage
  // featured-community card and the community detail page. `requiresSession:
  // false` for the SAME reason as avatars/listing-photos: the landing feed and
  // community pages are reachable while signed out, and responses resolve this
  // key through `toImageUrl` into `GET /files/*` — gating it would blank the
  // cover for every logged-out visitor and shared-link unfurler. 10 MB matches
  // the full-bleed `story-cover` cap (covers are wide heroes, not thumbnails).
  // Ownership of the SET action is unchanged: the key embeds the uploader's
  // user id, the global StorageKeyOwnershipInterceptor rejects a PATCH that
  // references someone else's key, and `CommunitiesService.update` re-checks
  // the caller is the owner/mod before persisting it.
  'community-cover': {
    prefix: 'community-covers',
    maxBytes: 10 * MB,
    requiresSession: false,
  },
  // A gathering's cover image (`Event.coverImageUrl`), shown on the board card
  // and the detail page. Mirrors `community-cover` in every setting: a wide
  // 2:1 hero with the same 10 MB cap. Until this kind existed the wizard had
  // no upload kind of its own for the cover, even though the media-reference
  // type `event-cover` already tracked the column.
  //
  // `requiresSession: false` because `GET /files/<key>` serves a session-gated
  // kind ONLY to the member who uploaded it (see `files.controller.ts`), which
  // would show the cover to its uploader and blank it for every co-host,
  // attendee and browsing member, and for shared-link unfurlers. Ownership of
  // the SET action is unchanged: the key embeds the uploader's user id, the
  // global StorageKeyOwnershipInterceptor rejects a write referencing someone
  // else's key, and `EventsService.applyUpdate` runs
  // `assertNoForeignUploadIntroduced` before persisting a cover.
  'event-cover': {
    prefix: 'event-covers',
    maxBytes: 10 * MB,
    requiresSession: false,
  },
  // A community's avatar: the small square identity mark next to its name,
  // alongside `community-cover`'s wide banner. Communities have had no logo at
  // all until now, so every one of them renders as initials on one of three
  // tints.
  //
  // `requiresSession: false`, and that is a deliberate choice rather than a
  // copy of the cover's. Two independent reasons force it:
  //
  //  1. `GET /files/<key>` serves a session-gated kind ONLY to the member who
  //     uploaded it (see `files.controller.ts`: there is no photo-to-resource
  //     table to scope it any wider, and the `message-image` special case is
  //     the one exception, written for conversation participants). Gating the
  //     avatar would therefore hide it from every member of the community
  //     EXCEPT whichever moderator happened to upload it, which is the exact
  //     failure `group-avatar` exists to document.
  //  2. A publicly listed community's signed-out teaser and the shared-link
  //     unfurlers both render this mark while nobody is logged in.
  //
  // Nothing private rides on it: an avatar is chosen to be the community's
  // public face. Ownership of the SET action is unaffected either way, since
  // the key embeds the uploader's user id, the global
  // StorageKeyOwnershipInterceptor rejects a PATCH referencing someone else's
  // key, and `CommunitiesService.update` re-checks the caller is staff and
  // that no FOREIGN upload is being introduced
  // (`assertNoForeignUploadIntroduced`) before persisting it. 7 MB matches the
  // other square marks (`avatar`, `group-avatar`) rather than the 10 MB
  // full-bleed cover cap: this is a thumbnail, not a hero.
  'community-avatar': {
    prefix: 'community-avatars',
    maxBytes: 7 * MB,
    requiresSession: false,
  },
  // A message-composer image attachment (MSG-8). `requiresSession: true`, but
  // unlike the other session-gated kind (gathering-photo, which restricts to
  // the UPLOADER), a DM photo is served to every PARTICIPANT of a conversation
  // that holds a message referencing this key. `FilesController.serve()`
  // special-cases the `message-image` kind: it does a message-attachment ↔
  // conversation-participant lookup instead of the uploader-only ownership
  // check, so the recipient can load the image while a bystander who merely
  // holds the URL (referrer, proxy log, forwarded link) cannot. Before this
  // the kind was `requiresSession: false`, so `GET /files/<key>` served DM
  // attachments to ANY caller — even unauthenticated — who held the URL
  // (security review M7). Privacy no longer rests on the unguessable key alone.
  'message-image': {
    prefix: 'message-images',
    maxBytes: 8 * MB,
    requiresSession: true,
  },
  // A message-composer DOCUMENT attachment (PRD-226): a lease PDF, a flyer, a
  // spreadsheet, a plain-text file — never a video/audio/voice format, which
  // stays out of scope. `requiresSession: true`, and — exactly like
  // `message-image` above — `FilesController.serve()` special-cases this kind
  // too: it does the SAME message-attachment ↔ conversation-participant
  // lookup rather than the uploader-only ownership check, so a recipient can
  // load the document while a bystander who merely holds the URL cannot. A
  // document is MORE sensitive than a photo, not less — a lease PDF carries a
  // name and a home address in the body text itself, not just in metadata —
  // so it gets the identical participant-scoped treatment, never a weaker one.
  //
  // 20 MB, deliberately above the 8 MB image cap: a multi-page scanned lease
  // (the named use case) routinely exceeds a single photo's size, and a
  // document is never client-side re-encoded/downscaled the way an image is
  // (there is no lossy "resize" for a PDF or a spreadsheet), so the cap has to
  // accommodate the real, un-shrinkable file rather than a processed one.
  'message-document': {
    prefix: 'message-documents',
    maxBytes: 20 * MB,
    requiresSession: true,
  },
  // A photo on a forum post (the richer composer's gallery, up to four per
  // post, plus the single photo a reply may carry). Until now the forum
  // composer had no kind of its own and borrowed `work-image`, so every forum
  // photo landed under the `work/` prefix, counted against a portfolio cap it
  // has nothing to do with, and showed up in Settings -> My uploads labelled
  // as portfolio work.
  //
  // `requiresSession: false`, and that is FORCED rather than chosen. A
  // session-gated kind is served by `GET /files/<key>` ONLY to the member who
  // uploaded it (see `files.controller.ts`; the message-image/document pair is
  // the one exception, hand-written for conversation participants). Gating this
  // kind would therefore show a thread photo to its own author and blank it for
  // every other reader of the thread, which is the exact failure
  // `group-avatar` above exists to document.
  //
  // Nothing is weakened by that. The forum itself is member-only
  // (`ForumController` is `@Feature('forum')` behind `ActiveMemberGuard`), so
  // the only thing this flag would add is a session check on the bytes of a
  // photo whose thread is already gated. Ownership of the ATTACH action is
  // untouched either way: the key embeds the uploader's user id and the global
  // `StorageKeyOwnershipInterceptor` rejects a body referencing somebody else's
  // key. A forum post has exactly ONE editor (its author -- see
  // `ForumPostsService.updatePostBody`, which refuses everyone else), so this
  // controller is deliberately NOT added to `SHARED_UPLOAD_HANDLERS`: there is
  // no second editor who could re-send a photo they did not upload, and the
  // strict rule is the correct default.
  //
  // 8 MB matches `message-image`, the other member-to-member photo: a forum
  // photo is a screenshot of a landlord's message or a picture of a venue's
  // step-free entrance, the same kind of evidence at the same kind of size,
  // and not a full-bleed 10 MB hero.
  'forum-photo': {
    prefix: 'forum-photos',
    maxBytes: 8 * MB,
    requiresSession: false,
  },
  // A published sticker's rasterised PNG, minted by the admin Sticker Pack
  // Builder. `requiresSession: false` is the whole of its public-read story:
  // `FilesController.serve()` only runs its participant/owner checks for
  // session-gated kinds, and a sticker is platform ARTWORK that every member
  // sees in every conversation, carrying nothing about who uploaded it. The
  // same flag is what gives it the browser cache header the others get.
  //
  // 1 MB because the builder exports a 512x512 PNG with a flat palette, which
  // lands well under 200 KB, so the cap is pure headroom. Presigning
  // this kind is admin-only, enforced in `UploadsController.presign` (the
  // spec shape carries no role field, so the check cannot live here).
  sticker: { prefix: 'stickers', maxBytes: 1 * MB, requiresSession: false },
  // A Studio track's audio (Studio v1): MP3 or M4A, at most 50 MB. The key is
  // `studio-audio/<uuid>/<uuid>.<ext>` with both segments random, minted by
  // `StorageService.presignStudioAudioUpload` for a persona the uploader
  // co-owns and recorded in `studio_audio_uploads`, so no audio path names a
  // member. `STORAGE_KEY_PATTERN` leaves this prefix out, so `GET /files/*`
  // never serves these objects: a track streams through a 15-minute presigned
  // GET (`createPresignedAudioStream`) after the Studio grant check.
  // `requiresSession: true` records that every read needs a signed-in member.
  studio_audio: {
    prefix: 'studio-audio',
    maxBytes: 50 * MB,
    requiresSession: true,
  },
  // VJ: a clip (MP4, WebM or GIF) in the admin VJ library. Platform artwork,
  // admin only, presigned under a key with two random segments.
  vj_clip: { prefix: 'vj-clips', maxBytes: 100 * MB, requiresSession: true },
  // VJ: the WebP still the browser cuts from a clip at upload time.
  vj_thumbnail: {
    prefix: 'vj-thumbnails',
    maxBytes: 256 * 1024,
    requiresSession: true,
  },
  // VJ: the short animated preview the browser records from a clip
  // (about 2 s, 240 px long edge). Admin only, key with two random segments.
  vj_preview: {
    prefix: 'vj-previews',
    maxBytes: 512 * 1024,
    requiresSession: true,
  },
  // Cinema v1: a film's poster, the cover of a collection, or a film's still.
  // Presigned by a member holding a Cinema grant, by a Moderator or Admin, or
  // by a holder of the `editorial` grant (`assertCinemaPresignAllowed`, the
  // rule behind `POST /uploads/presign`). `requiresSession: false` for the
  // SAME reason as `event-cover`: the key is unguessable (it carries the
  // uploader's id and a random uuid) and `GET /files/<key>` serves a
  // session-gated kind ONLY to its uploader, which would blank the poster for
  // every other viewer. Posters confirm through `POST /uploads/confirm` like
  // any member image (magic bytes and the GPS check). 10 MB matches the other
  // full-bleed covers.
  'cinema-poster': {
    prefix: 'cinema-posters',
    maxBytes: 10 * MB,
    requiresSession: false,
  },
  // Cinema v1: a WebVTT caption file for one film, uploaded by a Cinema
  // maintainer (Moderator, Admin or `editorial`). `requiresSession: true`
  // because these are staff working files: nothing serves them through
  // `GET /files/*` (no `.vtt` content type is mapped there) and Mux reads each
  // one through a one-hour signed GET (`createPresignedCaptionDownload`). They
  // skip `POST /uploads/confirm`; the WEBVTT check runs when the file is
  // attached to a film. 2 MB is generous for a feature-length caption track.
  'cinema-captions': {
    prefix: 'cinema-captions',
    maxBytes: 2 * MB,
    requiresSession: true,
  },
};

export const UPLOAD_KINDS: readonly UploadKind[] = Object.keys(
  UPLOAD_KIND_SPECS,
) as UploadKind[];

/**
 * Kinds whose files are served only through the participant-checked branch of
 * `GET /files/*` (`FilesController.serve()`): members' private conversation
 * attachments. Staff tooling that enumerates or signs raw bucket objects (the
 * admin media console) leaves these out entirely, so a DM file stays readable
 * by the people in that conversation and reaches staff only through a report.
 */
export const PARTICIPANT_SCOPED_UPLOAD_KINDS: readonly UploadKind[] = [
  'message-image',
  'message-document',
];

/** Storage-key prefixes of `PARTICIPANT_SCOPED_UPLOAD_KINDS`, e.g. `message-images`. */
export const PRIVATE_MESSAGE_PREFIXES: ReadonlySet<string> = new Set(
  PARTICIPANT_SCOPED_UPLOAD_KINDS.map((kind) => UPLOAD_KIND_SPECS[kind].prefix),
);

/** Whether a storage key sits under one of the `PRIVATE_MESSAGE_PREFIXES`.
 *  Leading slashes are dropped and the first segment is compared lowercased,
 *  so a stray object written out of band as `/message-images/...` or
 *  `Message-Images/...` still counts as private. */
export function isPrivateMessageKey(key: string): boolean {
  const firstSegment = key.replace(/^\/+/, '').split('/')[0]?.toLowerCase();
  return (
    firstSegment !== undefined && PRIVATE_MESSAGE_PREFIXES.has(firstSegment)
  );
}
