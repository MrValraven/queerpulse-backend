import {
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  Query,
  Res,
  UnauthorizedException,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Response } from 'express';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { buildDocumentDownloadHeaders } from './document-download-headers';
import { Public } from '../auth/decorators/public.decorator';
import { storageKeyFromAbsoluteFilesUrl } from '../common/image-url';
import { isAllowedExternalImage } from '../common/validators/is-image-reference.decorator';
import { toBareKey } from './bare-key';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { LockdownExempt } from '../common/lockdown-exempt.decorator';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { isAdminOrHoldsStaffRole } from '../auth/staff-grant-access';
// A ban is a permanent suspension (`AccountEnforcementService` sets
// `status = Suspended`, `suspendedUntil = null` for both `suspend` and `ban`),
// so gating on `Suspended` covers both — there is no separate `Banned` status.
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { PRESIGN_EXPIRY_SECONDS, StorageService } from './storage.service';
import {
  HOMEPAGE_LANDING_SCOPED_KIND_SPEC,
  MEMBER_AVATAR_SCOPED_KIND_SPEC,
  PERSONA_SCOPED_KIND_SPEC,
  PUBLIC_COPY_SCOPED_KIND_SPEC,
  STUDIO_LANDING_SCOPED_KIND_SPEC,
  STUDIO_SCENE_SCOPED_KIND_SPEC,
  parseStorageKey,
  storageKeyOwnerId,
} from './storage-key';
import { isServableHomepageLandingKey } from './homepage-landing-key-route';
import { isServablePublicCopyKey } from '../public-copies/public-copy-eligibility';
import { PersonaImageKeysService } from './persona-image-keys.service';
import { MemberStorageKeysService } from './member-storage-keys.service';
import { UPLOAD_KIND_SPECS, UploadKindSpec } from './upload-kinds';
import { isPublicPhotoKey } from './public-photo-key';
import { parseMessageAttachmentReference } from './message-attachment-reference';
import {
  PublicMediaReference,
  formatPublicMediaReference,
  parsePublicMediaReference,
} from './public-media-reference';
import {
  findCommunityPostPhotoKeyState,
  findForumPhotoByReference,
  findForumPhotoKeyState,
  findRowPhotoKeyState,
  findRowPhotoState,
} from './public-media-reference-route';
import { mediaReferenceVersion } from './media-reference-version';
import {
  findViewableMessageAttachment,
  isMessageAttachmentUploaderWithheld,
  messageAttachmentRouteStorageKey,
  viewableMessageAttachmentQuery,
} from './message-attachment-route';
import {
  attachmentContentDispositionForStorageKey,
  contentTypeForStorageKey,
  inlineContentDispositionForStorageKey,
} from './served-object';
import { Message } from '../messaging/entities/message.entity';
import { RsvpStatus } from '../events/entities/event-rsvp.entity';
import { groupJoinHistoryFloorCoversPredicate } from '../messaging/group-join-history-floor';
import {
  mailboxStaffHistoryFloorCoversPredicate,
  seatExcludedFromMailboxPredicate,
} from '../messaging/mailbox-seats';
import {
  MESSAGE_SUBJECT_TYPE,
  notModeratedMessagePredicate,
  withinLeftAtCeilingPredicate,
} from '../messaging/message-visibility-predicates';
import {
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

// `max-age` is deliberately SHORTER than `PRESIGN_EXPIRY_SECONDS`. At equal
// values a cached 302 replayed just before expiry hands the browser a
// presigned URL with a second of life left, and clock skew turns that into
// intermittently broken images. The 60s margin is the safety buffer against
// that skew, derived from the real TTL so the two can never drift apart —
// previously this was a bare literal (240) with only a comment tying it to
// the TTL, so changing the TTL would silently break the invariant.
const PUBLIC_IMAGE_MAX_AGE_SECONDS = PRESIGN_EXPIRY_SECONDS - 60;

// SEC-01 / SEC-42: how long a browser may keep a forum photo it fetched by
// reference. Short, because a reference names a place in a post's gallery
// (an edit that reorders the photos moves what it points at) and because a
// takedown should reach a reader who reopens the thread within a minute.
const FORUM_REFERENCE_MAX_AGE_SECONDS = 60;

// Members-only images (2026-12-02): a row-photo reference (listing, review,
// event, community) is served to signed-in active members alone, so only
// the browser may keep it (`private`) and no `CDN-Cache-Control` is sent. A
// URL whose `?v=` token matches the stored photo (`media-reference-version.ts`)
// names that exact photo, so the browser may keep it for a day; any other URL
// gets the short window, since the slot may hold a newer photo.
const VERSIONED_REFERENCE_MAX_AGE_SECONDS = 24 * 60 * 60;

// Members-only images: how long a browser may keep a message attachment it
// fetched by message id. The reference names one message's one attachment,
// which never changes, so the browser keeps it for the same window as a
// redirected image (`PUBLIC_IMAGE_MAX_AGE_SECONDS`, 240s).
const MESSAGE_ATTACHMENT_MAX_AGE_SECONDS = PUBLIC_IMAGE_MAX_AGE_SECONDS;

// Members-only images: whether the viewer (`$2`) takes part in the event
// whose album holds the gathering photo key `$1` (`event_photos.storage_key`
// is unique, so the key names one event). A participant is the host, a
// co-host, or a member whose RSVP is Going: `EventPhotosService.isParticipant`
// over `EventsService.isOrganizer`, kept in sync by hand.
export const GATHERING_PHOTO_PARTICIPANT_SQL = `SELECT 1 AS "found"
  FROM "event_photos" photo
  JOIN "events" gathering ON gathering."id" = photo."event_id"
 WHERE photo."storage_key" = $1
   AND (gathering."host_id" = $2
     OR EXISTS (
       SELECT 1 FROM "event_cohosts" cohost
        WHERE cohost."event_id" = gathering."id"
          AND cohost."user_id" = $2
     )
     OR EXISTS (
       SELECT 1 FROM "event_rsvps" rsvp
        WHERE rsvp."event_id" = gathering."id"
          AND rsvp."user_id" = $2
          AND rsvp."status" = '${RsvpStatus.Going}'
     ))
 LIMIT 1`;

// SEC-128: a presigned PUT stays replayable on its key until the signature
// expires (`PRESIGN_EXPIRY_SECONDS` after it was minted), and the bucket's
// `LastModified` for the first PUT is already later than that minting. Once
// `LastModified` is older than the PUT lifetime plus this margin, no
// signature that could still write the key exists, so a pass may be
// memoised. The margin covers clock skew between the bucket and this
// service, and a replay that started just before expiry and is still
// transferring. Every key is minted with a fresh uuid per presign
// (`StorageService.presignUpload` and its siblings), and the server's own
// writes and copies land on fresh keys too, so no later signature for an
// existing key is ever issued.
const UPLOAD_SEAL_MARGIN_SECONDS = 5 * 60;
const UPLOAD_SEALED_AFTER_MS =
  (PRESIGN_EXPIRY_SECONDS + UPLOAD_SEAL_MARGIN_SECONDS) * 1000;

// SEC-128: how long a memoised pass is reused before the bytes are read
// again. Bounds what a replay still in flight past the seal margin could
// ever be served unchecked, at one ranged read per key per window.
const VALIDATED_KEY_CACHE_TTL_MS = 10 * 60 * 1000;

// SEC-124: the upload kinds a community post photo arrives as. The
// community composer uploads `work-image` (`usePostImageAttach`); the
// forum's own kind is checked too, since both composers share the photo
// pickers.
const COMMUNITY_POST_PHOTO_KIND_SPECS: ReadonlySet<UploadKindSpec> = new Set([
  UPLOAD_KIND_SPECS['work-image'],
  UPLOAD_KIND_SPECS['forum-photo'],
]);

// SEC-125: the kinds a listing slot, a review photo, an event cover or a
// community cover or avatar is uploaded as. The listing kinds also read the
// listing tables; the others read events and communities alone.
const LISTING_PHOTO_KEY_KIND_SPECS: ReadonlySet<UploadKindSpec> = new Set([
  UPLOAD_KIND_SPECS['listing-photo'],
  UPLOAD_KIND_SPECS['listing-cover'],
  UPLOAD_KIND_SPECS['listing-menu'],
]);
const ROW_PHOTO_KEY_KIND_SPECS: ReadonlySet<UploadKindSpec> = new Set([
  ...LISTING_PHOTO_KEY_KIND_SPECS,
  UPLOAD_KIND_SPECS['event-cover'],
  UPLOAD_KIND_SPECS['community-cover'],
  UPLOAD_KIND_SPECS['community-avatar'],
]);

// Railway Buckets are private and expose no public URL, so every uploaded image
// is reached through here. Most kinds are not proxied: the route authorizes,
// then 302s to a short-lived presigned GET, and the browser fetches from the
// bucket directly. No service egress, one signature per image load.
//
// Members-only images (2026-12-02): every object is served to a signed-in
// ACTIVE member (platform staff included). A signed-out visitor may load only
// the `signedOutReadable` kinds (`upload-kinds.ts`): the scoped copies whose
// keys name nobody (`homepage-landing/`, `studio-landing/`, `public-copies/`),
// each served only while the surface storing it stays public. Any other kind
// requested signed out is a bare 401; a caller whose account is not active
// gets the 404 an unknown key gets, except for their own upload (see
// `assertMemberReader`). A malformed key is a 404 for everyone.
//
// Streamed through this service with no redirect: a `message-document`
// (PRD-369), with download-only, sandboxed headers, because a presigned GET
// cannot carry `Content-Security-Policy` or `nosniff` (see
// `streamMessageDocument`); a `message-image` or `gathering-photo` key, and
// every opaque reference (`/files/messages/...`, the public media references),
// because a 302 would put the bucket key, uploader id included, in the
// redirect's `Location`, and that bucket URL opens for anyone it is pasted to
// until it expires.
//
// It works with a plain `<img src>` because the session travels as an httpOnly
// cookie (`jwt.strategy.ts`) rather than a Bearer header, and browsers attach
// cookies to image requests. The cookie is SameSite=Lax, so it only rides along
// when the app and this API share a site. Nothing here asserts that topology
// from memory: `security/csrf.guard.ts` derives it by comparing the configured
// `FRONTEND_URL` origins against `API_URL`, and uses the same verdict to decide
// whether it may enforce `Sec-Fetch-Site`. Serving the app from another site
// would break these images and the session in one stroke, so the two questions
// have one answer and one place that computes it.
//
// Images are inert (never executed), already authorized per-kind below, and a
// lockdown that blanks the admin console's own avatars/photos would prevent
// the person lifting the lockdown from confirming who they are looking at —
// so this route stays reachable while `PlatformLockdownGuard` is active.
@LockdownExempt()
@ApiTags('Files')
// Version-neutral: the URLs that reach this route are built as bare
// `${API_URL}/files/<key>` (see `common/image-url.ts` `toImageUrl`) and rendered
// as raw `<img src>`, which never pass through the `/v1`-injecting API client.
// Without this opt-out, global URI versioning (`main.ts`) would only expose the
// route at `/v1/files/*` and every image would 404.
@Controller({ path: 'files', version: VERSION_NEUTRAL })
export class FilesController {
  constructor(
    private readonly storage: StorageService,
    @InjectRepository(User) private readonly users: Repository<User>,
    // Registered via `StorageModule`'s own `forFeature([Message])` (mirroring
    // the `User` copy above) purely so this route can answer "is the requester a
    // participant of a conversation that references this `message-image` key?"
    // — a direct repository query, NOT an import of `MessagingModule`, so no
    // module cycle is introduced.
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    // T17: a persona-scoped key names no owner; its registry row says which
    // persona holds it and whose upload it was.
    private readonly personaImageKeys: PersonaImageKeysService,
    // Read-only: whether a caller who is not an Admin holds the `vj_operator`
    // grant that VJ keys are served to. Registered in `StorageModule`.
    @InjectRepository(UserStaffRole)
    private readonly staffRoles: Repository<UserStaffRole>,
    // SEC-136: an owner-free member avatar key names nobody; its registry
    // row says whose it is.
    private readonly memberStorageKeys: MemberStorageKeysService,
  ) {}

  // Per-process memo of keys that have already passed the magic-byte check
  // (security review M2), mapped to the time (epoch ms) until which the pass
  // may be reused. Only PASSES are cached: a `mismatch` re-checks (cheap, and
  // it will keep failing) and a transient `indeterminate` never poisons the
  // cache. Bounded so a long-lived process that serves many distinct keys
  // can't grow it without limit: at the cap the whole map is cleared (a
  // simple, allocation-free eviction; the worst case is that
  // recently-validated keys pay one more read).
  //
  // SEC-128: a pass is cached only once the object is sealed, that is its
  // `LastModified` is older than the presigned PUT lifetime plus
  // `UPLOAD_SEAL_MARGIN_SECONDS`. Before that the uploader could still replay
  // the PUT with other bytes of the same size (a non-image, or a JPEG with a
  // GPS block, SEC-43), so every serve reads the bytes again. An object whose
  // bucket sends no `LastModified` is never cached. A cached pass expires
  // after `VALIDATED_KEY_CACHE_TTL_MS`.
  private static readonly VALIDATED_KEY_CACHE_LIMIT = 5000;
  private static readonly validatedKeys = new Map<string, number>();

  // True when `userId` takes part in the event whose album holds the
  // gathering photo `storageKey` (`GATHERING_PHOTO_PARTICIPANT_SQL`). A key
  // no album row stores answers false. Read through the `User` repository's
  // connection, so the route needs no events import beyond the RSVP enum.
  private async isGatheringPhotoParticipant(
    storageKey: string,
    userId: string,
  ): Promise<boolean> {
    const rows: unknown = await this.users.query(
      GATHERING_PHOTO_PARTICIPANT_SQL,
      [storageKey, userId],
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  // True when a message referencing this `message-image` OR `message-document`
  // key lives in a conversation the requester participates in. Shared by both
  // kinds (see the `message-document` branch in `serve()`) since both store
  // their attachment key under the SAME `message.attachment ->> 'url'` jsonb
  // path — a document is not merely as protected as an image here, it goes
  // through the IDENTICAL query. A left member keeps a participant row (see
  // `ConversationParticipant.leftAt`) and retains read access to the history
  // posted up to the moment they left, so the grant is row existence plus
  // that `leftAt` ceiling (ENG-401, below) (Task 14a: except for a departed
  // staff seat of a business mailbox thread, see below); a soft-deleted message is
  // excluded (its attachment is gone from the timeline). The stored
  // `attachment.url` is the BARE key (the send path normalises it via
  // `storageKeyFromImageUrl`); the `/files/<key>` form is matched too as a
  // defensive belt against any legacy row that stored the resolved URL.
  private async isMessageAttachmentParticipant(
    storageKey: string,
    userId: string,
  ): Promise<boolean> {
    const attachmentForms = [storageKey, `/files/${storageKey}`];
    // `message.<property>` uses entity property names so TypeORM maps them to
    // the snake_case columns; `participant.*` references the raw joined table's
    // real column names (that alias is a table name, not a registered entity).
    //
    // The `attachment IS NOT NULL` clause is redundant on its own (a NULL
    // `attachment` can never match the `->>` test), but it is what lets the
    // planner use the PARTIAL index `IDX_messages_attachment_url`, declared
    // `WHERE attachment IS NOT NULL` so it stays tiny on a table where almost
    // no row carries an attachment. Postgres does not infer that implication
    // by itself.
    return (
      this.messages
        .createQueryBuilder('message')
        .innerJoin(
          'conversation_participants',
          'participant',
          'participant.conversation_id = message.conversationId AND participant.user_id = :userId',
          { userId },
        )
        .where("message.attachment ->> 'url' IN (:...attachmentForms)", {
          attachmentForms,
        })
        .andWhere('message.deletedAt IS NULL')
        .andWhere('message.attachment IS NOT NULL')
        // ENG-401: a member who left or was removed from a group reads only
        // what was posted up to that moment, so the bytes of a later photo or
        // document stay out of reach too, the same ceiling their history,
        // inbox preview and unread count apply. A later message referencing
        // the same key is no grant; an earlier one still is.
        .andWhere(
          withinLeftAtCeilingPredicate('message.created_at', 'participant'),
        )
        // Tasks 13f, 14a and 14: attachment downloads apply the mailbox seat
        // rules exactly as every other read of a business mailbox thread
        // does, through `seatExcludedFromMailboxPredicate`, the tested
        // single-source SQL twin of `isSeatExcludedFromMailbox`. It holds
        // when `userId`'s own seat in this DIRECT, non-official conversation
        // is a staff seat blocked either way with the thread's customer, a
        // staff seat with `leftAt` set, or any seat of a thread whose
        // customer blocked the business, the customer's own seat included.
        // A person block removes only that staff member's own access, and
        // the customer and every other colleague keep theirs. A group
        // leaver's seat never matches, since groups are outside the rule.
        .andWhere(
          `NOT ${seatExcludedFromMailboxPredicate('message.conversation_id', ':userId')}`,
        )
        // Task 13h: a message at or before the history floor of the
        // requester's mailbox staff seat does not exist for them, so neither
        // do its bytes. The refusal is the same 404 a non-participant gets.
        // A co-manager's floor in a moved business thread keeps the owner's
        // and the customer's earlier private photos and documents out of
        // reach. A personal or group seat's "clear chat" keeps its access.
        .andWhere(
          `NOT ${mailboxStaffHistoryFloorCoversPredicate('message.created_at', 'participant')}`,
        )
        // PRD-400: a member who took a seat in an existing group reads it
        // from the moment they joined, so a photo or document posted at or
        // before their join floor is refused with the same 404. The floor is
        // the seat's `history_floor_at`, which a later "clear chat" never
        // moves, so clearing the chat still keeps its access.
        .andWhere(
          `NOT ${groupJoinHistoryFloorCoversPredicate('message.created_at', 'participant')}`,
        )
        // SEC-29: a message a moderator hid or removed grants nothing, the
        // same takedown clause the by-message route and every message listing
        // compose (`notModeratedMessagePredicate`). The thread renders such a
        // message without its attachment, so its bytes stop serving to the
        // participants who still hold the URL. Another live message carrying
        // the same key keeps its own grant.
        .andWhere(notModeratedMessagePredicate('message'), {
          messageSubjectType: MESSAGE_SUBJECT_TYPE,
        })
        .getExists()
    );
  }

  // Verify the object's real bytes match the content type its key declares
  // before it is ever served (security review M2; covers both an image and a
  // `message-document` key — see `magicBytesMatchContentType`), memoising
  // passes. On a definite `mismatch` the object is refused with the same 404 as
  // any other unresolvable key (no existence leak). On `indeterminate` (a
  // transient storage/read error) this FAILS OPEN and serves: the bytes are
  // inert either way (an image is never executed; a document is streamed as a
  // sandboxed attachment download, see `streamMessageDocument`), the served
  // content type is forced from the key's extension, and blanking every object
  // on a blip of the bucket is a worse failure than deferring one validation.
  //
  // SEC-128: the GPS check (SEC-43) is part of the same verdict
  // (`validateImageMagicBytes` answers `mismatch` for a JPEG carrying a GPS
  // block), so it goes through the same memo and the same seal rule.
  private async assertServableBytes(storageKey: string): Promise<void> {
    const nowMs = Date.now();
    const cachedUntilMs = FilesController.validatedKeys.get(storageKey);
    if (cachedUntilMs !== undefined) {
      if (cachedUntilMs > nowMs) {
        return;
      }
      FilesController.validatedKeys.delete(storageKey);
    }
    const { verdict, lastModified } =
      await this.storage.validateImageMagicBytesWithMetadata(storageKey);
    if (verdict === 'mismatch') {
      throw new NotFoundException();
    }
    if (
      verdict === 'valid' &&
      FilesController.isSealedUpload(lastModified, nowMs)
    ) {
      if (
        FilesController.validatedKeys.size >=
        FilesController.VALIDATED_KEY_CACHE_LIMIT
      ) {
        FilesController.validatedKeys.clear();
      }
      FilesController.validatedKeys.set(
        storageKey,
        nowMs + VALIDATED_KEY_CACHE_TTL_MS,
      );
    }
  }

  // SEC-128: true once no presigned PUT that could still overwrite the object
  // can exist (see `UPLOAD_SEAL_MARGIN_SECONDS`). An unknown `LastModified`
  // is never sealed.
  private static isSealedUpload(
    lastModified: Date | null,
    nowMs: number,
  ): boolean {
    return (
      lastModified !== null &&
      nowMs - lastModified.getTime() > UPLOAD_SEALED_AFTER_MS
    );
  }

  // The owner status whose media is withheld from ordinary viewers — the
  // moderation-imposed suspend/ban state (both set `Suspended`). A member the
  // platform has acted against should not keep an avatar/photo serving to
  // everyone. Deactivation (a member's own "pause my account") is deliberately
  // NOT withheld here: it is member-initiated and fully reversible on their own
  // next login, and the profile surfaces that read it already gate on
  // `status = active` elsewhere.
  private static isStaffViewer(user: CurrentUserData | null): boolean {
    return user?.role === UserRole.Admin || user?.role === UserRole.Moderator;
  }

  // Members-only images: whether `user` may read beyond their own uploads, a
  // signed-in member whose account is active or platform staff. A suspended
  // or deactivated account reads only what it uploaded itself.
  private static isActiveMemberOrStaff(user: CurrentUserData): boolean {
    return (
      FilesController.isStaffViewer(user) ||
      (user.status as UserStatus) === UserStatus.Active
    );
  }

  // Members-only images (2026-12-02): the reader rule for a key of a kind
  // that is not `signedOutReadable`. No session is a bare 401, the answer
  // every session-gated kind gives, so a signed-out probe learns nothing
  // about which keys exist. A caller whose account is not active (suspended,
  // banned or deactivated) and who is not platform staff gets the same 404
  // an unknown key gets, unless `ownerUserId` names them: a member keeps
  // seeing their own upload whatever their status. `ownerUserId` is the
  // key's owner segment, or for an owner-free key the owner its registry row
  // records (`member_storage_keys`, `persona_storage_keys`). A kind that is
  // `signedOutReadable` passes for every caller: its own surface check runs
  // in `serve`. The route keeps `@Public()` + `OptionalJwtAuthGuard` and
  // applies this here, because `ActiveMemberGuard` would refuse the
  // signed-out-readable kinds too.
  private static assertMemberReader(
    kindSpec: UploadKindSpec,
    user: CurrentUserData | null,
    ownerUserId: string | null,
  ): void {
    if (kindSpec.signedOutReadable) {
      return;
    }
    if (!user) {
      throw new UnauthorizedException();
    }
    if (
      FilesController.isActiveMemberOrStaff(user) ||
      (ownerUserId !== null && ownerUserId === user.userId)
    ) {
      return;
    }
    throw new NotFoundException();
  }

  private readonly logger = new Logger(FilesController.name);

  // T17: a persona-scoped key (`persona/<uuid>/<uuid><ext>`) is served only
  // while `persona_storage_keys` names it: a copy whose transaction rolled
  // back, or one whose persona was deleted, 404s like an unknown key. The
  // suspension rule every user-scoped key gets from its middle segment is
  // applied to the uploader the row records, with the same exemptions (the
  // uploader and platform staff) and the same 404. Answers the uploader the
  // row records, the owner `assertMemberReader` admits.
  private async assertServablePersonaKey(
    storageKey: string,
    user: CurrentUserData | null,
  ): Promise<string | null> {
    // One read: the registry row joined to its uploader's status.
    const registration =
      await this.personaImageKeys.findServingRegistration(storageKey);
    if (!registration) {
      throw new NotFoundException();
    }
    const uploaderUserId = registration.uploadedById;
    if (
      !uploaderUserId ||
      uploaderUserId === user?.userId ||
      FilesController.isStaffViewer(user)
    ) {
      return uploaderUserId;
    }
    if (registration.uploaderStatus === UserStatus.Suspended) {
      throw new NotFoundException();
    }
    return uploaderUserId;
  }

  // SEC-136: an owner-free member avatar key
  // (`member-avatars/<uuid>/<uuid><ext>`) is served only while
  // `member_storage_keys` names it: an unregistered or deleted key 404s like
  // an unknown key. The suspension rule a legacy avatar gets from its middle
  // segment is applied to the owner the row records, with the same
  // exemptions (the owner and platform staff) and the same 404. A row whose
  // owner was erased keeps serving, as a persona image whose uploader was
  // erased does. Answers the owner the row records, the owner
  // `assertMemberReader` admits.
  private async assertServableMemberAvatarKey(
    storageKey: string,
    user: CurrentUserData | null,
  ): Promise<string | null> {
    // One read: the registry row joined to its owner's status.
    const registration =
      await this.memberStorageKeys.findServingRegistration(storageKey);
    if (!registration) {
      throw new NotFoundException();
    }
    const ownerUserId = registration.userId;
    if (
      !ownerUserId ||
      ownerUserId === user?.userId ||
      FilesController.isStaffViewer(user)
    ) {
      return ownerUserId;
    }
    if (registration.ownerStatus === UserStatus.Suspended) {
      throw new NotFoundException();
    }
    return ownerUserId;
  }

  // Studio discovery: a scene-scoped key (`studio-scene/<uuid>/<uuid><ext>`)
  // is served only while a `studio_scenes` row stores it as its cover, so a
  // copy whose write rolled back, or a replaced cover, 404s like an unknown
  // key. Archived scenes keep theirs: staff still show them. The bytes are
  // platform artwork, so no uploader status applies. Read through the
  // `User` repository's connection, so the route needs no Studio import.
  private async assertServableSceneCoverKey(storageKey: string): Promise<void> {
    const rows: unknown[] = await this.users.query(
      `SELECT 1 AS "found" FROM "studio_scenes" WHERE "cover_key" = $1 LIMIT 1`,
      [storageKey],
    );
    if (!rows.length) {
      throw new NotFoundException();
    }
  }

  // Studio landing: a landing-scoped key (`studio-landing/<uuid>/<uuid><ext>`)
  // is served only while a `studio_landing_photos` row stores it, so a copy
  // whose write rolled back, or a replaced photo, 404s like an unknown key.
  // The bytes are platform artwork, so no uploader status applies. Read
  // through the `User` repository's connection, as the scene check does.
  private async assertServableLandingPhotoKey(
    storageKey: string,
  ): Promise<void> {
    const rows: unknown[] = await this.users.query(
      `SELECT 1 AS "found" FROM "studio_landing_photos" WHERE "image_key" = $1 LIMIT 1`,
      [storageKey],
    );
    if (!rows.length) {
      throw new NotFoundException();
    }
  }

  // Homepage landing: a homepage-landing-scoped key
  // (`homepage-landing/<uuid>/<uuid><ext>`) is signed-out readable, and is
  // served only while a `landing_feature` slot stores it and the slot would
  // show it on the public homepage right now: a member slot's `photoKey`, or
  // a community, gathering or story slot's `imageKey` whose target still
  // stores the cover the copy was made from (`isServableHomepageLandingKey`
  // holds the rules). The rule applies to every viewer, so a member who
  // turns `photoVisible` off stops serving the photo on the next request.
  // A member slot must be active, except for platform staff, who preview a
  // paused slot in the admin editor. A copy whose write rolled back, or a
  // replaced photo, 404s like an unknown key. Read through the `User`
  // repository's connection, so the route needs no landing import.
  private async assertServableHomepageLandingKey(
    storageKey: string,
    user: CurrentUserData | null,
  ): Promise<void> {
    if (
      !(await isServableHomepageLandingKey(
        this.users,
        storageKey,
        FilesController.isStaffViewer(user),
      ))
    ) {
      throw new NotFoundException();
    }
  }

  // Members-only images: a public copy key (`public-copies/<uuid>/<uuid><ext>`)
  // is signed-out readable, and is served only while a `public_copies` row
  // names it and its surface is still public with the same source
  // (`isServablePublicCopyKey`). The rule applies to every viewer, staff
  // included, so a surface that turns private stops serving its copies on
  // the next request. Read through the `User` repository's connection, so
  // the route needs no import of the public copies module.
  private async assertServablePublicCopyKey(storageKey: string): Promise<void> {
    if (!(await isServablePublicCopyKey(this.users, storageKey))) {
      throw new NotFoundException();
    }
  }

  // A missing object surfaces as `NoSuchKey` from GetObject and `NotFound` from
  // HeadObject; the SDK's `$metadata.httpStatusCode` covers both shapes.
  private static isMissingObjectError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
      return false;
    }
    const candidate = error as {
      name?: unknown;
      $metadata?: { httpStatusCode?: unknown };
    };
    return (
      candidate.name === 'NoSuchKey' ||
      candidate.name === 'NotFound' ||
      candidate.$metadata?.httpStatusCode === 404
    );
  }

  // The member-supplied display name of a document (`attachment.fileName`),
  // used only to name the download. Runs after authorization, so the caller is
  // already entitled to the bytes and sees this name in the bubble anyway. The
  // name is cosmetic: any failure falls back to the server-minted `<uuid>.<ext>`
  // rather than failing the download.
  private async documentDisplayFileName(
    storageKey: string,
  ): Promise<string | null> {
    const attachmentForms = [storageKey, `/files/${storageKey}`];
    try {
      const row = await this.messages
        .createQueryBuilder('message')
        .select("message.attachment ->> 'fileName'", 'fileName')
        .where("message.attachment ->> 'url' IN (:...attachmentForms)", {
          attachmentForms,
        })
        .andWhere('message.deletedAt IS NULL')
        // Same partial-index predicate as `isMessageAttachmentParticipant`,
        // for the same reason: see that method's note.
        .andWhere('message.attachment IS NOT NULL')
        .orderBy('message.createdAt', 'ASC')
        .limit(1)
        .getRawOne<{ fileName: string | null }>();
      return row?.fileName ?? null;
    } catch (error) {
      this.logger.warn(
        `Document name lookup failed for ${storageKey}: ${String(error)}`,
      );
      return null;
    }
  }

  // PRD-369 decision record. A document comes from another member, so it is
  // treated as hostile active content and must never render inline in the
  // QueerPulse origin or the bucket origin. It is streamed through the backend
  // (a presigned GET cannot carry CSP or nosniff) with the headers built in
  // `document-download-headers.ts`: attachment disposition, a `sandbox` CSP,
  // nosniff, same-origin CORP, no-store, and text types served as opaque bytes.
  //
  // Deliberately out of scope by product decision: no malware scanner, no PDF
  // content stripping or flattening, and no new infrastructure. A scanner later
  // would need: a quarantine state on the object (for example a `pending-scan`
  // prefix or a tag the upload path sets), an async scan worker (ClamAV or a
  // hosted API) triggered on upload, a verdict persisted next to the message
  // attachment, and this branch refusing to stream anything not marked clean.
  //
  // HEAD is answered from `HeadObject` without opening the body. A missing
  // object is a 404. After headers are committed a stream failure cannot change
  // the status, so `pipeline` destroys both streams and the client sees a broken
  // transfer; a client abort destroys the bucket stream the same way.
  private async streamMessageDocument(
    storageKey: string,
    response: Response,
  ): Promise<void> {
    await this.streamDocument(
      storageKey,
      response,
      await this.documentDisplayFileName(storageKey),
    );
  }

  // Streams one document under the sandboxed download headers
  // (`document-download-headers.ts`), named `originalFileName` when one is
  // known. Shared by a message document and a listing's PDF menu (SEC-04).
  private async streamDocument(
    storageKey: string,
    response: Response,
    originalFileName: string | null,
  ): Promise<void> {
    const headers = buildDocumentDownloadHeaders({
      storageKey,
      originalFileName,
    });

    if (response.req.method === 'HEAD') {
      let contentLength: number | null;
      try {
        ({ contentLength } = await this.storage.headObject(storageKey));
      } catch (error) {
        if (FilesController.isMissingObjectError(error)) {
          throw new NotFoundException();
        }
        throw error;
      }
      for (const [headerName, headerValue] of Object.entries(headers)) {
        response.setHeader(headerName, headerValue);
      }
      if (contentLength !== null) {
        response.setHeader('Content-Length', String(contentLength));
      }
      response.status(200).end();
      return;
    }

    let body: Readable;
    try {
      body = await this.storage.openObjectStream(storageKey);
    } catch (error) {
      if (FilesController.isMissingObjectError(error)) {
        throw new NotFoundException();
      }
      throw error;
    }
    // Set last so these replace the global helmet CSP and CORP for this
    // response only.
    for (const [headerName, headerValue] of Object.entries(headers)) {
      response.setHeader(headerName, headerValue);
    }
    response.status(200);
    try {
      await pipeline(body, response);
    } catch (error) {
      const isClientAbort =
        (error as { code?: unknown } | null)?.code ===
        'ERR_STREAM_PREMATURE_CLOSE';
      if (!isClientAbort) {
        this.logger.warn(
          `Document stream failed for ${storageKey}: ${String(error)}`,
        );
      }
    }
  }

  // Final fix F1 (C1), widened by members-only images (2026-12-02): the
  // bytes of one message's attachment, addressed by the message
  // (`/files/messages/<messageId>/0`, see `message-attachment-reference.ts`).
  // Every read renders this URL for every image and document message, in a
  // personal thread, a group, a matched Go together chat and a business
  // mailbox alike, so no reader receives a storage key, which names the
  // member who uploaded it. The requester must be able to see that message
  // (`viewableMessageAttachmentQuery`: a seat in its conversation, the
  // mailbox seat rules, the staff history floor and the group join floor),
  // and every refusal is the same 404 an unresolvable key gets. No session is
  // a 401, as for every member-only kind, and an account that is not active
  // gets the 404 unless it is platform staff, both before any read.
  //
  // The bytes are streamed through this service for an image as well as a
  // document, an image under the constant name `photo.<ext>`. A 302 to a
  // presigned GET would put the bucket key, owner segment included, in the
  // redirect's `Location`, which the browser exposes to the page and its
  // developer tools. A suspended or banned uploader's own photo or document
  // is withheld from everyone but the uploader and platform staff, as the
  // key route withholds a member's media (`isMessageAttachmentUploaderWithheld`).
  // For a business, persona or company reply outside a matched chat the
  // uploader's account status is not consulted: the business sent the
  // photo, and withholding it for one staff member's suspension would show
  // the customer which of the business's photos came from the same person.
  // A moderator takes a message down through message moderation, which
  // blanks the attachment on every read.
  private async serveMessageAttachment(
    messageId: string,
    user: CurrentUserData | null,
    response: Response,
    download: string | undefined,
  ): Promise<void> {
    if (!user) {
      throw new UnauthorizedException();
    }
    if (!FilesController.isActiveMemberOrStaff(user)) {
      throw new NotFoundException();
    }
    const found = await findViewableMessageAttachment(
      viewableMessageAttachmentQuery(this.messages, messageId, user.userId),
    );
    const storageKey = found
      ? messageAttachmentRouteStorageKey(found.message)
      : null;
    if (!found || !storageKey) {
      throw new NotFoundException();
    }
    if (
      await isMessageAttachmentUploaderWithheld(this.messages.manager, {
        isUploaderSuspensionApplied: found.isUploaderSuspensionApplied,
        storageKey,
        viewerId: user.userId,
        isStaffViewer: FilesController.isStaffViewer(user),
      })
    ) {
      throw new NotFoundException();
    }
    await this.assertServableBytes(storageKey);
    if (parseStorageKey(storageKey) === UPLOAD_KIND_SPECS['message-document']) {
      await this.streamMessageDocument(storageKey, response);
      return;
    }
    await this.streamImage(
      storageKey,
      response,
      download === '1',
      `private, max-age=${MESSAGE_ATTACHMENT_MAX_AGE_SECONDS}`,
      { fileName: FilesController.referenceFileName(storageKey) },
    );
  }

  // Streams one image with the headers a presigned GET would have signed in
  // (`createPresignedDownload`): the content type forced from the key's
  // extension, an inline disposition, or an attachment one for the viewer's
  // Save button, both naming the file `<uuid>.<ext>`, and `nosniff`. The
  // caller picks `Cache-Control`: `private, no-store` for a message image or
  // gathering photo fetched by key, whose answer depends on who asks, and a
  // short `private, max-age` for a message attachment fetched by message id
  // (`serveMessageAttachment`). HEAD is answered from
  // `HeadObject` without opening the body, and a missing object is a 404, as
  // for a document. Used by every route that must keep the key out of a
  // redirect's `Location` (message attachments, gathering photos and public
  // media references).
  //
  // `options.fileName` replaces the `<uuid>.<ext>` filename: every caller
  // names its file `photo.<ext>`, so even the object's own uuid stays on the
  // server. `options.extraHeaders` are set alongside.
  private async streamImage(
    storageKey: string,
    response: Response,
    isDownload: boolean,
    cacheControl: string,
    options: { fileName?: string; extraHeaders?: Record<string, string> } = {},
  ): Promise<void> {
    const headers: Record<string, string> = {
      'Content-Type':
        contentTypeForStorageKey(storageKey) ?? 'application/octet-stream',
      'Content-Disposition': options.fileName
        ? `${isDownload ? 'attachment' : 'inline'}; filename="${options.fileName}"`
        : isDownload
          ? attachmentContentDispositionForStorageKey(storageKey)
          : inlineContentDispositionForStorageKey(storageKey),
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      ...(options.extraHeaders ?? {}),
    };
    if (response.req.method === 'HEAD') {
      let contentLength: number | null;
      try {
        ({ contentLength } = await this.storage.headObject(storageKey));
      } catch (error) {
        if (FilesController.isMissingObjectError(error)) {
          throw new NotFoundException();
        }
        throw error;
      }
      for (const [headerName, headerValue] of Object.entries(headers)) {
        response.setHeader(headerName, headerValue);
      }
      if (contentLength !== null) {
        response.setHeader('Content-Length', String(contentLength));
      }
      response.status(200).end();
      return;
    }
    let body: Readable;
    try {
      body = await this.storage.openObjectStream(storageKey);
    } catch (error) {
      if (FilesController.isMissingObjectError(error)) {
        throw new NotFoundException();
      }
      throw error;
    }
    for (const [headerName, headerValue] of Object.entries(headers)) {
      response.setHeader(headerName, headerValue);
    }
    response.status(200);
    try {
      await pipeline(body, response);
    } catch (error) {
      const isClientAbort =
        (error as { code?: unknown } | null)?.code ===
        'ERR_STREAM_PREMATURE_CLOSE';
      if (!isClientAbort) {
        this.logger.warn(
          `Image stream failed for ${storageKey}: ${String(error)}`,
        );
      }
    }
  }

  // SEC-01 / SEC-04: the bytes of a photo addressed by a public media
  // reference (`public-media-reference.ts`), which every reader surface
  // renders for a forum photo, a listing gallery, cover, shop item or menu
  // file, a listing review photo, and an event or community cover. The key
  // is looked up from the row here and the bytes are streamed, because a 302
  // to a presigned GET would put the key, uploader id included, in the
  // redirect's `Location`. Every refusal is the same 404 an unresolvable key
  // gets.
  //
  // Only the kind a reference expects qualifies (`isExpectedReferenceKey`):
  // a member photo of an image type for a photo slot, and a `listing-menu`
  // PDF or image for the menu. Members-only images (2026-12-02): a row-photo
  // reference (listing, review, event, community) is served to signed-in
  // active members and platform staff, as its key is: no session is a 401
  // and an account that is not active gets the 404, both before any read.
  // It is refused while its surface is withdrawn (a listing out of `live` or
  // under a takedown, a review takedown), unless the viewer is staff. The
  // uploader's account status is not consulted, for the reason the message
  // reference gives: withholding the photos of one suspended uploader would
  // show which photos came from that person.
  private async servePublicMediaReference(
    reference: PublicMediaReference,
    user: CurrentUserData | null,
    response: Response,
    download: string | undefined,
    version: string | undefined,
  ): Promise<void> {
    if (reference.kind === 'forum-post-photo') {
      const storedForumValue = await this.servableForumPhotoKey(
        reference,
        user,
      );
      const storageKey = storedForumValue
        ? FilesController.referenceStorageKey(storedForumValue)
        : null;
      if (
        !storageKey ||
        !FilesController.isExpectedReferenceKey(reference, storageKey)
      ) {
        throw new NotFoundException();
      }
      await this.assertServableBytes(storageKey);
      await this.streamImage(
        storageKey,
        response,
        download === '1',
        `private, max-age=${FORUM_REFERENCE_MAX_AGE_SECONDS}`,
        { fileName: FilesController.referenceFileName(storageKey) },
      );
      return;
    }
    if (!user) {
      throw new UnauthorizedException();
    }
    if (!FilesController.isActiveMemberOrStaff(user)) {
      throw new NotFoundException();
    }
    const state = await findRowPhotoState(this.users, reference);
    const storedValue = state?.value ?? null;
    const storageKey = storedValue
      ? FilesController.referenceStorageKey(storedValue)
      : null;
    if (
      !state ||
      !storedValue ||
      !storageKey ||
      (state.isWithdrawn && !FilesController.isStaffViewer(user)) ||
      !FilesController.isExpectedReferenceKey(reference, storageKey)
    ) {
      throw new NotFoundException();
    }
    await this.assertServableBytes(storageKey);
    if (contentTypeForStorageKey(storageKey) === 'application/pdf') {
      // A constant name: the member's own file name could say who made it.
      await this.streamDocument(storageKey, response, 'menu.pdf');
      return;
    }
    // The token hashes the value as stored, the input
    // `toImageUrlByReference` hashed when it wrote the URL (SEC-173).
    const isCurrentVersion =
      version !== undefined &&
      version ===
        mediaReferenceVersion(
          storedValue,
          formatPublicMediaReference(reference),
        );
    // Members-only: the browser alone may keep the answer, and a withdrawn
    // surface served to staff is kept out of the browser cache as well.
    const cacheControl = state.isWithdrawn
      ? 'private, no-store'
      : `private, max-age=${
          isCurrentVersion
            ? VERSIONED_REFERENCE_MAX_AGE_SECONDS
            : PUBLIC_IMAGE_MAX_AGE_SECONDS
        }`;
    await this.streamImage(
      storageKey,
      response,
      download === '1',
      cacheControl,
      { fileName: FilesController.referenceFileName(storageKey) },
    );
  }

  // SEC-173: the storage key a row value names, as this route checks and
  // streams it. A legacy row can hold the key as `/files/<key>`, or as an
  // absolute `<origin>/files/<key>` URL written before writes were
  // normalized or under an earlier `API_URL`. `toImageUrlByReference`
  // renders such a row by reference, so the value collapses to its key here
  // and then meets `isExpectedReferenceKey` and every other check exactly as
  // a bare key does. An `https://` URL on a trusted external image host
  // stays as stored: a write accepts that form with no ownership check, so a
  // key its path happens to end in was never proven to be the writer's, and
  // the slot keeps refusing it.
  private static referenceStorageKey(storedValue: string): string {
    if (isAllowedExternalImage(storedValue)) {
      return storedValue;
    }
    return (
      storageKeyFromAbsoluteFilesUrl(storedValue) ?? toBareKey(storedValue)
    );
  }

  // `photo.<ext>`, the constant filename a reference response carries.
  private static referenceFileName(storageKey: string): string {
    const lastDot = storageKey.lastIndexOf('.');
    return `photo${lastDot === -1 ? '' : storageKey.slice(lastDot)}`;
  }

  // Whether `storageKey` is a key the slot `reference` names may serve: a
  // member key (it names an uploader, the case references exist for) of a
  // kind every active member may read on the key route (not
  // `requiresSession`), of a type the slot renders. A photo slot
  // follows `isPublicPhotoKey` (`public-photo-key.ts`), the rule the write
  // paths that fill such a slot share; the menu slot keeps its own below.
  private static isExpectedReferenceKey(
    reference: PublicMediaReference,
    storageKey: string,
  ): boolean {
    if (reference.kind !== 'listing-menu-file') {
      return isPublicPhotoKey(storageKey);
    }
    const kindSpec = parseStorageKey(storageKey);
    if (
      !kindSpec ||
      kindSpec.requiresSession ||
      storageKeyOwnerId(storageKey) === null
    ) {
      return false;
    }
    const contentType = contentTypeForStorageKey(storageKey);
    return (
      kindSpec === UPLOAD_KIND_SPECS['listing-menu'] &&
      (contentType === 'application/pdf' ||
        (contentType?.startsWith('image/') ?? false))
    );
  }

  // The key behind a forum photo reference, when `user` may see it. The forum
  // is for signed-in active members, so no session is a 401 and an account
  // that is not active gets the 404. The post's author and platform staff
  // always may (a moderator reviews a taken-down post). Everyone else is
  // refused when the post is withdrawn (SEC-42: an author or moderator
  // tombstone, a hide or remove takedown, or a withdrawn thread). A
  // suspended author's photo is withheld, as the key route withholds it,
  // except for the masked author of an anonymous thread (a post whose author
  // is the thread's author), whose photos disappearing together with their
  // avatar would link the two.
  //
  // SEC-158: a thread posted in a gated community shows its photos only to
  // the readers the thread page admits (`isForumThreadCommunityReadable`),
  // so a member who left or was removed gets the same 404. The author and
  // staff keep their access, as above.
  private async servableForumPhotoKey(
    reference: Extract<PublicMediaReference, { kind: 'forum-post-photo' }>,
    user: CurrentUserData | null,
  ): Promise<string | null> {
    if (!user) {
      throw new UnauthorizedException();
    }
    const isStaffViewer = FilesController.isStaffViewer(user);
    if (!isStaffViewer && (user.status as UserStatus) !== UserStatus.Active) {
      return null;
    }
    const state = await findForumPhotoByReference(
      this.users,
      reference.postId,
      reference.photoIndex,
      user.userId,
    );
    if (!state) {
      return null;
    }
    if (isStaffViewer || state.postAuthorId === user.userId) {
      return state.storageKey;
    }
    if (state.isWithdrawn || !state.isCommunityReadableByViewer) {
      return null;
    }
    const isMaskedAuthor =
      state.isThreadAnonymous && state.postAuthorId === state.threadAuthorId;
    if (!isMaskedAuthor && state.postAuthorStatus === UserStatus.Suspended) {
      return null;
    }
    return state.storageKey;
  }

  // SEC-01 / SEC-42 on the key route: a raw key a forum post may hold,
  // requested by someone who is neither its uploader nor staff. Every reader
  // now gets the reference, so this is an old copied URL. It is refused when
  // the post holding it is withdrawn, and always on an anonymous thread,
  // whose raw URL names the author.
  //
  // A `forum-photos/...` key exists for the forum alone, so one no post holds
  // (an orphan) is refused too, and the legacy `forum_post.image` column is
  // read for it. A `work/...` key (the composer's upload kind, also a
  // portfolio image) is checked against the indexed photo rows alone, and
  // one no post holds keeps serving as before.
  //
  // SEC-158: a key a post holds in a thread posted in a gated community is
  // refused to a signed-out caller and to a viewer the thread page refuses
  // (`isForumThreadCommunityReadable`), with the same 404.
  private async assertServableForumPhotoKey(
    storageKey: string,
    isForumPhotoKind: boolean,
    user: CurrentUserData | null,
  ): Promise<void> {
    const state = await findForumPhotoKeyState(
      this.users,
      storageKey,
      isForumPhotoKind,
      user?.userId ?? null,
    );
    if (!state) {
      if (isForumPhotoKind) {
        throw new NotFoundException();
      }
      return;
    }
    if (
      state.isWithdrawn ||
      state.isThreadAnonymous ||
      !state.isCommunityReadableByViewer
    ) {
      throw new NotFoundException();
    }
  }

  // SEC-124 on the key route: a raw key a community post may hold, requested
  // by someone who is not its uploader. Community posts render their photo
  // as this raw URL, so the check applies the community board's own read
  // rules (`isCommunityPostPhotoReadable`): a tombstoned, hidden or removed
  // post shows its photo to nobody, and a post in a taken-down, archived or
  // gated community, or a space whose parent is closed, only to the members
  // the board admits. The board is a signed-in surface, so a signed-out
  // caller or an account that is not active is refused too. A key no
  // community post holds keeps serving as before. Every refusal is the same
  // 404 an unresolvable key gets.
  //
  // Platform staff are always served (a moderator reviews a taken-down
  // post), and the answer is `true` when the holding surface is withdrawn,
  // so the caller keeps that response out of every cache.
  private async assertServableCommunityPostPhotoKey(
    storageKey: string,
    user: CurrentUserData | null,
  ): Promise<boolean> {
    const state = await findCommunityPostPhotoKeyState(
      this.users,
      storageKey,
      user
        ? {
            userId: user.userId,
            isActiveMember: (user.status as UserStatus) === UserStatus.Active,
          }
        : null,
    );
    if (!state) {
      return false;
    }
    if (FilesController.isStaffViewer(user)) {
      return state.isWithdrawn;
    }
    if (!state.isReadableByViewer) {
      throw new NotFoundException();
    }
    return false;
  }

  // SEC-125 on the key route: a raw key of a listing, review, event cover or
  // community cover or avatar kind, requested by someone who is not its
  // uploader. It gets the verdict the opaque reference route gives the same
  // slot (`findRowPhotoState`): refused while a holding surface is withdrawn
  // (a listing out of `live` or under a takedown, a review takedown, an
  // event or community takedown). When several rows hold the key, one
  // withdrawn holder refuses it. A listing's owner and active co-managers
  // keep their own listing's photos, since their editor renders the raw
  // keys (`findRowPhotoKeyState`). A key no row holds keeps serving.
  //
  // Platform staff are always served, and the answer is `true` when the
  // holding surface is withdrawn, so the caller keeps that response out of
  // every cache, as the reference route does.
  private async assertServableRowPhotoKey(
    storageKey: string,
    kindSpec: UploadKindSpec,
    user: CurrentUserData | null,
  ): Promise<boolean> {
    const state = await findRowPhotoKeyState(
      this.users,
      storageKey,
      user?.userId ?? null,
      { includesListings: LISTING_PHOTO_KEY_KIND_SPECS.has(kindSpec) },
    );
    if (!state?.isWithdrawn) {
      return false;
    }
    if (FilesController.isStaffViewer(user)) {
      return true;
    }
    throw new NotFoundException();
  }

  // `@Public()` bypasses the global JwtAuthGuard; OptionalJwtAuthGuard then
  // populates the user when a valid cookie is present without rejecting when it
  // is not, so the signed-out-readable kinds stay reachable signed out. Every
  // other kind is gated inside the route (`assertMemberReader`). CsrfGuard
  // exempts GET, so no token is needed.
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get('*key')
  @ApiOperation({
    summary:
      'Serve a stored object to a signed-in active member (signed-out visitors: public scoped copies only)',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirect to a short-lived presigned GET URL for the object.',
  })
  @ApiResponse({
    status: 200,
    description:
      'Streamed through this service with no redirect: a message document (sandboxed attachment download), a message image, a gathering photo, or an object addressed by an opaque reference.',
  })
  @ApiUnauthorizedResponse({
    description:
      'No valid session, for every kind except the signed-out-readable scoped copies (homepage-landing, studio-landing, public-copies).',
  })
  @ApiNotFoundResponse({
    description:
      'Malformed key, unknown prefix, an object the caller may not read, or a caller whose account is not active reading an object they do not own (never discloses which keys exist).',
  })
  async serve(
    // Under Express 5 / path-to-regexp 8, a named wildcard (`*key`) makes Nest
    // hand back an ARRAY of decoded path segments, not a joined string — for
    // `/files/avatars/<uuid>/<uuid>.jpg` this is
    // `["avatars", "<uuid>", "<uuid>.jpg"]`. Do not annotate this as `string`;
    // that lie is exactly what let this route 404 on every real request.
    @Param('key') rawKey: string | string[],
    @CurrentUser() user: CurrentUserData | null,
    @Res() response: Response,
    // `?download=1` signs an `attachment` disposition so a top-level navigation
    // saves the image instead of rendering it (the chat viewer's Save button).
    // It changes nothing about who may read the object.
    @Query('download') download?: string,
    // The `?v=` version token a public media reference URL carries
    // (`media-reference-version.ts`). It changes nothing about who may read
    // the object; a token matching the stored photo lets the answer be cached
    // longer.
    @Query('v') version?: string,
  ): Promise<void> {
    // Re-join the segments path-to-regexp split apart. This is safe: the
    // anchored UUID regex in `parseStorageKey` still rejects a `%2F`-smuggled
    // segment, so no extra sanitising or re-decoding belongs here.
    const storageKey = Array.isArray(rawKey) ? rawKey.join('/') : rawKey;
    // Final fix F1 (C1): an opaque message attachment reference is served by
    // message, see `serveMessageAttachment`.
    const attachmentReference = parseMessageAttachmentReference(storageKey);
    if (attachmentReference) {
      await this.serveMessageAttachment(
        attachmentReference.messageId,
        user,
        response,
        download,
      );
      return;
    }
    // SEC-01 / SEC-04: a forum or listing photo addressed by its row, see
    // `servePublicMediaReference`.
    const publicMediaReference = parsePublicMediaReference(storageKey);
    if (publicMediaReference) {
      await this.servePublicMediaReference(
        publicMediaReference,
        user,
        response,
        download,
        version,
      );
      return;
    }
    const kindSpec = parseStorageKey(storageKey);
    // A malformed key, an unknown prefix, and a probe all 404 identically —
    // never 401 — so the route never discloses which keys exist.
    if (!kindSpec) {
      throw new NotFoundException();
    }
    // Members-only images: a signed-out caller is refused before any read,
    // so the 401 is the same for a registered key and an unknown one.
    if (!kindSpec.signedOutReadable && !user) {
      throw new UnauthorizedException();
    }
    // T17 / SEC-136: a persona-scoped key and an owner-free member avatar
    // key carry no owner segment, so the checks the segment drives below are
    // made from their registry rows, which also name the owner the reader
    // rule admits.
    let registeredOwnerUserId: string | null = null;
    if (kindSpec === PERSONA_SCOPED_KIND_SPEC) {
      registeredOwnerUserId = await this.assertServablePersonaKey(
        storageKey,
        user,
      );
    }
    if (kindSpec === MEMBER_AVATAR_SCOPED_KIND_SPEC) {
      registeredOwnerUserId = await this.assertServableMemberAvatarKey(
        storageKey,
        user,
      );
    }
    FilesController.assertMemberReader(
      kindSpec,
      user,
      registeredOwnerUserId ?? storageKeyOwnerId(storageKey),
    );
    if (kindSpec.requiresSession) {
      // `assertMemberReader` has refused a signed-out caller already.
      if (!user) {
        throw new UnauthorizedException();
      }
      if (
        kindSpec === UPLOAD_KIND_SPECS['message-image'] ||
        kindSpec === UPLOAD_KIND_SPECS['message-document']
      ) {
        // A DM image OR document attachment (security review M7; documents
        // get the IDENTICAL treatment — see `isMessageAttachmentParticipant`'s
        // own doc for why a document is never treated as less sensitive).
        // Unlike the uploader-only kinds below, the whole point is that the
        // RECIPIENT must load it too, so it is scoped to conversation
        // PARTICIPANTS: serve only when the requester participates in a
        // conversation holding a (non-deleted) message that references this
        // key. A caller who merely holds the URL (leaked via referrer, proxy
        // log, forwarded link) is not a participant and gets the same 404 as
        // any unresolvable key.
        //
        // The UPLOADER is admitted first, and separately. Every other kind
        // reaches the `storageKeyOwnerId(...) === user.userId` fallback below,
        // but this branch `return`s before it, so a member could not load their
        // OWN upload here — and the participant query requires a NON-deleted
        // message, so the moment the message was deleted for everyone the
        // object 404'd for its own uploader. It still appeared in Settings →
        // My uploads (which lists bucket objects, not messages), rendering as a
        // blank tile they could not identify. `MessagesService.deleteMessage`
        // now purges the object on that delete so the tile normally goes away
        // entirely; this keeps any object that outlives its message (a purge
        // that failed, or one orphaned before that fix shipped) visible and
        // therefore deletable by the one person entitled to it. It widens
        // nothing: the key embeds the uploader's own id, so this grants a
        // member access only to bytes they themselves uploaded.
        if (
          storageKeyOwnerId(storageKey) !== user.userId &&
          !(await this.isMessageAttachmentParticipant(storageKey, user.userId))
        ) {
          throw new NotFoundException();
        }
      } else if (
        kindSpec === UPLOAD_KIND_SPECS.vj_clip ||
        kindSpec === UPLOAD_KIND_SPECS.vj_thumbnail ||
        kindSpec === UPLOAD_KIND_SPECS.vj_preview
      ) {
        // VJ keys (clips, thumbnails and animated previews) name nobody and
        // are served to an Admin and to a holder of the `vj_operator` grant,
        // the callers `admin/vj` admits. This branch sits inside the chain so
        // a VJ key never reaches the uploader-only fallback below, which
        // would 404 every one of them. A 404 keeps the route from revealing
        // which keys exist.
        const hasVjAccess = await isAdminOrHoldsStaffRole(
          this.staffRoles,
          user,
          ['vj_operator'],
        );
        if (!hasVjAccess) {
          throw new NotFoundException();
        }
      } else if (kindSpec === UPLOAD_KIND_SPECS['gathering-photo']) {
        // Members-only images: a gathering photo is served to its uploader
        // (the key embeds their id, `storageKeyOwnerId`) and to the members
        // who take part in the event whose album holds it: the host, a
        // co-host, or a member whose RSVP is Going
        // (`isGatheringPhotoParticipant`). The event album emits these keys
        // as `/files/<key>` URLs, so every participant loads them here. Any
        // other member who walks `gathering-photos/<anyUserId>/<uuid>.<ext>`
        // gets the same 404 as an unknown key, which keeps identifiable
        // photos of people at an event with the people who attended it and
        // keeps the route from revealing which keys exist.
        if (
          storageKeyOwnerId(storageKey) !== user.userId &&
          !(await this.isGatheringPhotoParticipant(storageKey, user.userId))
        ) {
          throw new NotFoundException();
        }
      } else if (storageKeyOwnerId(storageKey) !== user.userId) {
        // A session alone is NOT enough for the remaining session-gated
        // kinds. The key embeds the id of the member who uploaded it
        // (`storageKeyOwnerId`), and only that member may load it, so a
        // logged-in member who walks another member's keys gets the same 404
        // as an unknown key and the route never reveals which keys exist.
        throw new NotFoundException();
      }
    }
    // Studio discovery: a scene-scoped key names nobody, and is served only
    // while a scene stores it as its cover.
    if (kindSpec === STUDIO_SCENE_SCOPED_KIND_SPEC) {
      await this.assertServableSceneCoverKey(storageKey);
    }
    // Studio landing: a landing-scoped key names nobody, and is served only
    // while a landing photo row stores it.
    if (kindSpec === STUDIO_LANDING_SCOPED_KIND_SPEC) {
      await this.assertServableLandingPhotoKey(storageKey);
    }
    // Homepage landing: a homepage-landing-scoped key names nobody, and is
    // served only while a homepage slot stores it and would show it now.
    if (kindSpec === HOMEPAGE_LANDING_SCOPED_KIND_SPEC) {
      await this.assertServableHomepageLandingKey(storageKey, user);
    }
    // Members-only images: a public copy key names nobody, and is served
    // only while its surface is still public with the same source.
    if (kindSpec === PUBLIC_COPY_SCOPED_KIND_SPEC) {
      await this.assertServablePublicCopyKey(storageKey);
    }
    // Suspension media safety: a suspended/banned member's media must not keep
    // serving to ordinary viewers. Every key embeds its owner's userId
    // (`<prefix>/<ownerId>/<uuid>.<ext>`), so we resolve that owner's status and
    // 404 (never a distinct code — same don't-leak posture as the checks above)
    // when they are withheld. Skipped — no lookup at all — when the viewer is
    // the owner (they may always see their own media) or platform staff
    // (admins/mods must still review it), so this only costs a single indexed
    // status read on the cross-member view of a possibly-actioned member.
    const ownerUserId = storageKeyOwnerId(storageKey);
    if (
      ownerUserId &&
      ownerUserId !== user?.userId &&
      // A sticker is platform artwork. Its key embeds the admin who published
      // it purely because every key does, and the bytes depict a pride flag
      // while saying nothing about who published it. Withholding it because
      // the publisher was later suspended would blank the sticker in every
      // conversation that ever used it.
      kindSpec !== UPLOAD_KIND_SPECS.sticker &&
      !FilesController.isStaffViewer(user)
    ) {
      const owner = await this.users.findOne({
        where: { id: ownerUserId },
        select: ['id', 'status'],
      });
      if (owner && owner.status === UserStatus.Suspended) {
        throw new NotFoundException();
      }
    }
    if (
      (kindSpec === UPLOAD_KIND_SPECS['forum-photo'] ||
        kindSpec === UPLOAD_KIND_SPECS['work-image']) &&
      ownerUserId !== user?.userId &&
      !FilesController.isStaffViewer(user)
    ) {
      await this.assertServableForumPhotoKey(
        storageKey,
        kindSpec === UPLOAD_KIND_SPECS['forum-photo'],
        user,
      );
    }
    // SEC-124 / SEC-125: the surface holding a community post photo, a
    // listing, review, event or community photo. The uploader is never
    // checked. `isWithdrawnSurface` is set when staff are served a withdrawn
    // surface, whose answer must stay out of every cache.
    let isWithdrawnSurface = false;
    if (ownerUserId !== null && ownerUserId !== user?.userId) {
      if (COMMUNITY_POST_PHOTO_KIND_SPECS.has(kindSpec)) {
        isWithdrawnSurface = await this.assertServableCommunityPostPhotoKey(
          storageKey,
          user,
        );
      }
      if (ROW_PHOTO_KEY_KIND_SPECS.has(kindSpec)) {
        isWithdrawnSurface =
          (await this.assertServableRowPhotoKey(storageKey, kindSpec, user)) ||
          isWithdrawnSurface;
      }
    }
    // Content-type backstop (M2): verify the object's real bytes match the
    // image type its key declares before handing back a download URL. Runs after
    // authorization so an unauthorized caller never triggers a bucket read, and
    // memoises passes so a hot avatar is validated once per process.
    await this.assertServableBytes(storageKey);
    // PRD-369: a document is streamed with download-only headers instead of
    // redirected. Every authorization check above has already run unchanged.
    if (kindSpec === UPLOAD_KIND_SPECS['message-document']) {
      await this.streamMessageDocument(storageKey, response);
      return;
    }
    // Members-only images: a message image and a gathering photo are
    // streamed too, named `photo.<ext>`, so neither the bucket key (its
    // uploader segment included) nor a bucket URL anyone could open reaches
    // the browser. The answer depends on who asks, so nothing may keep it.
    if (
      kindSpec === UPLOAD_KIND_SPECS['message-image'] ||
      kindSpec === UPLOAD_KIND_SPECS['gathering-photo']
    ) {
      await this.streamImage(
        storageKey,
        response,
        download === '1',
        'private, no-store',
        { fileName: FilesController.referenceFileName(storageKey) },
      );
      return;
    }
    const downloadUrl = await this.storage.createPresignedDownload(storageKey, {
      asAttachment: download === '1',
    });
    // Railway's edge cache once served authenticated responses to the wrong
    // users (incident 2026-03-30), so shared/CDN caches are refused on every
    // kind via `private` — that half is non-negotiable. Browser-local caching
    // is allowed for the kinds every active member may read, and for the
    // signed-out-readable scoped copies: the answer is the same for every
    // reader who passes the gate above, and caching stops a page of avatars
    // from burning a quarter of the per-IP rate-limit budget on every view.
    // The remaining session-gated kinds redirected here (VJ media, whose
    // clips need the bucket's Range support, and an uploader's own caption
    // file) keep `no-store`, since the response is specific to who is
    // asking. A withdrawn surface served to staff
    // (SEC-124 / SEC-125) is kept out of the browser cache as well, as the
    // reference route keeps it.
    response.setHeader(
      'Cache-Control',
      kindSpec.requiresSession || isWithdrawnSurface
        ? 'private, no-store'
        : `private, max-age=${PUBLIC_IMAGE_MAX_AGE_SECONDS}`,
    );
    // Best-effort `nosniff` on the 302 (security review L12). The bytes are
    // fetched from the bucket by the browser following this redirect, so the
    // bucket's own response headers are what ultimately govern sniffing; S3
    // exposes no way to sign `X-Content-Type-Options` into a presigned GET. The
    // authoritative defense is therefore the forced `ResponseContentType` on the
    // presigned URL (see `createPresignedDownload`) plus the magic-byte check
    // above; this header hardens the redirect response itself as defense in
    // depth for any client that honours it on the 302.
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.redirect(302, downloadUrl);
  }
}
