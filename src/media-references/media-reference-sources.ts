import type { DataSource, ObjectLiteral } from 'typeorm';
import { In } from 'typeorm';
import type {
  MediaReference,
  MediaReferenceType,
} from './media-reference.types';
import { Profile } from '../users/entities/profile.entity';
import { WorkItem } from '../profiles/entities/work-item.entity';
import { MagazineArticle } from '../magazine/entities/magazine-article.entity';
import { MagazineDeck } from '../magazine/entities/magazine-deck.entity';
import { MagazineIssue } from '../magazine/entities/magazine-issue.entity';
import { MagazineStorySubmission } from '../magazine/entities/magazine-story-submission.entity';
import { Message } from '../messaging/entities/message.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { Conversation } from '../messaging/entities/conversation.entity';
import { Event } from '../events/entities/event.entity';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import {
  SubprofileItem,
  SubprofileSection,
} from '../subprofiles/entities/subprofile-item.entity';
import { listItemImageRefs } from '../subprofiles/subprofile-item-images';
import { SubprofileFeed } from '../subprofiles/entities/subprofile-feed.entity';
import { CommunityPost } from '../communities/entities/community-post.entity';
import { ForumPost } from '../forum/entities/forum-post.entity';
import { ForumPostPhoto } from '../forum/entities/forum-post-photo.entity';
import {
  Community,
  type CommunityKind,
} from '../communities/entities/community.entity';
import {
  CardIssuerType,
  CommunityCard,
} from '../membership-cards/entities/community-card.entity';
import { CinemaCaptionTrack } from '../cinema/entities/cinema-caption-track.entity';
import { CinemaCollection } from '../cinema/entities/cinema-collection.entity';
import { CinemaSubmission } from '../cinema/entities/cinema-submission.entity';
import { CinemaTitle } from '../cinema/entities/cinema-title.entity';
import { Landlord } from '../landlords/entities/landlord.entity';
import { MagazineAuthor } from '../magazine/entities/magazine-author.entity';
import { Changemaker } from '../changemakers/entities/changemaker.entity';
import { Collection } from '../collections/entities/collection.entity';
import { Listing } from '../listings/entities/listing.entity';
import { ListingReview } from '../listings/entities/listing-review.entity';
import { Company } from '../companies/entities/company.entity';
import { HousingListing } from '../housing-listings/entities/housing-listing.entity';
import { PressContact } from '../press-kit/entities/press-contact.entity';
import { Sticker } from '../stickers/entities/sticker.entity';
import { StudioRelease } from '../studio/entities/studio-release.entity';
import { SubprofilePost } from '../subprofile-posts/entities/subprofile-post.entity';
import { VjClip } from '../vj/entities/vj-clip.entity';
import { FILES_PREFIX, toBareKey } from '../storage/bare-key';
import { storageKeyOwnerId } from '../storage/storage-key';

// Re-exported so every existing importer of `toBareKey` from this module
// (and the coverage spec) keeps working unchanged. The implementation now
// lives in the entity-free `src/storage/bare-key.ts` so consumers that only
// need key normalisation (e.g. `media-crops`) don't have to pull in this
// file's ~15 entity imports.
export { toBareKey } from '../storage/bare-key';

/** Both stored forms a bare key can appear as in a column. */
export function storedForms(bareKeys: string[]): string[] {
  return bareKeys.flatMap((bareKey) => [bareKey, `${FILES_PREFIX}${bareKey}`]);
}

export interface MediaReferenceSource {
  type: MediaReferenceType;
  /** DTO/entity identity used by the coverage tripwire, e.g. 'Profile.avatarUrl'. */
  field: string;
  /** Runs one bounded query; returns [bareKey, reference] pairs for matches. */
  resolve(
    dataSource: DataSource,
    candidateBareKeys: Set<string>,
    candidateStoredForms: string[],
  ): Promise<Array<[string, MediaReference]>>;
}

/** Builds a plain-column source: one entity, one string column holding a ref. */
function plainSource(config: {
  type: MediaReferenceType;
  field: string;
  entity: new () => ObjectLiteral;
  column: string; // property name holding the ref, e.g. 'avatarUrl'
  idColumn: string; // property name of the row id, e.g. 'id' | 'userId'
  labelColumns: string[]; // property names concatenated (space-joined, trimmed) for label
  slugColumn?: string; // optional property name for slug
  kindColumn?: string; // optional property name holding the community kind
}): MediaReferenceSource {
  return {
    type: config.type,
    field: config.field,
    async resolve(dataSource, _candidateBareKeys, candidateStoredForms) {
      if (candidateStoredForms.length === 0) return [];
      const repository = dataSource.getRepository(config.entity);
      const selectColumns = [
        config.idColumn,
        config.column,
        ...config.labelColumns,
        ...(config.slugColumn ? [config.slugColumn] : []),
        ...(config.kindColumn ? [config.kindColumn] : []),
      ];
      const rows = await repository.find({
        where: { [config.column]: In(candidateStoredForms) },
        select: [...new Set(selectColumns)] as never,
      });
      return rows.map((row) => {
        const bareKey = toBareKey(String(row[config.column]));
        const label = config.labelColumns
          .map((labelColumn) => String(row[labelColumn] ?? ''))
          .join(' ')
          .trim();
        const reference: MediaReference = {
          type: config.type,
          entityId: String(row[config.idColumn]),
          label,
          ...(config.slugColumn
            ? { slug: String(row[config.slugColumn] ?? '') }
            : {}),
          ...(config.kindColumn
            ? { communityKind: row[config.kindColumn] as CommunityKind }
            : {}),
        };
        return [bareKey, reference] as [string, MediaReference];
      });
    },
  };
}

export const PLAIN_MEDIA_REFERENCE_SOURCES: MediaReferenceSource[] = [
  plainSource({
    type: 'profile-photo',
    field: 'Profile.avatarUrl',
    entity: Profile,
    column: 'avatarUrl',
    idColumn: 'userId',
    labelColumns: ['firstName', 'lastName'],
    slugColumn: 'slug',
  }),
  plainSource({
    type: 'showcase',
    field: 'WorkItem.imageUrl',
    entity: WorkItem,
    column: 'imageUrl',
    idColumn: 'id',
    labelColumns: ['title'],
  }),
  plainSource({
    type: 'story-cover',
    field: 'MagazineIssue.coverUrl',
    entity: MagazineIssue,
    column: 'coverUrl',
    idColumn: 'id',
    labelColumns: ['title'],
    // No slug column on MagazineIssue — label-only reference on the frontend.
  }),
  plainSource({
    // Shares the `story-cover` display type with `MagazineIssue.coverUrl`: to a
    // member looking at "where is this image used?", both read as a story
    // cover, and neither links anywhere (see the frontend's route mapping).
    type: 'story-cover',
    field: 'MagazineStorySubmission.coverImageKey',
    entity: MagazineStorySubmission,
    column: 'coverImageKey',
    idColumn: 'id',
    labelColumns: ['workingTitle'],
    // No slug column — label-only reference on the frontend.
  }),
  plainSource({
    type: 'event-photo',
    field: 'EventPhoto.storageKey',
    entity: EventPhoto,
    column: 'storageKey',
    idColumn: 'id',
    labelColumns: [],
  }),
  plainSource({
    type: 'event-cover',
    field: 'Event.coverImageUrl',
    entity: Event,
    column: 'coverImageUrl',
    idColumn: 'id',
    labelColumns: ['title'],
    slugColumn: 'slug',
  }),
  plainSource({
    type: 'group-avatar',
    field: 'Conversation.avatarUrl',
    entity: Conversation,
    column: 'avatarUrl',
    idColumn: 'id',
    labelColumns: ['title'],
  }),
  plainSource({
    type: 'persona-avatar',
    field: 'Subprofile.avatarUrl',
    entity: Subprofile,
    column: 'avatarUrl',
    idColumn: 'id',
    labelColumns: ['displayName'],
    // The FE builds `/p/<slug>` from this field, so it must carry the handle.
    slugColumn: 'handle',
  }),
  plainSource({
    type: 'persona-cover',
    field: 'Subprofile.coverUrl',
    entity: Subprofile,
    column: 'coverUrl',
    idColumn: 'id',
    labelColumns: ['displayName'],
    // The FE builds `/p/<slug>` from this field, so it must carry the handle.
    slugColumn: 'handle',
  }),
  plainSource({
    type: 'community-post',
    field: 'CommunityPost.image',
    entity: CommunityPost,
    column: 'image',
    idColumn: 'id',
    labelColumns: [],
  }),
  plainSource({
    type: 'forum-post',
    field: 'ForumPost.image',
    entity: ForumPost,
    column: 'image',
    idColumn: 'id',
    // A forum post has no title of its own, so the body doubles as the label
    // the way `CommunityPost` uses none at all.
    labelColumns: ['body'],
  }),
  plainSource({
    // The forum composer's multi-photo gallery, a SEPARATE source from
    // `ForumPost.image` above rather than a second column on it. `plainSource`
    // matches exactly one column, and the two are independently deletable: a
    // gallery photo with no references must not be kept alive by a legacy
    // `image` on the same post, nor the other way round. Same call
    // `community-avatar` makes below.
    type: 'forum-post-photo',
    field: 'ForumPostPhoto.storageKey',
    entity: ForumPostPhoto,
    column: 'storageKey',
    idColumn: 'id',
    // No label, matching `event-photo`, the row this table is modelled on: a
    // photo row carries no title of its own and the post's body is a join away.
    labelColumns: [],
  }),
  plainSource({
    type: 'community-cover',
    field: 'Community.coverImageUrl',
    entity: Community,
    column: 'coverImageUrl',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
    kindColumn: 'kind',
  }),
  plainSource({
    // The community's small square identity mark, a separate column from the
    // wide banner above and written by the same upload kind. Its own source
    // (rather than a second column on the cover one) because `plainSource`
    // matches exactly one column, and because the two are independently
    // deletable: an avatar with no references must not be kept alive by a
    // cover that happens to share the row.
    type: 'community-avatar',
    field: 'Community.avatarImageUrl',
    entity: Community,
    column: 'avatarImageUrl',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
    kindColumn: 'kind',
  }),
  plainSource({
    type: 'cinema-cover',
    field: 'CinemaTitle.coverImageUrl',
    entity: CinemaTitle,
    column: 'coverImageUrl',
    idColumn: 'id',
    labelColumns: ['title'],
    // The slug lets the frontend link `/cinema/films/<slug>`.
    slugColumn: 'slug',
  }),
  plainSource({
    type: 'cinema-collection-cover',
    field: 'CinemaCollection.coverImageUrl',
    entity: CinemaCollection,
    column: 'coverImageUrl',
    idColumn: 'id',
    labelColumns: ['title'],
    slugColumn: 'slug',
  }),
  plainSource({
    // A submitted film's poster, always the submitter's own key. Without this
    // the orphan sweep and My uploads would read a live poster as unused.
    type: 'cinema-submission-poster',
    field: 'CinemaSubmission.posterKey',
    entity: CinemaSubmission,
    column: 'posterKey',
    idColumn: 'id',
    labelColumns: ['title'],
  }),
  plainSource({
    // A caption or subtitle file. The entity id is the title the track sits
    // on and the label is the track label, so the staff media pages say which
    // film and which language the file serves.
    type: 'cinema-caption',
    field: 'CinemaCaptionTrack.vttKey',
    entity: CinemaCaptionTrack,
    column: 'vttKey',
    idColumn: 'titleId',
    labelColumns: ['label'],
  }),
  // Studio v1: a release cover, always a persona-scoped key. Without this the
  // orphan sweep and My uploads would read a live cover as unused.
  plainSource({
    type: 'studio-cover',
    field: 'StudioRelease.coverKey',
    entity: StudioRelease,
    column: 'coverKey',
    idColumn: 'id',
    labelColumns: ['title'],
  }),
  // Studio v3: a persona post photo, always a persona-scoped key. Labelled
  // with the post body so My uploads can say where it is used.
  plainSource({
    type: 'persona-post',
    field: 'SubprofilePost.imageKey',
    entity: SubprofilePost,
    column: 'imageKey',
    idColumn: 'id',
    labelColumns: ['body'],
  }),
  plainSource({
    type: 'landlord',
    field: 'Landlord.photo',
    entity: Landlord,
    column: 'photo',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
  }),
  plainSource({
    type: 'magazine-author',
    field: 'MagazineAuthor.avatarUrl',
    entity: MagazineAuthor,
    column: 'avatarUrl',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
  }),
  plainSource({
    type: 'changemaker',
    field: 'Changemaker.imageUrl',
    entity: Changemaker,
    column: 'imageUrl',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
  }),
  plainSource({
    // CON-04 — the piece's lead art. Its own source rather than a second
    // column on the social-image one: `plainSource` matches exactly one
    // column, and the two are independently deletable (a hero with no other
    // references must not be kept alive by a share image that happens to sit
    // in the same row).
    type: 'magazine-article',
    field: 'MagazineArticle.heroImageKey',
    entity: MagazineArticle,
    column: 'heroImageKey',
    idColumn: 'id',
    labelColumns: ['title'],
    slugColumn: 'slug',
  }),
  plainSource({
    type: 'magazine-article',
    field: 'MagazineArticle.socialImage',
    entity: MagazineArticle,
    column: 'socialImage',
    idColumn: 'id',
    labelColumns: ['title'],
    slugColumn: 'slug',
  }),
  plainSource({
    type: 'magazine-deck',
    field: 'MagazineDeck.cover',
    entity: MagazineDeck,
    column: 'cover',
    idColumn: 'id',
    labelColumns: ['title'],
    slugColumn: 'slug',
  }),
  plainSource({
    // A member's optional photo on a directory review. Its own source rather
    // than a slot inside the `listing` one: a review photo belongs to the
    // reviewer, not to the business, and it must be independently deletable —
    // an unused review photo must not be kept alive by a listing that happens
    // to be nearby in the same module.
    //
    // Labelled with the snapshotted `reviewerName` because a review has no
    // title of its own, and given no `slugColumn` because a review has no route
    // of its own either (it renders inside its listing's page).
    type: 'listing-review',
    field: 'ListingReview.photo',
    entity: ListingReview,
    column: 'photo',
    idColumn: 'id',
    labelColumns: ['reviewerName'],
  }),
  plainSource({
    type: 'collection',
    field: 'Collection.cover',
    entity: Collection,
    column: 'cover',
    idColumn: 'id',
    labelColumns: ['name'],
    // `cover` is a varchar "cover colour/image key" — it CAN hold an upload
    // key. No slug column on Collection — label-only reference on the
    // frontend (it is owner-scoped and has no public route regardless).
  }),
  plainSource({
    // The photo beside an admin-curated press contact on the public
    // `/about/press-kit` page.
    //
    // This field used to sit in `RULED_OUT_IMAGE_FIELDS` instead, on the
    // (then-true) grounds that the column could only hold an external URL:
    // it was validated with `@IsUrl()`, which refuses a bare storage key, so
    // no upload could ever land here and there was nothing for a resolver to
    // find. `@IsImageReference()` (ENG-46) makes an upload possible, and
    // "ruled out" means "an upload key in this column does NOT count as in
    // use" — leaving it there would let `StorageMaintenanceService` garbage
    // collect the object behind a live press-kit avatar, because the resolver
    // is exactly what that sweep asks "is anything still pointing at this
    // key?". So it is a real source now.
    //
    // Labelled with the contact's `name`, the only human title the row has.
    // NO `slugColumn`, and that is a decision rather than a missing column:
    // press contacts have no per-contact route to link to. They render as
    // cards inside the single `/about/press-kit` page (there is no
    // `/press-kit/:slug`), and `press_contact` has no slug column to point at
    // one. A slugless reference renders as a plain label on both media
    // surfaces, which is the honest result here.
    type: 'press-contact',
    field: 'PressContact.avatarUrl',
    entity: PressContact,
    column: 'avatarUrl',
    idColumn: 'id',
    labelColumns: ['name'],
  }),
  plainSource({
    // A published sticker's rasterised PNG (see `UPLOAD_KIND_SPECS.sticker` in
    // `storage/upload-kinds.ts`). Modelled directly on `EventPhoto.storageKey`
    // above: a bare storage-key column with no slug of its own. Without this
    // source a live sticker reads as "no references" to
    // `StorageMaintenanceService`'s orphan sweep and becomes a deletion
    // candidate the moment it clears the grace window, which would blank it in
    // every conversation that has ever sent it.
    type: 'sticker',
    field: 'Sticker.storageKey',
    entity: Sticker,
    column: 'storageKey',
    idColumn: 'id',
    labelColumns: ['label'],
  }),
  plainSource({
    // A VJ clip (admin VJ library). Platform artwork with no member page.
    // Without this source the orphan sweep reads a live clip as unreferenced.
    type: 'vj-clip',
    field: 'VjClip.storageKey',
    entity: VjClip,
    column: 'storageKey',
    idColumn: 'id',
    labelColumns: ['title'],
  }),
  plainSource({
    // The clip's preview image, kept referenced for the same reason.
    type: 'vj-thumbnail',
    field: 'VjClip.thumbnailStorageKey',
    entity: VjClip,
    column: 'thumbnailStorageKey',
    idColumn: 'id',
    labelColumns: ['title'],
  }),
  plainSource({
    // The clip's animated preview loop, kept referenced for the same reason.
    // The source matches with `In(candidates)`, so a clip with no preview
    // (a null key) never matches.
    type: 'vj-preview',
    field: 'VjClip.previewStorageKey',
    entity: VjClip,
    column: 'previewStorageKey',
    idColumn: 'id',
    labelColumns: ['title'],
  }),
];

// --- persona-item — SPECIAL source, not the generic plainSource. ---------
// `SubprofileItem.imageUrl` matches, but the item row has no persona handle of
// its own: the reference must LINK to the PARENT persona (`/p/<handle>`). So
// this source resolves matching items first, then looks up the parent
// `Subprofile` rows (there is no ORM relation between the two entities) and
// returns the PARENT persona's id as `entityId` (not the item's own id) so
// the link resolves. Two bounded queries, both `In(...)`, done in JS rather
// than a raw-SQL join to avoid relying on query-builder alias translation.
const PERSONA_ITEM_SOURCE: MediaReferenceSource = {
  type: 'persona-item',
  field: 'SubprofileItem.imageUrl',
  async resolve(dataSource, _candidateBareKeys, candidateStoredForms) {
    if (candidateStoredForms.length === 0) return [];
    const subprofileItemRepository = dataSource.getRepository(SubprofileItem);
    const matchingItems = await subprofileItemRepository.find({
      where: { imageUrl: In(candidateStoredForms) },
      select: ['imageUrl', 'title', 'subprofileId'],
    });
    if (matchingItems.length === 0) return [];

    const parentSubprofileIds = [
      ...new Set(matchingItems.map((item) => item.subprofileId)),
    ];
    const subprofileRepository = dataSource.getRepository(Subprofile);
    const parentSubprofiles = await subprofileRepository.find({
      where: { id: In(parentSubprofileIds) },
      select: ['id', 'handle'],
    });
    // The FE builds `/p/<slug>` from this field, so it must carry the handle.
    const parentHandleById = new Map(
      parentSubprofiles.map((subprofile) => [subprofile.id, subprofile.handle]),
    );

    return matchingItems.map((item) => {
      const bareKey = toBareKey(String(item.imageUrl));
      const reference: MediaReference = {
        type: 'persona-item',
        entityId: item.subprofileId,
        label: item.title ?? '',
        slug: parentHandleById.get(item.subprofileId) ?? '',
      };
      return [bareKey, reference] as [string, MediaReference];
    });
  },
};

// --- persona-item nested photos: a SPECIAL source, the sibling of
// PERSONA_ITEM_SOURCE. A cover-up before photo and every work-in-progress
// session photo live inside `SubprofileItem.structured` (jsonb), so the plain
// `imageUrl` source never sees them. Prefilter with a LIKE ANY on the two
// sections that carry them, attribute exact membership in JS through
// `listItemImageRefs`, then look up the PARENT persona exactly as
// PERSONA_ITEM_SOURCE does (`entityId` = persona id, `slug` = handle,
// `label` = item title). The orphan sweep reads this resolver, so a live
// nested photo is never collected.
const PERSONA_ITEM_NESTED_SOURCE: MediaReferenceSource = {
  type: 'persona-item',
  field: 'SubprofileItem.structured',
  async resolve(dataSource, candidateBareKeys, candidateStoredForms) {
    if (candidateBareKeys.size === 0) return [];
    const patterns = [...candidateBareKeys].map((bareKey) => `%${bareKey}%`);
    const matchingItems = await dataSource
      .getRepository(SubprofileItem)
      .createQueryBuilder('item')
      .select(['item.id', 'item.title', 'item.subprofileId', 'item.structured'])
      .where('"item"."structured"::text LIKE ANY(:patterns)', { patterns })
      .andWhere('"item"."section" IN (:...sections)', {
        sections: [SubprofileSection.CoverUps, SubprofileSection.InProgress],
      })
      .getMany();
    if (matchingItems.length === 0) return [];

    const storedFormSet = new Set(candidateStoredForms);
    const exactMatches = matchingItems.flatMap((item) => {
      // One reference per bare key per item, so a repeated session photo
      // yields a single pair.
      const bareKeys = new Set(
        listItemImageRefs({ structured: item.structured })
          .filter((ref) => storedFormSet.has(ref))
          .map((ref) => toBareKey(ref))
          .filter((bareKey) => candidateBareKeys.has(bareKey)),
      );
      return [...bareKeys].map((bareKey) => ({ item, bareKey }));
    });
    if (exactMatches.length === 0) return [];

    const parentSubprofileIds = [
      ...new Set(exactMatches.map(({ item }) => item.subprofileId)),
    ];
    const parentSubprofiles = await dataSource.getRepository(Subprofile).find({
      where: { id: In(parentSubprofileIds) },
      select: ['id', 'handle'],
    });
    const parentHandleById = new Map(
      parentSubprofiles.map((subprofile) => [subprofile.id, subprofile.handle]),
    );

    return exactMatches.map(({ item, bareKey }) => {
      const reference: MediaReference = {
        type: 'persona-item',
        entityId: item.subprofileId,
        label: item.title ?? '',
        slug: parentHandleById.get(item.subprofileId) ?? '',
      };
      return [bareKey, reference] as [string, MediaReference];
    });
  },
};

// --- persona feed show art — SPECIAL source, shaped like PERSONA_ITEM_SOURCE.
// `SubprofileFeed.imageKey` is OUR stored copy of a connected podcast's show
// art (persona feed import): a `work-image` key the server wrote, which
// published episodes fall back to. It must count as in use, or the orphan
// sweep collects it from a live feed. Like an item, the feed has no page of
// its own, so the reference links to the PARENT persona and is labelled with
// the show's title. Typed `persona-item`, the reference type for content that
// sits inside a persona.
const PERSONA_FEED_SOURCE: MediaReferenceSource = {
  type: 'persona-item',
  field: 'SubprofileFeed.imageKey',
  async resolve(dataSource, _candidateBareKeys, candidateStoredForms) {
    if (candidateStoredForms.length === 0) return [];
    const matchingFeeds = await dataSource.getRepository(SubprofileFeed).find({
      where: { imageKey: In(candidateStoredForms) },
      select: ['imageKey', 'title', 'subprofileId'],
    });
    if (matchingFeeds.length === 0) return [];
    const parentSubprofiles = await dataSource.getRepository(Subprofile).find({
      where: { id: In([...new Set(matchingFeeds.map((f) => f.subprofileId))]) },
      select: ['id', 'handle'],
    });
    const parentHandleById = new Map(
      parentSubprofiles.map((subprofile) => [subprofile.id, subprofile.handle]),
    );
    return matchingFeeds.map((feed) => {
      const reference: MediaReference = {
        type: 'persona-item',
        entityId: feed.subprofileId,
        label: feed.title ?? '',
        slug: parentHandleById.get(feed.subprofileId) ?? '',
      };
      return [toBareKey(String(feed.imageKey)), reference] as [
        string,
        MediaReference,
      ];
    });
  },
};

// --- membership-card programme art — SPECIAL sources, beyond `plainSource`. -
// A `CommunityCard` row is the card PROGRAMME an issuer designs once, and it
// holds two uploads of its own: the crest printed on the card and the ground
// the card is painted on. Both were invisible to this resolver, so a crest or
// a background that is on every member's card read as "No references" in the
// media console and invited a delete that would have blanked live cards.
//
// They cannot use `plainSource` because the row carries no name or slug: its
// identity is the ISSUING community, reached through `issuerId`. So this
// resolves matching cards first, then looks up those communities (there is no
// ORM relation between the two entities) and returns the COMMUNITY's id and
// slug so the reference links to the community page for its kind, mirroring how
// `PERSONA_ITEM_SOURCE` links an item to its parent persona.
//
// A `collective`-issued programme has no `communities` row to resolve, so it
// comes back label- and slug-less: still a reference (the key IS in use, which
// is the part that must never be wrong), just without a link.
function cardProgramSource(config: {
  type: MediaReferenceType;
  field: string;
  column: 'crestMediaKey' | 'backgroundMediaKey';
}): MediaReferenceSource {
  return {
    type: config.type,
    field: config.field,
    async resolve(dataSource, _candidateBareKeys, candidateStoredForms) {
      if (candidateStoredForms.length === 0) return [];
      const communityCardRepository = dataSource.getRepository(CommunityCard);
      const matchingCards = await communityCardRepository.find({
        where: { [config.column]: In(candidateStoredForms) },
        select: ['id', config.column, 'issuerType', 'issuerId'],
      });
      if (matchingCards.length === 0) return [];

      const communityIssuerIds = [
        ...new Set(
          matchingCards
            .filter((card) => card.issuerType === CardIssuerType.Community)
            .map((card) => card.issuerId),
        ),
      ];
      const communityRepository = dataSource.getRepository(Community);
      const issuingCommunities =
        communityIssuerIds.length > 0
          ? await communityRepository.find({
              where: { id: In(communityIssuerIds) },
              select: ['id', 'name', 'slug', 'kind'],
            })
          : [];
      const communityById = new Map(
        issuingCommunities.map((community) => [community.id, community]),
      );

      return matchingCards.map((card) => {
        const bareKey = toBareKey(String(card[config.column]));
        const issuingCommunity = communityById.get(card.issuerId);
        const reference: MediaReference = {
          type: config.type,
          // The issuing community's id: `entityId` is what the frontend links
          // on, and a card programme has no page of its own.
          entityId: issuingCommunity?.id ?? card.id,
          label: issuingCommunity?.name ?? '',
          slug: issuingCommunity?.slug ?? '',
          // Only a resolved community issuer carries a kind; a collective
          // issuer (or a community row that is gone) gets no key.
          ...(issuingCommunity ? { communityKind: issuingCommunity.kind } : {}),
        };
        return [bareKey, reference] as [string, MediaReference];
      });
    },
  };
}

const CARD_PROGRAM_SOURCES: MediaReferenceSource[] = [
  cardProgramSource({
    type: 'card-crest',
    field: 'CommunityCard.crestMediaKey',
    column: 'crestMediaKey',
  }),
  cardProgramSource({
    type: 'card-background',
    field: 'CommunityCard.backgroundMediaKey',
    column: 'backgroundMediaKey',
  }),
];

/** Storage refs found in one row's structured column. Implement per source. */
type ExtractRefs = (row: ObjectLiteral) => string[];

/** Builds a structured (jsonb/array) source: prefilter with a LIKE ANY, then
 * attribute exact membership in JS against the candidate stored forms — LIKE
 * is a coarse prefilter only, never the source of a match. */
function arraySource(config: {
  type: MediaReferenceType;
  field: string;
  entity: new () => ObjectLiteral;
  column: string; // jsonb/array column, e.g. 'photos' | 'work' | 'gallery'
  idColumn: string;
  labelColumns: string[];
  slugColumn?: string;
  /** Extra SQL predicate ANDed onto the prefilter, written against
   *  `<tableAlias>`. Use it to skip rows that cannot hold an upload key at all
   *  (e.g. every message that is not a photo). */
  additionalWhere?: string;
  extractRefs: ExtractRefs;
}): MediaReferenceSource {
  return {
    type: config.type,
    field: config.field,
    async resolve(dataSource, candidateBareKeys, candidateStoredForms) {
      if (candidateBareKeys.size === 0) return [];
      const repository = dataSource.getRepository(config.entity);
      const patterns = [...candidateBareKeys].map((bareKey) => `%${bareKey}%`);
      const tableAlias = repository.metadata.tableName;
      // Prefilter: rows whose column text mentions any candidate bare key.
      const queryBuilder = repository
        .createQueryBuilder(tableAlias)
        .where(`${tableAlias}.${config.column}::text LIKE ANY(:patterns)`, {
          patterns,
        });
      if (config.additionalWhere) {
        queryBuilder.andWhere(config.additionalWhere);
      }
      const rows = await queryBuilder.getMany();
      const storedFormSet = new Set(candidateStoredForms);
      const pairs: Array<[string, MediaReference]> = [];
      for (const row of rows) {
        const label = config.labelColumns
          .map((labelColumn) => String(row[labelColumn] ?? ''))
          .join(' ')
          .trim();
        for (const rawRef of config.extractRefs(row)) {
          if (!storedFormSet.has(rawRef)) continue; // exact, no false positives
          const bareKey = toBareKey(rawRef);
          if (!candidateBareKeys.has(bareKey)) continue;
          pairs.push([
            bareKey,
            {
              type: config.type,
              entityId: String(row[config.idColumn]),
              label,
              ...(config.slugColumn
                ? { slug: String(row[config.slugColumn] ?? '') }
                : {}),
            },
          ]);
        }
      }
      return pairs;
    },
  };
}

export const ARRAY_MEDIA_REFERENCE_SOURCES: MediaReferenceSource[] = [
  arraySource({
    type: 'listing',
    field: 'Listing.photoGallery',
    entity: Listing,
    // Interpolated straight into raw SQL by `arraySource`, so this is the
    // COLUMN name, not the camelCase entity property (`photoGallery`) the
    // extractor below reads. `photo_gallery` is left alone by TypeORM's
    // `alias.property` substitution and resolves against the `listings` alias.
    column: 'photo_gallery',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
    // The ordered gallery: `[{ image, alt, caption }]`. Only `image` holds a
    // storage ref. `alt` and `caption` are prose about the photo, never keys.
    //
    // This is the only source over the gallery, and it is complete for the gallery.
    // Shop item photos have a source of their own, below. The legacy
    // `photos` column is still written, but only ever as a derived mirror of
    // the first four gallery entries (`legacySlotsFromGallery`), so every key it
    // holds is already in `photo_gallery`. A second source over it would report
    // the same listing twice for one key, since the resolver appends rather
    // than de-duplicating. The sibling `alt` column holds alt text, not storage
    // refs, and was never read here.
    extractRefs: (row) =>
      ((row.photoGallery ?? []) as Array<{ image?: unknown }>)
        .map((photo) => photo?.image)
        .filter((value): value is string => typeof value === 'string'),
  }),

  arraySource({
    type: 'listing',
    field: 'Listing.coverPhoto.image',
    entity: Listing,
    // Raw SQL column name (see the gallery source above).
    column: 'cover_photo',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
    // The owner's card cover: `{ image, alt }`. Only `image` holds a storage
    // ref. A key that is both the cover and a gallery photo is reported by
    // both sources, which names the same listing twice for that key; that is
    // accepted, since dropping either source would hide a real reference.
    extractRefs: (row) => {
      const image = (row.coverPhoto as { image?: unknown } | null)?.image;
      return typeof image === 'string' ? [image] : [];
    },
  }),

  arraySource({
    type: 'listing-menu',
    field: 'Listing.menu.file',
    entity: Listing,
    // Raw SQL column name (see the gallery source above).
    column: 'menu',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
    // The menu's one file. Sections and the link are prose and URLs to other
    // sites, never storage keys.
    extractRefs: (row) => {
      const fileUrl = (row.menu as { file?: { url?: unknown } | null } | null)
        ?.file?.url;
      return typeof fileUrl === 'string' ? [fileUrl] : [];
    },
  }),

  arraySource({
    type: 'listing',
    field: 'Listing.shopItems[].photo.image',
    entity: Listing,
    // Raw SQL column name (see the gallery source above).
    column: 'shop_items',
    idColumn: 'id',
    labelColumns: ['name'],
    slugColumn: 'slug',
    // "In the shop": `[{ id, name, price, link, photo }]`. Only `photo.image`
    // holds a storage ref; `link` points at another site. Typed `listing`, so
    // the media pages name the listing the photo sits on, as they do for a
    // gallery photo.
    extractRefs: (row) =>
      (
        (row.shopItems ?? []) as Array<{
          photo?: { image?: unknown } | null;
        }>
      )
        .map((item) => item?.photo?.image)
        .filter((value): value is string => typeof value === 'string'),
  }),

  arraySource({
    type: 'company-work',
    field: 'Company.work[].imageUrl',
    entity: Company,
    column: 'work',
    idColumn: 'id',
    labelColumns: ['nameText'],
    slugColumn: 'slug',
    extractRefs: (row) =>
      ((row.work ?? []) as Array<{ imageUrl?: unknown }>)
        .map((workItem) => workItem?.imageUrl)
        .filter((value): value is string => typeof value === 'string'),
  }),
  arraySource({
    type: 'housing',
    field: 'HousingListing.gallery',
    entity: HousingListing,
    column: 'gallery',
    idColumn: 'id',
    labelColumns: ['title'],
    slugColumn: 'slug',
    extractRefs: (row) =>
      ((row.gallery ?? []) as unknown[]).filter(
        (value): value is string => typeof value === 'string',
      ),
  }),
  arraySource({
    type: 'magazine-article',
    field: 'MagazineArticle.blocks[].src',
    entity: MagazineArticle,
    column: 'blocks',
    idColumn: 'id',
    labelColumns: ['title'],
    slugColumn: 'slug',
    // Only the `image` block kind carries a storage ref (`src`); every other
    // kind's strings are prose. A published article's photos were the largest
    // blind spot in this table — a member tidying "unused" uploads could break
    // a live piece with no warning at all.
    extractRefs: (row) =>
      ((row.blocks ?? []) as Array<{ kind?: unknown; src?: unknown }>)
        .filter((block) => block?.kind === 'image')
        .map((block) => block.src)
        .filter((value): value is string => typeof value === 'string'),
  }),
  arraySource({
    type: 'magazine-deck',
    field: 'MagazineDeck.slides[].src',
    entity: MagazineDeck,
    column: 'slides',
    idColumn: 'id',
    labelColumns: ['title'],
    slugColumn: 'slug',
    // `image` slides hold one `src`; a `before-after` interactive slide holds
    // two nested ones (`before.src`/`after.src`). Every other slide layout is
    // text or a stat.
    extractRefs: (row) =>
      ((row.slides ?? []) as Array<Record<string, unknown>>).flatMap(
        (slide) => {
          const nested = [slide.before, slide.after]
            .map((side) => (side as { src?: unknown } | undefined)?.src)
            .filter((value): value is string => typeof value === 'string');
          const src = slide.src;
          return typeof src === 'string' ? [src, ...nested] : nested;
        },
      ),
  }),
  arraySource({
    type: 'message-photo',
    field: 'Message.attachment.url',
    entity: Message,
    column: 'attachment',
    idColumn: 'conversationId',
    // A message has no title, and the conversation's does not belong in the
    // uploader's media list — the reference is deliberately label-less. It
    // exists to say "this photo is still in a conversation", nothing more.
    labelColumns: [],
    // `messages` is the largest table in the app and no index can serve a
    // `LIKE ANY` over a jsonb column, so narrow the scan to the only rows that
    // can possibly hold one of our keys: a photo message with an attachment.
    // A picked GIF stores an absolute provider URL, not a key.
    additionalWhere: `messages.attachment IS NOT NULL AND messages.kind = 'image'`,
    // A `kind:'gif'` attachment holds an absolute provider URL, never one of
    // our keys; the exact-membership check below filters those out anyway.
    // `previewUrl` is the same value as `url` for an uploaded image, but it is
    // read too so a future separate thumbnail key is not silently orphaned.
    extractRefs: (row) => {
      const attachment = row.attachment as
        { url?: unknown; previewUrl?: unknown } | null | undefined;
      // De-duplicated: for an uploaded photo `previewUrl` IS `url`, and the
      // same message must not be listed twice as two separate references.
      return [
        ...new Set(
          [attachment?.url, attachment?.previewUrl].filter(
            (value): value is string => typeof value === 'string',
          ),
        ),
      ];
    },
  }),
];

// --- Pulse Live question images: a SPECIAL source over raw SQL. A question
// row holds its image in `quizshow_questions.media_ref`, a few joins away
// from the owner that names it. A question image belongs to an event's quiz
// or to a member's game (a quiz with no event). An event quiz links to the
// event's Live game tab through the event's slug and is labelled with the
// event's title; a game links through its id and is labelled with its title
// only when the game owner uploaded the image. A game imported from an event
// keeps question images a co-host uploaded, and that co-host's My Media shows
// the game with a blank label so another member's game title stays private.
// Two places count as in use:
// - every quiz question that references the key. An event import copies the
//   source quiz with its keys unchanged, so one key can sit in the quizzes of
//   many events and games, and each of them is its own reference;
// - the frozen `quiz_snapshot` of an OPEN session (lobby, running or paused).
//   A host may edit the quiz during a live game while the screen still shows
//   the snapshot, so the image stays in use until the game ends. At most one
//   session per quiz is open, so the jsonb walk reads a handful of rows.
// A question image may also belong to a staff template (a quiz with a
// `template_id`). It is labelled with the template's card title and counts as
// in use while the template holds it.
// The two halves are one UNION so a live game lists its owner once. The events
// and templates joins are LEFT JOINs because a game has no event and only a
// template quiz has a template.
const QUIZSHOW_QUESTION_MEDIA_SQL = `
  SELECT
    "referenced"."media_ref" AS "media_ref",
    "quiz"."id" AS "quiz_id",
    "quiz"."title" AS "quiz_title",
    "quiz"."event_id" AS "quiz_event_id",
    "quiz"."owner_user_id" AS "quiz_owner_user_id",
    "quiz"."template_id" AS "quiz_template_id",
    "event"."title" AS "event_title",
    "event"."slug" AS "event_slug",
    "template"."card_title_en" AS "template_card_title_en",
    "template"."card_title_pt" AS "template_card_title_pt"
  FROM (
    SELECT
      "question"."media_ref"::text AS "media_ref",
      "quiz"."id" AS "quiz_id"
    FROM "quizshow_questions" "question"
    INNER JOIN "quizshow_rounds" "round" ON "round"."id" = "question"."round_id"
    INNER JOIN "quizshow_quizzes" "quiz" ON "quiz"."id" = "round"."quiz_id"
    WHERE "question"."media_ref" = ANY($1::text[])
    UNION
    SELECT
      "snapshot_question"."value"->>'mediaRef' AS "media_ref",
      "session"."quiz_id" AS "quiz_id"
    FROM "quizshow_sessions" "session"
    CROSS JOIN LATERAL jsonb_array_elements("session"."quiz_snapshot"->'rounds') AS "snapshot_round"
    CROSS JOIN LATERAL jsonb_array_elements("snapshot_round"."value"->'questions') AS "snapshot_question"
    WHERE "session"."status" IN ('lobby', 'running', 'paused')
      AND "snapshot_question"."value"->>'mediaRef' = ANY($1::text[])
  ) AS "referenced"
  INNER JOIN "quizshow_quizzes" "quiz" ON "quiz"."id" = "referenced"."quiz_id"
  LEFT JOIN "events" "event" ON "event"."id" = "quiz"."event_id"
  LEFT JOIN "quizshow_templates" "template" ON "template"."id" = "quiz"."template_id"
`;

interface QuizshowQuestionMediaRow {
  media_ref: string;
  quiz_id: string;
  quiz_title: string | null;
  quiz_event_id: string | null;
  quiz_owner_user_id: string | null;
  quiz_template_id: string | null;
  event_title: string | null;
  event_slug: string | null;
  template_card_title_en: string | null;
  template_card_title_pt: string | null;
}

/** True when the key's uploader is the game owner; a key with no uploader segment reads as someone else's. */
function isUploadedByGameOwner(
  bareKey: string,
  ownerUserId: string | null,
): boolean {
  const uploaderUserId = storageKeyOwnerId(bareKey);
  return (
    uploaderUserId !== null &&
    ownerUserId !== null &&
    uploaderUserId.toLowerCase() === ownerUserId.toLowerCase()
  );
}

/** The EN card title, or the PT card title when the EN one is blank. */
function templateCardTitle(row: QuizshowQuestionMediaRow): string {
  const englishTitle = row.template_card_title_en ?? '';
  if (englishTitle.trim() !== '') return englishTitle;
  return row.template_card_title_pt ?? '';
}

const QUIZSHOW_QUESTION_SOURCE: MediaReferenceSource = {
  type: 'quizshow-question',
  field: 'QuizshowQuestion.mediaRef',
  async resolve(dataSource, candidateBareKeys, candidateStoredForms) {
    if (candidateStoredForms.length === 0) return [];
    const rows: QuizshowQuestionMediaRow[] = await dataSource.query(
      QUIZSHOW_QUESTION_MEDIA_SQL,
      [candidateStoredForms],
    );
    // One reference per key per owner: the bare and the `/files/` form of a
    // key in the same quiz, or a question in the quiz and the open session's
    // snapshot, name the same event or game once.
    const seenKeyAndOwner = new Set<string>();
    const pairs: Array<[string, MediaReference]> = [];
    for (const row of rows) {
      const bareKey = toBareKey(String(row.media_ref));
      if (!candidateBareKeys.has(bareKey)) continue;
      const isEventQuiz = row.quiz_event_id !== null;
      const isTemplateQuiz = !isEventQuiz && row.quiz_template_id != null;
      const entityId = isEventQuiz
        ? row.quiz_event_id!
        : isTemplateQuiz
          ? row.quiz_template_id!
          : row.quiz_id;
      // A uuid holds no colon, so the first colon ends the owner id.
      const dedupeKey = `${entityId}:${bareKey}`;
      if (seenKeyAndOwner.has(dedupeKey)) continue;
      seenKeyAndOwner.add(dedupeKey);
      pairs.push([
        bareKey,
        isEventQuiz
          ? {
              type: 'quizshow-question',
              entityId,
              label: row.event_title ?? '',
              slug: row.event_slug ?? '',
            }
          : isTemplateQuiz
            ? {
                type: 'quizshow-template-question',
                entityId,
                label: templateCardTitle(row),
                slug: '',
              }
            : {
                type: 'quizshow-game-question',
                entityId,
                label: isUploadedByGameOwner(bareKey, row.quiz_owner_user_id)
                  ? (row.quiz_title ?? '')
                  : '',
                slug: '',
              },
      ]);
    }
    return pairs;
  },
};

export const MEDIA_REFERENCE_SOURCES: MediaReferenceSource[] = [
  ...PLAIN_MEDIA_REFERENCE_SOURCES,
  PERSONA_ITEM_SOURCE,
  PERSONA_ITEM_NESTED_SOURCE,
  PERSONA_FEED_SOURCE,
  ...CARD_PROGRAM_SOURCES,
  ...ARRAY_MEDIA_REFERENCE_SOURCES,
  QUIZSHOW_QUESTION_SOURCE,
];

/** `@IsImageReference` DTO fields that intentionally have NO resolver source
 *  because they cannot hold an upload key (external https URLs / colour tokens
 *  / editorial-only content blocks). Anything appearing in the codebase as an
 *  image field but absent from BOTH MEDIA_REFERENCE_SOURCES and this list
 *  fails the coverage tripwire (`media-reference-source-coverage.spec.ts`). */
export const RULED_OUT_IMAGE_FIELDS: string[] = [
  // `MagazineArticleVersion.blocks` is a frozen SNAPSHOT of an article's blocks
  // taken at a point in time. It is deliberately not a source: a key referenced
  // only by a superseded version is not live anywhere a reader can reach, and
  // counting history as "in use" would make every image an editor ever swapped
  // out permanently undeletable. The CURRENT blocks are covered by
  // `MagazineArticle.blocks[].src`.
  'MagazineArticleVersion.blocks',
  // `QuizshowSession.quizSnapshot` is the same kind of frozen copy: the quiz
  // as it stood when a live game opened. Once the game ends, a key referenced
  // only by that snapshot is history, and counting it would keep every image a
  // host ever swapped out of a quiz undeletable. The live quiz is covered by
  // `QuizshowQuestion.mediaRef`, and that source also reads the snapshot of an
  // OPEN session, the one copy a screen is still showing.
  'QuizshowSession.quizSnapshot',
  'Partner.logo',
  // A Studio scene cover and a Studio page photo store a SCOPED COPY of the
  // staff upload (`studio-scene/...` and `studio-landing/...`, minted by
  // `StorageService.copyObjectToStudioSceneScope` and
  // `copyObjectToStudioLandingScope`), and the staff upload itself is left for
  // the orphan sweep to reclaim. `StorageMaintenanceService` keeps a live copy
  // through its own `studio_scenes` and `studio_landing_photos` lookups, so the
  // resolver carries no source for either column.
  'StudioScene.coverKey',
  'StudioLandingPhoto.imageKey',
  // A homepage member photo stores a SCOPED COPY of the staff upload
  // (`homepage-landing/...`, minted by
  // `StorageService.copyObjectToHomepageLandingScope`) as a member slot's
  // `landing_feature.copy.photoKey`, and the staff upload itself is left for
  // the orphan sweep to reclaim. `StorageMaintenanceService` keeps a live copy
  // through its own `landing_feature` lookup, so the resolver carries no
  // source for it.
  'LandingFeature.copy.photoKey',
  // A public copy (`public-copies/...`, minted by
  // `StorageService.copyObjectToPublicCopyScope`) is the server-made copy a
  // signed-out visitor sees of an image a public surface shows, recorded in
  // `public_copies`. `StorageMaintenanceService` keeps a live copy through its
  // own `public_copies` lookup, so `publicKey` has no source. `sourceKey` is
  // the column value the copy was made from: that column's own source keeps
  // the original alive, and a copy row must never keep a replaced original
  // from being reclaimed, so it is never a reference either.
  'PublicCopy.publicKey',
  'PublicCopy.sourceKey',
];
