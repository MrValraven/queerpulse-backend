/**
 * REST wire shapes of the admin VJ routes (contract v2 6.1 over v1 5.1) and
 * of the live connections routes at `admin/vj/live`: every response DTO and
 * every request body. Dates are ISO 8601 strings, and no shape carries a
 * storage key. The mappers that build these shapes stay in `vj-response.ts`
 * and `vj-live-response.ts`. Pure: it imports only from `./vj.contract`.
 * `pnpm run contracts:emit` copies this file to
 * `queerpulse/src/shared/contracts/generated/vj/vj-rest.contract.ts`.
 */
import type {
  VjClipMimeType,
  VjFitMode,
  VjLoopMode,
  VjMediaKind,
  VjRenderer,
  VjSceneLook,
  VjSetlistItemKind,
  VjSpeedPreset,
  VjStepDuration,
} from './vj.contract';

/** The admin or VJ operator who created a pack, clip, scene or set list. */
export interface VjCreatorDTO {
  userId: string;
  /** `${firstName} ${lastName}`.trim() from profiles. */
  displayName: string;
}

/** The event a pack links, as the pack list shows it. */
export interface VjPackEventSummaryDTO {
  id: string;
  title: string;
  /** ISO. */
  startAt: string;
  /** False once the event is cancelled, unpublished or no longer public or members. */
  isAvailable: boolean;
}

/**
 * The linked event as a caller outside the platform staff tiers (a holder of
 * the `vj_operator` grant) gets it when members can no longer see the event:
 * cancelled, unpublished, narrowed to a private audience, hidden or removed by
 * moderation, or hosted by a space. The id and the flag stay so the library
 * can still say the link is broken; the title and the start are left out
 * (`VjEventLinkService.packsAsSeenBy`).
 */
export type VjPackEventWithheldSummaryDTO = Pick<
  VjPackEventSummaryDTO,
  'id' | 'isAvailable'
>;

export interface VjPackDTO {
  id: string;
  name: string;
  position: number;
  clipCount: number;
  /** Sum of its clips' byte size; 0 when empty. */
  totalByteSize: number;
  /** Thumbnail of the clip at position 0. */
  coverThumbnailUrl: string | null;
  /** Null when the column is null or the profile is gone. */
  createdBy: VjCreatorDTO | null;
  createdAt: string;
  updatedAt: string;
  /** Null when event_id is null. A VJ operator gets the withheld shape for
   *  an event members can no longer see. */
  event: VjPackEventSummaryDTO | VjPackEventWithheldSummaryDTO | null;
}

export interface VjClipDTO {
  id: string;
  title: string;
  mediaKind: VjMediaKind;
  mimeType: VjClipMimeType;
  byteSize: number;
  width: number;
  height: number;
  /** Null for a GIF. */
  durationMs: number | null;
  fitMode: VjFitMode;
  thumbnailUrl: string;
  /** Admin-only `/files` URL for the library preview. */
  mediaUrl: string;
  /** Every pack holding it, in pack position order. */
  packIds: string[];
  /** `packIds.length`; the delete dialog's count. */
  packCount: number;
  /** How many set list items play this clip; the delete dialog's count. */
  setlistItemCount: number;
  createdBy: VjCreatorDTO | null;
  createdAt: string;
  updatedAt: string;
  isFavorite: boolean;
  defaultSpeed: VjSpeedPreset;
  loopInMs: number | null;
  loopOutMs: number | null;
  loopMode: VjLoopMode;
  /** toImageUrl(previewStorageKey), admin-only /files URL; null with no preview. */
  previewUrl: string | null;
}

/** Position order. */
export interface VjPackListDTO {
  items: VjPackDTO[];
}

/** `created_at DESC, id DESC`. */
export interface VjClipListDTO {
  items: VjClipDTO[];
}

/** Pack order. */
export interface VjPackClipsDTO {
  pack: VjPackDTO;
  items: VjClipDTO[];
}

export interface VjClipMediaDTO {
  clipId: string;
  /** Presigned GET, fetched with `credentials: 'omit'`. */
  url: string;
  /** ISO; the URL works for a fetch that starts before it. */
  expiresAt: string;
  mimeType: VjClipMimeType;
  byteSize: number;
}

export interface VjPackMediaDTO {
  packId: string;
  /** Pack order. */
  items: VjClipMediaDTO[];
}

/** `GET clips/media`, in the order of the query's clipIds. */
export interface VjClipMediaListDTO {
  items: VjClipMediaDTO[];
}

export interface VjPackDeletedDTO {
  deletedPackId: string;
  clipsKeptCount: number;
}

export interface VjClipDeletedDTO {
  deletedClipId: string;
  removedFromPackCount: number;
  /** How many set list steps the delete removed with the clip. */
  removedFromSetlistCount: number;
}

/** One upcoming event a pack may link. */
export interface VjEventOptionDTO {
  id: string;
  title: string;
  startAt: string;
  endAt: string | null;
  /** The event's neighbourhood; null when unset. */
  area: string | null;
  isOnline: boolean;
}

/** `start_at ASC, id ASC`. */
export interface VjEventOptionListDTO {
  items: VjEventOptionDTO[];
}

/** What the projector's event card shows. Host, attendees and address stay out. */
export interface VjEventCardDTO {
  eventId: string;
  title: string;
  startAt: string;
  endAt: string | null;
  /** IANA zone the host set, for the date line. */
  timezone: string;
  area: string | null;
  isOnline: boolean;
  /** `${app.frontendUrl}${gatheringPath(slug)}` (src/events/event-paths.ts); null when FRONTEND_URL is unset. */
  publicUrl: string | null;
}

/** Why a linked event's card may not show. */
export const VJ_EVENT_CARD_UNAVAILABLE_REASONS = [
  'cancelled',
  'not_listed',
] as const;
export type VjEventCardUnavailableReason =
  (typeof VJ_EVENT_CARD_UNAVAILABLE_REASONS)[number];

/** `GET packs/:id/event`. */
export interface VjPackEventDTO {
  packId: string;
  /** Null when the pack links no event, or the linked event is unavailable. */
  card: VjEventCardDTO | null;
  /** Set only when the pack links an event the card may not show. */
  unavailableReason: VjEventCardUnavailableReason | null;
}

export interface VjSceneDTO {
  id: string;
  name: string;
  packId: string | null;
  position: number;
  look: VjSceneLook;
  /** How many set list items name this scene; the delete dialog's count. */
  setlistItemCount: number;
  createdBy: VjCreatorDTO | null;
  createdAt: string;
  updatedAt: string;
}

/** `position ASC, id ASC`. */
export interface VjSceneListDTO {
  items: VjSceneDTO[];
}

export interface VjSceneDeletedDTO {
  deletedSceneId: string;
  removedFromSetlistCount: number;
}

export interface VjSetlistItemDTO {
  id: string;
  position: number;
  kind: VjSetlistItemKind;
  /** Set on a scene step; null on a clip step. */
  sceneId: string | null;
  /** Set on a clip step; null on a scene step. */
  clipId: string | null;
  /** Null plays the sequence's stepDuration. */
  duration: VjStepDuration | null;
}

export interface VjSetlistDTO {
  id: string;
  name: string;
  position: number;
  isLooping: boolean;
  stepDuration: VjStepDuration;
  /** position ASC, id ASC. */
  items: VjSetlistItemDTO[];
  createdBy: VjCreatorDTO | null;
  createdAt: string;
  updatedAt: string;
}

/** `position ASC, id ASC`. */
export interface VjSetlistListDTO {
  items: VjSetlistDTO[];
}

export interface VjSetlistDeletedDTO {
  deletedSetlistId: string;
}

/** Body of POST /admin/vj/clips. The server derives mimeType, mediaKind and byteSize. */
export interface CreateVjClipBody {
  /** The file name without extension, cut to 120 code points by the frontend. */
  title: string;
  /** From the vj_clip presign. */
  storageKey: string;
  /** From the vj_thumbnail presign. */
  thumbnailStorageKey: string;
  width: number;
  height: number;
  /** Integer ms for a video. A GIF sends null or leaves it out (the server stores null either way). */
  durationMs?: number | null;
  /** Default "fill". */
  fitMode?: VjFitMode;
  /** When set, the clip is appended to that pack in the same transaction. */
  packId?: string | null;
}

/** `PATCH clips/:id` body (contract 6.3). */
export interface UpdateVjClipBody {
  title?: string;
  fitMode?: VjFitMode;
  isFavorite?: boolean;
  defaultSpeed?: VjSpeedPreset;
  loopInMs?: number | null;
  loopOutMs?: number | null;
  loopMode?: VjLoopMode;
}

/** `POST scenes` body. */
export interface CreateVjSceneBody {
  name: string;
  packId?: string | null;
  look: VjSceneLook;
}

/** `PATCH scenes/:id` body. */
export interface UpdateVjSceneBody {
  name?: string;
  packId?: string | null;
  look?: VjSceneLook;
}

/** One step in a whole-list write. `id` keeps an existing item of this set list. */
export type VjSetlistItemInput =
  | {
      id?: string;
      kind: 'scene';
      sceneId: string;
      duration?: VjStepDuration | null;
    }
  | {
      id?: string;
      kind: 'clip';
      clipId: string;
      duration?: VjStepDuration | null;
    };

/** `PUT setlists/:id/items`. */
export interface SetVjSetlistItemsBody {
  items: VjSetlistItemInput[];
}

/** `POST setlists`: sceneIds (remote "Make a sequence from these scenes") or items, one of the two. */
export interface CreateVjSetlistBody {
  name: string;
  sceneIds?: string[];
  items?: VjSetlistItemInput[];
  isLooping?: boolean;
  stepDuration?: VjStepDuration;
}

/** `PATCH setlists/:id`: at least one field. */
export interface UpdateVjSetlistBody {
  name?: string;
  isLooping?: boolean;
  stepDuration?: VjStepDuration;
}

export type VjLiveRole = 'screen' | 'remote';

export interface VjLiveConnectionDTO {
  /** The socket id. */
  connectionId: string;
  role: VjLiveRole;
  /** Screens only; null for a remote. */
  screenNumber: number | null;
  /** Screens only; false for a remote. */
  isLead: boolean;
  /** ISO. A screen's attach time, or the time a remote's attach landed. */
  connectedAt: string;
  /** A screen's last status report; null before the first one and for a remote. */
  isFullscreen: boolean | null;
  /** A screen's reported renderer; null before a valid health report and for a remote. */
  renderer: VjRenderer | null;
}

export interface VjLiveOwnerDTO {
  userId: string;
  /** `${firstName} ${lastName}`.trim() from profiles; empty when the profile is gone. */
  displayName: string;
}

export interface VjLiveStageDTO {
  owner: VjLiveOwnerDTO;
  isOwnStage: boolean;
  /** Screens by number, then remotes by `connectedAt`. */
  connections: VjLiveConnectionDTO[];
}

export interface VjLiveDTO {
  /** Stages with at least one attached connection: the caller's own first,
   *  then by owner name. */
  stages: VjLiveStageDTO[];
  /** Stages in scope held in memory with no attached connection. */
  idleStageCount: number;
}

export interface VjLiveStoppedDTO {
  stoppedScreenCount: number;
  stoppedRemoteCount: number;
}
