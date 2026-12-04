/**
 * The mappers that build the response shapes of the admin VJ routes
 * (contract v2 6.1 over v1 5.1); the shapes live in `./vj-rest.contract`.
 * Every object is a literal of its contract
 * fields, so a column added to an entity never reaches the wire, and no
 * object carries a storage key: media is addressed by URL only. Mappers take
 * structural row types, so this file imports no entity.
 */
import { toImageUrl } from '../common/image-url';
import type {
  VjClipMimeType,
  VjFitMode,
  VjLoopMode,
  VjMediaKind,
  VjSceneLook,
  VjSetlistItemKind,
  VjSpeedPreset,
  VjStepDuration,
  VjStepDurationKind,
} from './vj.contract';
import type {
  VjClipDTO,
  VjClipMediaDTO,
  VjCreatorDTO,
  VjEventCardDTO,
  VjEventCardUnavailableReason,
  VjEventOptionDTO,
  VjPackDTO,
  VjPackEventSummaryDTO,
  VjSceneDTO,
  VjSetlistDTO,
} from './vj-rest.contract';

/** The REST wire shapes live in `./vj-rest.contract`, which the frontend
 *  receives as a copy; these re-exports keep every importer of this file
 *  working. */
export { VJ_EVENT_CARD_UNAVAILABLE_REASONS } from './vj-rest.contract';
export type {
  CreateVjClipBody,
  CreateVjSceneBody,
  CreateVjSetlistBody,
  SetVjSetlistItemsBody,
  UpdateVjClipBody,
  UpdateVjSceneBody,
  UpdateVjSetlistBody,
  VjClipDTO,
  VjClipDeletedDTO,
  VjClipListDTO,
  VjClipMediaDTO,
  VjClipMediaListDTO,
  VjCreatorDTO,
  VjEventCardDTO,
  VjEventCardUnavailableReason,
  VjEventOptionDTO,
  VjEventOptionListDTO,
  VjPackClipsDTO,
  VjPackDTO,
  VjPackDeletedDTO,
  VjPackEventDTO,
  VjPackEventSummaryDTO,
  VjPackEventWithheldSummaryDTO,
  VjPackListDTO,
  VjPackMediaDTO,
  VjSceneDTO,
  VjSceneDeletedDTO,
  VjSceneListDTO,
  VjSetlistDTO,
  VjSetlistDeletedDTO,
  VjSetlistItemDTO,
  VjSetlistItemInput,
  VjSetlistListDTO,
} from './vj-rest.contract';

/** The profile columns the creator name needs. */
export interface VjCreatorProfileRow {
  userId: string;
  firstName: string;
  lastName: string;
}

/** One pack with its aggregates, as the library service reads it. */
export interface VjPackSummaryRow {
  id: string;
  name: string;
  position: number;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
  clipCount: number;
  totalByteSize: number;
  coverThumbnailKey: string | null;
}

/** The clip columns `toVjClip` reads; a `VjClip` entity satisfies it. */
export interface VjClipRow {
  id: string;
  title: string;
  mediaKind: VjMediaKind;
  mimeType: VjClipMimeType;
  byteSize: number;
  width: number;
  height: number;
  durationMs: number | null;
  storageKey: string;
  thumbnailStorageKey: string;
  fitMode: VjFitMode;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
  isFavorite: boolean;
  defaultSpeed: VjSpeedPreset;
  loopInMs: number | null;
  loopOutMs: number | null;
  loopMode: VjLoopMode;
  previewStorageKey: string | null;
}

/** The event columns the pack list reads for a linked event. */
export interface VjPackEventRow {
  id: string;
  title: string;
  startAt: Date;
  status: string;
  visibility: string;
}

/** The event columns the card and the upcoming list read; nothing else of
 *  the event reaches VJ. */
export interface VjEventRow {
  id: string;
  title: string;
  slug: string;
  startAt: Date;
  endAt: Date | null;
  timezone: string;
  neighbourhood: string | null;
  isOnline: boolean;
  status: string;
  visibility: string;
}

/** The scene columns `toVjScene` reads; the look comes in normalised. */
export interface VjSceneRow {
  id: string;
  name: string;
  packId: string | null;
  position: number;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The set list columns `toVjSetlist` reads. */
export interface VjSetlistRow {
  id: string;
  name: string;
  position: number;
  isLooping: boolean;
  stepDurationKind: VjStepDurationKind;
  stepDurationValue: number;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** One set list item as `toVjSetlist` reads it. */
export interface VjSetlistItemRow {
  id: string;
  position: number;
  kind: VjSetlistItemKind;
  sceneId: string | null;
  clipId: string | null;
  durationKind: VjStepDurationKind | null;
  durationValue: number | null;
}

/** The visibilities a listed event may have. */
const VJ_LISTED_EVENT_VISIBILITIES: readonly string[] = ['public', 'members'];

/** Names the creator from the profile map, or null when the column is null or
 *  the profile is gone. */
export function toVjCreator(
  userId: string | null,
  profiles: Map<string, VjCreatorProfileRow>,
): VjCreatorDTO | null {
  if (userId === null) {
    return null;
  }
  const profile = profiles.get(userId);
  if (!profile) {
    return null;
  }
  return {
    userId,
    displayName: `${profile.firstName} ${profile.lastName}`.trim(),
  };
}

/** Whether an event is listed: published, and public or members. */
export function isVjEventListed(row: {
  status: string;
  visibility: string;
}): boolean {
  return (
    row.status === 'published' &&
    VJ_LISTED_EVENT_VISIBILITIES.includes(row.visibility)
  );
}

/** A linked event as the pack list's summary; null when the pack links none. */
export function toVjPackEventSummary(
  row: VjPackEventRow | null,
): VjPackEventSummaryDTO | null {
  if (row === null) {
    return null;
  }
  return {
    id: row.id,
    title: row.title,
    startAt: row.startAt.toISOString(),
    isAvailable: isVjEventListed(row),
  };
}

/** A pack summary row as the contract's `VjPackDTO`. The event defaults to
 *  null for callers that read no event. */
export function toVjPack(
  row: VjPackSummaryRow,
  profiles: Map<string, VjCreatorProfileRow>,
  event: VjPackEventSummaryDTO | null = null,
): VjPackDTO {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    clipCount: Number(row.clipCount),
    totalByteSize: Number(row.totalByteSize),
    coverThumbnailUrl: toImageUrl(row.coverThumbnailKey),
    createdBy: toVjCreator(row.createdByUserId, profiles),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    event,
  };
}

/** A clip, the ids of every pack holding it and how many set list items
 *  play it, as the contract's `VjClipDTO`. A key `toImageUrl` cannot resolve
 *  answers an empty URL; a null preview key answers a null `previewUrl`. */
export function toVjClip(
  clip: VjClipRow,
  packIds: string[],
  setlistItemCount: number,
  profiles: Map<string, VjCreatorProfileRow>,
): VjClipDTO {
  return {
    id: clip.id,
    title: clip.title,
    mediaKind: clip.mediaKind,
    mimeType: clip.mimeType,
    byteSize: clip.byteSize,
    width: clip.width,
    height: clip.height,
    durationMs: clip.durationMs,
    fitMode: clip.fitMode,
    thumbnailUrl: toImageUrl(clip.thumbnailStorageKey) ?? '',
    mediaUrl: toImageUrl(clip.storageKey) ?? '',
    packIds: [...packIds],
    packCount: packIds.length,
    setlistItemCount: Number(setlistItemCount),
    createdBy: toVjCreator(clip.createdByUserId, profiles),
    createdAt: clip.createdAt.toISOString(),
    updatedAt: clip.updatedAt.toISOString(),
    isFavorite: clip.isFavorite,
    defaultSpeed: clip.defaultSpeed,
    loopInMs: clip.loopInMs,
    loopOutMs: clip.loopOutMs,
    loopMode: clip.loopMode,
    previewUrl: toImageUrl(clip.previewStorageKey),
  };
}

/** One signed preload item as the contract's `VjClipMediaDTO`. */
export function toVjClipMedia(
  clip: { id: string; mimeType: VjClipMimeType; byteSize: number },
  signed: { url: string; expiresAt: string },
): VjClipMediaDTO {
  return {
    clipId: clip.id,
    url: signed.url,
    expiresAt: signed.expiresAt,
    mimeType: clip.mimeType,
    byteSize: clip.byteSize,
  };
}

/** An event as one option of the upcoming list. */
export function toVjEventOption(row: VjEventRow): VjEventOptionDTO {
  return {
    id: row.id,
    title: row.title,
    startAt: row.startAt.toISOString(),
    endAt: row.endAt === null ? null : row.endAt.toISOString(),
    area: row.neighbourhood,
    isOnline: row.isOnline,
  };
}

/** Why the card may not show a linked event: `cancelled` first, then
 *  `not_listed` for a draft or a visibility outside public and members; null
 *  when the card may show it. */
export function vjEventCardUnavailableReason(
  row: VjEventRow,
): VjEventCardUnavailableReason | null {
  if (row.status === 'cancelled') {
    return 'cancelled';
  }
  if (!isVjEventListed(row)) {
    return 'not_listed';
  }
  return null;
}

/** An event as the projector's card. `path` is `gatheringPath(row.slug)`;
 *  `publicUrl` is null when `frontendUrl` is empty. */
export function toVjEventCard(
  row: VjEventRow,
  frontendUrl: string | null | undefined,
  path: string,
): VjEventCardDTO {
  const baseUrl = frontendUrl ? frontendUrl.replace(/\/+$/, '') : '';
  return {
    eventId: row.id,
    title: row.title,
    startAt: row.startAt.toISOString(),
    endAt: row.endAt === null ? null : row.endAt.toISOString(),
    timezone: row.timezone,
    area: row.neighbourhood,
    isOnline: row.isOnline,
    publicUrl: baseUrl === '' ? null : `${baseUrl}${path}`,
  };
}

/** A scene row and its normalised look as the contract's `VjSceneDTO`. */
export function toVjScene(
  row: VjSceneRow,
  look: VjSceneLook,
  setlistItemCount: number,
  profiles: Map<string, VjCreatorProfileRow>,
): VjSceneDTO {
  return {
    id: row.id,
    name: row.name,
    packId: row.packId,
    position: row.position,
    look,
    setlistItemCount: Number(setlistItemCount),
    createdBy: toVjCreator(row.createdByUserId, profiles),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A stored kind and value pair as a step length; either column null gives
 *  null (the step plays the sequence default). */
export function toVjStepDuration(
  kind: VjStepDurationKind | null,
  value: number | null,
): VjStepDuration | null {
  if (kind === null || value === null) {
    return null;
  }
  return { kind, value: Number(value) };
}

/** A set list row and its items, copied in the order given, as the
 *  contract's `VjSetlistDTO`. */
export function toVjSetlist(
  row: VjSetlistRow,
  items: VjSetlistItemRow[],
  profiles: Map<string, VjCreatorProfileRow>,
): VjSetlistDTO {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    isLooping: row.isLooping,
    stepDuration: {
      kind: row.stepDurationKind,
      value: Number(row.stepDurationValue),
    },
    items: items.map((item) => ({
      id: item.id,
      position: item.position,
      kind: item.kind,
      sceneId: item.sceneId,
      clipId: item.clipId,
      duration: toVjStepDuration(item.durationKind, item.durationValue),
    })),
    createdBy: toVjCreator(row.createdByUserId, profiles),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
