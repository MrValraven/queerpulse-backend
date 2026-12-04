import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, QueryFailedError, Repository } from 'typeorm';
import { toImageUrl, toImageUrlByReference } from '../common/image-url';
import { toVisibleAvatarUrl } from '../common/member-ref';
import { Company } from '../companies/entities/company.entity';
import { CompanyTeamMember } from '../companies/entities/company-team-member.entity';
import {
  ListingCoManager,
  ListingCoManagerStatus,
} from '../listings/entities/listing-co-manager.entity';
import { Listing, ListingStatus } from '../listings/entities/listing.entity';
import { listingReadSql } from '../listings/listing-read-surfaces';
import {
  listingCoverPhotoReference,
  listingGalleryPhotoReference,
} from '../storage/public-media-reference';
import { SubprofileMember } from '../subprofiles/entities/subprofile-member.entity';
import {
  Subprofile,
  SubprofileLinkVisibility,
  SubprofileStatus,
} from '../subprofiles/entities/subprofile.entity';
import type { SubprofileKind } from '../subprofiles/subprofile-kinds';
import { ConversationParticipant } from '../messaging/entities/conversation-participant.entity';
import { countUnreadConversationsByIdentity } from '../messaging/unread-conversations-query';
import {
  OFFICIAL_MAILBOX_DISPLAY_NAME,
  OFFICIAL_MAILBOX_STAFF_ROLES,
} from '../official-messages/official-messages.constants';
import { Profile } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import { MailboxSummaryDto, toMailboxSummary } from './dto/mailbox-summary.dto';
import { IdentityStaffPreference } from './entities/identity-staff-preference.entity';
import {
  Identity,
  IdentityKind,
  IdentityOwnerColumn,
  isOwnedIdentityKind,
  OwnedIdentityKind,
  ownerColumnForKind,
} from './entities/identity.entity';

/**
 * The identity's own name, handle and avatar, resolved from whichever entity
 * actually owns those fields for its kind (`Profile`/`Listing`/`Subprofile`/
 * `Company`). See `IdentitiesService.describeIdentities` for how each kind's
 * fields were chosen.
 */
export interface IdentityDescription {
  displayName: string;
  handle: string | null;
  avatarUrl: string | null;
  /** The persona's craft, set on every `Subprofile` description and absent
   *  on every other kind, so a reader can title a persona still named after
   *  its profession as "Owner Name | Craft". */
  personaKind?: SubprofileKind;
  /** The persona owner's `firstName lastName`, present only for a LINKED
   *  persona whose owner name composes to something non-blank. An unlinked
   *  persona never carries it, so it never reveals who is behind it. */
  personaOwnerName?: string;
}

/**
 * The one filter that makes a listing co-manager staff of the listing's
 * mailbox. Both directions of the staffing question read it: "who staffs
 * this listing" (`staffUserIds`) and "which listings does this member
 * staff" (`listMailboxesFor`), so the switcher never offers a mailbox the
 * send path would refuse, and never leaves out one it would accept. Persona
 * co-owners and company team members carry no status and need no filter.
 */
const ACTIVE_LISTING_CO_MANAGER = {
  status: ListingCoManagerStatus.Active,
} as const;

/**
 * How `staffUserIds` reads the staff source. Both fields are optional, and
 * with neither the read is exactly what it has always been: plain reads on
 * this service's own repositories, outside any transaction.
 */
export interface StaffReadOptions {
  /** Read through a caller's open transaction, so the staff set includes the
   * transaction's own uncommitted writes (an ownership transfer, a seat
   * revocation) and matches the seats the same transaction reads. */
  manager?: EntityManager;
  /**
   * Take a FOR SHARE lock on the staff source rows, held until the caller's
   * transaction ends. Honoured only with `manager`: outside a transaction the
   * lock would be released as soon as the read returned. The order is the
   * one every application writer already uses, so no lock cycle can form
   * with them. Account erasure is the exception: its `users` delete fires
   * foreign key cascades in no fixed order, and one can lock a listing's
   * co-manager rows before the listing row. Postgres then aborts one side
   * as a deadlock: the sweep counts that identity as failed and retries it
   * on its next run, and the deletion processor retries on its next tick.
   * The order:
   *  - a listing: the listing row, then EVERY `listing_co_managers` row of
   *    it whatever its status (an `invited` row turning `active` is a staff
   *    change too). `inviteToLoadedListing` and an ownership transfer take
   *    the listing first and the seats second; `endSeat` and
   *    `respondToInvite` lock one seat row and never the listing.
   *  - a persona: the persona row, which `leave`, `removeMember` and the
   *    invite `accept` lock FOR UPDATE before they touch the roster.
   *  - a company: nothing, since its team is written only at creation.
   * FOR SHARE conflicts with those writers' locks, so whichever side runs
   * second reads what the first one committed.
   */
  shouldLockStaffSource?: boolean;
}

/** Task 15: one mailbox a member staffs, before its identity row is read. */
interface StaffedMailbox {
  kind: OwnedIdentityKind;
  ownerEntityId: string;
  isOwner: boolean;
}

/** Task 15: the switcher's order after the profile mailbox, which leads. */
const MAILBOX_KIND_ORDER: ReadonlyArray<IdentityKind> = [
  IdentityKind.Profile,
  IdentityKind.Listing,
  IdentityKind.Subprofile,
  IdentityKind.Company,
  IdentityKind.Official,
];

/** Postgres `unique_violation`. */
const UNIQUE_VIOLATION = '23505';

/**
 * Owns two questions and nothing else: which humans may act for an identity,
 * and which identity a given thing is. Every authorization decision about
 * acting as a business goes through here, so the rules live in one file.
 */
@Injectable()
export class IdentitiesService {
  /** Resolved once per process; the QueerPulse Team row never changes. */
  private officialIdentityId: string | null = null;

  constructor(
    @InjectRepository(Identity)
    private readonly identities: Repository<Identity>,
    @InjectRepository(Listing)
    private readonly listings: Repository<Listing>,
    @InjectRepository(ListingCoManager)
    private readonly listingCoManagers: Repository<ListingCoManager>,
    @InjectRepository(Subprofile)
    private readonly subprofiles: Repository<Subprofile>,
    @InjectRepository(SubprofileMember)
    private readonly subprofileMembers: Repository<SubprofileMember>,
    @InjectRepository(Company)
    private readonly companies: Repository<Company>,
    @InjectRepository(CompanyTeamMember)
    private readonly companyTeamMembers: Repository<CompanyTeamMember>,
    // Only `describeIdentities` reads this: a `Profile`-kind identity's
    // display fields live on the member's own profile row, the same row
    // every other messaging read path already resolves a profile author
    // summary from.
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    // Only `listMailboxesFor` reads this, for the member's own seats in each
    // mailbox (`countUnreadConversationsByIdentity`) and for whether a draft
    // persona has any thread (`withoutNeverPublishedPersonas`).
    @InjectRepository(ConversationParticipant)
    private readonly participants: Repository<ConversationParticipant>,
    // Task 20: only `listMailboxesFor` reads this, for the caller's own
    // `shouldAllowMyName` on every mailbox it lists, in one query.
    @InjectRepository(IdentityStaffPreference)
    private readonly preferences: Repository<IdentityStaffPreference>,
    // Only the QueerPulse Team mailbox reads this: its staff are the active
    // accounts holding a role in `OFFICIAL_MAILBOX_STAFF_ROLES`.
    @InjectRepository(User)
    private readonly users: Repository<User>,
  ) {}

  async getById(identityId: string): Promise<Identity | null> {
    return this.identities.findOne({ where: { id: identityId } });
  }

  /**
   * Batched `getById`: every identity in `identityIds` in ONE query, for a
   * caller rendering a page of conversations that must not turn "which
   * identity is this" into a per-row lookup. A thread carries at most a
   * handful of distinct identities, but a full inbox page carries one for
   * every row, so a per-row `getById` would grow with page size the same way
   * the per-message attribution lookup this pairs with used to. Order is not
   * guaranteed to match `identityIds`; a caller that needs a specific
   * identity keys the result by `id` itself.
   */
  async getByIds(identityIds: string[]): Promise<Identity[]> {
    const uniqueIdentityIds = [...new Set(identityIds)];
    if (uniqueIdentityIds.length === 0) {
      return [];
    }
    return this.identities.find({ where: { id: In(uniqueIdentityIds) } });
  }

  /**
   * The ids among `listingRows` whose listing the public can see (live, shown
   * by its owner, under no takedown: the `identityAvatar` row of
   * `LISTING_READ_SURFACES`, the facts the
   * team reads and `DirectoryService.loadLiveOr404` apply) and that carry a
   * photo to show. One query, and none at all when no row passes the cheap
   * column checks or none has a photo, since a listing with no photo has no
   * avatar either way.
   */
  private async publicListingIdsWithPhoto(
    listingRows: Listing[],
  ): Promise<Set<string>> {
    const candidateIds = listingRows
      .filter(
        (listing) =>
          listing.status === ListingStatus.Live &&
          !listing.isHiddenByOwner &&
          Boolean(
            listing.coverPhoto?.image || listing.photoGallery?.[0]?.image,
          ),
      )
      .map((listing) => listing.id);
    if (candidateIds.length === 0) {
      return new Set();
    }
    const visibleRows = await this.listings.query<{ id: string }[]>(
      `SELECT "listing"."id"
         FROM "listings" "listing"
        WHERE "listing"."id" = ANY($1::uuid[])
          AND ${listingReadSql('identityAvatar', 'listing')}`,
      [candidateIds],
    );
    return new Set(visibleRows.map((row) => row.id));
  }

  /**
   * The identity's own display name, handle and avatar, batched by kind: one
   * query to learn each identity's kind and owner row, then at most one
   * further query per kind actually present in `identityIds` (two for
   * `Subprofile` when a linked persona is present; never one per
   * identity), the same fixed-cost shape `buildStaffNameResolver` uses for
   * staff attribution. A thread's or page's mix of senders is at most the
   * four kinds `IdentityKind` has, so this never grows with message or page
   * count.
   *
   * Column choices, one per kind:
   * - `Profile`: `firstName`/`lastName` joined for `displayName`, `slug` for
   *   `handle`, and `avatarUrl` through `toVisibleAvatarUrl` so a member who
   *   hid their photo stays hidden here too, mirroring `authorSummaryFrom`
   *   exactly (the same fields the existing profile-author path already
   *   uses).
   * - `Listing`: `name` for `displayName`, `slug` for `handle`, and the
   *   cover photo when the owner picked one, else `photoGallery[0].image`,
   *   for `avatarUrl`, addressed by the listing's opaque reference
   *   (`toImageUrlByReference`): the avatar reaches customers in messages,
   *   gateway frames and exports, and a member storage key names its
   *   uploader. The legacy
   *   `photos`/`alt` columns are explicitly documented on the entity as not
   *   the source of truth for "what photos does this listing have";
   *   `photoGallery` is.
   * - `Subprofile`: `displayName` for `displayName`, `handle` for `handle`
   *   (nullable: a linked, unpublished persona may carry no global handle,
   *   only the nested `slug`, which is not independently routable without
   *   its owner's own username, so `handle` stays null, leaving the caller
   *   to fall back on its own generic label), `avatarUrl`
   *   resolved through `toImageUrl`. `personaKind` is the persona's `kind`
   *   on every one. `personaOwnerName` is the owner's `firstName`/`lastName`
   *   joined, set only for a LINKED persona whose joined name is non-blank,
   *   mirroring the directory card's linked-only `ownerName`. It costs one
   *   more batched `Profile` read over the linked personas' owners, run
   *   after the subprofile rows are known and skipped when none is linked,
   *   so an unlinked persona's owner is never resolved at all.
   * - `Company`: `nameText` for `displayName`, `slug` for `handle`.
   *   `avatarUrl` is always null: `Company` carries no avatar or logo
   *   column today (only `slug`, `nameText` and `tagline`), so this null is
   *   the complete, correct answer for a `Company` for as long as that
   *   stays true.
   *
   * An identity absent from `identities` entirely, or one whose owner row
   * (the listing/subprofile/company/profile it points at) has since
   * vanished, is simply absent from the returned map. Every caller must
   * treat a missing entry as "show the mailbox with no display data
   * available" and assume nothing about which ids it asked for come back.
   */
  async describeIdentities(
    identityIds: string[],
  ): Promise<Map<string, IdentityDescription>> {
    const uniqueIdentityIds = [...new Set(identityIds)];
    const result = new Map<string, IdentityDescription>();
    if (uniqueIdentityIds.length === 0) {
      return result;
    }
    const identities = await this.identities.find({
      where: { id: In(uniqueIdentityIds) },
    });

    const profileIdentities = identities.filter(
      (identity): identity is Identity & { userId: string } =>
        identity.kind === IdentityKind.Profile && identity.userId !== null,
    );
    const listingIdentities = identities.filter(
      (identity): identity is Identity & { listingId: string } =>
        identity.kind === IdentityKind.Listing && identity.listingId !== null,
    );
    const subprofileIdentities = identities.filter(
      (identity): identity is Identity & { subprofileId: string } =>
        identity.kind === IdentityKind.Subprofile &&
        identity.subprofileId !== null,
    );
    const companyIdentities = identities.filter(
      (identity): identity is Identity & { companyId: string } =>
        identity.kind === IdentityKind.Company && identity.companyId !== null,
    );

    const [profileRows, listingRows, subprofileRows, companyRows] =
      await Promise.all([
        profileIdentities.length
          ? this.profiles.find({
              where: {
                userId: In(
                  profileIdentities.map((identity) => identity.userId),
                ),
              },
            })
          : Promise.resolve([]),
        listingIdentities.length
          ? this.listings.find({
              where: {
                id: In(listingIdentities.map((identity) => identity.listingId)),
              },
            })
          : Promise.resolve([]),
        subprofileIdentities.length
          ? this.subprofiles.find({
              where: {
                id: In(
                  subprofileIdentities.map((identity) => identity.subprofileId),
                ),
              },
            })
          : Promise.resolve([]),
        companyIdentities.length
          ? this.companies.find({
              where: {
                id: In(companyIdentities.map((identity) => identity.companyId)),
              },
            })
          : Promise.resolve([]),
      ]);

    // The QueerPulse Team is the platform's own name, with no handle to
    // route to and no avatar of its own (the client draws the app icon).
    for (const identity of identities) {
      if (identity.kind === IdentityKind.Official) {
        result.set(identity.id, {
          displayName: OFFICIAL_MAILBOX_DISPLAY_NAME,
          handle: null,
          avatarUrl: null,
        });
      }
    }

    const profileByUserId = new Map(profileRows.map((p) => [p.userId, p]));
    for (const identity of profileIdentities) {
      const profile = profileByUserId.get(identity.userId);
      if (!profile) {
        continue;
      }
      result.set(identity.id, {
        displayName: `${profile.firstName} ${profile.lastName}`.trim(),
        handle: profile.slug,
        avatarUrl: toVisibleAvatarUrl(profile),
      });
    }

    const listingById = new Map(listingRows.map((l) => [l.id, l]));
    const publicListingIds = await this.publicListingIdsWithPhoto(listingRows);
    for (const identity of listingIdentities) {
      const listing = listingById.get(identity.listingId);
      if (!listing) {
        continue;
      }
      result.set(identity.id, {
        displayName: listing.name,
        handle: listing.slug,
        // A listing the public cannot see gets no avatar: its photo
        // reference answers 404 then, and the client draws the initials.
        avatarUrl: !publicListingIds.has(listing.id)
          ? null
          : listing.coverPhoto?.image
            ? toImageUrlByReference(
                listing.coverPhoto.image,
                listingCoverPhotoReference(listing.id),
              )
            : toImageUrlByReference(
                listing.photoGallery?.[0]?.image || null,
                listingGalleryPhotoReference(listing.id, 0),
              ),
      });
    }

    const linkedOwnerUserIds = [
      ...new Set(
        subprofileRows
          .filter(
            (subprofile) =>
              subprofile.linkVisibility === SubprofileLinkVisibility.Linked,
          )
          .map((subprofile) => subprofile.userId),
      ),
    ];
    const linkedOwnerProfiles = linkedOwnerUserIds.length
      ? await this.profiles.find({
          where: { userId: In(linkedOwnerUserIds) },
        })
      : [];
    const linkedOwnerNameByUserId = new Map(
      linkedOwnerProfiles.map((ownerProfile) => [
        ownerProfile.userId,
        `${ownerProfile.firstName} ${ownerProfile.lastName}`.trim(),
      ]),
    );

    const subprofileById = new Map(subprofileRows.map((s) => [s.id, s]));
    for (const identity of subprofileIdentities) {
      const subprofile = subprofileById.get(identity.subprofileId);
      if (!subprofile) {
        continue;
      }
      // Linked only: an unlinked persona's owner was never loaded above, and
      // the check here keeps that true even if the read ever widens.
      const personaOwnerName =
        subprofile.linkVisibility === SubprofileLinkVisibility.Linked
          ? linkedOwnerNameByUserId.get(subprofile.userId)
          : undefined;
      result.set(identity.id, {
        displayName: subprofile.displayName,
        handle: subprofile.handle,
        avatarUrl: toImageUrl(subprofile.avatarUrl),
        personaKind: subprofile.kind,
        ...(personaOwnerName ? { personaOwnerName } : {}),
      });
    }

    const companyById = new Map(companyRows.map((c) => [c.id, c]));
    for (const identity of companyIdentities) {
      const company = companyById.get(identity.companyId);
      if (!company) {
        continue;
      }
      result.set(identity.id, {
        displayName: company.nameText,
        handle: company.slug,
        // Permanent: `Company` has no avatar/logo column. See this method's
        // own doc for the full explanation.
        avatarUrl: null,
      });
    }

    return result;
  }

  async resolveProfileIdentityId(userId: string): Promise<string> {
    const identity = await this.ensureIdentityFor(IdentityKind.Profile, userId);
    return identity.id;
  }

  /**
   * The one QueerPulse Team identity's id, resolved once per process (the row
   * never changes). `AddOfficialMailboxIdentity1827900100000` inserts it; a
   * database that never ran that migration's insert (a fresh test schema)
   * gets it created here, and a concurrent first use loses the
   * `UQ_identities_official` race and reads the winner back.
   */
  async resolveOfficialIdentityId(): Promise<string> {
    if (this.officialIdentityId) {
      return this.officialIdentityId;
    }
    const existing = await this.identities.findOne({
      where: { kind: IdentityKind.Official },
      select: { id: true },
    });
    if (existing) {
      this.officialIdentityId = existing.id;
      return existing.id;
    }
    try {
      const created = await this.identities.save(
        this.identities.create({ kind: IdentityKind.Official }),
      );
      this.officialIdentityId = created.id;
      return created.id;
    } catch (error) {
      if (
        !(error instanceof QueryFailedError) ||
        (error.driverError as { code?: string })?.code !== UNIQUE_VIOLATION
      ) {
        throw error;
      }
      const winner = await this.identities.findOneOrFail({
        where: { kind: IdentityKind.Official },
        select: { id: true },
      });
      this.officialIdentityId = winner.id;
      return winner.id;
    }
  }

  /**
   * Get or create. Creation exists for things made before this table and for
   * the race where two requests touch a brand new listing at once, which the
   * partial unique index settles.
   */
  async ensureIdentityFor(
    kind: OwnedIdentityKind,
    ownerId: string,
  ): Promise<Identity> {
    const ownerColumn = ownerColumnForKind(kind);
    const existing = await this.identities.findOne({
      where: { [ownerColumn]: ownerId },
    });
    if (existing) {
      return existing;
    }
    try {
      return await this.identities.save(
        this.identities.create({
          kind,
          [ownerColumn]: ownerId,
        } as Partial<Identity>),
      );
    } catch (err) {
      // Lost a concurrent create race on the partial unique index, so return
      // the winner. Anything else (a bad ownerId tripping a foreign key, a
      // dropped connection) is a real failure that must not be reinterpreted
      // as a race, so its original error and stack survive.
      if (
        err instanceof QueryFailedError &&
        (err.driverError as { code?: string })?.code === '23505'
      ) {
        const winner = await this.identities.findOne({
          where: { [ownerColumn]: ownerId },
        });
        if (winner) {
          return winner;
        }
        throw new Error(
          `Race recovery failed: no identity found for ${kind} ${ownerId} after a unique violation`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  /**
   * Every human who may read and answer this mailbox, owner first. The owner
   * leads the list because callers that need a single responsible person, such
   * as a read-only fallback, take the head.
   *
   * `options` (see `StaffReadOptions`) lets the mailbox seat sync read staff
   * inside its own transaction, optionally under a share lock. Every other
   * caller passes nothing and gets the plain read.
   */
  async staffUserIds(
    identityId: string,
    options: StaffReadOptions = {},
  ): Promise<string[]> {
    const identity = options.manager
      ? await options.manager
          .getRepository(Identity)
          .findOne({ where: { id: identityId } })
      : await this.getById(identityId);
    if (!identity) {
      return [];
    }
    switch (identity.kind) {
      case IdentityKind.Profile:
        return identity.userId ? [identity.userId] : [];
      case IdentityKind.Listing:
        return this.listingStaff(identity.listingId, options);
      case IdentityKind.Subprofile:
        return this.subprofileStaff(identity.subprofileId, options);
      case IdentityKind.Company:
        return this.companyStaff(identity.companyId, options);
      case IdentityKind.Official:
        return this.officialStaff(options);
    }
  }

  /** True when this human may read and send in that identity's mailbox. */
  async isAllowedToActAs(userId: string, identityId: string): Promise<boolean> {
    const staff = await this.staffUserIds(identityId);
    return staff.includes(userId);
  }

  /**
   * Task 20: which human owns `identity`'s mailbox, one column per kind:
   * `listings.owner_id`, `subprofiles.user_id`, `companies.owner_id`. A
   * listing co-manager, a persona co-owner and a company team member are
   * staff and never the owner, matching `MailboxSummaryDto.isOwner`'s own
   * doc. An ownerless listing (its owner column erased, co-managers remain)
   * has no owner, so this reads null until the listing gains one again. For
   * that whole gap any staff member of the mailbox may change the owner's
   * switch (PRD-432, `IdentityAttributionSettingsService.updateOwnerSwitch`),
   * since the platform holds the listing and nobody else could. A
   * `Profile` identity carries no separate owner concept for this question:
   * it reads null, since the profile mailbox switch has no meaning either.
   */
  async ownerUserIdOf(identity: Identity): Promise<string | null> {
    switch (identity.kind) {
      // The QueerPulse Team belongs to the platform: no one member owns it.
      case IdentityKind.Profile:
      case IdentityKind.Official:
        return null;
      case IdentityKind.Listing: {
        if (!identity.listingId) {
          return null;
        }
        const listing = await this.listings.findOne({
          where: { id: identity.listingId },
          select: { ownerId: true },
        });
        return listing?.ownerId ?? null;
      }
      case IdentityKind.Subprofile: {
        if (!identity.subprofileId) {
          return null;
        }
        const subprofile = await this.subprofiles.findOne({
          where: { id: identity.subprofileId },
          select: { userId: true },
        });
        return subprofile?.userId ?? null;
      }
      case IdentityKind.Company: {
        if (!identity.companyId) {
          return null;
        }
        const company = await this.companies.findOne({
          where: { id: identity.companyId },
          select: { ownerId: true },
        });
        return company?.ownerId ?? null;
      }
    }
  }

  /**
   * The single authorization gate for acting as an identity. Every messaging
   * write path calls this, including edit, delete, attachments, forwarding and
   * reactions, so the guarantee holds at each door.
   *
   * CW-28 ruling (cleanup wave): a moderation-removed persona may still
   * DELETE its own past messages, since removing content is safety-positive
   * and every OTHER write stays refused. `isDeletingOwnMessage` is the one
   * exception this gate carries: the caller passes it true only from the
   * delete-own-message path, after it has already confirmed the human is
   * that message's own author, and the `IDENTITY_REMOVED` refusal below is
   * skipped for that call alone. The staff-membership check above still
   * runs unconditionally either way: a removed persona keeps its staff and
   * their seats (`staffUserIds` is unchanged), so this exception never widens
   * who may act, only what a removed persona's own already-allowed staff may
   * still do once removed.
   */
  async assertMayActAs(
    userId: string,
    identityId: string,
    options: { isDeletingOwnMessage?: boolean } = {},
  ): Promise<void> {
    if (!(await this.isAllowedToActAs(userId, identityId))) {
      throw new ForbiddenException({
        code: 'IDENTITY_NOT_STAFF',
        message: 'You cannot send as this identity',
      });
    }
    if (options.isDeletingOwnMessage) {
      return;
    }
    // Task 15 fix round 1: a persona that moderation removed keeps its staff
    // and their seats, so they can still read its threads (`staffUserIds` is
    // unchanged), and it speaks no more: every write refuses here. The
    // mailbox switcher shows the same persona as read-only
    // (`MailboxSummaryDto.isReadOnly`), from the same read.
    const identity = await this.getById(identityId);
    if (
      identity?.kind === IdentityKind.Subprofile &&
      identity.subprofileId &&
      (await this.removedSubprofileIds([identity.subprofileId])).size > 0
    ) {
      throw new ForbiddenException({
        code: 'IDENTITY_REMOVED',
        message: 'This persona was removed and cannot send messages',
      });
    }
  }

  /**
   * Task 18: whether `identity` is a persona that moderation removed
   * (`subprofiles.removed_at` set), read through the same query
   * `assertMayActAs` refuses on. Such a persona speaks no more, and it is not
   * contactable either: a customer cannot open a new thread with it.
   */
  async isRemovedPersona(identity: Identity): Promise<boolean> {
    if (identity.kind !== IdentityKind.Subprofile || !identity.subprofileId) {
      return false;
    }
    const removedSubprofileIds = await this.removedSubprofileIds([
      identity.subprofileId,
    ]);
    return removedSubprofileIds.size > 0;
  }

  /**
   * ENG-456: which of `subprofileIds` are linked personas
   * (`subprofiles.link_visibility = 'linked'`), in one query. A persona
   * missing from the answer keeps who runs it private, so a customer is
   * never told which staff member replied as it
   * (`IdentityAttributionService`). A persona row that vanished is missing
   * too, so an unknown persona fails closed.
   */
  async linkedPersonaSubprofileIds(
    subprofileIds: ReadonlyArray<string>,
  ): Promise<Set<string>> {
    const uniqueSubprofileIds = [...new Set(subprofileIds)];
    if (uniqueSubprofileIds.length === 0) {
      return new Set();
    }
    const subprofiles = await this.subprofiles.find({
      where: { id: In(uniqueSubprofileIds) },
      select: { id: true, linkVisibility: true },
    });
    return new Set(
      subprofiles
        .filter(
          (subprofile) =>
            subprofile.linkVisibility === SubprofileLinkVisibility.Linked,
        )
        .map((subprofile) => subprofile.id),
    );
  }

  /**
   * ENG-456: true when `identity` is a persona that keeps who runs it
   * private, read through `linkedPersonaSubprofileIds`. Its staff are never
   * named to a customer, whatever either attribution switch says. False for
   * every listing, company and profile identity.
   */
  async isUnlinkedPersona(identity: Identity): Promise<boolean> {
    if (identity.kind !== IdentityKind.Subprofile) {
      return false;
    }
    if (!identity.subprofileId) {
      return true;
    }
    const linkedSubprofileIds = await this.linkedPersonaSubprofileIds([
      identity.subprofileId,
    ]);
    return !linkedSubprofileIds.has(identity.subprofileId);
  }

  /**
   * Task 15 fix round 1: which of `subprofileIds` moderation removed
   * (`subprofiles.removed_at` set), in one query. The single answer to "may
   * this persona still speak", read by `assertMayActAs`. `listMailboxesFor`
   * reads the same column in its own persona read, for `isReadOnly`.
   */
  private async removedSubprofileIds(
    subprofileIds: ReadonlyArray<string>,
  ): Promise<Set<string>> {
    const uniqueSubprofileIds = [...new Set(subprofileIds)];
    if (uniqueSubprofileIds.length === 0) {
      return new Set();
    }
    const subprofiles = await this.subprofiles.find({
      where: { id: In(uniqueSubprofileIds) },
      select: { id: true, removedAt: true },
    });
    return new Set(
      subprofiles
        .filter((subprofile) => subprofile.removedAt != null)
        .map((subprofile) => subprofile.id),
    );
  }

  /**
   * Task 15: every mailbox `userId` may read and answer, for the header
   * mailbox switcher. The member's own profile mailbox leads, then every
   * listing, persona and company mailbox, each group ordered by name.
   *
   * "Staff of" is exactly what `staffUserIds` accepts, read in the other
   * direction: a listing the member owns or co-manages with an active
   * co-manager row, a persona they own or co-own, a company they own or are
   * a team member of. Each identity is described once by
   * `describeIdentities`, and every unread count comes from ONE grouped
   * query (`countUnreadConversationsByIdentity`) under the nav badge's own
   * definition, so a mailbox never counts a thread its member cannot open.
   *
   * Every mailbox is addressed by `identityId`, so this ensures each one has
   * its `identities` row: a business made before that table, which nothing
   * has touched since, gets its row here, in one batched insert (see
   * `ensureMailboxIdentities`).
   *
   * A persona that was never published is left out: it is a draft with no
   * conversation (`withoutNeverPublishedPersonas`).
   */
  async listMailboxesFor(userId: string): Promise<MailboxSummaryDto[]> {
    const staffedMailboxes = await this.staffedMailboxesFor(userId);
    const identityByMailbox =
      await this.ensureMailboxIdentities(staffedMailboxes);
    const staffedWithIdentities = staffedMailboxes.flatMap((mailbox) => {
      const identity = identityByMailbox.get(mailboxKey(mailbox));
      return identity
        ? [{ ...mailbox, identityId: identity.id, identity }]
        : [];
    });
    // ONE read of every listed persona, for `isReadOnly` (moderation
    // removed it), the never-published filter and, ENG-456, whether it keeps
    // who runs it private (`staffNamesLockedReason`).
    const personaIds = staffedWithIdentities
      .filter((mailbox) => mailbox.kind === IdentityKind.Subprofile)
      .map((mailbox) => mailbox.ownerEntityId);
    const personaStates = personaIds.length
      ? await this.subprofiles.find({
          where: { id: In(personaIds) },
          select: {
            id: true,
            removedAt: true,
            status: true,
            linkVisibility: true,
          },
        })
      : [];
    const removedSubprofileIds = new Set(
      personaStates
        .filter((subprofile) => subprofile.removedAt != null)
        .map((subprofile) => subprofile.id),
    );
    const linkedSubprofileIds = new Set(
      personaStates
        .filter(
          (subprofile) =>
            subprofile.linkVisibility === SubprofileLinkVisibility.Linked,
        )
        .map((subprofile) => subprofile.id),
    );
    const resolvedMailboxes = await this.withoutNeverPublishedPersonas(
      staffedWithIdentities,
      new Set(
        personaStates
          .filter((subprofile) => subprofile.status === SubprofileStatus.Draft)
          .map((subprofile) => subprofile.id),
      ),
    );
    // The QueerPulse Team mailbox, for the platform staff who answer it. It
    // is described, counted and read for preferences with every other
    // mailbox below, in the same queries.
    const officialIdentity = await this.officialMailboxFor(userId);
    const identityIds = [
      ...resolvedMailboxes.map((mailbox) => mailbox.identityId),
      ...(officialIdentity ? [officialIdentity.id] : []),
    ];
    const [descriptionById, unreadCountById, ownPreferenceRows] =
      await Promise.all([
        this.describeIdentities(identityIds),
        countUnreadConversationsByIdentity(
          this.participants,
          userId,
          identityIds,
        ),
        // Task 20: ONE query for the caller's own preference rows across every
        // listed mailbox, never one per mailbox.
        identityIds.length
          ? this.preferences.find({
              where: { identityId: In(identityIds), userId },
            })
          : Promise.resolve([]),
      ]);
    const shouldAllowMyNameByIdentityId = new Map(
      ownPreferenceRows.map((row) => [row.identityId, row.shouldAllowNaming]),
    );
    const summaries = resolvedMailboxes.map((mailbox) => {
      const isProfile = mailbox.kind === IdentityKind.Profile;
      return toMailboxSummary({
        identityId: mailbox.identityId,
        kind: mailbox.kind,
        description: descriptionById.get(mailbox.identityId),
        unreadCount: unreadCountById.get(mailbox.identityId) ?? 0,
        isOwner: mailbox.isOwner,
        isReadOnly:
          mailbox.kind === IdentityKind.Subprofile &&
          removedSubprofileIds.has(mailbox.ownerEntityId),
        // The profile mailbox carries null for both: naming has no meaning
        // for a member acting as themself.
        shouldShowStaffNames: isProfile
          ? null
          : mailbox.identity.shouldShowStaffNames,
        shouldAllowMyName: isProfile
          ? null
          : (shouldAllowMyNameByIdentityId.get(mailbox.identityId) ?? true),
        // Fails closed like `linkedPersonaSubprofileIds`: a persona this
        // read did not find linked is treated as unlinked.
        staffNamesLockedReason:
          mailbox.kind === IdentityKind.Subprofile &&
          !linkedSubprofileIds.has(mailbox.ownerEntityId)
            ? 'unlinkedPersona'
            : null,
      });
    });
    if (officialIdentity) {
      summaries.push(
        toMailboxSummary({
          identityId: officialIdentity.id,
          kind: IdentityKind.Official,
          description: descriptionById.get(officialIdentity.id),
          unreadCount: unreadCountById.get(officialIdentity.id) ?? 0,
          isOwner: false,
          isReadOnly: false,
          shouldShowStaffNames: officialIdentity.shouldShowStaffNames,
          shouldAllowMyName:
            shouldAllowMyNameByIdentityId.get(officialIdentity.id) ?? true,
          staffNamesLockedReason: null,
        }),
      );
    }
    // The identity id breaks a tie between equal names, so the switcher keeps
    // one order across requests.
    return summaries.sort(
      (first, second) =>
        MAILBOX_KIND_ORDER.indexOf(first.kind) -
          MAILBOX_KIND_ORDER.indexOf(second.kind) ||
        (first.displayName ?? '').localeCompare(second.displayName ?? '') ||
        first.identityId.localeCompare(second.identityId),
    );
  }

  /**
   * `mailboxes` minus every draft persona (`draftSubprofileIds`) that holds
   * no conversation: one never published, so nobody could reach it and it
   * has nothing to read. A persona unpublished after it had threads keeps
   * its mailbox, so its staff can still answer them. Costs one query, and
   * only when some listed persona is a draft.
   */
  private async withoutNeverPublishedPersonas<
    Mailbox extends StaffedMailbox & { identityId: string },
  >(
    mailboxes: Mailbox[],
    draftSubprofileIds: ReadonlySet<string>,
  ): Promise<Mailbox[]> {
    const isDraftPersona = (mailbox: Mailbox) =>
      mailbox.kind === IdentityKind.Subprofile &&
      draftSubprofileIds.has(mailbox.ownerEntityId);
    const draftIdentityIds = mailboxes
      .filter(isDraftPersona)
      .map((mailbox) => mailbox.identityId);
    if (draftIdentityIds.length === 0) {
      return mailboxes;
    }
    const rowsWithThreads = await this.participants
      .createQueryBuilder('p')
      .select('DISTINCT p.identity_id', 'identityId')
      .where('p.identity_id IN (:...draftIdentityIds)', { draftIdentityIds })
      .getRawMany<{ identityId: string }>();
    const identityIdsWithThreads = new Set(
      rowsWithThreads.map((row) => row.identityId),
    );
    return mailboxes.filter(
      (mailbox) =>
        !isDraftPersona(mailbox) ||
        identityIdsWithThreads.has(mailbox.identityId),
    );
  }

  /**
   * Task 15: the reverse of `listingStaff`/`subprofileStaff`/`companyStaff`,
   * reading the same owner columns and the same member tables with the same
   * filters, in six queries whatever the member staffs. A member who both
   * owns and co-manages one listing appears once, as its owner. A persona
   * they created counts only while they still hold its roster row, as in
   * `subprofileStaff`. A creator who leaves hands the persona to a remaining
   * co-owner in the same transaction (`transferCreatorWithin`: the
   * longest-standing co-owner with an active account, or the longest-standing
   * one when nobody remaining is active), so a creator without a roster row
   * exists only as a pre-repair orphan, and is offered no mailbox for it.
   */
  private async staffedMailboxesFor(userId: string): Promise<StaffedMailbox[]> {
    const [
      ownedListings,
      listingCoManagerRows,
      ownedSubprofiles,
      subprofileMemberRows,
      ownedCompanies,
      companyTeamMemberRows,
    ] = await Promise.all([
      this.listings.find({ where: { ownerId: userId }, select: { id: true } }),
      this.listingCoManagers.find({
        where: { userId, ...ACTIVE_LISTING_CO_MANAGER },
      }),
      this.subprofiles.find({ where: { userId }, select: { id: true } }),
      this.subprofileMembers.find({ where: { userId } }),
      this.companies.find({ where: { ownerId: userId }, select: { id: true } }),
      this.companyTeamMembers.find({ where: { userId } }),
    ]);
    const staffedMailboxes = new Map<string, StaffedMailbox>();
    const addMailbox = (mailbox: StaffedMailbox) => {
      const key = mailboxKey(mailbox);
      const existing = staffedMailboxes.get(key);
      staffedMailboxes.set(key, {
        ...mailbox,
        isOwner: mailbox.isOwner || Boolean(existing?.isOwner),
      });
    };
    addMailbox({
      kind: IdentityKind.Profile,
      ownerEntityId: userId,
      isOwner: true,
    });
    for (const listing of ownedListings) {
      addMailbox({
        kind: IdentityKind.Listing,
        ownerEntityId: listing.id,
        isOwner: true,
      });
    }
    for (const coManager of listingCoManagerRows) {
      addMailbox({
        kind: IdentityKind.Listing,
        ownerEntityId: coManager.listingId,
        isOwner: false,
      });
    }
    const rosterSubprofileIds = new Set(
      subprofileMemberRows.map((member) => member.subprofileId),
    );
    for (const subprofile of ownedSubprofiles) {
      if (!rosterSubprofileIds.has(subprofile.id)) {
        continue;
      }
      addMailbox({
        kind: IdentityKind.Subprofile,
        ownerEntityId: subprofile.id,
        isOwner: true,
      });
    }
    for (const member of subprofileMemberRows) {
      addMailbox({
        kind: IdentityKind.Subprofile,
        ownerEntityId: member.subprofileId,
        isOwner: false,
      });
    }
    for (const company of ownedCompanies) {
      addMailbox({
        kind: IdentityKind.Company,
        ownerEntityId: company.id,
        isOwner: true,
      });
    }
    for (const teamMember of companyTeamMemberRows) {
      addMailbox({
        kind: IdentityKind.Company,
        ownerEntityId: teamMember.companyId,
        isOwner: false,
      });
    }
    return [...staffedMailboxes.values()];
  }

  /**
   * Task 15: the `identities` row of every mailbox, keyed by `mailboxKey`,
   * creating the missing ones the way `ensureIdentityFor` does, batched: one
   * read of every existing row, and only when some are missing, one insert
   * of all of them and one read back. `ON CONFLICT DO NOTHING` settles a
   * race with a concurrent `ensureIdentityFor` on the partial unique index,
   * and the read back returns whichever row won.
   *
   * Fix round 1: the rows go in sorted by `mailboxKey`, so every concurrent
   * writer takes the index entries in one global order and two members
   * staffing each other's businesses cannot deadlock. A foreign key
   * violation (23503) means an owner was hard-deleted after the staffing
   * read; those mailboxes are dropped (`withoutVanishedOwners`) and the
   * insert runs once more for the rest. Every other failure still throws.
   */
  private async ensureMailboxIdentities(
    mailboxes: ReadonlyArray<StaffedMailbox>,
  ): Promise<Map<string, Identity>> {
    const identityByMailbox = await this.findMailboxIdentities(mailboxes);
    let missingMailboxes = mailboxes
      .filter((mailbox) => !identityByMailbox.has(mailboxKey(mailbox)))
      .sort((first, second) =>
        mailboxKey(first).localeCompare(mailboxKey(second)),
      );
    if (missingMailboxes.length === 0) {
      return identityByMailbox;
    }
    try {
      await this.insertMailboxIdentities(missingMailboxes);
    } catch (error) {
      if (!isForeignKeyViolation(error)) {
        throw error;
      }
      missingMailboxes = await this.withoutVanishedOwners(missingMailboxes);
      if (missingMailboxes.length > 0) {
        await this.insertMailboxIdentities(missingMailboxes);
      }
    }
    const createdIdentities =
      await this.findMailboxIdentities(missingMailboxes);
    for (const [key, identity] of createdIdentities) {
      identityByMailbox.set(key, identity);
    }
    return identityByMailbox;
  }

  /** Task 15: one `INSERT ... ON CONFLICT DO NOTHING` of every row in
   *  `mailboxes`, in the order given. */
  private async insertMailboxIdentities(
    mailboxes: ReadonlyArray<StaffedMailbox>,
  ): Promise<void> {
    await this.identities
      .createQueryBuilder()
      .insert()
      .into(Identity)
      .values(
        mailboxes.map((mailbox) => ({
          kind: mailbox.kind,
          [ownerColumnForKind(mailbox.kind)]: mailbox.ownerEntityId,
        })),
      )
      .orIgnore()
      .execute();
  }

  /**
   * Fix round 1: `mailboxes` minus those whose listing, persona or company
   * row no longer exists, read with at most one query per kind. A profile
   * mailbox is always the caller's own, whose user row exists for as long
   * as they are signed in, so it is kept.
   */
  private async withoutVanishedOwners(
    mailboxes: ReadonlyArray<StaffedMailbox>,
  ): Promise<StaffedMailbox[]> {
    const ownerEntityIdsOf = (kind: IdentityKind) =>
      mailboxes
        .filter((mailbox) => mailbox.kind === kind)
        .map((mailbox) => mailbox.ownerEntityId);
    const listingIds = ownerEntityIdsOf(IdentityKind.Listing);
    const subprofileIds = ownerEntityIdsOf(IdentityKind.Subprofile);
    const companyIds = ownerEntityIdsOf(IdentityKind.Company);
    const [listingRows, subprofileRows, companyRows] = await Promise.all([
      listingIds.length
        ? this.listings.find({
            where: { id: In(listingIds) },
            select: { id: true },
          })
        : Promise.resolve([]),
      subprofileIds.length
        ? this.subprofiles.find({
            where: { id: In(subprofileIds) },
            select: { id: true },
          })
        : Promise.resolve([]),
      companyIds.length
        ? this.companies.find({
            where: { id: In(companyIds) },
            select: { id: true },
          })
        : Promise.resolve([]),
    ]);
    const existingOwnerKeys = new Set([
      ...listingRows.map((listing) =>
        mailboxKey({ kind: IdentityKind.Listing, ownerEntityId: listing.id }),
      ),
      ...subprofileRows.map((subprofile) =>
        mailboxKey({
          kind: IdentityKind.Subprofile,
          ownerEntityId: subprofile.id,
        }),
      ),
      ...companyRows.map((company) =>
        mailboxKey({ kind: IdentityKind.Company, ownerEntityId: company.id }),
      ),
    ]);
    return mailboxes.filter(
      (mailbox) =>
        mailbox.kind === IdentityKind.Profile ||
        existingOwnerKeys.has(mailboxKey(mailbox)),
    );
  }

  /** Task 15: the existing `identities` rows of `mailboxes`, in one query,
   *  looked up by owner column exactly as `ensureIdentityFor` looks one up. */
  private async findMailboxIdentities(
    mailboxes: ReadonlyArray<StaffedMailbox>,
  ): Promise<Map<string, Identity>> {
    const ownerEntityIdsByColumn = new Map<IdentityOwnerColumn, string[]>();
    for (const mailbox of mailboxes) {
      const ownerColumn = ownerColumnForKind(mailbox.kind);
      ownerEntityIdsByColumn.set(ownerColumn, [
        ...(ownerEntityIdsByColumn.get(ownerColumn) ?? []),
        mailbox.ownerEntityId,
      ]);
    }
    const identityByMailbox = new Map<string, Identity>();
    if (ownerEntityIdsByColumn.size === 0) {
      return identityByMailbox;
    }
    const identities = await this.identities.find({
      where: [...ownerEntityIdsByColumn].map(
        ([ownerColumn, ownerEntityIds]) => ({
          [ownerColumn]: In(ownerEntityIds),
        }),
      ),
    });
    for (const identity of identities) {
      if (!isOwnedIdentityKind(identity.kind)) {
        continue;
      }
      const ownerEntityId = identity[ownerColumnForKind(identity.kind)];
      if (ownerEntityId) {
        identityByMailbox.set(
          mailboxKey({ kind: identity.kind, ownerEntityId }),
          identity,
        );
      }
    }
    return identityByMailbox;
  }

  private async listingStaff(
    listingId: string | null,
    options: StaffReadOptions = {},
  ): Promise<string[]> {
    if (!listingId) {
      return [];
    }
    const { manager } = options;
    const listingsRepository = manager
      ? manager.getRepository(Listing)
      : this.listings;
    const coManagersRepository = manager
      ? manager.getRepository(ListingCoManager)
      : this.listingCoManagers;
    if (manager && options.shouldLockStaffSource) {
      // Listing row first, then every seat row of it: see
      // `StaffReadOptions.shouldLockStaffSource` for the order.
      const lockedListing = await listingsRepository.findOne({
        where: { id: listingId },
        lock: { mode: 'pessimistic_read' },
      });
      const lockedSeats = await coManagersRepository.find({
        where: { listingId },
        lock: { mode: 'pessimistic_read' },
      });
      return dedupe([
        ...(lockedListing?.ownerId ? [lockedListing.ownerId] : []),
        ...lockedSeats
          .filter(
            (coManager) =>
              coManager.status === ACTIVE_LISTING_CO_MANAGER.status,
          )
          .map((coManager) => coManager.userId),
      ]);
    }
    const listing = await listingsRepository.findOne({
      where: { id: listingId },
    });
    const coManagers = await coManagersRepository.find({
      where: { listingId, ...ACTIVE_LISTING_CO_MANAGER },
    });
    return dedupe([
      ...(listing?.ownerId ? [listing.ownerId] : []),
      ...coManagers.map((coManager) => coManager.userId),
    ]);
  }

  private async subprofileStaff(
    subprofileId: string | null,
    options: StaffReadOptions = {},
  ): Promise<string[]> {
    if (!subprofileId) {
      return [];
    }
    const { manager } = options;
    const subprofilesRepository = manager
      ? manager.getRepository(Subprofile)
      : this.subprofiles;
    const membersRepository = manager
      ? manager.getRepository(SubprofileMember)
      : this.subprofileMembers;
    // The persona row is the lock every roster writer takes first; see
    // `StaffReadOptions.shouldLockStaffSource`.
    const subprofile = await subprofilesRepository.findOne({
      where: { id: subprofileId },
      ...(manager && options.shouldLockStaffSource
        ? { lock: { mode: 'pessimistic_read' as const } }
        : {}),
    });
    const members = await membersRepository.find({
      where: { subprofileId },
    });
    const memberUserIds = members.map((member) => member.userId);
    // The roster is the staff set. The creator (`subprofiles.user_id`) leads
    // it while they still hold a roster row, the "owner leads" contract.
    // `SubprofileMembershipService.leave` deletes a departing creator's row
    // and, in the same transaction, moves `user_id` to the longest-standing
    // remaining co-owner with an active account, or to the longest-standing
    // one when nobody remaining is active (`transferCreatorWithin`), so the
    // new creator leads from then on. A creator without a roster row
    // therefore exists only as a pre-repair orphan; such a creator is staff
    // no more, and nothing that reads this set seats them again.
    const creatorUserId = subprofile?.userId;
    const leadingUserIds =
      creatorUserId && memberUserIds.includes(creatorUserId)
        ? [creatorUserId]
        : [];
    return dedupe([...leadingUserIds, ...memberUserIds]);
  }

  /**
   * The QueerPulse Team's staff: every active, non-system account holding a
   * role in `OFFICIAL_MAILBOX_STAFF_ROLES`, ordered by id so every reader
   * sees one order. No owner leads the list: the platform owns the mailbox.
   * No lock is taken under `shouldLockStaffSource`: a role change is a
   * single-row write with no roster to read half-way through.
   */
  private async officialStaff(
    options: StaffReadOptions = {},
  ): Promise<string[]> {
    const usersRepository = options.manager
      ? options.manager.getRepository(User)
      : this.users;
    const staff = await usersRepository.find({
      where: {
        role: In([...OFFICIAL_MAILBOX_STAFF_ROLES]),
        status: UserStatus.Active,
        isSystem: false,
      },
      select: { id: true },
      order: { id: 'ASC' },
    });
    return staff.map((user) => user.id);
  }

  /** The QueerPulse Team identity row when `userId` staffs it, else null. */
  private async officialMailboxFor(userId: string): Promise<Identity | null> {
    const user = await this.users.findOne({
      where: { id: userId },
      select: { id: true, role: true, status: true, isSystem: true },
    });
    const isOfficialStaff =
      !!user &&
      !user.isSystem &&
      user.status === UserStatus.Active &&
      (OFFICIAL_MAILBOX_STAFF_ROLES as ReadonlyArray<string>).includes(
        user.role,
      );
    if (!isOfficialStaff) {
      return null;
    }
    const identityId = await this.resolveOfficialIdentityId();
    return this.getById(identityId);
  }

  private async companyStaff(
    companyId: string | null,
    options: StaffReadOptions = {},
  ): Promise<string[]> {
    if (!companyId) {
      return [];
    }
    const { manager } = options;
    const companiesRepository = manager
      ? manager.getRepository(Company)
      : this.companies;
    const teamMembersRepository = manager
      ? manager.getRepository(CompanyTeamMember)
      : this.companyTeamMembers;
    // No lock: a company team is written only when the company is created.
    const company = await companiesRepository.findOne({
      where: { id: companyId },
    });
    const teamMembers = await teamMembersRepository.find({
      where: { companyId },
    });
    return dedupe([
      ...(company?.ownerId ? [company.ownerId] : []),
      ...teamMembers.map((teamMember) => teamMember.userId),
    ]);
  }
}

/** Fix round 1: a Postgres foreign key violation (SQLSTATE 23503). */
function isForeignKeyViolation(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error.driverError as { code?: string })?.code === '23503'
  );
}

/** Task 15: one mailbox's key, its kind and the entity that owns it. */
function mailboxKey(
  mailbox: Pick<StaffedMailbox, 'kind' | 'ownerEntityId'>,
): string {
  return `${mailbox.kind}:${mailbox.ownerEntityId}`;
}

function dedupe(userIds: string[]): string[] {
  return [...new Set(userIds)];
}
