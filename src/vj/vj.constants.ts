import { HttpException, HttpStatus } from '@nestjs/common';
import { VJ_LIMITS } from './vj.contract';
import type { VjRefusalCode } from './vj-refusals.contract';

/** The pure refusal vocabulary lives in `./vj-refusals.contract`, which the
 *  frontend receives as a copy; these re-exports keep every importer of this
 *  file working. */
export {
  VJ_NOT_ADMIN_MESSAGE,
  VJ_REFUSAL_CODES,
  VJ_SCREEN_REPLACED_MESSAGE,
  VJ_SOCKET_ERROR_MESSAGES,
  VJ_STOPPED_MESSAGE,
  vjAckFailure,
} from './vj-refusals.contract';
export type { VjRefusalCode } from './vj-refusals.contract';

/** Status and fixed message of every refusal the VJ routes answer with.
 *  No message interpolates a clip title, pack name, scene name, set list
 *  name, event title, look, file name or key. */
export const VJ_REFUSALS: Record<
  VjRefusalCode,
  { status: HttpStatus; message: string }
> = {
  VJ_PACK_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    message: 'No VJ pack has this id.',
  },
  VJ_PACK_NAME_REQUIRED: {
    status: HttpStatus.BAD_REQUEST,
    message: 'A pack needs a name.',
  },
  VJ_PACK_NAME_TOO_LONG: {
    status: HttpStatus.BAD_REQUEST,
    message: `A pack name can be at most ${VJ_LIMITS.packNameMax} characters.`,
  },
  VJ_PACK_NAME_TAKEN: {
    status: HttpStatus.CONFLICT,
    message: 'Another pack already has this name.',
  },
  VJ_PACK_LIMIT_REACHED: {
    status: HttpStatus.CONFLICT,
    message: `The library holds at most ${VJ_LIMITS.packsMax} packs.`,
  },
  VJ_PACK_REORDER_MISMATCH: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The new order must list every pack exactly once.',
  },
  VJ_PACK_FULL: {
    status: HttpStatus.CONFLICT,
    message: `A pack holds at most ${VJ_LIMITS.packClipsMax} clips.`,
  },
  VJ_PACK_CLIPS_REORDER_MISMATCH: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The new order must list every clip of the pack exactly once.',
  },
  VJ_CLIP_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    message: 'No VJ clip has this id.',
  },
  VJ_CLIP_ALREADY_IN_PACK: {
    status: HttpStatus.CONFLICT,
    message: 'This clip is already in the pack.',
  },
  VJ_CLIP_NOT_IN_PACK: {
    status: HttpStatus.NOT_FOUND,
    message: 'This clip is not in the pack.',
  },
  VJ_CLIP_TITLE_REQUIRED: {
    status: HttpStatus.BAD_REQUEST,
    message: 'A clip needs a title.',
  },
  VJ_CLIP_TITLE_TOO_LONG: {
    status: HttpStatus.BAD_REQUEST,
    message: `A clip title can be at most ${VJ_LIMITS.clipTitleMax} characters.`,
  },
  VJ_CLIP_FIT_MODE_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The fit mode must be fill or fit.',
  },
  VJ_CLIP_DIMENSIONS_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Width and height must be whole numbers from 1 to 16384.',
  },
  VJ_CLIP_DURATION_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message:
      'A video needs a duration from 1 ms to one hour, and a GIF takes none.',
  },
  VJ_CLIP_KEY_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The storage key is not a VJ upload key.',
  },
  VJ_CLIP_KEY_IN_USE: {
    status: HttpStatus.CONFLICT,
    message: 'Another clip already stores this upload.',
  },
  VJ_CLIP_IDS_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: `clipIds must list 1 to ${VJ_LIMITS.mediaClipIdsMax} clip ids separated by commas.`,
  },
  VJ_LIBRARY_FULL: {
    status: HttpStatus.CONFLICT,
    message: `The library holds at most ${VJ_LIMITS.libraryClipsMax} clips.`,
  },
  VJ_UPLOAD_NOT_ADMIN: {
    status: HttpStatus.FORBIDDEN,
    message:
      'This account has no VJ access: VJ uploads need the Admin role or the VJ operator grant.',
  },
  VJ_UPLOAD_TYPE_UNSUPPORTED: {
    status: HttpStatus.BAD_REQUEST,
    message: 'This file type is not accepted for this VJ upload.',
  },
  VJ_UPLOAD_TOO_LARGE: {
    status: HttpStatus.PAYLOAD_TOO_LARGE,
    message: 'The file is over the size cap for this VJ upload.',
  },
  VJ_UPLOAD_FORMAT_MOV: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The upload is a QuickTime MOV file. Export it as MP4 or WebM.',
  },
  VJ_UPLOAD_CONTENT_MISMATCH: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The uploaded bytes do not match the file type.',
  },
  VJ_UPLOAD_MISSING: {
    status: HttpStatus.CONFLICT,
    message: 'The upload never reached storage.',
  },
  VJ_CLIP_FAVORITE_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'isFavorite must be true or false.',
  },
  VJ_CLIP_SPEED_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The default speed must be 0.25, 0.5, 1, 1.5, 2 or 4.',
  },
  VJ_CLIP_LOOP_MODE_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The loop mode must be loop or pingPong.',
  },
  VJ_CLIP_LOOP_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: `Loop points must sit inside the clip and leave at least ${VJ_LIMITS.loopMinLengthMs} ms between them.`,
  },
  VJ_EVENT_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    message: 'No event has this id.',
  },
  VJ_EVENT_NOT_LINKABLE: {
    status: HttpStatus.CONFLICT,
    message:
      'Only a published event open to the public or to members can link to a pack.',
  },
  VJ_SCENE_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    message: 'No VJ scene has this id.',
  },
  VJ_SCENE_NAME_REQUIRED: {
    status: HttpStatus.BAD_REQUEST,
    message: 'A scene needs a name.',
  },
  VJ_SCENE_NAME_TOO_LONG: {
    status: HttpStatus.BAD_REQUEST,
    message: `A scene name can be at most ${VJ_LIMITS.sceneNameMax} characters.`,
  },
  VJ_SCENE_LIMIT_REACHED: {
    status: HttpStatus.CONFLICT,
    message: `The library holds at most ${VJ_LIMITS.scenesMax} scenes.`,
  },
  VJ_SCENE_LOOK_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The scene look holds a field the projector cannot use.',
  },
  VJ_SCENE_CLIP_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    message: 'The scene look names a clip that no longer exists.',
  },
  VJ_SCENE_REORDER_MISMATCH: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The new order must list every scene exactly once.',
  },
  VJ_SETLIST_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    message: 'No VJ set list has this id.',
  },
  VJ_SETLIST_NAME_REQUIRED: {
    status: HttpStatus.BAD_REQUEST,
    message: 'A set list needs a name.',
  },
  VJ_SETLIST_NAME_TOO_LONG: {
    status: HttpStatus.BAD_REQUEST,
    message: `A set list name can be at most ${VJ_LIMITS.setlistNameMax} characters.`,
  },
  VJ_SETLIST_NAME_TAKEN: {
    status: HttpStatus.CONFLICT,
    message: 'Another set list already has this name.',
  },
  VJ_SETLIST_LIMIT_REACHED: {
    status: HttpStatus.CONFLICT,
    message: `The library holds at most ${VJ_LIMITS.setlistsMax} set lists.`,
  },
  VJ_SETLIST_REORDER_MISMATCH: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The new order must list every set list exactly once.',
  },
  VJ_SETLIST_ITEMS_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'items must be an array of steps.',
  },
  VJ_SETLIST_FULL: {
    status: HttpStatus.CONFLICT,
    message: `A set list holds at most ${VJ_LIMITS.setlistItemsMax} steps.`,
  },
  VJ_SETLIST_STEP_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message:
      'Each step needs a kind of scene or clip, the matching uuid, and only the fields id, kind, sceneId, clipId and duration.',
  },
  VJ_SETLIST_STEP_DURATION_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message:
      'A step length must be 2 to 600 seconds, or 4, 8, 16, 32 or 64 beats.',
  },
  VJ_SETLIST_ITEM_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    message: 'A step id names no item of this set list.',
  },
  VJ_SETLIST_LOOP_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: 'isLooping must be true or false.',
  },
  VJ_SETLIST_PATCH_EMPTY: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The update names no field to change.',
  },
  VJ_CONNECTION_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    message: 'No live VJ screen or remote has this connection id.',
  },
  VJ_CONNECTION_NOT_YOURS: {
    status: HttpStatus.FORBIDDEN,
    message: "This VJ connection belongs to another operator's show.",
  },
};

/** A body field a refusal may carry beside `statusCode`, `message` and `code`. */
export type VjRefusalExtra =
  | 'packId'
  | 'field'
  | 'kind'
  | 'maxBytes'
  | 'setlistId'
  | 'sceneId'
  | 'clipId'
  | 'lookField';

/** The extra body fields each code carries. `vjError` copies only these from
 *  its options, so a stray option never reaches a body. */
export const VJ_REFUSAL_EXTRAS: Record<
  VjRefusalCode,
  readonly VjRefusalExtra[]
> = {
  VJ_PACK_NOT_FOUND: [],
  VJ_PACK_NAME_REQUIRED: [],
  VJ_PACK_NAME_TOO_LONG: [],
  VJ_PACK_NAME_TAKEN: ['packId'],
  VJ_PACK_LIMIT_REACHED: [],
  VJ_PACK_REORDER_MISMATCH: [],
  VJ_PACK_FULL: ['packId'],
  VJ_PACK_CLIPS_REORDER_MISMATCH: [],
  VJ_CLIP_NOT_FOUND: ['clipId'],
  VJ_CLIP_ALREADY_IN_PACK: ['packId'],
  VJ_CLIP_NOT_IN_PACK: ['packId'],
  VJ_CLIP_TITLE_REQUIRED: [],
  VJ_CLIP_TITLE_TOO_LONG: [],
  VJ_CLIP_FIT_MODE_INVALID: [],
  VJ_CLIP_DIMENSIONS_INVALID: [],
  VJ_CLIP_DURATION_INVALID: [],
  VJ_CLIP_KEY_INVALID: ['field'],
  VJ_CLIP_KEY_IN_USE: ['field'],
  VJ_CLIP_IDS_INVALID: [],
  VJ_LIBRARY_FULL: [],
  VJ_UPLOAD_NOT_ADMIN: [],
  VJ_UPLOAD_TYPE_UNSUPPORTED: ['kind'],
  VJ_UPLOAD_TOO_LARGE: ['kind', 'maxBytes', 'field'],
  VJ_UPLOAD_FORMAT_MOV: ['field'],
  VJ_UPLOAD_CONTENT_MISMATCH: ['field'],
  VJ_UPLOAD_MISSING: ['field'],
  VJ_CLIP_FAVORITE_INVALID: [],
  VJ_CLIP_SPEED_INVALID: [],
  VJ_CLIP_LOOP_MODE_INVALID: [],
  VJ_CLIP_LOOP_INVALID: [],
  VJ_EVENT_NOT_FOUND: [],
  VJ_EVENT_NOT_LINKABLE: [],
  VJ_SCENE_NOT_FOUND: ['sceneId'],
  VJ_SCENE_NAME_REQUIRED: [],
  VJ_SCENE_NAME_TOO_LONG: [],
  VJ_SCENE_LIMIT_REACHED: [],
  VJ_SCENE_LOOK_INVALID: ['lookField'],
  VJ_SCENE_CLIP_NOT_FOUND: ['lookField'],
  VJ_SCENE_REORDER_MISMATCH: [],
  VJ_SETLIST_NOT_FOUND: [],
  VJ_SETLIST_NAME_REQUIRED: [],
  VJ_SETLIST_NAME_TOO_LONG: [],
  VJ_SETLIST_NAME_TAKEN: ['setlistId'],
  VJ_SETLIST_LIMIT_REACHED: [],
  VJ_SETLIST_REORDER_MISMATCH: [],
  VJ_SETLIST_ITEMS_INVALID: [],
  VJ_SETLIST_FULL: ['setlistId'],
  VJ_SETLIST_STEP_INVALID: [],
  VJ_SETLIST_STEP_DURATION_INVALID: [],
  VJ_SETLIST_ITEM_NOT_FOUND: [],
  VJ_SETLIST_LOOP_INVALID: [],
  VJ_SETLIST_PATCH_EMPTY: [],
  VJ_CONNECTION_NOT_FOUND: [],
  VJ_CONNECTION_NOT_YOURS: [],
};

/** What a caller may hand `vjError`: the body extras, each copied only when
 *  the code lists it. `sceneId` and `clipId` go only on a set list item
 *  refusal (a scene or clip route's own `:id` is never echoed), and
 *  `lookField` is a dot path of schema names with no value in it. */
export interface VjErrorOptions {
  field?: 'storageKey' | 'thumbnailStorageKey' | 'previewStorageKey';
  packId?: string;
  kind?: 'vj_clip' | 'vj_thumbnail' | 'vj_preview';
  maxBytes?: number;
  setlistId?: string;
  sceneId?: string;
  clipId?: string;
  lookField?: string;
}

/** The one way the VJ routes refuse a request: `{ statusCode, message, code }`
 *  plus each extra listed for the code in `VJ_REFUSAL_EXTRAS` whose option is
 *  defined. The message is always the fixed sentence from `VJ_REFUSALS`. */
export function vjError(
  code: VjRefusalCode,
  options?: VjErrorOptions,
): HttpException {
  const refusal = VJ_REFUSALS[code];
  const body: Record<string, unknown> = {
    statusCode: refusal.status,
    message: refusal.message,
    code,
  };
  for (const extra of VJ_REFUSAL_EXTRAS[code]) {
    const value = options?.[extra];
    if (value !== undefined) {
      body[extra] = value;
    }
  }
  return new HttpException(body, refusal.status);
}
