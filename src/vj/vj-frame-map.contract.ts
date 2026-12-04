/**
 * VJ frame maps: the payload and success ack of every acked client frame on
 * `/vj`, the payload of the one fire-and-forget client frame, and the payload
 * of every server frame. Type-level checks below fail the build when a map
 * and its name list in `./vj.contract` disagree, either way. Pure: it imports
 * only from `./vj.contract`.
 * `pnpm run contracts:emit` copies this file to
 * `queerpulse/src/shared/contracts/generated/vj/vj-frame-map.contract.ts`.
 */
import type {
  VjAttachPayload,
  VjAttachSuccess,
  VjClientFrameName,
  VjClockSyncPayload,
  VjCommandSuccess,
  VjExceptionFrame,
  VjGoClipPayload,
  VjGoGeneratorPayload,
  VjLibraryChange,
  VjRecallScenePayload,
  VjResetLookPayload,
  VjScreenAdvancePayload,
  VjScreenIdentifyFrame,
  VjScreenIdentifyPayload,
  VjScreenRenderModeFrame,
  VjScreenRoleFrame,
  VjScreensUpdateFrame,
  VjScreenStatusPayload,
  VjServerFrameName,
  VjSetCountdownPayload,
  VjSetEffectsPayload,
  VjSetEventCardPayload,
  VjSetLogoPayload,
  VjSetMixPayload,
  VjSetOverlayPayload,
  VjSetPackPayload,
  VjSetRenderModePayload,
  VjSetScreenOverridePayload,
  VjSetShufflePayload,
  VjSetStrobePayload,
  VjSetTempoPayload,
  VjSetTransitionPayload,
  VjSetlistSelectPayload,
  VjSetlistSetLoopingPayload,
  VjSetlistSetPlayingPayload,
  VjSetlistStepPayload,
  VjStageFrame,
  VjSwapMixPayload,
} from './vj.contract';

/** `session:reauth`: a fresh socket ticket for this connection. */
export interface VjReauthPayload {
  ticket: string;
}

/** The success fields of the `session:reauth` ack: the new `exp` in epoch
 *  seconds. The whole ack is `VjReauthAck`, which may fail with a transport code. */
export interface VjReauthSuccess {
  exp: number;
}

/** The success fields of the `screen:identify` ack: how many screens got the frame. */
export interface VjScreenIdentifySuccess {
  identifiedCount: number;
}

/** The success fields of the `screens:setRenderMode` ack: the screens
 *  connected at that moment. */
export interface VjSetRenderModeSuccess {
  reachedCount: number;
}

/** One entry per `VJ_CLIENT_FRAME_NAMES` member except `screen:status`
 *  (contract 7.5): the payload a client sends and the success fields of its ack. */
export interface VjClientFrameMap {
  'vj:attach': { payload: VjAttachPayload; success: VjAttachSuccess };
  'clock:sync': {
    payload: VjClockSyncPayload;
    success: Record<string, never>;
  };
  'session:reauth': { payload: VjReauthPayload; success: VjReauthSuccess };
  'stage:setPack': { payload: VjSetPackPayload; success: VjCommandSuccess };
  'stage:goClip': { payload: VjGoClipPayload; success: VjCommandSuccess };
  'stage:goGenerator': {
    payload: VjGoGeneratorPayload;
    success: VjCommandSuccess;
  };
  'stage:setTransition': {
    payload: VjSetTransitionPayload;
    success: VjCommandSuccess;
  };
  'stage:setOverlay': {
    payload: VjSetOverlayPayload;
    success: VjCommandSuccess;
  };
  'stage:setEffects': {
    payload: VjSetEffectsPayload;
    success: VjCommandSuccess;
  };
  'stage:setStrobe': { payload: VjSetStrobePayload; success: VjCommandSuccess };
  'stage:setShuffle': {
    payload: VjSetShufflePayload;
    success: VjCommandSuccess;
  };
  'stage:setTempo': { payload: VjSetTempoPayload; success: VjCommandSuccess };
  'stage:setMix': { payload: VjSetMixPayload; success: VjCommandSuccess };
  'stage:swapMix': { payload: VjSwapMixPayload; success: VjCommandSuccess };
  'stage:setScreenOverride': {
    payload: VjSetScreenOverridePayload;
    success: VjCommandSuccess;
  };
  'stage:resetLook': {
    payload: VjResetLookPayload;
    success: VjCommandSuccess;
  };
  'stage:recallScene': {
    payload: VjRecallScenePayload;
    success: VjCommandSuccess;
  };
  'stage:setlistSelect': {
    payload: VjSetlistSelectPayload;
    success: VjCommandSuccess;
  };
  'stage:setlistNext': {
    payload: VjSetlistStepPayload;
    success: VjCommandSuccess;
  };
  'stage:setlistPrevious': {
    payload: VjSetlistStepPayload;
    success: VjCommandSuccess;
  };
  'stage:setlistSetPlaying': {
    payload: VjSetlistSetPlayingPayload;
    success: VjCommandSuccess;
  };
  'stage:setlistSetLooping': {
    payload: VjSetlistSetLoopingPayload;
    success: VjCommandSuccess;
  };
  'stage:setCountdown': {
    payload: VjSetCountdownPayload;
    success: VjCommandSuccess;
  };
  'stage:setLogo': { payload: VjSetLogoPayload; success: VjCommandSuccess };
  'stage:setEventCard': {
    payload: VjSetEventCardPayload;
    success: VjCommandSuccess;
  };
  'screen:identify': {
    payload: VjScreenIdentifyPayload;
    success: VjScreenIdentifySuccess;
  };
  'screens:setRenderMode': {
    payload: VjSetRenderModePayload;
    success: VjSetRenderModeSuccess;
  };
  'screen:advance': {
    payload: VjScreenAdvancePayload;
    success: VjCommandSuccess;
  };
}

/** The client frames the server never acks, each to its payload. */
export interface VjUnackedClientFrameMap {
  'screen:status': VjScreenStatusPayload;
}

/** Every `VJ_SERVER_FRAME_NAMES` member to the payload the server sends with it. */
export interface VjServerFrameMap {
  'stage:state': VjStageFrame;
  'screen:role': VjScreenRoleFrame;
  'screens:update': VjScreensUpdateFrame;
  'library:changed': VjLibraryChange;
  'screen:identify': VjScreenIdentifyFrame;
  'screen:renderMode': VjScreenRenderModeFrame;
  exception: VjExceptionFrame;
}

/** Accepts `never` alone, so a non-empty name difference fails the build. */
export type VjNever<Value extends never> = Value;

/** Fails the build when `VJ_CLIENT_FRAME_NAMES` and the two client maps
 *  disagree: the first slot holds a listed name in neither map, the second a
 *  mapped name off the list. */
export type VjClientFrameMapCoverage = [
  VjNever<
    Exclude<
      VjClientFrameName,
      keyof VjClientFrameMap | keyof VjUnackedClientFrameMap
    >
  >,
  VjNever<
    Exclude<
      keyof VjClientFrameMap | keyof VjUnackedClientFrameMap,
      VjClientFrameName
    >
  >,
];

/** Fails the build when `VJ_SERVER_FRAME_NAMES` and `VjServerFrameMap`
 *  disagree, either way. */
export type VjServerFrameMapCoverage = [
  VjNever<Exclude<VjServerFrameName, keyof VjServerFrameMap>>,
  VjNever<Exclude<keyof VjServerFrameMap, VjServerFrameName>>,
];
