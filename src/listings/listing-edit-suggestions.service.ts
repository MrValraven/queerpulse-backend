import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { codedErrorBody } from '../common/coded-error';
import { MemberLookup } from '../common/member-ref';
import { DEFAULT_LIST_LIMIT } from '../common/pagination';
import { refuseSelfReview } from '../common/refuse-self-review';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { UserRole } from '../users/entities/user.entity';
import {
  ListingCoManager,
  ListingCoManagerStatus,
} from './entities/listing-co-manager.entity';
import { LISTING_ERROR_CODE } from './listings.constants';
import { CreateEditSuggestionDto } from './dto/create-edit-suggestion.dto';
import { ResolveEditSuggestionDto } from './dto/resolve-edit-suggestion.dto';
import {
  ListingEditSuggestion,
  ListingEditSuggestionStatus,
} from './entities/listing-edit-suggestion.entity';
import { Listing } from './entities/listing.entity';
import {
  ListingModerationAction,
  ListingModerationEvent,
} from './entities/listing-moderation-event.entity';
import {
  isListingReadable,
  listingReadFindWhere,
} from './listing-read-surfaces';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { EditSuggestionDTO, toEditSuggestionDTO } from './listing-response';
import {
  AcceptedSuggestionTarget,
  collectAcceptedSuggestionValueErrors,
  isAcceptedSuggestionValueValid,
  resolveAcceptedSuggestionTarget,
} from './accepted-suggestion-value';
import { isMobileWithoutMeetingPoint } from './listing-mobile-details';
import {
  MAX_ONLINE_NOTE_LENGTH,
  normalizeListingOnlineDetails,
  normalizeOnlineListingUrl,
} from './listing-online-details';

/**
 * The `Listing` property a `suggestion_applied` history row names in
 * `changedFields`. A phone number or website lives inside `social`, so both
 * report that column; the other targets are columns of their own.
 */
const ACCEPTED_SUGGESTION_CHANGED_FIELD: Record<
  AcceptedSuggestionTarget,
  keyof Listing
> = {
  address: 'address',
  phone: 'social',
  website: 'social',
  hoursNote: 'hoursNote',
  tagline: 'tagline',
};

/**
 * How the `suggestion_applied` reason names each target in plain language.
 * The owner reads this reason in their listing history, so it names the field
 * and leaves the value itself out.
 */
const ACCEPTED_SUGGESTION_FIELD_LABEL: Record<
  AcceptedSuggestionTarget,
  string
> = {
  address: 'the address',
  phone: 'the phone number',
  website: 'the website',
  hoursNote: 'the opening-hours note',
  tagline: 'the tagline',
};

/**
 * The 400 for an `address` correction on an online-only listing. Such a
 * listing stores no address (rule 1 of the online write rules), so there is
 * nothing to correct and nothing an accept could safely write.
 */
const ONLINE_ONLY_ADDRESS_MESSAGE =
  'This business is online only, so it has no address to correct.';

/**
 * The 400 for an `address` correction on a mobile listing with no meeting
 * point. Such a listing stores no address (rule 7 of the mobile write rules),
 * the same as an online-only one.
 */
const MOBILE_WITHOUT_MEETING_POINT_ADDRESS_MESSAGE =
  'This business works out and about with no meeting point, so it has no address to correct.';

/**
 * The 400 for a moderator-typed `hours` correction too long for an online-only
 * listing. The correction lands on `onlineDetails.replyNote`, which holds at
 * most 140 characters, and a moderator's own typed value is never cut short.
 */
const ONLINE_ONLY_HOURS_TOO_LONG_MESSAGE = `This business is online only, so an hours correction becomes its reply and dispatch note, which holds at most ${MAX_ONLINE_NOTE_LENGTH} characters.`;

/**
 * The 400 for a moderator-typed `website` correction an online-only listing's
 * main link cannot hold (`normalizeOnlineListingUrl` returns `null` for it).
 */
const ONLINE_ONLY_WEBSITE_MESSAGE =
  'This business is online only, so a website correction becomes its main link, which takes a web address (http or https) with no spaces or backslashes.';

/**
 * SEC-143. The targets a typed replacement value may write only when the
 * resolver is a platform Admin. It mirrors the direct staff edit route,
 * `PATCH /admin/listings/:ref` (`AdminListingsController.update`), which is
 * Admin-only as a whole: every target below is a field its body
 * (`AdminUpdateListingDto`) carries (`address`, `social.phone`,
 * `social.website`, `hoursNote`, `tagline`). A Moderator or a
 * `directory_moderator` grant holder can still accept a suggestion as filed;
 * typing their own value is the same write the direct route keeps for admins.
 * A target added to `AcceptedSuggestionTarget` later is a compile error here
 * until someone decides which side it sits on.
 */
const IS_OVERRIDE_ADMIN_ONLY: Record<AcceptedSuggestionTarget, boolean> = {
  address: true,
  phone: true,
  website: true,
  hoursNote: true,
  tagline: true,
};

export interface ListEditSuggestionsQueryInput {
  status?: ListingEditSuggestionStatus;
}

/** What `submit`/`resolve` hand back to the FE — the FE modal (a later,
 * separate task) needs only the identity + current status, not the full
 * admin-queue shape (`EditSuggestionDTO`) that requires a listing/member
 * join. Mirrors `StorySubmissionsService.create`'s minimal-response shape. */
export interface EditSuggestionResult {
  id: string;
  status: ListingEditSuggestionStatus;
}

/**
 * One admin-queue row: the shared `EditSuggestionDTO` widened with the
 * suggester's typed replacement value, so a moderator sees the exact proposal
 * next to the prose and can judge both before clicking accept.
 *
 * Widened here rather than inside `toEditSuggestionDTO` because this queue is
 * the only surface that serialises a suggestion, and the mapper stays the
 * shared shape other listing responses reference.
 */
export interface EditSuggestionQueueDTO extends EditSuggestionDTO {
  /** `null` when the member reported a problem without proposing a fix. */
  proposedValue: string | null;
}

/**
 * "Suggest an edit" — a non-owner member's proposed correction to a business
 * listing (spec: `field` + free-text `message`), landing in a
 * moderator-reviewable queue. Mirrors `StorySubmissionsService`'s
 * member-submits/staff-reviews shape; kept as its own service (not folded
 * into `ListingsService`) since it owns a distinct entity + resolution model
 * with no overlap with the listing CRUD/moderation methods there.
 */
@Injectable()
export class ListingEditSuggestionsService {
  private readonly logger = new Logger(ListingEditSuggestionsService.name);

  constructor(
    @InjectRepository(Listing) private readonly listings: Repository<Listing>,
    @InjectRepository(ListingEditSuggestion)
    private readonly suggestions: Repository<ListingEditSuggestion>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    @InjectRepository(ListingModerationEvent)
    private readonly moderationEvents: Repository<ListingModerationEvent>,
    @InjectRepository(ListingCoManager)
    private readonly coManagers: Repository<ListingCoManager>,
    private readonly notifications: NotificationsService,
    private readonly adminQueueNotifications: AdminQueueNotificationsService,
    private readonly contentModeration: ContentModerationService,
  ) {}

  /**
   * Keyed by the listing's public `slug`, since this is a non-owner action
   * reached from the `/local/directory/:slug` detail page, which only
   * ever has the `slug` (`ref` is exposed solely on the owner-scoped
   * `ListingDTO`, 403'd for a non-owner). Mirrors
   * `DirectoryService.addReview`'s identical slug-keyed, `Live`-only lookup
   * (`loadLiveOr404` below): a listing the detail page does not open (not
   * live, paused or taken down) has no page to suggest an edit from.
   *
   * Any active member may submit. This is a non-owner correction, so unlike
   * every `:ref` mutation on `ListingsController` there is no `assertOwner`
   * gate here. The one exception: the owner themself is blocked (below),
   * since they can already PATCH the listing directly and a self-suggestion
   * would just be noise in the moderation queue.
   */
  async submit(
    slug: string,
    userId: string,
    dto: CreateEditSuggestionDto,
  ): Promise<EditSuggestionResult> {
    const listing = await this.loadLiveOr404(slug);

    if (listing.ownerId === userId) {
      throw new BadRequestException(
        'You own this listing — edit it directly instead of suggesting a change',
      );
    }

    if (dto.field === 'address' && listing.online) {
      throw new BadRequestException(ONLINE_ONLY_ADDRESS_MESSAGE);
    }
    if (dto.field === 'address' && isMobileWithoutMeetingPoint(listing)) {
      throw new BadRequestException(
        MOBILE_WITHOUT_MEETING_POINT_ADDRESS_MESSAGE,
      );
    }

    // `@IsNotEmpty` only rejects an empty string, not a whitespace-only one
    // (mirrors `ListingsService.replyToReview`'s identical re-check).
    const message = dto.message.trim();
    if (!message) {
      throw new BadRequestException('Message cannot be empty');
    }

    // Already trimmed and already validated against the target column's own
    // create-path rules by `IsValidProposedSuggestionValue` on the DTO. Trimmed
    // again here for the same reason `message` is: the class-transformer step
    // is a property of the HTTP pipeline, and this method is also reachable
    // directly. A blank proposal is stored as `null`, so the column has exactly
    // one representation of "no value proposed".
    const proposedValue = dto.proposedValue?.trim() || null;

    const saved = await this.suggestions.save(
      this.suggestions.create({
        listingId: listing.id,
        suggestedByUserId: userId,
        field: dto.field,
        message,
        proposedValue,
        status: ListingEditSuggestionStatus.Pending,
      }),
    );

    // Tell whoever works the edit-suggestion queue that a suggestion landed.
    // Awaited, but safe to await: `announce` catches everything internally,
    // so a notification failure can never fail the member's submission.
    await this.adminQueueNotifications.announce(
      AdminQueueKey.ListingEditSuggestions,
      saved.id,
    );

    return { id: saved.id, status: saved.status };
  }

  /** Moderator/admin-only (`ListingsController.listEditSuggestions`'s
   * `RolesGuard` gate): every suggestion, optionally filtered by status,
   * newest first — the review queue. Bounded like `ListingsService`'s other
   * admin lists so it can never dump an unbounded table. */
  async listForAdmin(
    query: ListEditSuggestionsQueryInput,
  ): Promise<EditSuggestionQueueDTO[]> {
    const qb = this.suggestions
      .createQueryBuilder('s')
      .orderBy('s.created_at', 'DESC')
      .take(DEFAULT_LIST_LIMIT);
    if (query.status) {
      qb.andWhere('s.status = :status', { status: query.status });
    }

    const rows = await qb.getMany();
    if (!rows.length) return [];

    const listingIds = [...new Set(rows.map((row) => row.listingId))];
    const listings = await this.listings.find({
      where: { id: In(listingIds) },
    });
    const listingById = new Map(
      listings.map((listing) => [listing.id, listing]),
    );

    const userIds = rows
      .map((row) => row.suggestedByUserId)
      .filter((id): id is string => id !== null);
    const refs = await new MemberLookup(this.profiles).byUserIds(userIds, {
      inactive: 'include',
    });

    // A suggestion whose listing has since been hard-deleted has nothing left
    // to render a queue row against — skip it rather than throw, since the
    // FK is `ON DELETE CASCADE` and this should be unreachable in practice.
    return rows
      .map((row): EditSuggestionQueueDTO | null => {
        const listing = listingById.get(row.listingId);
        if (!listing) return null;
        return {
          ...toEditSuggestionDTO(
            row,
            listing,
            row.suggestedByUserId
              ? (refs.get(row.suggestedByUserId) ?? null)
              : null,
          ),
          proposedValue: row.proposedValue,
        };
      })
      .filter((dto): dto is EditSuggestionQueueDTO => dto !== null);
  }

  /** Moderator/admin-only (`AdminListingsController.resolveEditSuggestion`'s
   * `RolesOrStaffGuard` gate): accept or dismiss a pending suggestion.
   *
   * SEC-143. A suggestion is decided once. A row that is no longer `pending`
   * answers 409 `EDIT_SUGGESTION_ALREADY_DECIDED`, and the status write is a
   * conditional UPDATE on `status = 'pending'`, so two reviewers racing on
   * the same row cannot both apply a value: the second one's UPDATE matches
   * no row and gets the same 409. The resolver may not be the member who
   * filed it (`EDIT_SUGGESTION_SELF_REVIEW`), nor the listing's owner or an
   * active co-manager (`EDIT_SUGGESTION_OWN_LISTING`), and a typed `value`
   * needs the Admin account tier (`EDIT_SUGGESTION_OVERRIDE_NEEDS_ADMIN`, see
   * `IS_OVERRIDE_ADMIN_ONLY`).
   *
   * Accepting used to only flip this row's own status — the listing itself
   * never changed and the owner was never told. It now also applies the
   * correction (where there's a safe column to apply it to) and notifies the
   * owner, best-effort, AFTER this row's own status commits — see
   * `applyAcceptedBestEffort`. A failure there must never surface as if the
   * accept/dismiss itself failed.
   *
   * Which value gets written, highest precedence first:
   *
   *   1. `dto.value`, the moderator's explicit override. They are looking at
   *      the listing and the proposal side by side, so their deliberate typed
   *      correction outranks anything the row carries.
   *   2. `suggestion.proposedValue`, the suggester's typed replacement. This is
   *      the one-click case: a moderator who agrees with the proposal accepts
   *      with an empty body and it is written as it stands, with nobody
   *      retyping it.
   *   3. `suggestion.message`, the prose. The long-standing fallback for rows
   *      filed before proposals existed, and for members who describe the fix
   *      in the message instead of typing it into the field.
   *
   * A moderator override is checked BEFORE anything is mutated, and a bad one
   * is a 400 rather than a silent skip. That is the one place this method
   * refuses outright, and deliberately so: the best-effort silence downstream
   * exists because a member's unconstrained prose must not be able to jam a
   * queue row, while a moderator who typed a value and saw nothing happen
   * cannot tell "applied" from "discarded" and can simply retry. */
  async resolve(
    id: string,
    moderatorUserId: string,
    dto: ResolveEditSuggestionDto,
    // The resolver's ACCOUNT TIER, read off the authenticated user
    // (`CurrentUserData.role`). A `directory_moderator` grant holder is a
    // plain member here.
    moderatorRole: string,
  ): Promise<EditSuggestionResult> {
    const suggestion = await this.suggestions.findOne({ where: { id } });
    if (!suggestion) {
      throw new NotFoundException('Edit suggestion not found');
    }
    if (suggestion.status !== ListingEditSuggestionStatus.Pending) {
      throw this.alreadyDecided();
    }

    await this.refuseStakeholderResolver(suggestion, moderatorUserId);

    const moderatorValue = dto.value?.trim() || null;
    if (moderatorValue !== null) {
      this.assertModeratorValueApplicable(
        suggestion,
        dto.status,
        moderatorValue,
      );
      this.assertOverrideAllowedForRole(suggestion, moderatorRole);
      await this.assertModeratorValueFitsOnlineListing(
        suggestion,
        moderatorValue,
      );
    }

    const decidedStatus =
      dto.status === 'accepted'
        ? ListingEditSuggestionStatus.Accepted
        : ListingEditSuggestionStatus.Dismissed;
    const resolvedAt = new Date();

    // Conditional on the row still being pending, so a second reviewer who
    // loaded it before the first one's decision landed matches nothing here.
    const decision = await this.suggestions.update(
      { id: suggestion.id, status: ListingEditSuggestionStatus.Pending },
      {
        status: decidedStatus,
        resolvedAt,
        resolvedByUserId: moderatorUserId,
      },
    );
    if (!decision.affected) {
      throw this.alreadyDecided();
    }

    suggestion.status = decidedStatus;
    suggestion.resolvedAt = resolvedAt;
    suggestion.resolvedByUserId = moderatorUserId;
    const saved = suggestion;

    if (saved.status === ListingEditSuggestionStatus.Accepted) {
      await this.applyAcceptedBestEffort(
        saved,
        moderatorValue,
        moderatorUserId,
      );
    }

    return { id: saved.id, status: saved.status };
  }

  /** The 409 for a suggestion somebody already accepted or dismissed. */
  private alreadyDecided(): ConflictException {
    return new ConflictException(
      codedErrorBody(
        LISTING_ERROR_CODE.EDIT_SUGGESTION_ALREADY_DECIDED,
        'This suggestion has already been accepted or dismissed.',
      ),
    );
  }

  /**
   * SEC-143. Staff review exists so that a second person decides. Whoever
   * filed the suggestion never resolves it, and neither does the listing's
   * owner or an active co-manager, who would be approving a change to their
   * own business page. Two codes, so the reviewer reads which of the two
   * applies to them.
   */
  private async refuseStakeholderResolver(
    suggestion: ListingEditSuggestion,
    moderatorUserId: string,
  ): Promise<void> {
    refuseSelfReview(
      moderatorUserId,
      [suggestion.suggestedByUserId],
      LISTING_ERROR_CODE.EDIT_SUGGESTION_SELF_REVIEW,
      'You suggested this edit, so another reviewer has to decide it.',
    );
    const listing = await this.listings.findOne({
      where: { id: suggestion.listingId },
    });
    const activeCoManagers = await this.coManagers.find({
      where: {
        listingId: suggestion.listingId,
        status: ListingCoManagerStatus.Active,
      },
      select: { userId: true },
    });
    refuseSelfReview(
      moderatorUserId,
      [
        listing?.ownerId,
        ...activeCoManagers.map((coManager) => coManager.userId),
      ],
      LISTING_ERROR_CODE.EDIT_SUGGESTION_OWN_LISTING,
      'You run this listing, so another reviewer has to decide edits to it.',
    );
  }

  /**
   * SEC-143. A typed replacement value on an Admin-only target needs the
   * Admin account tier, the same tier the direct staff edit route asks for.
   * Runs after `assertModeratorValueApplicable`, so the target is known to
   * have a column.
   */
  private assertOverrideAllowedForRole(
    suggestion: ListingEditSuggestion,
    moderatorRole: string,
  ): void {
    const target = resolveAcceptedSuggestionTarget(suggestion.field);
    if (target === null || !IS_OVERRIDE_ADMIN_ONLY[target]) return;
    if ((moderatorRole as UserRole) === UserRole.Admin) return;
    throw new ForbiddenException(
      codedErrorBody(
        LISTING_ERROR_CODE.EDIT_SUGGESTION_OVERRIDE_NEEDS_ADMIN,
        'Only an admin can type a replacement value for this field. Accept the suggestion as filed, or ask an admin.',
      ),
    );
  }

  /**
   * Rejects a moderator override that could never be written, before `resolve`
   * mutates anything. Three ways it fails, each answered with the reason:
   * dismissing writes nothing at all, `other` (and any future picker entry with
   * no column behind it yet) has nowhere to write to, and a value that breaks
   * the target column's own create-path rules is the very thing
   * `accepted-suggestion-value.ts` exists to keep out of the table.
   */
  private assertModeratorValueApplicable(
    suggestion: ListingEditSuggestion,
    requestedStatus: ResolveEditSuggestionDto['status'],
    moderatorValue: string,
  ): void {
    if (requestedStatus !== 'accepted') {
      throw new BadRequestException(
        'A replacement value only applies when accepting a suggestion. ' +
          'Dismissing one leaves the listing untouched.',
      );
    }

    const target = resolveAcceptedSuggestionTarget(suggestion.field);
    if (target === null) {
      throw new BadRequestException(
        `The "${suggestion.field}" bucket has no listing column a replacement ` +
          'value can be written to. Accept it without a value and edit the ' +
          'listing directly.',
      );
    }

    const constraintFailures = collectAcceptedSuggestionValueErrors(
      target,
      moderatorValue,
    );
    if (constraintFailures.length > 0) {
      throw new BadRequestException(
        `That value is not valid for "${suggestion.field}": ` +
          constraintFailures.join('; '),
      );
    }
  }

  /**
   * Rejects a moderator override an online-only listing could not take as
   * typed, before `resolve` mutates anything. A moderator who typed a value
   * and saw nothing happen (or saw it cut short) cannot tell applied from
   * discarded, so each case is a 400. Such a listing stores no address, its
   * hours correction lands on the reply note (at most 140 characters), and
   * its website correction lands on the main link, which takes only what
   * `normalizeOnlineListingUrl` stores (see `applyAcceptedBestEffort`).
   */
  private async assertModeratorValueFitsOnlineListing(
    suggestion: ListingEditSuggestion,
    moderatorValue: string,
  ): Promise<void> {
    const target = resolveAcceptedSuggestionTarget(suggestion.field);
    if (
      target !== 'address' &&
      target !== 'hoursNote' &&
      target !== 'website'
    ) {
      return;
    }
    const listing = await this.listings.findOne({
      where: { id: suggestion.listingId },
    });
    if (!listing) return;
    if (target === 'address' && isMobileWithoutMeetingPoint(listing)) {
      throw new BadRequestException(
        MOBILE_WITHOUT_MEETING_POINT_ADDRESS_MESSAGE,
      );
    }
    if (!listing.online) return;
    if (target === 'address') {
      throw new BadRequestException(ONLINE_ONLY_ADDRESS_MESSAGE);
    }
    if (
      target === 'hoursNote' &&
      Array.from(moderatorValue).length > MAX_ONLINE_NOTE_LENGTH
    ) {
      throw new BadRequestException(ONLINE_ONLY_HOURS_TOO_LONG_MESSAGE);
    }
    if (
      target === 'website' &&
      normalizeOnlineListingUrl(moderatorValue) === null
    ) {
      throw new BadRequestException(ONLINE_ONLY_WEBSITE_MESSAGE);
    }
  }

  /**
   * Writes an accepted correction onto the actual `Listing` row and notifies
   * the owner. Best-effort (mirrors `ListingsService.notifyApprovedBestEffort`
   * exactly): the suggestion's own status flip has already committed by the
   * time this runs, so a lookup/save/notify failure here must not undo or
   * appear to undo that decision.
   *
   * Only 3 of the 7 `EDIT_SUGGESTION_FIELDS` map onto a plain string column
   * the free-text `message` can be applied to: `address` ->
   * `Listing.address`, `phone`/`website` -> the matching key in
   * `Listing.social`. `hours` has no safe auto-apply target — `Listing.hours`
   * is a structured per-weekday interval map (`ListingDayHours`), and a
   * free-text correction can't become that shape without a human parsing it,
   * so it lands on the adjoining free-text `hoursNote` column instead (which
   * exists for exactly this: a plain-text clarification shown next to the
   * hours grid). On an online-only listing an `hours` correction lands on
   * `onlineDetails.replyNote` (first 140 characters), the note that takes the
   * hours' place there, and a `website` correction lands on
   * `onlineDetails.mainLink` as well as `social.website`, since the main link
   * is that listing's Visit action.
   * `description` has no dedicated column at all; the closest
   * fit is `tagline` (the detail page's own pull-quote copy), not `blurb`,
   * which is DB-capped at 140 chars and would reject a longer correction
   * outright. `other` is an intentional catch-all with no column to target —
   * accepting it still resolves the queue row and still notifies the owner
   * with the suggested message, it just leaves every listing column
   * untouched (there's nothing safe to overwrite). `attributes` is a
   * no-column bucket like `other`: a list of facts has no single replacement
   * value, so accepting it resolves the row and notifies the owner in the
   * same way, leaving every column as it was.
   *
   * BE-HSG-04: the value is NEVER written verbatim any more. Every target runs
   * through `isAcceptedSuggestionValueValid`, which re-applies that column's
   * own create-path rules, most importantly the real `@IsSafeExternalUrl()`
   * decorator on `website`. The create path carries that decorator precisely so
   * a `javascript:`/`data:` URL can never be stored, and this path used to
   * bypass it entirely: `message` is 2000 chars of unvalidated free text, so a
   * phishing or scripting URL, or a 2000-char blob in the `address` a map pin
   * and JSON-LD are built from, reached the members-only detail page (served
   * `private, no-store`, so no shared cache holds a copy) the moment a
   * moderator clicked accept on a plausible-looking row.
   *
   * A rejected value skips the column write and is logged; the queue row still
   * resolves and the owner is still notified with the raw message, so the
   * moderator's own decision stands and a human can follow up. Refusing the
   * accept outright would instead leave the row stuck in the queue forever.
   * An `address` correction for a listing that has gone online-only since it
   * was filed takes the same path: an online-only listing stores no address,
   * so nothing is written (`submit` refuses new ones outright).
   *
   * `moderatorValue` is the override from the resolve body, already checked
   * against this suggestion's target in `assertModeratorValueApplicable`, or
   * `null` when the moderator accepted as-is. It outranks the suggester's
   * `proposedValue`, which in turn outranks the prose `message`. See
   * `resolve`'s doc comment for why that order. Whichever value wins still runs
   * through `isAcceptedSuggestionValueValid` below: a proposal was validated at
   * submit time, but the rules can be tightened between submit and accept, and
   * the check protecting the column belongs next to the write.
   *
   * A value that is actually written also records a `suggestion_applied`
   * history row with `moderatorUserId` as its actor (see
   * `saveAppliedCorrection`). The rejected-value branch and a field with no
   * column write nothing, so the owner's history lists only real changes.
   */
  private async applyAcceptedBestEffort(
    suggestion: ListingEditSuggestion,
    moderatorValue: string | null,
    moderatorUserId: string,
  ): Promise<void> {
    try {
      const listing = await this.listings.findOne({
        where: { id: suggestion.listingId },
      });
      // Hard-deleted since the suggestion was filed — nothing left to
      // correct or notify about.
      if (!listing) return;

      // The suggestion's `field` resolved to the column the value actually
      // lands on. `null` is 'other' (or any future field): no column to apply
      // to, so nothing is overwritten and the owner still gets notified below
      // with the raw message.
      const target = resolveAcceptedSuggestionTarget(suggestion.field);

      if (target !== null) {
        const valueToWrite =
          moderatorValue ?? suggestion.proposedValue ?? suggestion.message;

        if (!isAcceptedSuggestionValueValid(target, valueToWrite)) {
          this.logger.warn(
            `Edit suggestion ${suggestion.id} was accepted but not applied: ` +
              `the suggested value fails the validation the create path ` +
              `enforces on "${target}". Listing ${listing.ref} left unchanged.`,
          );
        } else if (target === 'address' && listing.online) {
          // The listing went online-only after the suggestion was filed, so
          // it stores no address and this correction no longer applies. Same
          // handling as a value that fails validation: no write, no history
          // row, the queue row still resolves and the owner is still told.
          this.logger.warn(
            `Edit suggestion ${suggestion.id} was accepted but not applied: ` +
              `listing ${listing.ref} is online only and stores no address.`,
          );
        } else if (
          target === 'address' &&
          isMobileWithoutMeetingPoint(listing)
        ) {
          // A mobile listing with no meeting point stores no address either,
          // so the correction has nowhere to land: no write, no history row,
          // the queue row still resolves and the owner is still told.
          this.logger.warn(
            `Edit suggestion ${suggestion.id} was accepted but not applied: ` +
              `listing ${listing.ref} works out and about with no meeting point and stores no address.`,
          );
        } else if (target === 'phone') {
          listing.social = { ...listing.social, phone: valueToWrite };
          await this.saveAppliedCorrection(listing, target, moderatorUserId);
        } else if (target === 'website' && listing.online) {
          // An online-only listing's Visit action is its main link, so a
          // corrected website lands there (keeping the link's kind, or
          // `website` when it had none) and in `social` beside it. A value the
          // main link cannot hold takes the invalid-value path above: no
          // write, no history row, the owner still told.
          const mainLinkUrl = normalizeOnlineListingUrl(valueToWrite);
          if (mainLinkUrl === null) {
            this.logger.warn(
              `Edit suggestion ${suggestion.id} was accepted but not applied: ` +
                `the suggested website is no main link listing ` +
                `${listing.ref} can hold.`,
            );
          } else {
            const currentDetails = normalizeListingOnlineDetails(
              listing.onlineDetails,
            );
            listing.onlineDetails = normalizeListingOnlineDetails({
              ...currentDetails,
              mainLink: {
                url: mainLinkUrl,
                kind: currentDetails.mainLink?.kind ?? 'website',
              },
            });
            listing.social = { ...listing.social, website: valueToWrite };
            await this.saveAppliedCorrection(listing, target, moderatorUserId, {
              changedFields: ['onlineDetails', 'social'],
              label: 'the main link and the website',
            });
          }
        } else if (target === 'website') {
          listing.social = { ...listing.social, website: valueToWrite };
          await this.saveAppliedCorrection(listing, target, moderatorUserId);
        } else if (target === 'hoursNote' && listing.online) {
          // An online-only listing shows no opening hours: its "when you
          // reply and dispatch" note stands in their place, so a corrected
          // hours line belongs there, cut to that note's 140 characters by
          // the normaliser. `hoursNote` is left as it was.
          listing.onlineDetails = normalizeListingOnlineDetails({
            ...normalizeListingOnlineDetails(listing.onlineDetails),
            replyNote: valueToWrite,
          });
          await this.saveAppliedCorrection(listing, target, moderatorUserId, {
            changedFields: ['onlineDetails'],
            label: 'the reply and dispatch note',
          });
        } else {
          // 'address' | 'hoursNote' | 'tagline' — all plain string columns.
          listing[target] = valueToWrite;
          await this.saveAppliedCorrection(listing, target, moderatorUserId);
        }
      }

      // A NULL `ownerId` is an entry whose owner erased their account
      // (`SetNullContentAuthorFksOnUserErasure1794610000000`); the suggestion
      // still applies to the venue, there is just nobody to tell about it.
      if (listing.ownerId === null) return;
      await this.notifications.create(
        listing.ownerId,
        NotificationType.ListingEditSuggestionAccepted,
        {
          source: 'listing',
          listingSlug: listing.slug,
          field: suggestion.field,
        },
      );
    } catch {
      // Intentionally ignored — the suggestion's own accept already
      // committed; a failure here must not surface to the moderator as if
      // the accept itself failed.
    }
  }

  /**
   * Saves a listing an accepted suggestion just corrected together with its
   * `suggestion_applied` history row, in one transaction so the owner's
   * history can never show a change the listing does not carry (or the
   * reverse). The actor is the moderator who accepted; `fromStatus`/`toStatus`
   * stay null because a correction moves no moderation state.
   */
  private async saveAppliedCorrection(
    listing: Listing,
    target: AcceptedSuggestionTarget,
    moderatorUserId: string,
    // Where the value landed, when that differs from the target's own column
    // (an online-only listing's hours correction lands on its reply note, its
    // website correction on its main link and in `social`).
    landing: { changedFields: (keyof Listing)[]; label: string } = {
      changedFields: [ACCEPTED_SUGGESTION_CHANGED_FIELD[target]],
      label: ACCEPTED_SUGGESTION_FIELD_LABEL[target],
    },
  ): Promise<void> {
    await this.listings.manager.transaction(async (manager) => {
      await manager.withRepository(this.listings).save(listing);
      await manager.withRepository(this.moderationEvents).save({
        listingId: listing.id,
        actorId: moderatorUserId,
        action: ListingModerationAction.SuggestionApplied,
        fromStatus: null,
        toStatus: null,
        reason: `A moderator applied a suggested correction to ${landing.label}.`,
        changedFields: landing.changedFields,
      });
    });
  }

  /** The `editSuggestion` row of `LISTING_READ_SURFACES`: it mirrors the live,
   * shown and takedown facts of `DirectoryService.loadLiveOr404` (the
   * `listingDetail` row). Live and shown run in the find, the takedown on the
   * loaded row, and a taken-down listing answers the same 404 as a missing
   * one. Kept file-local, as `ListingsService.loadOr404` (by `ref`) is.
   *
   * Suggestions come from the detail page, so a listing that page 404s has to
   * 404 here too: a member cannot be suggesting an edit to a listing they
   * have no way of reading. */
  private async loadLiveOr404(slug: string): Promise<Listing> {
    const listing = await this.listings.findOne({
      where: { slug, ...listingReadFindWhere('editSuggestion') },
    });
    if (
      !listing ||
      !(await isListingReadable(
        this.contentModeration,
        'editSuggestion',
        listing,
      ))
    ) {
      throw new NotFoundException('Listing not found');
    }
    return listing;
  }
}
