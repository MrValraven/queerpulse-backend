import { publicMediaReferenceFromImageUrl } from '../common/image-url';
import { isAvatarStorageKey } from './avatar-storage-key';
import { contentTypeForStorageKey } from './served-object';
import {
  SlotPhotoAdoptionPlan,
  SlotPhotoKind,
  planSlotPhotoAdoption,
  slotPhotoBareKey,
} from './slot-photo-adoption';
import { storageKeyOwnerId } from './storage-key';

/**
 * SEC-160: the pure half of `slot-photo-realign-cli.ts`. It finds photo
 * slots holding a member photo of another kind (an avatar or a story cover
 * reused from Your photos) and gives each one a copy of the slot's own kind,
 * the copy on write `SlotPhotoKeysService.adoptPhotoKeyForSlot` now does on
 * every save. Every database and bucket call goes through `RealignPorts`, so
 * this file holds the decisions and the spec drives them with fakes.
 *
 * SEC-170 adds a forum mode (`--forum`): a forum post photo that stores a
 * member avatar key (`avatars/<userId>/...` or `member-avatars/...`) shares
 * the avatar's URL, which ties an anonymous post to the member. Each one
 * gets a `forum-photo` copy (`planForumPhotoAdoption`).
 */

export type RealignMode = 'dry-run' | 'apply';

export interface RealignArguments {
  mode: RealignMode;
  /** With `--listings`: listing slots and review photos as well. */
  includesListings: boolean;
  /** With `--forum` (SEC-170): forum post photos holding an avatar key. */
  includesForum?: boolean;
}

export type RealignArgumentsResult =
  | { arguments: RealignArguments; errorMessage: null }
  | { arguments: null; errorMessage: string };

/** Each place a slot value lives, as the summary counts it. */
export type RealignSurface =
  | 'community_posts.image'
  | 'listings.photo_gallery'
  | 'listings.cover_photo'
  | 'listings.shop_items'
  | 'listings.menu'
  | 'listing_reviews.photo'
  | 'forum_post.image'
  | 'forum_post_photo.storage_key';

/** The table a row comes from; one guarded write per row. */
export type RealignTable =
  | 'community_posts'
  | 'listings'
  | 'listing_reviews'
  | 'forum_post'
  | 'forum_post_photo';

/** The kind a realigned value is copied to: a slot kind, or (SEC-170) a
 *  forum photo. */
export type RealignCopyKind = SlotPhotoKind | 'forum-photo';

export interface RealignSlotValue {
  surface: RealignSurface;
  slotKind: RealignCopyKind;
  value: string;
}

export interface RealignRow {
  id: string;
  values: readonly RealignSlotValue[];
}

/** One page of rows after `afterId` (null for the first page), by id. */
export type ListRealignRows = (
  afterId: string | null,
  limit: number,
) => Promise<RealignRow[]>;

export interface RealignPorts {
  log: (line: string) => void;
  warn: (line: string) => void;
  listCommunityPostRows: ListRealignRows;
  listListingRows: ListRealignRows;
  listReviewRows: ListRealignRows;
  /** SEC-170: `forum_post` rows whose `image` may hold an avatar key. */
  listForumPostRows: ListRealignRows;
  /** SEC-170: `forum_post_photo` rows whose `storage_key` may hold one. */
  listForumPhotoRows: ListRealignRows;
  /** The registry owner of an owner-free member avatar key, or null. */
  resolveMemberAvatarOwner: (storageKey: string) => Promise<string | null>;
  /** A fresh copy of `slotKind` under `ownerUserId` (with the source's
   *  crop), or null when the source object is missing. */
  copyToSlotKind: (
    sourceKey: string,
    ownerUserId: string,
    slotKind: RealignCopyKind,
  ) => Promise<string | null>;
  /**
   * In ONE transaction, replaces each old value of `replacements` with its
   * new value in the row's slots, only where the slot still holds the old
   * value, and answers the old values it replaced.
   */
  swapRowValues: (
    table: RealignTable,
    rowId: string,
    replacements: ReadonlyMap<string, string>,
  ) => Promise<ReadonlySet<string>>;
  /** Removes a copy no row ended up storing, with its crop. */
  discardCopy: (storageKey: string) => Promise<void>;
}

export interface RealignSummary {
  rowCount: number;
  valuesToRealignBySurface: Map<RealignSurface, number>;
  realignedBySurface: Map<RealignSurface, number>;
  ownerlessCount: number;
  missingSourceCount: number;
  changedMeanwhileCount: number;
  failureCount: number;
}

/** Rows per page. Small enough that a listings page of jsonb stays light. */
export const REALIGN_PAGE_SIZE = 200;

const USAGE =
  'Usage: slot-photo-realign-cli [--apply] [--listings] [--forum] (no flag is a dry run)';

export function parseRealignArguments(
  argv: readonly string[],
): RealignArgumentsResult {
  const realignArguments: RealignArguments = {
    mode: 'dry-run',
    includesListings: false,
    includesForum: false,
  };
  for (const argument of argv) {
    if (argument === '--') {
      continue;
    }
    if (argument === '--apply') {
      realignArguments.mode = 'apply';
      continue;
    }
    if (argument === '--listings') {
      realignArguments.includesListings = true;
      continue;
    }
    if (argument === '--forum') {
      realignArguments.includesForum = true;
      continue;
    }
    return {
      arguments: null,
      errorMessage: `Unknown argument "${argument}". ${USAGE}`,
    };
  }
  return { arguments: realignArguments, errorMessage: null };
}

/** The class and code of an error only: a driver message can quote a key,
 *  and a key names its owner. */
export function describeRealignError(error: unknown): string {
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

// --- Listing slot values -------------------------------------------------

/** The listing columns the realign reads and writes, as Postgres holds them. */
export interface ListingSlotColumns {
  photo_gallery: unknown;
  cover_photo: unknown;
  shop_items: unknown;
  menu: unknown;
  photos: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringAt(record: unknown, field: string): string | null {
  if (!isRecord(record)) {
    return null;
  }
  const value = record[field];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Every slot value a listing row holds, in the order a shared value takes
 * its copy kind from: gallery photos and shop item photos are
 * `listing-photo`, the cover `listing-cover`, the menu file `listing-menu`.
 * The legacy `photos` mirror is never a source: it only follows the
 * gallery (see `replaceListingSlotValues`).
 */
export function listingSlotValues(
  columns: ListingSlotColumns,
): RealignSlotValue[] {
  const values: RealignSlotValue[] = [];
  const galleryPhotos = Array.isArray(columns.photo_gallery)
    ? (columns.photo_gallery as unknown[])
    : [];
  for (const galleryPhoto of galleryPhotos) {
    const image = stringAt(galleryPhoto, 'image');
    if (image) {
      values.push({
        surface: 'listings.photo_gallery',
        slotKind: 'listing-photo',
        value: image,
      });
    }
  }
  const coverImage = stringAt(columns.cover_photo, 'image');
  if (coverImage) {
    values.push({
      surface: 'listings.cover_photo',
      slotKind: 'listing-cover',
      value: coverImage,
    });
  }
  const shopItems = Array.isArray(columns.shop_items)
    ? (columns.shop_items as unknown[])
    : [];
  for (const shopItem of shopItems) {
    const image = isRecord(shopItem) ? stringAt(shopItem.photo, 'image') : null;
    if (image) {
      values.push({
        surface: 'listings.shop_items',
        slotKind: 'listing-photo',
        value: image,
      });
    }
  }
  const menuFileUrl = isRecord(columns.menu)
    ? stringAt(columns.menu.file, 'url')
    : null;
  if (menuFileUrl) {
    values.push({
      surface: 'listings.menu',
      slotKind: 'listing-menu',
      value: menuFileUrl,
    });
  }
  return values;
}

/** The columns a replacement changed, ready to write, and the old values it
 *  found and replaced. */
export interface ListingSlotReplacement {
  changedColumns: Partial<ListingSlotColumns>;
  replacedValues: Set<string>;
}

/**
 * Pure: `columns` with every slot value that equals an old value of
 * `replacements` swapped for its new value, at the slot paths alone
 * (`photo_gallery[].image`, `cover_photo.image`, `shop_items[].photo.image`,
 * `menu.file.url`), plus the legacy `photos` mirror's four slots, which
 * mirror the first gallery photos. Nothing else in the row is touched.
 */
export function replaceListingSlotValues(
  columns: ListingSlotColumns,
  replacements: ReadonlyMap<string, string>,
): ListingSlotReplacement {
  const replacedValues = new Set<string>();
  const changedColumns: Partial<ListingSlotColumns> = {};
  const replaceField = (
    record: Record<string, unknown>,
    field: string,
  ): Record<string, unknown> | null => {
    const value = record[field];
    if (typeof value !== 'string') {
      return null;
    }
    const replacement = replacements.get(value);
    if (replacement === undefined) {
      return null;
    }
    replacedValues.add(value);
    return { ...record, [field]: replacement };
  };

  if (Array.isArray(columns.photo_gallery)) {
    let hasChanged = false;
    const nextGallery = (columns.photo_gallery as unknown[]).map(
      (galleryPhoto) => {
        const replaced = isRecord(galleryPhoto)
          ? replaceField(galleryPhoto, 'image')
          : null;
        hasChanged = hasChanged || replaced !== null;
        return replaced ?? galleryPhoto;
      },
    );
    if (hasChanged) {
      changedColumns.photo_gallery = nextGallery;
    }
  }
  if (isRecord(columns.cover_photo)) {
    const nextCover = replaceField(columns.cover_photo, 'image');
    if (nextCover) {
      changedColumns.cover_photo = nextCover;
    }
  }
  if (Array.isArray(columns.shop_items)) {
    let hasChanged = false;
    const nextShopItems = (columns.shop_items as unknown[]).map((shopItem) => {
      if (!isRecord(shopItem) || !isRecord(shopItem.photo)) {
        return shopItem;
      }
      const nextPhoto = replaceField(shopItem.photo, 'image');
      if (!nextPhoto) {
        return shopItem;
      }
      hasChanged = true;
      return { ...shopItem, photo: nextPhoto };
    });
    if (hasChanged) {
      changedColumns.shop_items = nextShopItems;
    }
  }
  if (isRecord(columns.menu) && isRecord(columns.menu.file)) {
    const nextFile = replaceField(columns.menu.file, 'url');
    if (nextFile) {
      changedColumns.menu = { ...columns.menu, file: nextFile };
    }
  }
  if (isRecord(columns.photos)) {
    let nextPhotos: Record<string, unknown> = columns.photos;
    for (const slotName of ['wide', 'd1', 'd2', 'vibe']) {
      const value = nextPhotos[slotName];
      // The mirror follows a value replaced in a real slot; it is never a
      // source of its own.
      if (
        typeof value === 'string' &&
        replacedValues.has(value) &&
        replacements.has(value)
      ) {
        nextPhotos = { ...nextPhotos, [slotName]: replacements.get(value) };
      }
    }
    if (nextPhotos !== columns.photos) {
      changedColumns.photos = nextPhotos;
    }
  }
  return { changedColumns, replacedValues };
}

// --- Forum photo values (SEC-170) -----------------------------------------

/**
 * Pure: whether a forum post photo value (`forum_post.image` or
 * `forum_post_photo.storage_key`) needs a `forum-photo` copy. Only a member
 * avatar key of either shape does: the profile renders it as its raw
 * `/files/<key>` URL, so a post photo that keeps it can be matched to the
 * member. Every other value is kept: a forum photo or a library photo of
 * another kind names its uploader and is already rendered by reference, and
 * an external URL or a public media reference names nobody.
 *
 * `ownerUserId` is the user id a legacy key names, or null for an
 * owner-free key, whose owner the registry holds. The copy goes under that
 * owner, as the forum composer mints `forum-photos/<uploaderUserId>/...`, so
 * erasure and the export find it under the member it belongs to.
 */
export function planForumPhotoAdoption(
  value: string | null | undefined,
): SlotPhotoAdoptionPlan {
  if (!value || publicMediaReferenceFromImageUrl(value) !== null) {
    return { action: 'keep' };
  }
  const bareKey = slotPhotoBareKey(value);
  if (
    !value.endsWith(bareKey) ||
    !isAvatarStorageKey(bareKey) ||
    !contentTypeForStorageKey(bareKey)?.startsWith('image/')
  ) {
    return { action: 'keep' };
  }
  return {
    action: 'copy',
    sourceKey: bareKey,
    ownerUserId: storageKeyOwnerId(bareKey),
    valuePrefix: value.slice(0, value.length - bareKey.length),
  };
}

function planAdoption(slotValue: RealignSlotValue): SlotPhotoAdoptionPlan {
  return slotValue.slotKind === 'forum-photo'
    ? planForumPhotoAdoption(slotValue.value)
    : planSlotPhotoAdoption(slotValue.value, slotValue.slotKind);
}

// --- The run ---------------------------------------------------------------

interface PendingCopy {
  oldValue: string;
  sourceKey: string;
  ownerUserId: string | null;
  slotKind: RealignCopyKind;
  valuePrefix: string;
  surfaces: RealignSurface[];
}

function increment<Key>(counts: Map<Key, number>, key: Key, by = 1): void {
  counts.set(key, (counts.get(key) ?? 0) + by);
}

/** The distinct values of one row that need a copy, each with the copy kind
 *  of the first slot it was found in and every surface holding it. */
export function pendingCopiesFor(row: RealignRow): PendingCopy[] {
  const pendingByValue = new Map<string, PendingCopy>();
  for (const slotValue of row.values) {
    const plan = planAdoption(slotValue);
    if (plan.action === 'keep') {
      continue;
    }
    const pending = pendingByValue.get(slotValue.value);
    if (pending) {
      pending.surfaces.push(slotValue.surface);
      continue;
    }
    pendingByValue.set(slotValue.value, {
      oldValue: slotValue.value,
      sourceKey: plan.sourceKey,
      ownerUserId: plan.ownerUserId,
      slotKind: slotValue.slotKind,
      valuePrefix: plan.valuePrefix,
      surfaces: [slotValue.surface],
    });
  }
  return [...pendingByValue.values()];
}

async function realignRow(
  ports: RealignPorts,
  table: RealignTable,
  row: RealignRow,
  mode: RealignMode,
  summary: RealignSummary,
): Promise<void> {
  const pendingCopies = pendingCopiesFor(row);
  for (const pending of pendingCopies) {
    for (const surface of pending.surfaces) {
      increment(summary.valuesToRealignBySurface, surface);
    }
  }
  if (mode === 'dry-run' || pendingCopies.length === 0) {
    return;
  }
  const replacements = new Map<string, string>();
  const copiedKeyByOldValue = new Map<string, string>();
  for (const pending of pendingCopies) {
    try {
      const ownerUserId =
        pending.ownerUserId ??
        (await ports.resolveMemberAvatarOwner(pending.sourceKey));
      if (ownerUserId === null) {
        summary.ownerlessCount += 1;
        continue;
      }
      const copiedKey = await ports.copyToSlotKind(
        pending.sourceKey,
        ownerUserId,
        pending.slotKind,
      );
      if (copiedKey === null) {
        summary.missingSourceCount += 1;
        continue;
      }
      copiedKeyByOldValue.set(pending.oldValue, copiedKey);
      replacements.set(pending.oldValue, `${pending.valuePrefix}${copiedKey}`);
    } catch (error) {
      summary.failureCount += 1;
      ports.warn(
        `${table} row ${row.id}: a copy failed: ${describeRealignError(error)}`,
      );
    }
  }
  if (replacements.size === 0) {
    return;
  }
  let replacedValues: ReadonlySet<string>;
  try {
    replacedValues = await ports.swapRowValues(table, row.id, replacements);
  } catch (error) {
    summary.failureCount += 1;
    ports.warn(
      `${table} row ${row.id}: the swap failed and rolled back: ${describeRealignError(error)}`,
    );
    replacedValues = new Set();
  }
  for (const pending of pendingCopies) {
    const copiedKey = copiedKeyByOldValue.get(pending.oldValue);
    if (copiedKey === undefined) {
      continue;
    }
    if (replacedValues.has(pending.oldValue)) {
      for (const surface of pending.surfaces) {
        increment(summary.realignedBySurface, surface);
      }
      continue;
    }
    summary.changedMeanwhileCount += 1;
    try {
      await ports.discardCopy(copiedKey);
    } catch (error) {
      // The orphan sweep reclaims it later: nothing stores it.
      ports.warn(
        `${table} row ${row.id}: an unused copy stays for the orphan sweep: ${describeRealignError(error)}`,
      );
    }
  }
}

async function realignTable(
  ports: RealignPorts,
  table: RealignTable,
  listRows: ListRealignRows,
  mode: RealignMode,
  summary: RealignSummary,
): Promise<void> {
  let afterId: string | null = null;
  for (;;) {
    const rows = await listRows(afterId, REALIGN_PAGE_SIZE);
    for (const row of rows) {
      summary.rowCount += 1;
      await realignRow(ports, table, row, mode, summary);
    }
    if (rows.length < REALIGN_PAGE_SIZE) {
      return;
    }
    afterId = rows[rows.length - 1]?.id ?? null;
    if (afterId === null) {
      return;
    }
  }
}

/**
 * The whole run: community posts always, listing slots and review photos
 * with `--listings`, forum post photos holding an avatar key with `--forum`.
 * A dry run counts the values a copy would realign and writes nothing;
 * `--apply` copies and swaps them row by row.
 */
export async function runSlotPhotoRealign(
  ports: RealignPorts,
  realignArguments: RealignArguments,
): Promise<RealignSummary> {
  const summary: RealignSummary = {
    rowCount: 0,
    valuesToRealignBySurface: new Map(),
    realignedBySurface: new Map(),
    ownerlessCount: 0,
    missingSourceCount: 0,
    changedMeanwhileCount: 0,
    failureCount: 0,
  };
  const { mode } = realignArguments;
  await realignTable(
    ports,
    'community_posts',
    ports.listCommunityPostRows,
    mode,
    summary,
  );
  if (realignArguments.includesListings) {
    await realignTable(ports, 'listings', ports.listListingRows, mode, summary);
    await realignTable(
      ports,
      'listing_reviews',
      ports.listReviewRows,
      mode,
      summary,
    );
  }
  if (realignArguments.includesForum) {
    await realignTable(
      ports,
      'forum_post',
      ports.listForumPostRows,
      mode,
      summary,
    );
    await realignTable(
      ports,
      'forum_post_photo',
      ports.listForumPhotoRows,
      mode,
      summary,
    );
  }
  return summary;
}

const SURFACE_ORDER: readonly RealignSurface[] = [
  'community_posts.image',
  'listings.photo_gallery',
  'listings.cover_photo',
  'listings.shop_items',
  'listings.menu',
  'listing_reviews.photo',
  'forum_post.image',
  'forum_post_photo.storage_key',
];

/** The report lines: counts only, never a key or a user id. */
export function formatRealignSummary(
  realignArguments: RealignArguments,
  summary: RealignSummary,
): string[] {
  const isApply = realignArguments.mode === 'apply';
  const lines = [
    `Slot photo realign (${isApply ? 'apply' : 'dry run, nothing written'}${
      realignArguments.includesListings ? ', with listings' : ''
    }${realignArguments.includesForum ? ', with forum photos' : ''})`,
    `Rows read: ${summary.rowCount}`,
  ];
  for (const surface of SURFACE_ORDER) {
    const toRealign = summary.valuesToRealignBySurface.get(surface) ?? 0;
    const realigned = summary.realignedBySurface.get(surface) ?? 0;
    if (toRealign === 0 && realigned === 0) {
      continue;
    }
    lines.push(
      isApply
        ? `  ${surface}: ${realigned} of ${toRealign} realigned`
        : `  ${surface}: ${toRealign} to realign`,
    );
  }
  if (isApply) {
    lines.push(
      `Skipped, owner erased or unregistered: ${summary.ownerlessCount}`,
      `Skipped, source object missing: ${summary.missingSourceCount}`,
      `Skipped, row changed during the run (copy discarded): ${summary.changedMeanwhileCount}`,
      `Failures: ${summary.failureCount}`,
    );
  }
  return lines;
}
