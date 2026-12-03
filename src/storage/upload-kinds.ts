// Per-kind storage-key prefix, byte cap, and read visibility for the unified
// `/uploads/presign` endpoint. Mirrors the frontend's authoritative-on-the-client
// copy of these caps in `features/members/api/uploadProcessing.ts`
// (`UPLOAD_LIMITS`). The frontend only gives instant feedback; this table is
// the real enforcement.
//
// Read visibility: every uploaded kind is members-only on `GET /files/*`. A
// signed-out visitor reaches an image only through a scoped copy whose key
// names nobody (`homepage-landing`, `studio-landing`, `public-copies`, see
// `storage-key.ts`), and the files route serves each copy only while the
// surface that stores it stays public.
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
   * Whether a read is restricted to a narrower circle than every signed-in
   * active member: the uploader, a conversation participant or a grant
   * holder, depending on the kind (see `files.controller.ts`).
   *
   * A `true` kind also holds private bytes that must never be copied under a
   * scoped prefix a wider audience reads: `public-photo-key.ts`,
   * `slot-photo-adoption.ts` and the `StorageService.copyObjectTo*` helpers
   * all refuse such a source. Gathering photos are true: identifiable people
   * at real events.
   *
   * Railway Buckets are private with no public URL, so every kind is read
   * through our API. A `false` kind is readable by every signed-in active
   * member; whether a signed-out visitor may read it is `signedOutReadable`.
   */
  readonly requiresSession: boolean;
  /**
   * Whether `GET /files/<key>` may serve the key to a signed-out visitor.
   * False for every uploaded kind in `UPLOAD_KIND_SPECS`: an upload's key
   * names its uploader or sits behind a member-only surface, so it is served
   * to signed-in active members only. True only for the scoped copies whose
   * keys name nobody (`homepage-landing`, `studio-landing`, `public-copies`
   * in `storage-key.ts`), and even those are served only while the surface
   * that stores them stays public.
   */
  readonly signedOutReadable: boolean;
}

const MB = 1024 * 1024;

export const UPLOAD_KIND_SPECS: Readonly<Record<UploadKind, UploadKindSpec>> = {
  // SEC-136: a new member avatar is minted under the owner-free
  // `member-avatars/<uuid>/<uuid><ext>` (`MEMBER_AVATAR_PREFIX` in
  // `storage-key.ts`, presigned by `MemberStorageKeysService.presignAvatar`).
  // `avatars` stays the prefix of the legacy `avatars/<userId>/...` keys,
  // which still parse and serve, and which the per-member sweeps
  // (`listUserObjects`, `deleteUserObjects`) still list until the re-key CLI
  // has moved them. Members-only like every uploaded kind: an opt-in public
  // profile or a featured homepage slot shows a scoped copy of the avatar.
  avatar: {
    prefix: 'avatars',
    maxBytes: 7 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  'work-image': {
    prefix: 'work',
    maxBytes: 10 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  'story-cover': {
    prefix: 'story-covers',
    maxBytes: 10 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A persona's banner. Split off from `story-cover` (which it shared until
  // now) because the two render at completely different shapes: a magazine
  // cover is a 2:1 plate, a persona banner is a full-bleed strip 4:1-7:1 wide
  // on desktop. Sharing one kind meant the reframe editor framed persona
  // banners at 2:1 and the page then sliced an arbitrary centre band out of
  // that crop. Its own kind gives it its own crop aspect, its own minimum
  // dimensions, and its own media-library label.
  //
  // `requiresSession: false`: every signed-in active member who opens the
  // persona page loads the banner. A signed-out visitor to an Open, published
  // persona page sees its `public-copies` copy, whose key names nobody.
  // Ownership of the SET action: the key embeds the uploader's user id, the
  // global StorageKeyOwnershipInterceptor rejects a PATCH referencing someone
  // else's key, and the subprofile update path re-checks co-ownership before
  // persisting it. 10 MB matches the other full-bleed heroes.
  'persona-cover': {
    prefix: 'persona-covers',
    maxBytes: 10 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  'gathering-photo': {
    prefix: 'gathering-photos',
    maxBytes: 7 * MB,
    requiresSession: true,
    signedOutReadable: false,
  },
  // A group chat's photo. Same size/type constraints as a member `avatar`, and
  // deliberately `requiresSession: false`: `GET /files/<key>` serves a
  // restricted kind ONLY to the member who uploaded it (see
  // `files.controller.ts`; there is no photo-to-resource table to scope it
  // any wider), which would hide the group photo from every OTHER member. A
  // group avatar must be visible to the whole group, so every signed-in
  // active member may read it. Ownership of the SET action is not weakened by
  // this: the storage key embeds the uploader's user id, the global
  // StorageKeyOwnershipInterceptor rejects a PATCH that references someone
  // else's key, and `updateGroup` re-checks the caller is an owner/admin of
  // the target group before it persists the key, so a member can never attach
  // a photo to a group they don't administer.
  'group-avatar': {
    prefix: 'group-avatars',
    maxBytes: 7 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A business listing's gallery photo. `requiresSession: false`: the
  // business directory is a members-only surface, and listing responses
  // resolve these keys through `toImageUrl` into `GET /files/*`, which serves
  // them to every signed-in active member who browses it. 7 MB matches the
  // frontend hint ("≥1200px wide · under 7 MB") and its
  // `UPLOAD_LIMITS['listing-photo']`.
  'listing-photo': {
    prefix: 'listing-photos',
    maxBytes: 7 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A business listing's cover for directory cards. Readable by every
  // signed-in active member, like `listing-photo`. Capped lower: a card shows
  // it at 392x168, so the frontend downscales covers to 1200px
  // (`MAX_DIMENSION_PX['listing-cover']`) and 2 MB is generous for that.
  'listing-cover': {
    prefix: 'listing-covers',
    maxBytes: 2 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A listing's menu: a PDF, or a photo of the board, opened from the listing
  // page. Readable by every signed-in active member, like `listing-photo`.
  // 10 MB fits a multi-page PDF menu. The accepted content types are
  // `LISTING_MENU_UPLOAD_TYPES`.
  'listing-menu': {
    prefix: 'listing-menus',
    maxBytes: 10 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A community's cover image, shown on the community page and its cards.
  // `requiresSession: false`: every signed-in active member who browses the
  // community loads it. A signed-out visitor sees the cover only through a
  // scoped copy whose key names nobody: the homepage featured-community card
  // shows a `homepage-landing` copy, and the signed-out community teaser a
  // `public-copies` copy. 10 MB matches the full-bleed `story-cover` cap
  // (covers are wide heroes). Ownership of the SET action: the key embeds the
  // uploader's user id, the global StorageKeyOwnershipInterceptor rejects a
  // PATCH that references someone else's key, and `CommunitiesService.update`
  // re-checks the caller is the owner/mod before persisting it.
  'community-cover': {
    prefix: 'community-covers',
    maxBytes: 10 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A gathering's cover image (`Event.coverImageUrl`), shown on the board card
  // and the detail page. Mirrors `community-cover` in every setting: a wide
  // 2:1 hero with the same 10 MB cap. Until this kind existed the wizard had
  // no upload kind of its own for the cover, even though the media-reference
  // type `event-cover` already tracked the column.
  //
  // `requiresSession: false` because `GET /files/<key>` serves a restricted
  // kind ONLY to the member who uploaded it (see `files.controller.ts`), which
  // would show the cover to its uploader and blank it for every co-host,
  // attendee and browsing member. Ownership of the SET action is unchanged:
  // the key embeds the uploader's user id, the global
  // StorageKeyOwnershipInterceptor rejects a write referencing someone else's
  // key, and `EventsService.applyUpdate` runs `assertNoForeignUploadIntroduced`
  // before persisting a cover. The homepage shows a featured gathering's cover
  // through a `homepage-landing` copy.
  'event-cover': {
    prefix: 'event-covers',
    maxBytes: 10 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A community's avatar: the small square identity mark next to its name,
  // alongside `community-cover`'s wide banner. Communities have had no logo at
  // all until now, so every one of them renders as initials on one of three
  // tints.
  //
  // `requiresSession: false` because `GET /files/<key>` serves a restricted
  // kind ONLY to the member who uploaded it (see `files.controller.ts`: there
  // is no photo-to-resource table to scope it any wider, and the message
  // attachment kinds are the one exception, written for conversation
  // participants). Gating the avatar would therefore hide it from every
  // member of the community EXCEPT whichever moderator happened to upload it,
  // which is the exact failure `group-avatar` exists to document. A publicly
  // listed community's signed-out teaser shows the mark through its
  // `public-copies` copy, whose key names nobody.
  //
  // Ownership of the SET action is unaffected either way, since the key
  // embeds the uploader's user id, the global StorageKeyOwnershipInterceptor
  // rejects a PATCH referencing someone else's key, and
  // `CommunitiesService.update` re-checks the caller is staff and that no
  // FOREIGN upload is being introduced (`assertNoForeignUploadIntroduced`)
  // before persisting it. 7 MB matches the other square marks (`avatar`,
  // `group-avatar`); the 10 MB cap belongs to full-bleed covers.
  'community-avatar': {
    prefix: 'community-avatars',
    maxBytes: 7 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A message-composer image attachment (MSG-8). `requiresSession: true`, but
  // unlike the other restricted kind (gathering-photo, which restricts to the
  // UPLOADER), a DM photo is served to every PARTICIPANT of a conversation
  // that holds a message referencing this key. `FilesController.serve()`
  // special-cases the `message-image` kind: it does a message-attachment to
  // conversation-participant lookup, and that lookup alone decides, so the
  // recipient can load the image while a bystander who merely
  // holds the URL (referrer, proxy log, forwarded link) cannot. Before this
  // the kind was `requiresSession: false`, so `GET /files/<key>` served DM
  // attachments to ANY caller, even unauthenticated, who held the URL
  // (security review M7). Privacy no longer rests on the unguessable key alone.
  'message-image': {
    prefix: 'message-images',
    maxBytes: 8 * MB,
    requiresSession: true,
    signedOutReadable: false,
  },
  // A message-composer DOCUMENT attachment (PRD-226): a lease PDF, a flyer, a
  // spreadsheet, a plain-text file. Video, audio and voice formats stay out of
  // scope. `requiresSession: true`, and exactly like `message-image` above,
  // `FilesController.serve()` special-cases this kind too: it does the SAME
  // message-attachment to conversation-participant lookup, so a recipient can
  // load the document while a bystander who merely holds the URL cannot. A
  // document is MORE sensitive than a photo: a lease PDF carries a name and a
  // home address in the body text itself as well as in metadata, so it gets
  // the identical participant-scoped treatment.
  //
  // 20 MB, deliberately above the 8 MB image cap: a multi-page scanned lease
  // (the named use case) routinely exceeds a single photo's size, and a
  // document is never client-side re-encoded/downscaled the way an image is
  // (there is no lossy "resize" for a PDF or a spreadsheet), so the cap has to
  // accommodate the real, un-shrinkable file.
  'message-document': {
    prefix: 'message-documents',
    maxBytes: 20 * MB,
    requiresSession: true,
    signedOutReadable: false,
  },
  // A photo on a forum post (the richer composer's gallery, up to four per
  // post, plus the single photo a reply may carry). Until now the forum
  // composer had no kind of its own and borrowed `work-image`, so every forum
  // photo landed under the `work/` prefix, counted against a portfolio cap it
  // has nothing to do with, and showed up in Settings -> My uploads labelled
  // as portfolio work.
  //
  // `requiresSession: false`, and that is FORCED. A restricted kind is served
  // by `GET /files/<key>` ONLY to the member who uploaded it (see
  // `files.controller.ts`; the message-image/document pair is the one
  // exception, hand-written for conversation participants). Gating this kind
  // would therefore show a thread photo to its own author and blank it for
  // every other reader of the thread, which is the exact failure
  // `group-avatar` above exists to document.
  //
  // Nothing is weakened by that. The forum itself is member-only
  // (`ForumController` is `@Feature('forum')` behind `ActiveMemberGuard`), and
  // `GET /files/*` serves the bytes to signed-in active members only.
  // Ownership of the ATTACH action is untouched either way: the key embeds the
  // uploader's user id and the global `StorageKeyOwnershipInterceptor` rejects
  // a body referencing somebody else's key. A forum post has exactly ONE
  // editor (its author -- see `ForumPostsService.updatePostBody`, which
  // refuses everyone else), so this controller is deliberately NOT added to
  // `SHARED_UPLOAD_HANDLERS`: there is no second editor who could re-send a
  // photo they did not upload, and the strict rule is the correct default.
  //
  // 8 MB matches `message-image`, the other member-to-member photo: a forum
  // photo is a screenshot of a landlord's message or a picture of a venue's
  // step-free entrance, the same kind of evidence at the same kind of size;
  // the 10 MB cap belongs to full-bleed heroes.
  'forum-photo': {
    prefix: 'forum-photos',
    maxBytes: 8 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
  // A published sticker's rasterised PNG, minted by the admin Sticker Pack
  // Builder. `requiresSession: false`: `FilesController.serve()` runs its
  // participant/owner checks only for restricted kinds, and a sticker is
  // platform ARTWORK that every member sees in every conversation, carrying
  // nothing about who uploaded it. It is served to signed-in active members
  // with the same browser cache header as the other member-readable kinds.
  //
  // 1 MB because the builder exports a 512x512 PNG with a flat palette, which
  // lands well under 200 KB, so the cap is pure headroom. Presigning
  // this kind is admin-only, enforced in `UploadsController.presign` (the
  // spec shape carries no role field, so the check cannot live here).
  sticker: {
    prefix: 'stickers',
    maxBytes: 1 * MB,
    requiresSession: false,
    signedOutReadable: false,
  },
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
    signedOutReadable: false,
  },
  // VJ: a clip (MP4, WebM or GIF) in the admin VJ library. Platform artwork,
  // admin only, presigned under a key with two random segments.
  vj_clip: {
    prefix: 'vj-clips',
    maxBytes: 100 * MB,
    requiresSession: true,
    signedOutReadable: false,
  },
  // VJ: the WebP still the browser cuts from a clip at upload time.
  vj_thumbnail: {
    prefix: 'vj-thumbnails',
    maxBytes: 256 * 1024,
    requiresSession: true,
    signedOutReadable: false,
  },
  // VJ: the short animated preview the browser records from a clip
  // (about 2 s, 240 px long edge). Admin only, key with two random segments.
  vj_preview: {
    prefix: 'vj-previews',
    maxBytes: 512 * 1024,
    requiresSession: true,
    signedOutReadable: false,
  },
  // Cinema v1: a film's poster, the cover of a collection, or a film's still.
  // Presigned by a member holding a Cinema grant, by a Moderator or Admin, or
  // by a holder of the `editorial` grant (`assertCinemaPresignAllowed`, the
  // rule behind `POST /uploads/presign`). `requiresSession: false` for the
  // SAME reason as `event-cover`: `GET /files/<key>` serves a restricted kind
  // ONLY to its uploader, which would blank the poster for every other
  // member who browses Cinema. Posters confirm through `POST /uploads/confirm`
  // like any member image (magic bytes and the GPS check). 10 MB matches the
  // other full-bleed covers.
  'cinema-poster': {
    prefix: 'cinema-posters',
    maxBytes: 10 * MB,
    requiresSession: false,
    signedOutReadable: false,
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
    signedOutReadable: false,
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
