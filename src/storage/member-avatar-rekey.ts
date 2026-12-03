import type { EntityMetadata, EntityTarget, ObjectLiteral } from 'typeorm';
import { CinemaCollection } from '../cinema/entities/cinema-collection.entity';
import { CinemaSubmission } from '../cinema/entities/cinema-submission.entity';
import { CinemaTitle } from '../cinema/entities/cinema-title.entity';
import { Changemaker } from '../changemakers/entities/changemaker.entity';
import { Collection } from '../collections/entities/collection.entity';
import { CommunityPost } from '../communities/entities/community-post.entity';
import { Community } from '../communities/entities/community.entity';
import { Company } from '../companies/entities/company.entity';
import { Event } from '../events/entities/event.entity';
import { ForumPostPhoto } from '../forum/entities/forum-post-photo.entity';
import { ForumPost } from '../forum/entities/forum-post.entity';
import { HousingListing } from '../housing-listings/entities/housing-listing.entity';
import { Landlord } from '../landlords/entities/landlord.entity';
import { ListingReview } from '../listings/entities/listing-review.entity';
import { Listing } from '../listings/entities/listing.entity';
import { MagazineArticleVersion } from '../magazine/entities/magazine-article-version.entity';
import { MagazineArticle } from '../magazine/entities/magazine-article.entity';
import { MagazineAuthor } from '../magazine/entities/magazine-author.entity';
import { MagazineDeck } from '../magazine/entities/magazine-deck.entity';
import { MagazineIssue } from '../magazine/entities/magazine-issue.entity';
import { MagazineStorySubmission } from '../magazine/entities/magazine-story-submission.entity';
import { MediaCrop } from '../media-crops/entities/media-crop.entity';
import { CommunityCard } from '../membership-cards/entities/community-card.entity';
import { Conversation } from '../messaging/entities/conversation.entity';
import { PressContact } from '../press-kit/entities/press-contact.entity';
import { WorkItem } from '../profiles/entities/work-item.entity';
import { QuizshowQuestionRecord } from '../quizshow/entities/quizshow-question.entity';
import { QuizshowSessionRecord } from '../quizshow/entities/quizshow-session.entity';
import { StudioRelease } from '../studio/entities/studio-release.entity';
import { SubprofilePost } from '../subprofile-posts/entities/subprofile-post.entity';
import { SubprofileFeed } from '../subprofiles/entities/subprofile-feed.entity';
import { SubprofileItemRevision } from '../subprofiles/entities/subprofile-item-revision.entity';
import { SubprofileItem } from '../subprofiles/entities/subprofile-item.entity';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { FILES_PREFIX } from './bare-key';
import { MemberStorageKey } from './entities/member-storage-key.entity';
import type { UnreferencedKeysResult } from './storage-maintenance.service';
import {
  isPersonaScopedExtension,
  parseStorageKey,
  storageKeyOwnerId,
} from './storage-key';
import { UPLOAD_KIND_SPECS } from './upload-kinds';

/**
 * SEC-136 part 2: the pure half of the member avatar re-key CLI
 * (`member-avatar-rekey-cli.ts`). It holds the reference column table, the
 * SQL builders and the per-key state machine; the CLI wires them to the
 * database and the bucket. Nothing in here opens a connection of its own.
 */

/** Old keys handled per swap transaction. */
export const REKEY_BATCH_SIZE = 100;

export const APPLY_FLAG = '--apply';
export const DELETE_OLD_FLAG = '--delete-old';

export type RekeyMode = 'dry-run' | 'apply' | 'delete-old';

export type ParsedRekeyArguments =
  | { mode: RekeyMode; errorMessage: null }
  | { mode: null; errorMessage: string };

/** Reads the mode from the command-line flags. `--apply` and `--delete-old`
 *  are separate runs, a day or two apart, so asking for both is refused, as
 *  is any flag the CLI does not know (a typo must not fall back silently). */
export function parseRekeyArguments(
  argumentList: readonly string[],
): ParsedRekeyArguments {
  // A bare `--` is what `npm run <script> -- --apply` leaves behind.
  const unknownFlags = argumentList.filter(
    (argument) =>
      argument !== APPLY_FLAG &&
      argument !== DELETE_OLD_FLAG &&
      argument !== '--',
  );
  if (unknownFlags.length > 0) {
    return {
      mode: null,
      errorMessage: `Unknown argument(s): ${unknownFlags.join(' ')}. Use no flag for a dry run, ${APPLY_FLAG}, or ${DELETE_OLD_FLAG}.`,
    };
  }
  const isApplying = argumentList.includes(APPLY_FLAG);
  const isDeletingOld = argumentList.includes(DELETE_OLD_FLAG);
  if (isApplying && isDeletingOld) {
    return {
      mode: null,
      errorMessage: `${APPLY_FLAG} and ${DELETE_OLD_FLAG} run separately: run ${APPLY_FLAG}, wait 24 to 48 hours, then run ${DELETE_OLD_FLAG}.`,
    };
  }
  if (isApplying) {
    return { mode: 'apply', errorMessage: null };
  }
  if (isDeletingOld) {
    return { mode: 'delete-old', errorMessage: null };
  }
  return { mode: 'dry-run', errorMessage: null };
}

/** Whether a key is a legacy member avatar (`avatars/<userId>/<uuid><ext>`
 *  with an image extension), the only shape the CLI re-keys and the only
 *  one `StorageService.copyObjectToMemberAvatarScope` accepts. */
export function isLegacyAvatarKey(storageKey: string): boolean {
  return (
    parseStorageKey(storageKey) === UPLOAD_KIND_SPECS.avatar &&
    storageKeyOwnerId(storageKey) !== null &&
    isPersonaScopedExtension(storageKey.slice(storageKey.lastIndexOf('.')))
  );
}

/**
 * A printable handle for a key with every middle segment hidden, so a log
 * line never carries the user id a legacy key embeds. For
 * `avatars/<userId>/<uuid>.jpg` it prints the prefix, a star where the user
 * id was, and the first 8 characters of the object name plus its extension.
 * A key with fewer than three segments prints its first segment only.
 */
export function redactStorageKey(storageKey: string): string {
  const segments = storageKey.split('/');
  const firstSegment = segments[0] ?? '';
  if (segments.length < 3) {
    return `${firstSegment}/*`;
  }
  const lastSegment = segments[segments.length - 1] ?? '';
  const extensionStart = lastSegment.lastIndexOf('.');
  const extension =
    extensionStart > 0 ? lastSegment.slice(extensionStart + 1) : '';
  return `${firstSegment}/*/${lastSegment.slice(0, 8)}...${extension}`;
}

/** The error's class and code only: a driver or bucket message can quote the
 *  key (and with it the user id), so it is never printed. */
export function describeRekeyError(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return 'unknown error';
  }
  const candidate = error as { name?: unknown; code?: unknown; Code?: unknown };
  const name = typeof candidate.name === 'string' ? candidate.name : 'Error';
  const code =
    typeof candidate.code === 'string'
      ? candidate.code
      : typeof candidate.Code === 'string'
        ? candidate.Code
        : null;
  return code ? `${name} (${code})` : name;
}

// --- Reference columns --------------------------------------------------

/** Why a column is in the swap table. */
export type RekeySwapCoverage =
  /** A `MEDIA_REFERENCE_SOURCES` field. */
  | 'source'
  /** A frozen history copy the resolver ignores; swapped best-effort so a
   *  restore does not bring back a deleted object. */
  | 'snapshot'
  /** A derived mirror of a source column that some readers still read. */
  | 'mirror';

export interface RekeySwapColumn {
  /** The `MEDIA_REFERENCE_SOURCES` field it covers, or a descriptive name
   *  for a snapshot or mirror column. */
  field: string;
  entity: EntityTarget<ObjectLiteral>;
  /** Entity property holding the reference; table and column names come
   *  from TypeORM metadata. */
  propertyName: string;
  /** Entity property holding the persona id, for a persona row whose
   *  `edit_version` must rise when the column changes. */
  personaIdPropertyName?: string;
  coverage: RekeySwapCoverage;
}

/**
 * Every column the re-key rewrites. Each `MEDIA_REFERENCE_SOURCES` field is
 * either here or in `REKEY_EXCLUDED_FIELDS`; the spec and the CLI's own
 * start-up check both fail when a new source lands in neither.
 */
export const REKEY_SWAP_COLUMNS: readonly RekeySwapColumn[] = [
  {
    field: 'Profile.avatarUrl',
    entity: Profile,
    propertyName: 'avatarUrl',
    coverage: 'source',
  },
  {
    field: 'WorkItem.imageUrl',
    entity: WorkItem,
    propertyName: 'imageUrl',
    coverage: 'source',
  },
  {
    field: 'MagazineIssue.coverUrl',
    entity: MagazineIssue,
    propertyName: 'coverUrl',
    coverage: 'source',
  },
  {
    field: 'MagazineStorySubmission.coverImageKey',
    entity: MagazineStorySubmission,
    propertyName: 'coverImageKey',
    coverage: 'source',
  },
  {
    field: 'Event.coverImageUrl',
    entity: Event,
    propertyName: 'coverImageUrl',
    coverage: 'source',
  },
  {
    field: 'Conversation.avatarUrl',
    entity: Conversation,
    propertyName: 'avatarUrl',
    coverage: 'source',
  },
  {
    field: 'Subprofile.avatarUrl',
    entity: Subprofile,
    propertyName: 'avatarUrl',
    personaIdPropertyName: 'id',
    coverage: 'source',
  },
  {
    field: 'Subprofile.coverUrl',
    entity: Subprofile,
    propertyName: 'coverUrl',
    personaIdPropertyName: 'id',
    coverage: 'source',
  },
  {
    field: 'CommunityPost.image',
    entity: CommunityPost,
    propertyName: 'image',
    coverage: 'source',
  },
  {
    field: 'Community.coverImageUrl',
    entity: Community,
    propertyName: 'coverImageUrl',
    coverage: 'source',
  },
  {
    field: 'Community.avatarImageUrl',
    entity: Community,
    propertyName: 'avatarImageUrl',
    coverage: 'source',
  },
  {
    field: 'CinemaTitle.coverImageUrl',
    entity: CinemaTitle,
    propertyName: 'coverImageUrl',
    coverage: 'source',
  },
  {
    field: 'CinemaCollection.coverImageUrl',
    entity: CinemaCollection,
    propertyName: 'coverImageUrl',
    coverage: 'source',
  },
  {
    field: 'CinemaSubmission.posterKey',
    entity: CinemaSubmission,
    propertyName: 'posterKey',
    coverage: 'source',
  },
  {
    field: 'StudioRelease.coverKey',
    entity: StudioRelease,
    propertyName: 'coverKey',
    coverage: 'source',
  },
  {
    field: 'SubprofilePost.imageKey',
    entity: SubprofilePost,
    propertyName: 'imageKey',
    coverage: 'source',
  },
  {
    field: 'Landlord.photo',
    entity: Landlord,
    propertyName: 'photo',
    coverage: 'source',
  },
  {
    field: 'MagazineAuthor.avatarUrl',
    entity: MagazineAuthor,
    propertyName: 'avatarUrl',
    coverage: 'source',
  },
  {
    field: 'Changemaker.imageUrl',
    entity: Changemaker,
    propertyName: 'imageUrl',
    coverage: 'source',
  },
  {
    field: 'MagazineArticle.heroImageKey',
    entity: MagazineArticle,
    propertyName: 'heroImageKey',
    coverage: 'source',
  },
  {
    field: 'MagazineArticle.socialImage',
    entity: MagazineArticle,
    propertyName: 'socialImage',
    coverage: 'source',
  },
  {
    field: 'MagazineDeck.cover',
    entity: MagazineDeck,
    propertyName: 'cover',
    coverage: 'source',
  },
  {
    field: 'ListingReview.photo',
    entity: ListingReview,
    propertyName: 'photo',
    coverage: 'source',
  },
  {
    field: 'Collection.cover',
    entity: Collection,
    propertyName: 'cover',
    coverage: 'source',
  },
  {
    field: 'PressContact.avatarUrl',
    entity: PressContact,
    propertyName: 'avatarUrl',
    coverage: 'source',
  },
  {
    field: 'SubprofileItem.imageUrl',
    entity: SubprofileItem,
    propertyName: 'imageUrl',
    personaIdPropertyName: 'subprofileId',
    coverage: 'source',
  },
  {
    field: 'SubprofileItem.structured',
    entity: SubprofileItem,
    propertyName: 'structured',
    personaIdPropertyName: 'subprofileId',
    coverage: 'source',
  },
  {
    field: 'SubprofileFeed.imageKey',
    entity: SubprofileFeed,
    propertyName: 'imageKey',
    personaIdPropertyName: 'subprofileId',
    coverage: 'source',
  },
  {
    field: 'CommunityCard.crestMediaKey',
    entity: CommunityCard,
    propertyName: 'crestMediaKey',
    coverage: 'source',
  },
  {
    field: 'CommunityCard.backgroundMediaKey',
    entity: CommunityCard,
    propertyName: 'backgroundMediaKey',
    coverage: 'source',
  },
  {
    field: 'Listing.photoGallery',
    entity: Listing,
    propertyName: 'photoGallery',
    coverage: 'source',
  },
  {
    field: 'Listing.coverPhoto.image',
    entity: Listing,
    propertyName: 'coverPhoto',
    coverage: 'source',
  },
  {
    field: 'Listing.menu.file',
    entity: Listing,
    propertyName: 'menu',
    coverage: 'source',
  },
  {
    field: 'Listing.shopItems[].photo.image',
    entity: Listing,
    propertyName: 'shopItems',
    coverage: 'source',
  },
  {
    field: 'Company.work[].imageUrl',
    entity: Company,
    propertyName: 'work',
    coverage: 'source',
  },
  {
    field: 'HousingListing.gallery',
    entity: HousingListing,
    propertyName: 'gallery',
    coverage: 'source',
  },
  {
    field: 'MagazineArticle.blocks[].src',
    entity: MagazineArticle,
    propertyName: 'blocks',
    coverage: 'source',
  },
  {
    field: 'MagazineDeck.slides[].src',
    entity: MagazineDeck,
    propertyName: 'slides',
    coverage: 'source',
  },
  {
    field: 'QuizshowQuestion.mediaRef',
    entity: QuizshowQuestionRecord,
    propertyName: 'mediaRef',
    coverage: 'source',
  },
  {
    field: 'Listing.photos',
    entity: Listing,
    propertyName: 'photos',
    coverage: 'mirror',
  },
  {
    field: 'SubprofileItemRevision.snapshot',
    entity: SubprofileItemRevision,
    propertyName: 'snapshot',
    coverage: 'snapshot',
  },
  {
    field: 'MagazineArticleVersion.blocks',
    entity: MagazineArticleVersion,
    propertyName: 'blocks',
    coverage: 'snapshot',
  },
  {
    field: 'QuizshowSession.quizSnapshot',
    entity: QuizshowSessionRecord,
    propertyName: 'quizSnapshot',
    coverage: 'snapshot',
  },
];

/**
 * SEC-170: the forum post photo columns. They are never swapped: the new
 * key `--apply` gives an avatar is owner-free, so the forum read path would
 * have to hide it, and a post photo sharing the avatar's key can tie an
 * anonymous post to the member. Each forum photo holding an avatar key gets
 * its own `forum-photo` copy from the realign CLI's forum mode
 * (`slot-photo-realign-cli.ts --apply --forum`). The re-key reads these
 * columns for two things only: the dry run and `--apply` count the photos
 * still holding an avatar key and name that command, and `--delete-old`
 * keeps every old object a forum photo still holds, whatever the general
 * reference check answers.
 */
export const REKEY_FORUM_PHOTO_COLUMNS: readonly RekeySwapColumn[] = [
  {
    field: 'ForumPost.image',
    entity: ForumPost,
    propertyName: 'image',
    coverage: 'source',
  },
  {
    field: 'ForumPostPhoto.storageKey',
    entity: ForumPostPhoto,
    propertyName: 'storageKey',
    coverage: 'source',
  },
];

/** The operator command that gives forum photos holding an avatar key
 *  their own copies (SEC-170). */
export const FORUM_PHOTO_REALIGN_COMMAND =
  'node dist/storage/slot-photo-realign-cli.js --apply --forum (dev: npx ts-node -r tsconfig-paths/register src/storage/slot-photo-realign-cli.ts --apply --forum)';

/**
 * Reference fields the re-key leaves alone, with the reason. Most only ever
 * store a key of their own upload kind or a server-made scoped copy, so they
 * cannot hold a member avatar key. The forum photo fields can, and are left
 * alone on purpose (SEC-170, see `REKEY_FORUM_PHOTO_COLUMNS`).
 */
export const REKEY_EXCLUDED_FIELDS: readonly {
  field: string;
  reason: string;
}[] = [
  {
    field: 'Message.attachment.url',
    reason:
      'kind-gated: a photo message stores a message upload; also the largest table, so a scan here is costly',
  },
  {
    field: 'EventPhoto.storageKey',
    reason: 'kind-gated: stores event photo uploads only',
  },
  {
    field: 'Sticker.storageKey',
    reason: 'kind-gated: stores the rasterised sticker the server writes',
  },
  {
    field: 'VjClip.storageKey',
    reason: 'kind-gated: stores VJ clip uploads only',
  },
  {
    field: 'VjClip.thumbnailStorageKey',
    reason: 'kind-gated: stores VJ thumbnail uploads only',
  },
  {
    field: 'VjClip.previewStorageKey',
    reason: 'kind-gated: stores VJ preview uploads only',
  },
  {
    field: 'CinemaCaptionTrack.vttKey',
    reason: 'kind-gated: stores caption files only',
  },
  {
    field: 'StudioScene.coverKey',
    reason: 'stores a studio-scene scoped copy the server mints',
  },
  {
    field: 'StudioLandingPhoto.imageKey',
    reason: 'stores a studio-landing scoped copy the server mints',
  },
  {
    field: 'LandingFeature.copy.photoKey',
    reason: 'stores a homepage-landing scoped copy the server mints',
  },
  {
    field: 'PublicCopy.publicKey',
    reason: 'stores a public-copies scoped copy the server mints',
  },
  {
    field: 'PublicCopy.sourceKey',
    reason:
      'records the value a public copy was made from; a re-keyed source no longer matches, and the next public read makes a fresh copy',
  },
  {
    field: 'PersonaStorageKey.storageKey',
    reason:
      'persona_storage_keys holds persona-scoped keys only; unlinked personas are re-homed by persona-image-backfill-cli first',
  },
  ...REKEY_FORUM_PHOTO_COLUMNS.map((column) => ({
    field: column.field,
    reason:
      'SEC-170: a forum photo never takes the avatar key, so the anonymous post cannot be tied to the member; slot-photo-realign-cli --forum gives it a forum photo copy, and --delete-old keeps every old object it still holds',
  })),
];

/** The `MEDIA_REFERENCE_SOURCES` fields that are neither swapped nor
 *  excluded. Empty when the swap table is complete. */
export function findUncoveredReferenceFields(
  sourceFields: readonly string[],
): string[] {
  const coveredFields = new Set([
    ...REKEY_SWAP_COLUMNS.map((column) => column.field),
    ...REKEY_EXCLUDED_FIELDS.map((excluded) => excluded.field),
  ]);
  return sourceFields.filter((field) => !coveredFields.has(field));
}

// --- Metadata resolution -------------------------------------------------

/** How a column stores its value, which decides the replace expression. */
export type SwapColumnShape = 'text' | 'text-array' | 'json' | 'jsonb';

export interface ResolvedSwapColumn {
  field: string;
  tableName: string;
  columnName: string;
  shape: SwapColumnShape;
  personaIdColumnName: string | null;
}

export interface RekeySwapPlan {
  columns: ResolvedSwapColumn[];
  /** SEC-170: read only, never swapped (`REKEY_FORUM_PHOTO_COLUMNS`). */
  forumPhotoColumns: ResolvedSwapColumn[];
  mediaCrops: {
    tableName: string;
    keyColumnName: string;
    otherColumnNames: string[];
  };
  personas: {
    tableName: string;
    idColumnName: string;
    editVersionColumnName: string;
  };
}

export interface RekeyRegistryNames {
  tableName: string;
  storageKeyColumnName: string;
  userIdColumnName: string;
  uploadKindColumnName: string;
  legacyKeyColumnName: string;
  usersTableName: string;
  usersIdColumnName: string;
  mediaCropsTableName: string;
  mediaCropsKeyColumnName: string;
}

/** Anything that hands out TypeORM entity metadata (a `DataSource`). */
export interface RekeyMetadataSource {
  getMetadata(target: EntityTarget<ObjectLiteral>): EntityMetadata;
}

const TEXT_COLUMN_TYPES = new Set([
  'varchar',
  'character varying',
  'text',
  'char',
  'character',
]);

function columnNameOf(
  metadata: EntityMetadata,
  propertyName: string,
  label: string,
): string {
  const column = metadata.findColumnWithPropertyName(propertyName);
  if (!column) {
    throw new Error(
      `${label}: entity ${metadata.name} has no column for property ${propertyName}`,
    );
  }
  return column.databaseName;
}

function shapeOfColumn(
  metadata: EntityMetadata,
  propertyName: string,
  field: string,
): SwapColumnShape {
  const column = metadata.findColumnWithPropertyName(propertyName);
  if (!column) {
    throw new Error(
      `${field}: entity ${metadata.name} has no column for property ${propertyName}`,
    );
  }
  const typeName =
    typeof column.type === 'string'
      ? column.type
      : column.type === String
        ? 'varchar'
        : 'unknown';
  if (typeName === 'jsonb' || typeName === 'json') {
    return typeName;
  }
  if (!TEXT_COLUMN_TYPES.has(typeName)) {
    throw new Error(
      `${field}: column type ${typeName} cannot hold a storage key`,
    );
  }
  return column.isArray ? 'text-array' : 'text';
}

/** Resolves every swap column, the crop table and the persona table to
 *  database names. Throws before anything is written when an entity lost a
 *  property or a column type changed to one the swap cannot rewrite. */
export function resolveRekeySwapPlan(
  metadataSource: RekeyMetadataSource,
): RekeySwapPlan {
  const resolveColumn = (swapColumn: RekeySwapColumn): ResolvedSwapColumn => {
    const metadata = metadataSource.getMetadata(swapColumn.entity);
    return {
      field: swapColumn.field,
      tableName: metadata.tableName,
      columnName: columnNameOf(
        metadata,
        swapColumn.propertyName,
        swapColumn.field,
      ),
      shape: shapeOfColumn(metadata, swapColumn.propertyName, swapColumn.field),
      personaIdColumnName: swapColumn.personaIdPropertyName
        ? columnNameOf(
            metadata,
            swapColumn.personaIdPropertyName,
            swapColumn.field,
          )
        : null,
    };
  };
  const columns = REKEY_SWAP_COLUMNS.map(resolveColumn);
  const forumPhotoColumns = REKEY_FORUM_PHOTO_COLUMNS.map(resolveColumn);
  const mediaCropMetadata = metadataSource.getMetadata(MediaCrop);
  const mediaCropKeyColumnName = columnNameOf(
    mediaCropMetadata,
    'storageKey',
    'MediaCrop.storageKey',
  );
  const personaMetadata = metadataSource.getMetadata(Subprofile);
  return {
    columns,
    forumPhotoColumns,
    mediaCrops: {
      tableName: mediaCropMetadata.tableName,
      keyColumnName: mediaCropKeyColumnName,
      otherColumnNames: mediaCropMetadata.columns
        .map((column) => column.databaseName)
        .filter((columnName) => columnName !== mediaCropKeyColumnName),
    },
    personas: {
      tableName: personaMetadata.tableName,
      idColumnName: columnNameOf(personaMetadata, 'id', 'Subprofile.id'),
      editVersionColumnName: columnNameOf(
        personaMetadata,
        'editVersion',
        'Subprofile.editVersion',
      ),
    },
  };
}

/** Resolves the registry, users and crop table names for the CLI's own
 *  registry statements. */
export function resolveRekeyRegistryNames(
  metadataSource: RekeyMetadataSource,
): RekeyRegistryNames {
  const registryMetadata = metadataSource.getMetadata(MemberStorageKey);
  const userMetadata = metadataSource.getMetadata(User);
  const mediaCropMetadata = metadataSource.getMetadata(MediaCrop);
  return {
    tableName: registryMetadata.tableName,
    storageKeyColumnName: columnNameOf(
      registryMetadata,
      'storageKey',
      'MemberStorageKey.storageKey',
    ),
    userIdColumnName: columnNameOf(
      registryMetadata,
      'userId',
      'MemberStorageKey.userId',
    ),
    uploadKindColumnName: columnNameOf(
      registryMetadata,
      'uploadKind',
      'MemberStorageKey.uploadKind',
    ),
    legacyKeyColumnName: columnNameOf(
      registryMetadata,
      'legacyKey',
      'MemberStorageKey.legacyKey',
    ),
    usersTableName: userMetadata.tableName,
    usersIdColumnName: columnNameOf(userMetadata, 'id', 'User.id'),
    mediaCropsTableName: mediaCropMetadata.tableName,
    mediaCropsKeyColumnName: columnNameOf(
      mediaCropMetadata,
      'storageKey',
      'MediaCrop.storageKey',
    ),
  };
}

// --- SQL builders --------------------------------------------------------
//
// The swap statements take the batch as two parallel arrays, `$1` old keys
// and `$2` new keys, and `$3` = '/files/'. A reference matches in three forms:
// the bare key, `/files/<key>` and an absolute `<api>/files/<key>` (any
// host, so a value written under an earlier API_URL is covered too). The
// replace keeps whatever came before the key, so each form stays its form.

const MAPPING_FROM = `unnest($1::text[], $2::text[]) AS "mapping"("old_key", "new_key")`;

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Whether a scalar text value is the old key in one of its three forms.
 *  `filesPrefixParameter` is the placeholder bound to '/files/'. */
function textMatches(
  valueExpression: string,
  oldKeyExpression: string,
  filesPrefixParameter: string,
): string {
  return `(${valueExpression} = ${oldKeyExpression} OR right(${valueExpression}, length(${oldKeyExpression}) + length(${filesPrefixParameter})) = ${filesPrefixParameter} || ${oldKeyExpression})`;
}

/** The value with the old key at its end swapped for the new one. */
function textReplaced(valueExpression: string): string {
  return `CASE WHEN ${valueExpression} = "mapping"."old_key" THEN "mapping"."new_key" ELSE left(${valueExpression}, length(${valueExpression}) - length("mapping"."old_key")) || "mapping"."new_key" END`;
}

/** Whether a json value holds the old key as a whole string (`"<key>"`) or
 *  as the tail of a URL string (`.../files/<key>"`). */
function jsonMatches(
  textExpression: string,
  oldKeyExpression: string,
  filesPrefixParameter: string,
): string {
  return `(strpos(${textExpression}, '"' || ${oldKeyExpression} || '"') > 0 OR strpos(${textExpression}, ${filesPrefixParameter} || ${oldKeyExpression} || '"') > 0)`;
}

/** The WHERE predicate for one column against one old key expression. */
export function buildSwapColumnPredicate(
  column: ResolvedSwapColumn,
  oldKeyExpression: string,
  filesPrefixParameter: string,
): string {
  const columnExpression = `"target".${quoteIdentifier(column.columnName)}`;
  if (column.shape === 'text') {
    return textMatches(
      columnExpression,
      oldKeyExpression,
      filesPrefixParameter,
    );
  }
  if (column.shape === 'text-array') {
    return `EXISTS (SELECT 1 FROM unnest(${columnExpression}) AS "element"("value") WHERE ${textMatches('"element"."value"', oldKeyExpression, filesPrefixParameter)})`;
  }
  return jsonMatches(
    `${columnExpression}::text`,
    oldKeyExpression,
    filesPrefixParameter,
  );
}

function swapSetExpression(column: ResolvedSwapColumn): string {
  const columnExpression = `"target".${quoteIdentifier(column.columnName)}`;
  if (column.shape === 'text') {
    return textReplaced(columnExpression);
  }
  if (column.shape === 'text-array') {
    return `ARRAY(SELECT CASE WHEN ${textMatches('"element"."value"', '"mapping"."old_key"', '$3::text')} THEN ${textReplaced('"element"."value"')} ELSE "element"."value" END FROM unnest(${columnExpression}) WITH ORDINALITY AS "element"("value", "position") ORDER BY "element"."position")`;
  }
  const textExpression = `${columnExpression}::text`;
  return `replace(replace(${textExpression}, '"' || "mapping"."old_key" || '"', '"' || "mapping"."new_key" || '"'), $3::text || "mapping"."old_key" || '"', $3::text || "mapping"."new_key" || '"')::${column.shape}`;
}

/**
 * One swap pass over one column for the batch. Returns one row per changed
 * row, carrying the persona id when the column sits on a persona. A row that
 * holds two old keys of the batch (a json gallery) changes one key per pass,
 * since `UPDATE ... FROM` applies one mapping row per target row, so the
 * caller repeats the pass until it changes nothing.
 */
export function buildSwapStatement(column: ResolvedSwapColumn): string {
  const personaIdExpression = column.personaIdColumnName
    ? `"target".${quoteIdentifier(column.personaIdColumnName)}::text`
    : 'NULL::text';
  return `WITH "changed" AS (
  UPDATE ${quoteIdentifier(column.tableName)} AS "target"
     SET ${quoteIdentifier(column.columnName)} = ${swapSetExpression(column)}
    FROM ${MAPPING_FROM}
   WHERE ${buildSwapColumnPredicate(column, '"mapping"."old_key"', '$3::text')}
  RETURNING ${personaIdExpression} AS "persona_id"
)
SELECT "persona_id" FROM "changed"`;
}

/** Dry run: how many rows of one column reference any old key of the batch.
 *  Takes `$1` old keys and `$2` = '/files/'. */
export function buildCountStatement(column: ResolvedSwapColumn): string {
  return `SELECT count(*)::int AS "row_count"
  FROM ${quoteIdentifier(column.tableName)} AS "target"
 WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) AS "mapping"("old_key") WHERE ${buildSwapColumnPredicate(column, '"mapping"."old_key"', '$2::text')})`;
}

/**
 * SEC-170: which of the old keys `$1` a forum photo column still holds, in
 * any of the three forms (`$2` = '/files/'). `--delete-old` keeps each one.
 */
export function buildForumPhotoHeldKeysStatement(
  forumPhotoColumns: readonly ResolvedSwapColumn[],
): string {
  const heldPredicates = forumPhotoColumns.map(
    (column) =>
      `EXISTS (SELECT 1 FROM ${quoteIdentifier(column.tableName)} AS "target" WHERE ${buildSwapColumnPredicate(column, '"mapping"."old_key"', '$2::text')})`,
  );
  return `SELECT DISTINCT "mapping"."old_key" AS "storage_key"
  FROM unnest($1::text[]) AS "mapping"("old_key")
 WHERE ${heldPredicates.length > 0 ? heldPredicates.join('\n    OR ') : 'false'}`;
}

/**
 * SEC-170: how many forum photo values hold a value ending in an avatar key
 * of either shape. `$1` is `AVATAR_KEY_TAIL_SQL_PATTERN`.
 */
export function buildForumPhotoAvatarCountStatement(
  forumPhotoColumns: readonly ResolvedSwapColumn[],
): string {
  const countQueries = forumPhotoColumns.map(
    (column) =>
      `SELECT 1 FROM ${quoteIdentifier(column.tableName)} AS "target" WHERE "target".${quoteIdentifier(column.columnName)} ~ $1::text`,
  );
  if (countQueries.length === 0) {
    return `SELECT 0 AS "row_count"`;
  }
  return `SELECT count(*)::int AS "row_count" FROM (
  ${countQueries.join('\n  UNION ALL\n  ')}
) AS "held"`;
}

/** Copies each old key's reframe crop to its new key (a crop already on the
 *  new key wins). Takes `$1` old keys and `$2` new keys. */
export function buildMediaCropCopyStatement(
  mediaCrops: RekeySwapPlan['mediaCrops'],
): string {
  const keyColumn = quoteIdentifier(mediaCrops.keyColumnName);
  const otherColumns = mediaCrops.otherColumnNames.map(quoteIdentifier);
  return `WITH "copied" AS (
  INSERT INTO ${quoteIdentifier(mediaCrops.tableName)} (${[keyColumn, ...otherColumns].join(', ')})
  SELECT "mapping"."new_key", ${otherColumns.map((column) => `"crop".${column}`).join(', ')}
    FROM ${quoteIdentifier(mediaCrops.tableName)} AS "crop"
    JOIN unnest($1::text[], $2::text[]) AS "mapping"("old_key", "new_key")
      ON "crop".${keyColumn} = "mapping"."old_key"
  ON CONFLICT (${keyColumn}) DO NOTHING
  RETURNING 1
)
SELECT count(*)::int AS "copied_count" FROM "copied"`;
}

/** Drops the old keys' crops once copied. Takes `$1` old keys. */
export function buildMediaCropDeleteStatement(
  mediaCrops: RekeySwapPlan['mediaCrops'],
): string {
  return `DELETE FROM ${quoteIdentifier(mediaCrops.tableName)} WHERE ${quoteIdentifier(mediaCrops.keyColumnName)} = ANY($1::text[])`;
}

/** Raises `edit_version` on every persona the swap changed, so an editor
 *  open on the old keys reloads before it saves. Takes `$1` persona ids. */
export function buildEditVersionBumpStatement(
  personas: RekeySwapPlan['personas'],
): string {
  const editVersionColumn = quoteIdentifier(personas.editVersionColumnName);
  return `UPDATE ${quoteIdentifier(personas.tableName)} SET ${editVersionColumn} = ${editVersionColumn} + 1 WHERE ${quoteIdentifier(personas.idColumnName)} = ANY($1::uuid[])`;
}

// --- Swap executor -------------------------------------------------------

/** Anything that runs a raw statement (an `EntityManager` inside a
 *  transaction). */
export interface RekeyQuerySource {
  query(sql: string, parameters?: unknown[]): Promise<unknown>;
}

export interface RekeyPair {
  legacyKey: string;
  newKey: string;
}

export interface SwapOutcome {
  changedRowCountByField: Map<string, number>;
  copiedCropCount: number;
  bumpedPersonaCount: number;
}

/**
 * Swaps every reference to the batch's old keys for their new keys, moves
 * their crops and raises the changed personas' `edit_version`. Direct SQL
 * only. The caller runs it inside ONE transaction, so a crash leaves either
 * the whole batch swapped or none of it.
 */
export async function swapReferencesInTransaction(
  manager: RekeyQuerySource,
  plan: RekeySwapPlan,
  pairs: readonly RekeyPair[],
): Promise<SwapOutcome> {
  const changedRowCountByField = new Map<string, number>();
  if (pairs.length === 0) {
    return {
      changedRowCountByField,
      copiedCropCount: 0,
      bumpedPersonaCount: 0,
    };
  }
  const legacyKeys = pairs.map((pair) => pair.legacyKey);
  const newKeys = pairs.map((pair) => pair.newKey);
  const parameters = [legacyKeys, newKeys, FILES_PREFIX];
  const changedPersonaIds = new Set<string>();
  // A row holding k old keys needs k passes; one more proves it is done.
  const maximumPassCount = pairs.length + 1;
  for (const column of plan.columns) {
    const statement = buildSwapStatement(column);
    let changedRowCount = 0;
    for (let passIndex = 0; ; passIndex += 1) {
      if (passIndex >= maximumPassCount) {
        throw new Error(
          `${column.field}: the swap did not settle after ${maximumPassCount} passes`,
        );
      }
      const changedRows = (await manager.query(statement, parameters)) as {
        persona_id: string | null;
      }[];
      if (changedRows.length === 0) {
        break;
      }
      changedRowCount += changedRows.length;
      for (const changedRow of changedRows) {
        if (changedRow.persona_id) {
          changedPersonaIds.add(changedRow.persona_id);
        }
      }
    }
    if (changedRowCount > 0) {
      changedRowCountByField.set(column.field, changedRowCount);
    }
  }
  const copiedCropRows = (await manager.query(
    buildMediaCropCopyStatement(plan.mediaCrops),
    [legacyKeys, newKeys],
  )) as { copied_count: number }[];
  await manager.query(buildMediaCropDeleteStatement(plan.mediaCrops), [
    legacyKeys,
  ]);
  if (changedPersonaIds.size > 0) {
    await manager.query(buildEditVersionBumpStatement(plan.personas), [
      [...changedPersonaIds],
    ]);
  }
  return {
    changedRowCountByField,
    copiedCropCount: Number(copiedCropRows[0]?.copied_count ?? 0),
    bumpedPersonaCount: changedPersonaIds.size,
  };
}

/** Dry run: rows per field that reference any of the old keys. */
export async function countReferenceRows(
  querySource: RekeyQuerySource,
  plan: RekeySwapPlan,
  legacyKeys: readonly string[],
): Promise<Map<string, number>> {
  const rowCountByField = new Map<string, number>();
  if (legacyKeys.length === 0) {
    return rowCountByField;
  }
  for (const column of plan.columns) {
    const rows = (await querySource.query(buildCountStatement(column), [
      [...legacyKeys],
      FILES_PREFIX,
    ])) as { row_count: number }[];
    const rowCount = Number(rows[0]?.row_count ?? 0);
    if (rowCount > 0) {
      rowCountByField.set(column.field, rowCount);
    }
  }
  return rowCountByField;
}

// --- Per-key state machine -----------------------------------------------

/** Everything the state machine touches, so the spec can drive each crash
 *  point with mocks. The CLI wires these to the database and the bucket. */
// Property signatures (arrow types), so a spec can hand a mocked port to
// `expect` without tripping `unbound-method`.
export interface RekeyPorts {
  log: (line: string) => void;
  warn: (line: string) => void;
  /** Every object key under `avatars/`, all pages. */
  listLegacyAvatarObjectKeys: () => Promise<string[]>;
  /** Every registry row's `legacy_key` that is still set. */
  listPendingLegacyKeys: () => Promise<string[]>;
  /** Member-scoped references still held by unlinked personas. */
  countUnlinkedPersonaMemberScopedReferences: () => Promise<number>;
  /** legacy key -> registered new key, for the keys that have a row. */
  findRegisteredKeys: (
    legacyKeys: readonly string[],
  ) => Promise<Map<string, string>>;
  objectExists: (storageKey: string) => Promise<boolean>;
  /** Copies the bytes to a fresh `member-avatars/` key; null when the
   *  source object is gone. */
  copyToMemberAvatarScope: (legacyKey: string) => Promise<string | null>;
  /** The subset of `userIds` that still have an account (lowercase). */
  findExistingUserIds: (userIds: readonly string[]) => Promise<Set<string>>;
  /** Inserts the registry row and returns the new key registered for the
   *  legacy key: this copy's, or the one a concurrent run registered first. */
  registerCopy: (registration: {
    newKey: string;
    userId: string | null;
    legacyKey: string;
  }) => Promise<string>;
  /** Drops a row whose new object is gone, so the key is copied afresh. */
  forgetRegistration: (newKey: string, legacyKey: string) => Promise<void>;
  /** One transaction per batch. */
  swapReferences: (pairs: readonly RekeyPair[]) => Promise<SwapOutcome>;
  countReferenceRows: (
    legacyKeys: readonly string[],
  ) => Promise<Map<string, number>>;
  areUnreferenced: (
    storageKeys: readonly string[],
  ) => Promise<UnreferencedKeysResult>;
  /** SEC-170: forum photo values still holding an avatar key of either
   *  shape (`REKEY_FORUM_PHOTO_COLUMNS`). */
  countForumPhotoAvatarReferences: () => Promise<number>;
  /** SEC-170: the subset of `legacyKeys` a forum photo still holds. */
  findForumPhotoHeldKeys: (
    legacyKeys: readonly string[],
  ) => Promise<Set<string>>;
  deleteObject: (storageKey: string) => Promise<void>;
  /** Clears `legacy_key` on the row and drops any crop left on the old key. */
  clearLegacyKey: (legacyKey: string) => Promise<void>;
}

export interface RekeySummary {
  legacyKeyCount: number;
  skippedUnparseableCount: number;
  copiedCount: number;
  resumedCount: number;
  recopiedCount: number;
  missingSourceCount: number;
  concurrentCopyCount: number;
  swappedKeyCount: number;
  changedRowCountByField: Map<string, number>;
  copiedCropCount: number;
  bumpedPersonaCount: number;
  deletedCount: number;
  keptReferencedCount: number;
  /** SEC-170: old keys kept because a forum photo still holds them
   *  (a subset of `keptReferencedCount`). */
  keptForumPhotoCount: number;
  /** SEC-170: forum photo values still holding an avatar key. */
  forumPhotoAvatarCount: number;
  notRekeyedCount: number;
  failureCount: number;
}

export function createRekeySummary(): RekeySummary {
  return {
    legacyKeyCount: 0,
    skippedUnparseableCount: 0,
    copiedCount: 0,
    resumedCount: 0,
    recopiedCount: 0,
    missingSourceCount: 0,
    concurrentCopyCount: 0,
    swappedKeyCount: 0,
    changedRowCountByField: new Map(),
    copiedCropCount: 0,
    bumpedPersonaCount: 0,
    deletedCount: 0,
    keptReferencedCount: 0,
    keptForumPhotoCount: 0,
    forumPhotoAvatarCount: 0,
    notRekeyedCount: 0,
    failureCount: 0,
  };
}

function addCounts(
  target: Map<string, number>,
  source: ReadonlyMap<string, number>,
): void {
  for (const [field, count] of source) {
    target.set(field, (target.get(field) ?? 0) + count);
  }
}

function inBatches<Item>(items: readonly Item[], batchSize: number): Item[][] {
  const batches: Item[][] = [];
  for (let start = 0; start < items.length; start += batchSize) {
    batches.push(items.slice(start, start + batchSize));
  }
  return batches;
}

export interface RekeyWorkList {
  /** Sorted, unique legacy avatar keys: bucket objects plus registry rows
   *  whose legacy key is still set. */
  legacyKeys: string[];
  /** Keys under `avatars/` that do not parse as a legacy avatar key. */
  skippedKeys: string[];
  /** Bucket objects only (subset of `legacyKeys`). */
  bucketLegacyKeys: Set<string>;
  pendingLegacyKeys: Set<string>;
}

export async function collectRekeyWorkList(
  ports: RekeyPorts,
): Promise<RekeyWorkList> {
  const listedKeys = await ports.listLegacyAvatarObjectKeys();
  const pendingKeys = await ports.listPendingLegacyKeys();
  const skippedKeys: string[] = [];
  const bucketLegacyKeys = new Set<string>();
  for (const listedKey of listedKeys) {
    if (isLegacyAvatarKey(listedKey)) {
      bucketLegacyKeys.add(listedKey);
    } else {
      skippedKeys.push(listedKey);
    }
  }
  const pendingLegacyKeys = new Set<string>();
  for (const pendingKey of pendingKeys) {
    if (isLegacyAvatarKey(pendingKey)) {
      pendingLegacyKeys.add(pendingKey);
    } else {
      skippedKeys.push(pendingKey);
    }
  }
  return {
    legacyKeys: [
      ...new Set([...bucketLegacyKeys, ...pendingLegacyKeys]),
    ].sort(),
    skippedKeys,
    bucketLegacyKeys,
    pendingLegacyKeys,
  };
}

function reportSkippedKeys(ports: RekeyPorts, skippedKeys: string[]): void {
  for (const skippedKey of skippedKeys) {
    ports.warn(
      `Skipped ${redactStorageKey(skippedKey)}: not a legacy avatar key (avatars/<userId>/<uuid><ext>)`,
    );
  }
}

/** Refuses `--apply` while an unlinked persona still shows a member-scoped
 *  key: swapping it to a member avatar key would keep tying the persona to
 *  the member, so the persona backfill must re-home it first. */
async function passesPersonaPreflight(
  ports: RekeyPorts,
  summary: RekeySummary,
  isRefusing: boolean,
): Promise<boolean> {
  const pendingReferenceCount =
    await ports.countUnlinkedPersonaMemberScopedReferences();
  if (pendingReferenceCount === 0) {
    return true;
  }
  ports.warn(
    `${pendingReferenceCount} member-scoped reference(s) remain on unlinked personas. Run persona-image-backfill-cli with ${APPLY_FLAG} first (npx ts-node -r tsconfig-paths/register src/storage/persona-image-backfill-cli.ts ${APPLY_FLAG}).`,
  );
  if (isRefusing) {
    summary.failureCount += 1;
  }
  return false;
}

/**
 * SEC-170: counts the forum photos still holding an avatar key and names
 * the realign command. Never refuses: the re-key leaves those photos alone
 * (they are not in `REKEY_SWAP_COLUMNS`) and `--delete-old` keeps every old
 * object they hold, so any run order is safe; the realign is what stops
 * them sharing the avatar's photo.
 */
async function reportForumPhotoAvatarKeys(
  ports: RekeyPorts,
  summary: RekeySummary,
): Promise<void> {
  summary.forumPhotoAvatarCount = await ports.countForumPhotoAvatarReferences();
  if (summary.forumPhotoAvatarCount > 0) {
    ports.warn(
      `${summary.forumPhotoAvatarCount} forum photo(s) still hold an avatar key. The re-key leaves them as they are and ${DELETE_OLD_FLAG} keeps every old avatar they hold; give each its own forum photo key with ${FORUM_PHOTO_REALIGN_COMMAND}.`,
    );
  }
}

/**
 * Step 1 and 2 for one batch. Each key moves through:
 *   no row          -> copy to a fresh key, register (N, owner, 'avatar', K)
 *   row, N present  -> reuse N (a resumed run)
 *   row, N missing  -> drop the row (the orphan sweep took N), copy again
 * and then the batch's references swap in ONE transaction. A key that fails
 * before the swap is left out of it and retried by the next run.
 */
async function applyBatch(
  ports: RekeyPorts,
  batch: readonly string[],
  summary: RekeySummary,
): Promise<void> {
  const registeredKeys = await ports.findRegisteredKeys(batch);
  const ownerIds = [
    ...new Set(
      batch
        .map((legacyKey) => storageKeyOwnerId(legacyKey)?.toLowerCase())
        .filter((ownerId): ownerId is string => Boolean(ownerId)),
    ),
  ];
  const existingUserIds =
    ownerIds.length > 0
      ? await ports.findExistingUserIds(ownerIds)
      : new Set<string>();
  const pairs: RekeyPair[] = [];
  for (const legacyKey of batch) {
    try {
      let newKey = registeredKeys.get(legacyKey);
      if (newKey && !(await ports.objectExists(newKey))) {
        await ports.forgetRegistration(newKey, legacyKey);
        newKey = undefined;
        summary.recopiedCount += 1;
      }
      if (newKey) {
        summary.resumedCount += 1;
      } else {
        const copiedKey = await ports.copyToMemberAvatarScope(legacyKey);
        if (copiedKey === null) {
          summary.missingSourceCount += 1;
          ports.warn(
            `${redactStorageKey(legacyKey)}: the old object is gone and no copy is registered; nothing to re-key`,
          );
          continue;
        }
        const ownerId = storageKeyOwnerId(legacyKey)?.toLowerCase() ?? null;
        newKey = await ports.registerCopy({
          newKey: copiedKey,
          userId: ownerId && existingUserIds.has(ownerId) ? ownerId : null,
          legacyKey,
        });
        if (newKey !== copiedKey) {
          // A concurrent run registered first; this copy is unreferenced and
          // the orphan sweep reclaims it.
          summary.concurrentCopyCount += 1;
        }
        summary.copiedCount += 1;
      }
      pairs.push({ legacyKey, newKey });
    } catch (error) {
      summary.failureCount += 1;
      ports.warn(
        `${redactStorageKey(legacyKey)}: copy or register failed (${describeRekeyError(error)}); re-run ${APPLY_FLAG} to retry`,
      );
    }
  }
  if (pairs.length === 0) {
    return;
  }
  try {
    const outcome = await ports.swapReferences(pairs);
    summary.swappedKeyCount += pairs.length;
    addCounts(summary.changedRowCountByField, outcome.changedRowCountByField);
    summary.copiedCropCount += outcome.copiedCropCount;
    summary.bumpedPersonaCount += outcome.bumpedPersonaCount;
  } catch (error) {
    // The transaction rolled back: every reference still holds its old key,
    // and the registered copies are reused by the next run.
    summary.failureCount += pairs.length;
    ports.warn(
      `Swap failed for a batch of ${pairs.length} key(s) (${describeRekeyError(error)}); re-run ${APPLY_FLAG} to retry`,
    );
  }
}

/** `--apply`: copy, register and swap every legacy avatar key. */
export async function runRekeyApply(
  ports: RekeyPorts,
  batchSize: number = REKEY_BATCH_SIZE,
): Promise<RekeySummary> {
  const summary = createRekeySummary();
  if (!(await passesPersonaPreflight(ports, summary, true))) {
    ports.warn(`Refusing ${APPLY_FLAG}: nothing was copied or changed.`);
    return summary;
  }
  await reportForumPhotoAvatarKeys(ports, summary);
  const workList = await collectRekeyWorkList(ports);
  summary.legacyKeyCount = workList.legacyKeys.length;
  summary.skippedUnparseableCount = workList.skippedKeys.length;
  reportSkippedKeys(ports, workList.skippedKeys);
  const batches = inBatches(workList.legacyKeys, batchSize);
  for (const [batchIndex, batch] of batches.entries()) {
    const failureCountBefore = summary.failureCount;
    await applyBatch(ports, batch, summary);
    ports.log(
      `Batch ${batchIndex + 1}/${batches.length}: ${batch.length} key(s), ${summary.failureCount - failureCountBefore} failure(s)`,
    );
  }
  return summary;
}

/**
 * `--delete-old`: deletes each old object nothing references any more, then
 * clears its `legacy_key`. Deleting a missing object succeeds, so a run that
 * crashed between the two steps deletes again and clears on the next run.
 * A degraded reference check deletes nothing.
 *
 * SEC-170: an old key a forum photo still holds is always kept, whatever
 * the general reference check answers, since the re-key never rewrites a
 * forum photo. The forum lookup runs before any delete, so when it fails
 * the run stops with nothing deleted.
 */
export async function runRekeyDeleteOld(
  ports: RekeyPorts,
): Promise<RekeySummary> {
  const summary = createRekeySummary();
  const workList = await collectRekeyWorkList(ports);
  const pendingKeys = [...workList.pendingLegacyKeys].sort();
  summary.legacyKeyCount = pendingKeys.length;
  summary.notRekeyedCount = [...workList.bucketLegacyKeys].filter(
    (legacyKey) => !workList.pendingLegacyKeys.has(legacyKey),
  ).length;
  if (summary.notRekeyedCount > 0) {
    ports.warn(
      `${summary.notRekeyedCount} old avatar object(s) have no re-keyed copy yet and are left alone; run ${APPLY_FLAG} for them.`,
    );
  }
  if (pendingKeys.length === 0) {
    return summary;
  }
  const forumPhotoHeldKeys = await ports.findForumPhotoHeldKeys(pendingKeys);
  const result = await ports.areUnreferenced(pendingKeys);
  if (result.isDegraded) {
    summary.failureCount += 1;
    ports.warn(
      'The reference check is degraded (a reference source could not be read), so no old object was deleted. Re-run later.',
    );
    return summary;
  }
  for (const legacyKey of pendingKeys) {
    if (forumPhotoHeldKeys.has(legacyKey)) {
      summary.keptReferencedCount += 1;
      summary.keptForumPhotoCount += 1;
      ports.warn(
        `${redactStorageKey(legacyKey)}: a forum photo still holds it, kept. Run ${FORUM_PHOTO_REALIGN_COMMAND}, then ${DELETE_OLD_FLAG}.`,
      );
      continue;
    }
    if (!result.unreferencedKeys.has(legacyKey)) {
      summary.keptReferencedCount += 1;
      ports.warn(
        `${redactStorageKey(legacyKey)}: still referenced, kept. Re-run ${APPLY_FLAG}, then ${DELETE_OLD_FLAG}.`,
      );
      continue;
    }
    try {
      await ports.deleteObject(legacyKey);
      await ports.clearLegacyKey(legacyKey);
      summary.deletedCount += 1;
    } catch (error) {
      summary.failureCount += 1;
      ports.warn(
        `${redactStorageKey(legacyKey)}: delete failed (${describeRekeyError(error)}); re-run ${DELETE_OLD_FLAG} to retry`,
      );
    }
  }
  return summary;
}

/** Default mode: reports what `--apply` and `--delete-old` would do and
 *  writes nothing. */
export async function runRekeyDryRun(
  ports: RekeyPorts,
  batchSize: number = REKEY_BATCH_SIZE,
): Promise<RekeySummary> {
  const summary = createRekeySummary();
  await passesPersonaPreflight(ports, summary, false);
  await reportForumPhotoAvatarKeys(ports, summary);
  const workList = await collectRekeyWorkList(ports);
  summary.legacyKeyCount = workList.legacyKeys.length;
  summary.skippedUnparseableCount = workList.skippedKeys.length;
  reportSkippedKeys(ports, workList.skippedKeys);
  for (const batch of inBatches(workList.legacyKeys, batchSize)) {
    const registeredKeys = await ports.findRegisteredKeys(batch);
    summary.resumedCount += registeredKeys.size;
    summary.copiedCount += batch.length - registeredKeys.size;
    addCounts(
      summary.changedRowCountByField,
      await ports.countReferenceRows(batch),
    );
  }
  const pendingKeys = [...workList.pendingLegacyKeys].sort();
  if (pendingKeys.length > 0) {
    const forumPhotoHeldKeys = await ports.findForumPhotoHeldKeys(pendingKeys);
    const result = await ports.areUnreferenced(pendingKeys);
    if (result.isDegraded) {
      ports.warn(
        'The reference check is degraded right now; --delete-old would delete nothing.',
      );
    } else {
      summary.deletedCount = pendingKeys.filter(
        (legacyKey) =>
          result.unreferencedKeys.has(legacyKey) &&
          !forumPhotoHeldKeys.has(legacyKey),
      ).length;
      summary.keptReferencedCount = pendingKeys.length - summary.deletedCount;
      summary.keptForumPhotoCount = pendingKeys.filter((legacyKey) =>
        forumPhotoHeldKeys.has(legacyKey),
      ).length;
    }
  }
  return summary;
}

/** The closing report: counts only, never a key or an id. */
export function formatRekeySummary(
  mode: RekeyMode,
  summary: RekeySummary,
): string[] {
  const fieldLines = [...summary.changedRowCountByField.entries()]
    .sort(([leftField], [rightField]) => leftField.localeCompare(rightField))
    .map(([field, rowCount]) => `  ${field}: ${rowCount} row(s)`);
  if (mode === 'dry-run') {
    return [
      `Dry run, nothing written. ${summary.legacyKeyCount} legacy avatar key(s); ${summary.skippedUnparseableCount} skipped (unparseable).`,
      `${APPLY_FLAG} would copy ${summary.copiedCount} and resume ${summary.resumedCount} already registered.`,
      `Rows referencing an old key:`,
      ...(fieldLines.length > 0 ? fieldLines : ['  none']),
      `Forum photos holding an avatar key, left for the forum realign: ${summary.forumPhotoAvatarCount}.`,
      `${DELETE_OLD_FLAG} could delete ${summary.deletedCount} old object(s) now; ${summary.keptReferencedCount} still referenced (${summary.keptForumPhotoCount} by a forum photo).`,
    ];
  }
  if (mode === 'apply') {
    return [
      `${summary.legacyKeyCount} legacy avatar key(s); ${summary.skippedUnparseableCount} skipped (unparseable); ${summary.missingSourceCount} gone before copy.`,
      `Copied ${summary.copiedCount} (${summary.recopiedCount} re-copied, ${summary.concurrentCopyCount} lost to a concurrent run), resumed ${summary.resumedCount}, swapped ${summary.swappedKeyCount}.`,
      `Rows changed:`,
      ...(fieldLines.length > 0 ? fieldLines : ['  none']),
      `Crops moved: ${summary.copiedCropCount}. Personas bumped: ${summary.bumpedPersonaCount}. Failures: ${summary.failureCount}.`,
      `Forum photos holding an avatar key, left for the forum realign: ${summary.forumPhotoAvatarCount}.`,
      `Old keys keep working until ${DELETE_OLD_FLAG}. Wait 24 to 48 hours, then run ${DELETE_OLD_FLAG}.`,
    ];
  }
  return [
    `${summary.legacyKeyCount} re-keyed old object(s) pending; deleted ${summary.deletedCount}, kept ${summary.keptReferencedCount} still referenced (${summary.keptForumPhotoCount} by a forum photo), ${summary.notRekeyedCount} not re-keyed yet. Failures: ${summary.failureCount}.`,
  ];
}
