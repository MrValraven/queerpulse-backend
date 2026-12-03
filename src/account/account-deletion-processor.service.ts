import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  LessThanOrEqual,
  Repository,
} from 'typeorm';
import {
  ERASED_SENDER_MESSAGE_BATCH_SIZE,
  MARK_HELD_MESSAGES_SQL,
  NIL_UUID,
  REKEY_SLUG_MEMBER_REPORTS_SQL,
  TIED_CONVERSATION_IDS_SQL,
  TOMBSTONE_SENDER_MESSAGE_PAGE_SQL,
} from './erased-sender-messages';
import { CommunityOwnerOrphanService } from '../communities/community-owner-orphan.service';
import { DAY_MS, DELETION_FINAL_WARNING_LEAD_DAYS } from './account.constants';
import { MediaReferenceResolver } from '../media-references/media-reference.resolver';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { toBareKey } from '../storage/bare-key';
import { StorageService } from '../storage/storage.service';
import { StudioAudioUploadsService } from '../storage/studio-audio-uploads.service';
import { MemberStorageKeysService } from '../storage/member-storage-keys.service';
import { PublicCopiesService } from '../public-copies/public-copies.service';
import { describeMuxFailure } from '../cinema/cinema-submission-video.service';
import { MuxService } from '../cinema/mux.service';
import { restoreTracksHeldByClaimantWithin } from '../studio/studio-claim-store';
import { forgetBuyerPurchaseDetails } from '../studio/studio-purchases-erasure';
import { withoutKeysHeldByKeptCopies } from '../studio/studio-kept-tracks';
import { SubprofileMembershipService } from '../subprofiles/subprofile-membership.service';
import { Handle, HandleOwnerKind } from '../handles/entities/handle.entity';
import { releaseHandleWithin } from '../handles/handles.service';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import { ContentOwnerErasureService } from './content-owner-erasure.service';
import { reportBackgroundError } from '../common/report-background-error';
import { forumThreadLiveSql } from '../forum/forum-threads.service';
import { User } from '../users/entities/user.entity';
import { PersonaStorageKey } from '../storage/entities/persona-storage-key.entity';
import {
  isHomepageLandingScopedKey,
  isMemberAvatarKey,
  isPersonaScopedKey,
} from '../storage/storage-key';
import {
  EmailSuppression,
  suppressionKeyForNewRow,
  suppressionPepper,
} from './entities/email-suppression.entity';
import {
  DeletionRequest,
  DeletionRequestStatus,
} from './entities/deletion-request.entity';

// How many storage keys are reference-checked per `MediaReferenceResolver`
// call in step 4. Mirrors `StorageMaintenanceService`'s own batch size, for the
// same reason: the resolver's array sources run a `LIKE ANY` per candidate key,
// so an unbounded batch would build a pathological query.
const REFERENCE_CHECK_BATCH_SIZE = 200;

/**
 * Step 2j: deletes the erased member's homepage member slots (`$1` is the
 * member) and returns the homepage photo key each one stored. `landing_feature`
 * has no FK to `users` (its `target_id` names a different table per section),
 * so nothing cascades it; without this the slot and its staff-uploaded
 * homepage photo of the member would outlive the account.
 */
export const DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL = `DELETE FROM "landing_feature"
  WHERE "section" = 'member' AND "target_id" = $1
  RETURNING "copy"->>'photoKey' AS "photo_key"`;

/**
 * Step 2k: removes the erased member's id from every homepage slot where they
 * ticked the photo consent as staff (`$1` is the member). The slot and its
 * photo stay, since they belong to the member pictured; only the staff id
 * that names the erased member goes.
 */
export const CLEAR_ERASED_STAFF_LANDING_CONSENT_SQL = `UPDATE "landing_feature"
  SET "copy" = "copy" - 'photoConsentedBy'
  WHERE "copy"->>'photoConsentedBy' = $1`;

/**
 * Step 2k, second half (ENG-716): removes the erased member's id from every
 * homepage slot they created as staff (`$1` is the member). `created_by` has
 * no FK to `users`, so nothing clears it on the user delete; the slot stays
 * (it features somebody else) and the creator becomes unknown. Needs
 * `NullableLandingFeatureCreatedBy1841540000000`, which drops the column's
 * NOT NULL.
 */
export const CLEAR_ERASED_STAFF_LANDING_CREATOR_SQL = `UPDATE "landing_feature"
  SET "created_by" = NULL
  WHERE "created_by" = $1`;

/**
 * Step 2m (SEC-136): clears the legacy `avatars/<userId>/...` key the re-key
 * CLI recorded on each of the erased member's owner-free avatar rows
 * (`$1` is the member). A row step 4 keeps, because a surviving row still
 * shows its avatar, then carries no string naming the member once step 3
 * sets its `user_id` null.
 */
export const CLEAR_ERASED_MEMBER_AVATAR_LEGACY_KEYS_SQL = `UPDATE "member_storage_keys"
  SET "legacy_key" = NULL
  WHERE "user_id" = $1`;

/**
 * Step 2i: empties the identity tags on every Cinema credit of a persona the
 * erased member still creates (`$1` is the member). Run after step 0c, so
 * `subprofiles.user_id = $1` names exactly the personas step 3 cascades away.
 * Those cascades set `cinema_title_credits.persona_id` to null and leave the
 * credit as a plain name, and a self-declared identity must not outlive its
 * persona on that plain-name credit. Personas handed to a co-owner earlier in
 * the erasure keep their tags.
 */
export const CLEAR_ERASED_PERSONA_IDENTITY_TAGS_SQL = `UPDATE "cinema_title_credits" SET "identity_tags" = '{}'
 WHERE "persona_id" IN (SELECT "id" FROM "subprofiles" WHERE "user_id" = $1)
   AND "identity_tags" <> '{}'`;

/**
 * Step 2l: the Mux ids of the erased member's Cinema submission film files,
 * read inside the erasure transaction before step 3 cascades the rows away
 * (`submitter_user_id` is `ON DELETE CASCADE`). Each row can hold the live
 * asset (`mux_asset_id`), an asset a replacement upload is about to retire
 * (`replaced_mux_asset_id`) and a direct upload still waiting for its file
 * (`mux_upload_id`). Null columns are skipped. Mux ids are never logged.
 */
export const CINEMA_SUBMISSION_ASSETS_OF_USER_SQL = `SELECT "mux_asset_id", "replaced_mux_asset_id", "mux_upload_id"
  FROM "cinema_submissions"
 WHERE "submitter_user_id" = $1
   AND ("mux_asset_id" IS NOT NULL
     OR "replaced_mux_asset_id" IS NOT NULL
     OR "mux_upload_id" IS NOT NULL)`;

/**
 * Executes the right to erasure. `POST /account/deletion-request` only *writes*
 * a `grace` row scheduled 30 days out; this is the thing that eventually makes
 * the erasure real.
 *
 * Single-instance job — safe here because the app runs one scheduler; if we
 * scale out, move this behind a distributed lock or a dedicated worker. (The
 * per-row claim below already makes a double tick harmless, but every replica
 * doing the same scan is still wasted work.)
 */
@Injectable()
export class AccountDeletionProcessorService {
  private readonly logger = new Logger(AccountDeletionProcessorService.name);

  /** Step 4d: milliseconds to wait before each retry of a Mux release call,
   *  so the call runs `length + 1` times at most. Specs set it to zeros. */
  muxReleaseBackoffMs: readonly number[] = [250, 1000];

  /** Answers "is this storage key still referenced by any DB row?" for step 4.
   *  Assigned in the constructor. See the note there for why it is built
   *  rather than injected. */

  constructor(
    @InjectRepository(DeletionRequest)
    private readonly deletionRequests: Repository<DeletionRequest>,
    private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    // Resolves an erased owner's communities to a new owner (or flags them
    // for admin review) — see the call site in `eraseAccount` for why this
    // has to run before the `User` row is deleted.
    private readonly communityOwnerOrphan: CommunityOwnerOrphanService,
    // Resolves the gatherings, jobs, volunteering and housing listings the
    // erased member left other people depending on, under the same ordering
    // requirement as `communityOwnerOrphan` above, for the same reason.
    private readonly contentOwnerErasure: ContentOwnerErasureService,
    // Sends the final warning below. `NotificationsModule` is already imported
    // by `AccountModule` (for `ContentOwnerErasureService`'s cancellation
    // fan-out), so this needs no new module wiring.
    private readonly notifications: NotificationsService,
    // Step 4 needs this to tell "nothing points at this object any more"
    // (delete it) from "a row that outlived the erasure still does" (keep it),
    // which is the distinction that stops the sweep destroying a gathering
    // photo whose row survives on `ON DELETE SET NULL`. Injected rather than
    // built by hand: constructing it directly worked only while the resolver's
    // sole dependency was the `DataSource` this service already holds, and
    // would break silently the day it gains another. `MediaReferencesModule`
    // does not import `AccountModule`, so this needs no `forwardRef`.
    private readonly mediaReferences: MediaReferenceResolver,
    // Hands every shared persona the erased member created to its
    // longest-standing remaining co-owner (step 0c), under the same ordering
    // requirement as `communityOwnerOrphan` above. `SubprofilesModule` does
    // not import `AccountModule`, directly or transitively, so this needs no
    // `forwardRef`.
    private readonly subprofileMembership: SubprofileMembershipService,
    // Deletes the member's Studio audio objects after commit (step 4b). Their
    // keys (`studio-audio/<uuid>/<uuid>.<ext>`) name nobody, so step 4's
    // per-prefix listing cannot find them. `StorageModule` exports it and
    // `AccountModule` already imports `StorageModule`.
    private readonly studioAudioUploads: StudioAudioUploadsService,
    // SEC-14: holds the pepper the suppression row's HMAC key is derived from
    // (`suppressionKeyForNewRow`). Global, so no module wiring.
    private readonly config: ConfigService,
    // Releases the member's Cinema submission film files on Mux after commit
    // (step 4d). It depends only on `ConfigService`, so `AccountModule`
    // provides it directly and does not import `CinemaModule`.
    private readonly mux: MuxService,
    // SEC-136: the registry of owner-free member avatar keys
    // (`member-avatars/<uuid>/<uuid><ext>`). Step 0d reads the member's keys
    // from it and step 4 forgets the ones it deletes. `StorageModule` exports
    // it and `AccountModule` already imports `StorageModule`.
    private readonly memberStorageKeys: MemberStorageKeysService,
    // Members-only images: the public copies made of this member's own images
    // (`public-copies/<uuid>/<uuid><ext>`, recorded in `public_copies`). Step
    // 0e reads their keys and step 4e deletes the objects after commit.
    // `PublicCopiesModule` imports only `StorageModule`, so no cycle.
    private readonly publicCopies: PublicCopiesService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async processDueDeletions(): Promise<void> {
    // @nestjs/schedule does not wrap handlers, so an escaping rejection becomes
    // an unhandledRejection — which, absent a Sentry listener, takes the process
    // down. A DB blip must not restart the server; the next tick retries.
    // ENG-729: a failure is logged AND sent to Sentry, tagged with the job, so
    // a statutory erasure sweep cannot fail night after night in silence.
    try {
      await this.eraseDueAccounts();
    } catch (err) {
      reportBackgroundError(this.logger, 'account-erasure-sweep', err);
    }
    // Warn AFTER erasing, in its own try: the two sweeps are independent, and a
    // failure to warn must never stop an erasure the member has a statutory
    // right to, nor the reverse. Running second also means a row that came due
    // on this very tick has already left `grace`, so nobody is warned about a
    // deletion that just happened.
    try {
      await this.warnUpcomingDeletions();
    } catch (err) {
      reportBackgroundError(this.logger, 'account-deletion-warning-sweep', err);
    }
  }

  /**
   * Tell a member their account is about to be deleted, while cancelling is
   * still possible. This is the emit site `NotificationType
   * .AccountDeletionFinalWarning` was defined for and never had: the grace
   * period ran silently for thirty days and the account simply vanished.
   *
   * Fires ONCE per member. The daily tick is what makes that the hard part, so
   * the row is CLAIMED first with a conditional UPDATE — `finalWarningSentAt IS
   * NULL` in the WHERE, exactly the shape `eraseDueAccounts` uses to claim a
   * `grace` row — and a run that loses the race sees `affected === 0` and skips.
   *
   * `daysRemaining` is a NUMBER, never a composed sentence: the frontend
   * mirrors it onto `count` and lets CLDR pick the plural in the member's own
   * language. It is rounded to whole days and floored at 1, so a row the sweep
   * reaches late reads "in 1 day" rather than "in 0 days".
   *
   * IN-APP (plus push). QueerPulse sends no email, so nothing here is described
   * as one.
   */
  private async warnUpcomingDeletions(): Promise<void> {
    const now = new Date();
    const warningHorizon = new Date(
      now.getTime() + DELETION_FINAL_WARNING_LEAD_DAYS * DAY_MS,
    );
    const upcoming = await this.deletionRequests.find({
      where: {
        status: DeletionRequestStatus.Grace,
        // Inside the lead window, and not already due — a due row belongs to
        // the erasure sweep above, not to a countdown.
        scheduledFor: LessThanOrEqual(warningHorizon),
        finalWarningSentAt: IsNull(),
      },
    });
    for (const request of upcoming) {
      if (request.scheduledFor.getTime() <= now.getTime()) {
        continue;
      }
      const claim = await this.deletionRequests.update(
        {
          id: request.id,
          status: DeletionRequestStatus.Grace,
          finalWarningSentAt: IsNull(),
        },
        { finalWarningSentAt: now },
      );
      if (claim.affected !== 1) {
        continue;
      }
      const daysRemaining = Math.max(
        1,
        Math.round((request.scheduledFor.getTime() - now.getTime()) / DAY_MS),
      );
      try {
        await this.notifications.create(
          request.userId,
          NotificationType.AccountDeletionFinalWarning,
          { source: 'account', daysRemaining },
        );
      } catch (err) {
        // The claim stands. Re-warning on tomorrow's tick would mean dropping
        // the marker, which reopens the double-send this column exists to
        // close; the member still sees the countdown on the delete-account page
        // the notification would have linked them to.
        this.logger.error(
          `Deletion request ${request.id} was claimed for its final warning but notifying failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        );
      }
    }
  }

  private async eraseDueAccounts(): Promise<void> {
    const now = new Date();
    const due = await this.deletionRequests.find({
      where: {
        status: DeletionRequestStatus.Grace,
        scheduledFor: LessThanOrEqual(now),
      },
    });
    for (const request of due) {
      // Claim the request *before* erasing. The conditional UPDATE only moves a
      // row that is still `grace`, so a concurrent run (or an overlapping tick)
      // that loses the race sees affected === 0 and skips — one account is never
      // erased twice, and a member who cancelled in the same instant (status
      // flipped to `cancelled`) can no longer be claimed at all.
      const claim = await this.deletionRequests.update(
        { id: request.id, status: DeletionRequestStatus.Grace },
        { status: DeletionRequestStatus.Processing },
      );
      if (claim.affected !== 1) {
        continue;
      }
      // Isolate each account: one erasure failing must not strand the rest of
      // the batch. A failure leaves the row parked in `processing` rather than
      // reverting it to `grace` — it is deliberately NOT auto-retried, because
      // a half-applied erasure needs a human to look at it, and `processing` is
      // the state the frontend already renders for "in progress".
      try {
        await this.eraseAccount(request.userId);
        await this.deletionRequests.update(
          { id: request.id },
          {
            status: DeletionRequestStatus.Erased,
            processedAt: new Date(),
          },
        );
        this.logger.log(`Erased account for deletion request ${request.id}`);
      } catch (err) {
        // ENG-729: the parked row needs a human, so the failure also goes to
        // Sentry. The request id stays in the log line only: as a Sentry tag
        // it would split one failing job into a group per request.
        this.logger.error(
          `Erasure failed for deletion request ${request.id}; the request stays in processing`,
        );
        reportBackgroundError(this.logger, 'account-erasure', err);
      }
    }
  }

  /**
   * Erase one member, in a single transaction so we never leave an account
   * half-erased (e.g. moderation history pseudonymized but the user row still
   * present, or worse, the reverse).
   *
   * Order matters:
   *  1. suppress the email — must be read off the user row *before* it is gone;
   *  2. pseudonymize the moderation history we are keeping;
   *  3. delete the user row, which cascades every member-owned DB row away
   *     (member-owned: content other members depend on is `ON DELETE SET NULL`
   *     and survives with a null byline).
   *
   * Then, AFTER the transaction commits, erase the member's uploaded bucket
   * objects that nothing references any more (step 4), keeping the ones a row
   * that outlived the erasure still points at. This lives outside the
   * transaction on purpose, and adds no DB write of its own. See the comment
   * there.
   *
   * BEFORE any of that, resolve community ownership and the content other
   * members depend on (step 0) — see the calls below.
   * Step 0c hands over the shared personas the member created.
   * Step 2f reads the member's Studio audio keys, and step 4b deletes those
   * objects after commit. Step 2j deletes the member's homepage slots, and
   * step 4c deletes their homepage photo copies after commit.
   */
  private async eraseAccount(userId: string): Promise<void> {
    // 0. Resolve any community ownership BEFORE the user row is deleted.
    //    `communities.owner_id` is `ON DELETE SET NULL`
    //    (`FixCommunityOwnerAuthorErasureCascades1789900000000`) — once step 3
    //    below runs, the FK has already blanked `owner_id` and there is no way
    //    left to tell who used to own what, which is exactly what
    //    `CommunityOwnerOrphanService.handleOwnerErasure`'s docstring warns
    //    about ("MUST be called BEFORE that `manager.delete(User, ...)`
    //    statement runs").
    //
    //    NOT inside the transaction below: `CommunityOwnerOrphanService` does
    //    not accept an external `EntityManager`/query-runner (by its own
    //    design note), so as written it opens and commits its own
    //    transaction per orphaned community. Calling it here, before this
    //    method's own transaction even opens, keeps the two from overlapping
    //    and still guarantees the required ordering. The trade-off: these are
    //    two separate commits, not one atomic unit. If the transaction below
    //    then fails for an unrelated reason, the owner reassignment already
    //    committed here is NOT rolled back — but that's safe to leave, not
    //    just tolerated: `eraseDueAccounts` parks a failed row in `processing`
    //    for a human to retry rather than auto-retrying, and a retry's call to
    //    `handleOwnerErasure` is naturally idempotent (it only ever acts on
    //    communities still owned by `userId`, so a second call for the same
    //    user finds nothing left to do).
    await this.communityOwnerOrphan.handleOwnerErasure(userId);

    // 0b. Resolve the CONTENT other members depend on, for the same reason and
    //     under the same ordering rule. Every content-actor FK this touches
    //     (`events.host_id`, `event_series.host_id`, `jobs.poster_id`,
    //     `volunteer_opportunities.poster_id`, `housing_listings.owner_id`) is
    //     `ON DELETE SET NULL` as of
    //     `SetNullContentAuthorFksOnUserErasure1794610000000`, so once step 3
    //     runs there is no way left to tell which gatherings this member was
    //     hosting. `ContentOwnerErasureService.eraseFor` hands each future
    //     gathering to a co-host or cancels it with an `EventCancelled`
    //     fan-out to everyone holding an RSVP, and closes the open postings
    //     nobody is left to answer.
    //
    //     Outside the transaction for the same reason `handleOwnerErasure` is:
    //     it commits per step and its notification fan-out must run against
    //     committed state. Every step is idempotent (each matches only rows
    //     still attributed to `userId` AND still in the state that needs
    //     changing), so the retry path `eraseDueAccounts` leaves open is safe.
    await this.contentOwnerErasure.eraseFor(userId);

    // 0c. Hand over the personas this member CREATED that other members still
    //     co-own. `subprofiles.user_id` is `ON DELETE CASCADE`, so step 3
    //     would otherwise delete a shared persona out from under every
    //     co-owner. `handOverCreatedPersonasFor` moves the creator role on
    //     each such persona to the longest-standing remaining co-owner with
    //     an active account, or the longest-standing one when nobody
    //     remaining is active (earliest `joined_at`, ties broken by `id`),
    //     the same rule a creator's own Leave follows. A persona with no other member is left
    //     alone and cascades away with the user row, as before.
    //
    //     Outside the transaction for the same reasons as steps 0 and 0b: the
    //     service opens and commits one transaction per persona, and emits its
    //     seat and creator-changed events after each commit, so they must see
    //     committed state. It is idempotent (it acts only on personas whose
    //     `user_id` still names this member), so the retry path
    //     `eraseDueAccounts` leaves open is safe. A failure here throws, and
    //     the request stays parked in `processing` before anything is deleted.
    await this.subprofileMembership.handOverCreatedPersonasFor(userId);

    // 0d. T17: the persona-scoped images this member uploaded
    //     (`persona/<uuid>/<uuid><ext>`). Their keys name nobody, so the
    //     per-prefix listing step 4 uses cannot find them, and the registry
    //     column that records the uploader is set null with the user row in
    //     step 3. Read them now; step 4 erases the ones nothing references.
    const personaStorageKeys = (
      await this.dataSource.getRepository(PersonaStorageKey).find({
        where: { uploadedById: userId },
        select: { storageKey: true },
      })
    ).map((row) => row.storageKey);
    //     SEC-136: the same holds for the member's owner-free avatars
    //     (`member-avatars/<uuid>/<uuid><ext>`): `member_storage_keys.user_id`
    //     is set null with the user row in step 3, so read them now too.
    //     Avatars still under the legacy `avatars/<userId>/...` prefix are
    //     found by step 4's per-prefix listing, as before.
    const memberAvatarKeys = await this.memberStorageKeys.listKeysOf(userId);
    // 0e. Members-only images: the public copies of this member's own images
    //     (public profile avatar and work, council seat and inviter faces),
    //     every row whose `public_copies.user_id` is this member, which
    //     `keysOfUser` reads. Two other surfaces hold no such row. A press
    //     contact copy is keyed by the admin-curated contact with a null
    //     `user_id`, so it is no member's own image: it stops serving once the
    //     contact is unpublished or its photo changes, and the nightly
    //     `pruneIneligible` deletes it. No read writes a quiz host copy at
    //     all (`public-faces.eligibility.ts`), and the same prune removes any
    //     that appears. The member's own copy keys name nobody, so step 4's
    //     per-prefix listing cannot find them, and `public_copies.user_id` is
    //     `ON DELETE CASCADE`, so step 3 removes the rows that record them.
    //     Read them now; step 4e deletes the objects after commit. The rows
    //     going with the user row is also what stops `GET /files/*` serving
    //     them at once. A failed read throws and parks the request before
    //     anything is deleted, like step 0d.
    const publicCopyKeys = await this.publicCopies.keysOfUser(userId);

    // Step 2f fills this inside the transaction; step 4b deletes the objects
    // after commit.
    let studioAudioKeys: string[] = [];
    // Step 2j fills this inside the transaction; step 4c deletes the objects
    // after commit.
    let homepageLandingPhotoKeys: string[] = [];
    // Step 2l fills this inside the transaction; step 4d releases the Mux
    // assets and cancels the pending uploads after commit.
    let cinemaSubmissionMuxIds: { assetIds: string[]; uploadIds: string[] } = {
      assetIds: [],
      uploadIds: [],
    };

    await this.dataSource.transaction(async (manager) => {
      // `addSelect('user.email')` re-includes the `select: false` email column:
      // the suppression row is keyed on `suppressionKeyForNewRow(user.email)`, so an
      // unloaded email here would hash `undefined` and let the erased account
      // silently re-register on the same address.
      const user = await manager
        .createQueryBuilder(User, 'user')
        .addSelect('user.email')
        .where('user.id = :userId', { userId })
        .getOne();
      if (!user) {
        // Already gone (manual DB surgery, or a prior partial run that got as
        // far as the delete). Nothing to erase — treat as success so the
        // request row can be stamped `erased` rather than retried forever.
        this.logger.warn(
          `Deletion request for ${userId} found no user row; treating as already erased`,
        );
        return;
      }

      // 1. Email suppression — "so we don't accidentally re-create your
      //    account". Idempotent: a re-run (or a member who somehow has two
      //    erased accounts on one address) must not trip the unique index.
      await manager
        .createQueryBuilder()
        .insert()
        .into(EmailSuppression)
        .values({
          // SEC-14: the peppered HMAC key. Lookups also accept the legacy
          // SHA-256 key older rows carry (`suppressionLookupKeys`).
          emailHash: suppressionKeyForNewRow(
            user.email,
            suppressionPepper(this.config),
          ),
          reason: 'account_deleted',
        })
        .orIgnore()
        .execute();

      // 2. Preserve moderation history by severing it from the person, not by
      //    deleting it. Reports this member filed AGAINST OTHERS have to
      //    survive — otherwise erasing your account is a way to delete the
      //    evidence trail against everyone you ever reported. Same for the
      //    moderator action log: an erased moderator must not take the record
      //    of their decisions with them.
      //
      //    The FKs are `ON DELETE SET NULL` as of
      //    `AddDeletionErasureSupport1782800700000`, so step 3 would do this
      //    anyway; doing it explicitly here makes the intent legible and keeps
      //    the guarantee even if someone later "tidies" the FK rule back.
      await manager.query(
        `UPDATE "reports" SET "reporter_id" = NULL WHERE "reporter_id" = $1`,
        [userId],
      );
      await manager.query(
        `UPDATE "mod_audit_logs" SET "actor_id" = NULL WHERE "actor_id" = $1`,
        [userId],
      );

      // 2b. Messages (ENG-243). `messages.sender_id` is `ON DELETE SET NULL`
      //     as of `KeepCounterpartMessagesOnSenderErasure1820530000000`, so
      //     step 3 no longer wipes the member's half of every conversation.
      //     What each row becomes is decided here, while `sender_id` still
      //     names them: HELD (readable, anonymised) in a conversation with an
      //     open or escalated tied report, TOMBSTONED ("Message deleted")
      //     everywhere else. `ErasedSenderMessageReleaseService` tombstones
      //     the held rows once their reports close. The rule and every
      //     statement live in `erased-sender-messages.ts`.
      await this.settleErasedMemberMessages(manager, userId);

      // 2c. Note the forum threads this member had withdrawn, while
      //     `forum_thread.author_id` still names them. Step 3 blanks that
      //     column, and step 3b needs the list to tell this member's
      //     withdrawn threads apart from a surviving thread a moderator took
      //     down later.
      const withdrawnForumThreadIds = await this.withdrawnForumThreadIdsOf(
        manager,
        userId,
      );

      // 2d. Release the registry handles of the personas this member still
      //     creates (step 0c handed the shared ones over, so these are the
      //     ones that cascade away with the user row in step 3). ENG-449:
      //     released with no forwarding BEFORE the cascade, the way a persona
      //     delete does, so each name stays reserved for the reclaim cooldown.
      await this.releaseErasedPersonaHandles(manager, userId);

      // 2e. Data-subject requests (ENG-499). Step 3 keeps every `dsar_request`
      //     row this member filed (the FK is `ON DELETE SET NULL`), because
      //     the platform must keep its record of receiving and answering a
      //     statutory request. That record needs no words of theirs, and the
      //     delete-account page promises their data goes, so the member's own
      //     free text is wiped here while `user_id` still names them:
      //     `details` becomes '' (the column is NOT NULL) and `context`
      //     becomes NULL. Reference, article, scopes, dates, status, outcome
      //     note and resolver stay.
      await manager.query(
        `UPDATE "dsar_request" SET "details" = '', "context" = NULL WHERE "user_id" = $1`,
        [userId],
      );

      // 2f. Studio audio (Art. 17). Keys are `studio-audio/<uuid>/<uuid>.<ext>`
      //     and name nobody, so step 4 cannot find them, and step 3 cascades
      //     away most of the `studio_audio_uploads` rows that record them,
      //     leaving the objects attached to nothing in the bucket. Read them
      //     here while `uploaded_by_id` still names the member (that FK is
      //     `ON DELETE SET NULL`). After step 0c, `persona.user_id = $1`
      //     names exactly the personas step 3 cascades away. The second arm
      //     catches the member's unconfirmed uploads to a persona step 0c
      //     handed over. Audio a live track on a handed-over persona still
      //     holds is kept on purpose: content other members rely on survives.
      studioAudioKeys = await this.studioAudioKeysOf(manager, userId);

      // 2g. Studio copyright claims (Studio safety and moderation). Step 3
      //     cascades this member's claims away (`claimant_id` is ON DELETE
      //     CASCADE). A track one of their accepted or countered claims
      //     kept offline comes back when no other withholding claim remains
      //     on it; a track their upheld claim holds stays offline. The
      //     tracks are locked in id order first. Runs while `claimant_id`
      //     still names them.
      await restoreTracksHeldByClaimantWithin(manager, userId);

      // 2h. Studio purchases (contract 4.6): the artist keeps the sale as
      //     "Deleted account" with amount and date; the payer name and the
      //     wall choice go, and a pending claim is cancelled so the artist
      //     never sees an unanswerable one; the key then sets
      //     `buyer_user_id` null. Runs while `buyer_user_id` still names
      //     the member.
      await forgetBuyerPurchaseDetails(manager, userId);

      // 2i. Cinema identity tags (Cinema v1). Personas still created by the
      //     member cascade with the account, which sets `persona_id` null on
      //     their credits; a self-declared identity must not outlive the
      //     persona on a plain-name credit, so the tags are emptied first.
      //     Personas handed to a co-owner in step 0c keep their tags. Every
      //     other Cinema row cascades (access grant, access request,
      //     submissions, watch progress) or is set null (`granted_by_id`,
      //     `removed_by_id`, `decided_by_id`); objects a surviving row still
      //     references survive through the media reference resolver in step 4.
      await manager.query(CLEAR_ERASED_PERSONA_IDENTITY_TAGS_SQL, [userId]);

      // 2j. Homepage member slots (admin landing editor). `landing_feature`
      //     carries no FK to `users`, so step 3 cascades nothing there: the
      //     member's slot, its quote and subtitle, and the homepage photo a
      //     staff member uploaded of them would all outlive the account. The
      //     rows go here; the photo copies (`homepage-landing/<uuid>/<uuid>`,
      //     naming nobody, so step 4 cannot find them) go in step 4c.
      homepageLandingPhotoKeys = await this.deleteErasedMemberLandingSlots(
        manager,
        userId,
      );

      // 2k. Homepage photo consent given as staff. A slot of another member
      //     whose photo this member confirmed consent for keeps its photo and
      //     its consent instant; the stored staff id naming this member goes.
      await manager.query(CLEAR_ERASED_STAFF_LANDING_CONSENT_SQL, [userId]);
      //     The same goes for the staff id on every slot this member created
      //     (ENG-716): `created_by` is set to NULL and the slot stays.
      await manager.query(CLEAR_ERASED_STAFF_LANDING_CREATOR_SQL, [userId]);

      // 2l. Cinema submission film files (Art. 17). Step 3 cascades the
      //     member's `cinema_submissions` rows away (`submitter_user_id` is
      //     ON DELETE CASCADE), which would leave the uploaded films on Mux
      //     attached to nothing, still stored and billed. Read the Mux ids
      //     here while the rows exist; step 4d releases them after commit.
      cinemaSubmissionMuxIds = await this.cinemaSubmissionMuxIdsOf(
        manager,
        userId,
      );

      // 2m. Owner-free member avatars (SEC-136). Step 3 sets
      //     `member_storage_keys.user_id` null, and step 4 keeps the rows of
      //     the avatars a surviving row still shows so they go on serving.
      //     Their `legacy_key` would still name the member
      //     (`avatars/<userId>/...`), so it is cleared here while `user_id`
      //     still finds the rows. The legacy objects themselves are found by
      //     step 4's per-prefix listing.
      await manager.query(CLEAR_ERASED_MEMBER_AVATAR_LEGACY_KEYS_SQL, [userId]);

      // 3. Hard-delete the user. Every other member-owned table carries an
      //    `ON DELETE CASCADE` FK to `users("id")` and goes with it — 70+ FKs
      //    across the schema, verified against `src/migrations`.
      //
      //    NOTE for the next person: an earlier version of this brief claimed
      //    `activities`, `board_posts`, `shapings`, `skills` and
      //    `group_memberships` have NO FK to `users` and would be silently
      //    orphaned. That is NOT true — `AddProfileRichDetail1782692500000`
      //    adds `FK_<table>_user_id ... ON DELETE CASCADE` for all five in a
      //    loop (which is why a grep for their literal constraint names finds
      //    nothing). They cascade correctly; no explicit delete is needed, and
      //    adding one would imply a missing FK that is in fact present.
      //
      //    Eleven of those FKs are no longer CASCADE: as of
      //    `SetNullContentAuthorFksOnUserErasure1794610000000`, content other
      //    members depend on (gatherings, directory and housing
      //    listings, jobs, volunteering, companies, reviews, safe-space
      //    nominations) is `ON DELETE SET NULL` and survives this delete with
      //    a NULL byline. Step 0b above is what makes that survival sensible
      //    rather than merely non-destructive.
      //
      //    `forum_thread.author_id` joined them as `ON DELETE SET NULL` in
      //    `SetNullForumThreadAuthorOnUserErasure1823800300000` (ENG-494): a
      //    live thread the member started survives with a NULL author when
      //    other members replied in it or it credits a co-author, so those
      //    replies and that shared work stay readable. Step 0b
      //    (`ContentOwnerErasureService.eraseFor`) has already deleted the
      //    member's other threads, corrected reply counts and scrubbed their
      //    name from `topic_post`, and step 3b below repeats the thread
      //    deletion for anything step 0b could not finish. The member's own
      //    posts, their opening post included, still go with them
      //    (`forum_post.author_id` stays CASCADE).
      //
      //    `deletion_request` itself is the one table that must NOT cascade —
      //    its FK was dropped in the same migration so this erasure ledger
      //    survives the row it describes.
      //
      //    `dsar_request.user_id` is `ON DELETE SET NULL` as of
      //    `DsarRequestUserSetNullOnErasure1827500000000` (ENG-499) for the
      //    same reason: every data-subject request this member filed, an open
      //    one still inside its 30-day deadline included, survives this
      //    delete with a NULL requester, so the platform keeps its record of
      //    receiving and answering it. Step 2e has already wiped the member's
      //    own free text (`details`, `context`) from those rows, and nothing
      //    deletes them. The admin DSAR queue shows them with a null `member`
      //    and `isRequesterErased: true`.
      //
      //    UPDATE 2026-08-31. "Every other member-owned table carries an FK"
      //    was an assumption, and a deep scan found nine columns where it was
      //    false. Those rows survived an erasure keyed to a dead user id:
      //    `flatmate_likes.from_user_id` (who you liked or passed),
      //    `housing_saved_searches.member_id` (named searches and criteria),
      //    `media_crops.owner_id`, `housing_reviews_superseded.author_id` and
      //    `.subject_id` (archived review text), `community_tag_request`'s two
      //    actor columns, and the magazine desk's comment, version and message
      //    authors. Four migrations in the `1795800000000`-`1795811000000` band
      //    close them, each deleting the already-unreachable orphans first so
      //    `ADD CONSTRAINT` can succeed.
      //
      //    They are not all CASCADE, and the split follows the rule step 2 and
      //    `SetNullContentAuthorFksOnUserErasure1794610000000` already set:
      //    a member-private artefact goes with the member, and something other
      //    people are part of stays with a NULL byline. So the likes, searches,
      //    crops, archived reviews, tag requests and private desk messages
      //    cascade; the editorial comment and article version null out and read
      //    as `FORMER_MEMBER_COMMENT_AUTHOR_LABEL`, which is why
      //    `magazine_article_comment.author_id` had to become nullable.
      //
      //    The count is therefore no longer worth quoting from memory. Derive
      //    it when you need it rather than trusting the number above.
      // 3a. Fail-closed backstop for step 0b's fundraiser funding deletion.
      //     See `deleteErasedMemberAskFunding`.
      await this.deleteErasedMemberAskFunding(manager, userId);
      await manager.delete(User, { id: userId });

      // 3b. Fail-closed backstop for step 0b's forum thread deletion, which
      //     runs isolated and only logs a failure. See
      //     `sweepErasedMemberForumThreads`.
      await this.sweepErasedMemberForumThreads(
        manager,
        withdrawnForumThreadIds,
      );
    });

    // 4. Erase the member's uploaded objects from bucket storage (audit §B P1),
    //    EXCEPT the ones a DB row that OUTLIVED the erasure still points at.
    //
    //    CORRECTION 2026-08-31. What stood here claimed the DB columns that
    //    referenced these objects "were cascaded away above", and named
    //    gathering photos among them. That was false, and acting on it broke
    //    real albums. `event_photos.uploader_id` is `ON DELETE SET NULL`
    //    (`AddEventPhotoAndFeaturedCommunityForeignKeys1785001300000`, and the
    //    entity's own note), so the row SURVIVES step 3 with a null uploader
    //    while a blanket prefix sweep deleted the object underneath it: a tile
    //    in a gathering album that can never load again. The same split hit
    //    every other `SET NULL` content type that carries media (see
    //    `SetNullContentAuthorFksOnUserErasure1794610000000`): a business
    //    listing's gallery, a housing listing's photos, a community's cover and
    //    avatar, a group conversation's photo, a listing review's photo, a
    //    landlord photo, a past gathering's cover.
    //
    //    THE DECISION, so it can be overruled deliberately rather than by
    //    accident. Two fixes were coherent: delete the surviving rows to match
    //    the object deletion, or stop deleting objects a surviving row needs.
    //    This takes the second, because it is the one the rest of the codebase
    //    has already settled on:
    //      - `SetNullContentAuthorFksOnUserErasure1794610000000` moved eleven
    //        content FKs off CASCADE precisely so erasing one member does not
    //        destroy what other members rely on. Reviews, listings and
    //        gatherings keep their text and lose their byline. A photograph is
    //        the same kind of contribution as the review text beside it.
    //      - The old comment here already stated that a gathering photo taken
    //        by SOMEONE ELSE that depicts the erased member survives. Keeping
    //        the photos of them while destroying the photos they took of other
    //        people is an accident of key prefixes rather than a position
    //        anyone chose.
    //      - Deleting a bucket object anywhere else in this codebase means
    //        proving nothing references it first: `StorageMaintenanceService`
    //        (the orphan sweep), `MyMediaService` and `AdminMediaService` all
    //        run `MediaReferenceResolver` and all REFUSE to delete when it
    //        reports `degraded`. Erasure was the one delete path that skipped
    //        the check. It no longer does.
    //    So: an object nothing points at any more (the avatar and work images
    //    whose rows cascaded away, replaced media, presigned-then-abandoned
    //    uploads with no DB row) is deleted, which is the whole privacy point
    //    of this step. An object a surviving row still points at is kept, and
    //    that row reads as a removed member, exactly as its text does.
    //
    //    NO DB WRITE HAPPENS HERE, so there is nothing that can half-apply and
    //    nothing to move inside the transaction above. The reference check has
    //    to run against COMMITTED post-cascade state anyway: asked inside the
    //    transaction it would still see the rows step 3 is about to remove and
    //    would keep their objects forever.
    //
    //    Runs AFTER the transaction commits, never inside it: object deletion is
    //    not transactional, so deleting first and then having the DB transaction
    //    roll back would wipe a still-live member's files. Best-effort — a
    //    storage failure is logged, not thrown, so it cannot strand the
    //    already-committed DB erasure back in `processing`; the legally-critical
    //    record removal has happened, and a residual object is a storage-cost
    //    item an operator (or the nightly orphan sweep) can clear. Correctness
    //    is unaffected.
    try {
      await this.eraseUnreferencedStorageObjects(
        userId,
        personaStorageKeys,
        memberAvatarKeys,
      );
    } catch (err) {
      this.logger.error(
        `Storage object erasure failed for account ${userId} (DB erasure already committed): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }

    // 4b. Delete the Studio audio objects step 2f read, after commit for the
    //     reason step 4 gives. These skip `eraseUnreferencedStorageObjects`:
    //     `MediaReferenceResolver` has no Studio audio source, and 2f already
    //     left out every key a surviving track holds. `deleteObjectsAndForget`
    //     logs each failure itself, so the committed erasure stays committed.
    //     A key a pending kept copy still reads (contract 4.7) stays: the
    //     orphan sweep reclaims it once the copy lands. Wrapped like step 4,
    //     so a failure here (the kept-copy read, say) is logged and step 4c
    //     still runs.
    if (studioAudioKeys.length > 0) {
      try {
        const deletableKeys = await withoutKeysHeldByKeptCopies(
          this.dataSource,
          studioAudioKeys,
        );
        await this.studioAudioUploads.deleteObjectsAndForget(deletableKeys);
      } catch (err) {
        this.logger.error(
          `Studio audio object erasure failed for account ${userId} (DB erasure already committed): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        );
      }
    }

    // 4c. Delete the homepage photo copies step 2j read, after commit for the
    //     reason step 4 gives. Each copy belonged to the one slot step 2j
    //     deleted, so nothing else references it. Best effort: a failure is
    //     logged and the committed erasure stays committed; the orphan sweep
    //     reclaims a copy no slot stores.
    for (const photoKey of homepageLandingPhotoKeys) {
      try {
        await this.storage.deleteObjectByKey(photoKey);
      } catch (err) {
        this.logger.error(
          `Homepage photo copy deletion failed for account ${userId} (DB erasure already committed): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        );
      }
    }

    // 4d. Release the Cinema submission film files step 2l read, after commit
    //     because Mux holds the files outside the database and a rolled-back
    //     erasure must not delete a still-live member's films. Each asset
    //     deletion and each pending upload release is its own best-effort
    //     call: a failure is logged at error level with the account, the cause
    //     code `cinema_mux_unavailable` and `describeMuxFailure` (never the Mux
    //     id, the error message or a URL) and the committed erasure stays
    //     committed. `cancelDirectUpload` is a no-op once an upload has left
    //     `waiting`, and Mux may already have created the asset while the
    //     asset-created webhook had not landed (it finds no row after the
    //     cascade). So after each cancel the upload is read back, and an asset
    //     it created that step 2l did not collect is deleted too (the same
    //     release the submission video service runs for a closed submission).
    //     Each Mux call is retried a bounded number of times first
    //     (`retryMuxRelease`), so a brief Mux outage does not leave a film
    //     behind; the error log below is written only after the last attempt.
    for (const assetId of cinemaSubmissionMuxIds.assetIds) {
      try {
        await this.retryMuxRelease(() => this.mux.deleteAsset(assetId));
      } catch (err) {
        this.logger.error(
          `cinema_mux_unavailable: submission film deletion failed for account ${userId} (DB erasure already committed): ${describeMuxFailure(err)}`,
        );
      }
    }
    for (const uploadId of cinemaSubmissionMuxIds.uploadIds) {
      try {
        await this.retryMuxRelease(() => this.mux.cancelDirectUpload(uploadId));
        const createdAssetId = await this.retryMuxRelease(() =>
          this.createdAssetIdOfUpload(uploadId),
        );
        if (
          createdAssetId !== null &&
          !cinemaSubmissionMuxIds.assetIds.includes(createdAssetId)
        ) {
          await this.retryMuxRelease(() =>
            this.mux.deleteAsset(createdAssetId),
          );
        }
      } catch (err) {
        this.logger.error(
          `cinema_mux_unavailable: submission upload release failed for account ${userId} (DB erasure already committed): ${describeMuxFailure(err)}`,
        );
      }
    }

    // 4e. Delete the public copies step 0e read, after commit for the reason
    //     step 4 gives. Their rows cascaded with the user row, so nothing
    //     references them any more. Best effort: a failure is logged and the
    //     committed erasure stays committed; the orphan sweep reclaims a copy
    //     no row records.
    for (const publicCopyKey of publicCopyKeys) {
      try {
        await this.storage.deleteObjectByKey(publicCopyKey);
      } catch (err) {
        this.logger.error(
          `Public copy deletion failed for account ${userId} (DB erasure already committed): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        );
      }
    }
  }

  /**
   * Step 4d: runs one Mux release call with a bounded retry. One attempt per
   * entry of `muxReleaseBackoffMs` plus a last one (3 in total by default),
   * waiting that many milliseconds before each retry. A 404 means Mux no
   * longer holds the thing, so it counts as done and resolves null. A 4xx
   * other than 404 or 429 will not change on a second try and is thrown at
   * once. Any other failure (5xx, 429, a network error with no status) is
   * retried; after the last attempt the failure is thrown for the caller's
   * error-level log.
   */
  private async retryMuxRelease<T>(
    operation: () => Promise<T>,
  ): Promise<T | null> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await operation();
      } catch (err) {
        const status = (err as { status?: unknown } | null)?.status;
        if (status === 404) {
          return null;
        }
        const isPermanentClientError =
          typeof status === 'number' &&
          status >= 400 &&
          status < 500 &&
          status !== 429;
        const backoffMs = this.muxReleaseBackoffMs[attempt];
        if (isPermanentClientError || backoffMs === undefined) {
          throw err;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  }

  /**
   * Step 4d: the asset Mux created from a direct upload, or null when the
   * upload made none or Mux no longer knows it (404). Any other failure is
   * thrown for the caller's per-item handling.
   */
  private async createdAssetIdOfUpload(
    uploadId: string,
  ): Promise<string | null> {
    try {
      const upload = await this.mux.getUpload(uploadId);
      return upload.assetId;
    } catch (err) {
      if ((err as { status?: unknown } | null)?.status === 404) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Step 2l of `eraseAccount`: the Mux asset and upload ids of the member's
   * Cinema submissions, read inside the erasure transaction before step 3.
   * `assetIds` holds every live and replaced asset, `uploadIds` every direct
   * upload; both are de-duplicated and never contain null.
   */
  private async cinemaSubmissionMuxIdsOf(
    manager: EntityManager,
    userId: string,
  ): Promise<{ assetIds: string[]; uploadIds: string[] }> {
    const rows: {
      mux_asset_id: string | null;
      replaced_mux_asset_id: string | null;
      mux_upload_id: string | null;
    }[] = await manager.query(CINEMA_SUBMISSION_ASSETS_OF_USER_SQL, [userId]);
    const assetIds = new Set<string>();
    const uploadIds = new Set<string>();
    for (const row of rows) {
      if (row.mux_asset_id) {
        assetIds.add(row.mux_asset_id);
      }
      if (row.replaced_mux_asset_id) {
        assetIds.add(row.replaced_mux_asset_id);
      }
      if (row.mux_upload_id) {
        uploadIds.add(row.mux_upload_id);
      }
    }
    return { assetIds: [...assetIds], uploadIds: [...uploadIds] };
  }

  /**
   * Step 2j of `eraseAccount`: deletes the member's homepage member slots
   * inside the erasure transaction and returns the homepage-landing photo
   * keys they stored, for step 4c to delete after commit. Any other stored
   * value is left alone.
   */
  private async deleteErasedMemberLandingSlots(
    manager: EntityManager,
    userId: string,
  ): Promise<string[]> {
    const rows: unknown = await manager.query(
      DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL,
      [userId],
    );
    // TypeORM's Postgres runner answers a `DELETE ... RETURNING` through
    // `manager.query` as `[rows, affectedCount]`; a bare rows array is read
    // too, so a driver change cannot silently drop the keys.
    const returnedRows: unknown[] = Array.isArray(rows)
      ? Array.isArray(rows[0])
        ? (rows[0] as unknown[])
        : rows
      : [];
    return returnedRows.flatMap((row) => {
      const photoKey = (row as { photo_key?: unknown } | null)?.photo_key;
      return typeof photoKey === 'string' &&
        isHomepageLandingScopedKey(photoKey)
        ? [photoKey]
        : [];
    });
  }

  /**
   * Step 2f of `eraseAccount`: the Studio audio keys to delete with this
   * member, read inside the erasure transaction before step 3. Every upload
   * on a persona the member still creates, plus the member's own uploads that
   * no track holds (unconfirmed ones on a persona step 0c handed over).
   */
  private async studioAudioKeysOf(
    manager: EntityManager,
    userId: string,
  ): Promise<string[]> {
    const rows: { storage_key: string }[] = await manager.query(
      `SELECT "upload"."storage_key" AS "storage_key"
         FROM "studio_audio_uploads" "upload"
         JOIN "subprofiles" "persona" ON "persona"."id" = "upload"."subprofile_id"
        WHERE "persona"."user_id" = $1
           OR ("upload"."uploaded_by_id" = $1 AND NOT EXISTS (
                 SELECT 1 FROM "studio_tracks" "track"
                  WHERE "track"."audio_key" = "upload"."storage_key"))`,
      [userId],
    );
    return rows.map((row) => row.storage_key);
  }

  /**
   * Step 2d of `eraseAccount` (ENG-449): frees every `handles` registry row
   * held by a persona the member still creates, through the same release
   * `HandlesService.release` runs (`releaseHandleWithin`), with no
   * forwarding. Each release writes a `handle_history` reservation, and that
   * row survives the persona's cascade (`previous_owner_subprofile_id` is
   * `ON DELETE SET NULL`), so a stranger cannot claim the name, and every
   * printed QR or shared `/p/` link keeps opening nothing, until the cooldown
   * lapses. Runs inside the erasure transaction, so a rollback keeps the
   * handles.
   */
  private async releaseErasedPersonaHandles(
    manager: EntityManager,
    userId: string,
  ): Promise<void> {
    // N5: locked BEFORE the handle read below, so this step takes the
    // persona row(s) first and the handle rows second, the same order every
    // other persona writer uses (see `subprofile-membership.service.ts`).
    const createdPersonas = await manager.find(Subprofile, {
      where: { userId },
      select: { id: true },
      lock: { mode: 'pessimistic_write' },
    });
    if (!createdPersonas.length) {
      return;
    }
    const heldHandles = await manager.find(Handle, {
      where: {
        ownerKind: HandleOwnerKind.Subprofile,
        subprofileId: In(createdPersonas.map((persona) => persona.id)),
      },
      select: { name: true, subprofileId: true },
    });
    for (const heldHandle of heldHandles) {
      if (!heldHandle.subprofileId) {
        continue;
      }
      await releaseHandleWithin(
        manager,
        heldHandle.name,
        { kind: 'subprofile', subprofileId: heldHandle.subprofileId },
        { isForwarding: false },
      );
    }
  }

  /**
   * Step 2c of `eraseAccount`: the ids of the forum threads the member had
   * withdrawn (`deleted_at` stamped), read inside the erasure transaction
   * while `author_id` still names them. Step 3b deletes these once the user
   * row is gone.
   */
  private async withdrawnForumThreadIdsOf(
    manager: EntityManager,
    userId: string,
  ): Promise<string[]> {
    const rows: unknown = await manager.query(
      `SELECT "t"."id" FROM "forum_thread" "t"
        WHERE "t"."author_id" = $1
          AND "t"."deleted_at" IS NOT NULL`,
      [userId],
    );
    if (!Array.isArray(rows)) return [];
    return (rows as Array<{ id: string }>).map((row) => row.id);
  }

  /**
   * Step 3a of `eraseAccount` (Funding & Grants): deletes the funding row
   * (the donate link and its details) of every fundraiser the member wrote,
   * inside the erasure transaction and BEFORE the user row is deleted, while
   * `forum_thread.author_id` still names them.
   *
   * WHY. `ContentOwnerErasureService.eraseForumThreads` (step 0b) already
   * deletes these rows for the asks that survive the erasure, but it runs
   * under `runIsolated`, which logs a failure and carries on. Step 3 would
   * then blank `author_id`, and nothing after it could tell which authorless
   * ask was this member's, so the donation link would outlive the person
   * accountable for it. Running here, a failure rolls the whole erasure back
   * and parks the request for a human to retry.
   *
   * Scoped to this member's asks: an open call keeps its row, since a call's
   * link is the funder's public page. Idempotent: after step 0b succeeded it
   * matches nothing.
   */
  private async deleteErasedMemberAskFunding(
    manager: EntityManager,
    userId: string,
  ): Promise<void> {
    await manager.query(
      `DELETE FROM "forum_thread_funding" AS "funding"
        USING "forum_thread" AS "t"
        WHERE "funding"."thread_id" = "t"."id"
          AND "t"."author_id" = $1
          AND "t"."kind" = 'ask'`,
      [userId],
    );
  }

  /**
   * Step 3b of `eraseAccount` (ENG-494): deletes the authorless forum threads
   * that must not outlive an erasure, inside the erasure transaction and right
   * after the user row is deleted.
   *
   * WHY. `ContentOwnerErasureService.eraseForumThreads` (step 0b) deletes the
   * member's scheduled, pending, rejected and withdrawn threads, but it runs
   * under `runIsolated`, which logs a failure and carries on. Had it failed,
   * step 3 would still blank `author_id` on those threads, and a scheduled
   * one would then publish on its date (the schedule is only a read gate), or
   * a pending one could be approved from the review queue, under the
   * placeholder byline after the member asked to be erased. Running here, a
   * failure rolls the whole erasure back and parks the request in
   * `processing` for a human to retry (`eraseDueAccounts` never retries it
   * on its own).
   *
   * WHAT, in two arms, each scoped so it can never reach another member's
   * thread:
   *  - not yet visible (the negation of `forumThreadLiveSql`, which also
   *    counts a thread its community's archive holds, ENG-765) with a NULL
   *    author. `author_id` is NULL only after its author's erasure, and a
   *    thread that was visible at that moment stays visible: `published_at`
   *    is fixed at creation, a review decision is only ever made on a
   *    pending thread, and a later archive is stamped after a past
   *    `published_at`, so it cannot hold that thread. So this arm matches
   *    only threads an erasure should have deleted, this member's and any an
   *    earlier failed run left behind;
   *  - withdrawn (`deleted_at` stamped) with a NULL author AND among the ids
   *    step 2c read for this member. A surviving authorless thread that a
   *    moderator took down after an earlier erasure is kept for staff, as
   *    every takedown is, since its replies belong to other members.
   *
   * The delete cascades exactly as step 0b's does. Idempotent: a retry finds
   * nothing left to match.
   */
  private async sweepErasedMemberForumThreads(
    manager: EntityManager,
    withdrawnForumThreadIds: string[],
  ): Promise<void> {
    await manager.query(
      `DELETE FROM "forum_thread" AS "t"
        WHERE "t"."author_id" IS NULL
          AND (
            NOT (${forumThreadLiveSql('"t"')})
            OR (
              "t"."deleted_at" IS NOT NULL
              AND "t"."id" = ANY($1::uuid[])
            )
          )`,
      [withdrawnForumThreadIds],
    );
  }

  /**
   * Step 2b of `eraseAccount` (ENG-243): settle every message the member sent,
   * inside the erasure transaction and BEFORE the user row is deleted, while
   * `messages.sender_id` still names them.
   *
   *  1. Re-key `member` reports that name them by slug onto their user id, so
   *     the tie stays evaluable once the profile is gone.
   *  2. Find the conversations holding an open or escalated tied report, and
   *     mark their messages there HELD (`erased_sender_ref = userId`). Step 3's
   *     `ON DELETE SET NULL` then anonymises the sender, and counterparts keep
   *     reading those lines as "Former member".
   *  3. Tombstone every other message they sent, in keyset-paginated batches,
   *     exactly as a "delete for everyone" leaves one, plus the content scrub
   *     and attachment purge queueing described on
   *     `ERASED_SENDER_TOMBSTONE_ASSIGNMENTS_SQL`.
   *
   * System pills are left alone (audit lines, not authored content). Every
   * statement is idempotent within the transaction, and the whole step rolls
   * back with it, so the retry path `eraseDueAccounts` leaves open is safe.
   *
   * WHY THE WHOLE STEP STAYS IN ONE TRANSACTION WITH THE USER DELETE. The
   * tombstone loop below is the longest thing the erasure transaction holds
   * open, on the platform's highest-write table, so committing it per batch is
   * the obvious way to shorten that. It is not safe, and the reason is the same
   * for all three statements: every one of them is keyed on `sender_id` still
   * naming a LIVE member, and each writes something that is wrong unless the
   * user row is really deleted afterwards. A committed tombstone batch followed
   * by a rolled-back delete blanks a live member's messages irreversibly; a
   * committed hold marks a live member's rows with an `erased_sender_ref` the
   * daily sweep would later tombstone; a committed re-key moves reports off a
   * slug that still resolves. So nothing here can be committed before
   * `manager.delete(User, ...)` without weakening exactly the atomicity this
   * transaction exists for, and the step keeps the transaction.
   *
   * What was safe, and is done instead: make the loop cheaper rather than
   * longer-lived. Each batch is now ONE statement
   * (`TOMBSTONE_SENDER_MESSAGE_PAGE_SQL` updates and returns its page) rather
   * than a SELECT followed by an UPDATE, and its page comes off the composite
   * `(sender_id, id)` index added by the same migration, so a heavy chat user
   * no longer re-scans and re-sorts their whole history once per thousand rows.
   * The transaction does the same work in half the round trips over an index
   * range scan.
   */
  private async settleErasedMemberMessages(
    manager: EntityManager,
    userId: string,
  ): Promise<void> {
    const profileRows: { slug: string | null }[] = await manager.query(
      `SELECT "slug" FROM "profiles" WHERE "user_id" = $1`,
      [userId],
    );
    const slug = profileRows[0]?.slug;
    if (slug) {
      await manager.query(REKEY_SLUG_MEMBER_REPORTS_SQL, [userId, slug]);
    }

    const tiedRows: { conversationId: string }[] = await manager.query(
      TIED_CONVERSATION_IDS_SQL,
      [userId],
    );
    const tiedConversationIds = tiedRows.map((row) => row.conversationId);
    if (tiedConversationIds.length > 0) {
      await manager.query(MARK_HELD_MESSAGES_SQL, [
        userId,
        tiedConversationIds,
      ]);
    }

    let cursorId = NIL_UUID;
    let tombstonedCount = 0;
    for (;;) {
      const tombstonedRows: { id: string }[] = await manager.query(
        TOMBSTONE_SENDER_MESSAGE_PAGE_SQL,
        [userId, cursorId, ERASED_SENDER_MESSAGE_BATCH_SIZE],
      );
      if (tombstonedRows.length === 0) {
        break;
      }
      tombstonedCount += tombstonedRows.length;
      // `RETURNING` has no defined row order, so the next page has to start
      // past the HIGHEST id this one wrote rather than the last one listed. A
      // canonical lowercase uuid compares as text exactly as Postgres compares
      // it as a uuid, so this picks the same row the database would.
      cursorId = tombstonedRows.reduce(
        (highestId, row) => (row.id > highestId ? row.id : highestId),
        cursorId,
      );
      if (tombstonedRows.length < ERASED_SENDER_MESSAGE_BATCH_SIZE) {
        break;
      }
    }

    this.logger.log(
      `Settled messages for account ${userId}: ${tombstonedCount} tombstoned, ` +
        `held in ${tiedConversationIds.length} conversation(s) with an open report`,
    );
  }

  /**
   * Delete every bucket object this member uploaded that nothing references any
   * more, and KEEP the ones a row that outlived the erasure still points at.
   * See step 4 in `eraseAccount` for why that split is the right one.
   *
   * Enumerates the same per-kind prefixes (`<kind>/<userId>/…`) that
   * `StorageService.deleteUserObjects` sweeps, so abandoned presigned uploads
   * with no DB row are still caught. It does not reach objects OTHER members
   * uploaded that happen to depict this person; those are keyed to their own
   * uploader and out of scope.
   *
   * `degraded` is honoured the way every other delete path in the codebase
   * honours it (`StorageMaintenanceService.orphansInBatch`, `MyMediaService`,
   * `AdminMediaService`): a reference set that could not be fully computed is
   * never a green light to delete. The batch is kept instead. Keeping an object
   * too long is recoverable by a later run or the nightly orphan sweep;
   * deleting one a live row needs is permanent.
   *
   * Per-object failures are counted rather than thrown, so one unhappy key
   * cannot leave the rest of a member's uploads behind.
   */
  private async eraseUnreferencedStorageObjects(
    userId: string,
    personaStorageKeys: readonly string[] = [],
    memberAvatarKeys: readonly string[] = [],
  ): Promise<void> {
    // T17: the member's persona-scoped images (read in step 0d) go through
    // the same reference gate: one a handed-over persona still shows is
    // kept, the rest are deleted with their registry rows. SEC-136: so do
    // the member's owner-free avatars (also read in step 0d). One a
    // surviving row still shows is kept WITH its registry row, which goes on
    // serving it with no owner; the rest are deleted and forgotten.
    const objects = [
      ...(await this.storage.listUserObjects(userId)),
      ...[...personaStorageKeys, ...memberAvatarKeys].map((key) => ({
        key,
        size: 0,
        lastModified: null,
      })),
    ];
    if (objects.length === 0) {
      return;
    }

    let deletedCount = 0;
    let retainedCount = 0;
    let failedCount = 0;

    for (
      let start = 0;
      start < objects.length;
      start += REFERENCE_CHECK_BATCH_SIZE
    ) {
      const batch = objects.slice(start, start + REFERENCE_CHECK_BATCH_SIZE);
      const resolution = await this.mediaReferences.resolve(
        batch.map((object) => toBareKey(object.key)),
      );
      if (resolution.degraded) {
        retainedCount += batch.length;
        this.logger.warn(
          `Media-reference resolution degraded while erasing account ${userId}; ` +
            `kept ${batch.length} object(s) rather than risk deleting one a live row still uses.`,
        );
        continue;
      }
      for (const object of batch) {
        if (resolution.references.has(toBareKey(object.key))) {
          retainedCount += 1;
          continue;
        }
        try {
          await this.storage.deleteObjectByKey(object.key);
          if (isPersonaScopedKey(object.key)) {
            await this.dataSource
              .getRepository(PersonaStorageKey)
              .delete({ storageKey: object.key });
          }
          if (isMemberAvatarKey(object.key)) {
            await this.memberStorageKeys.forgetDeletedKeys([object.key]);
          }
          deletedCount += 1;
        } catch (err) {
          failedCount += 1;
          this.logger.error(
            `Could not erase storage object ${object.key} for account ${userId}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
          );
        }
      }
    }

    this.logger.log(
      `Erased ${deletedCount} storage object(s) for account ${userId}; ` +
        `kept ${retainedCount} still referenced by content that outlived the account` +
        (failedCount > 0 ? `; ${failedCount} could not be deleted` : ''),
    );
  }
}
