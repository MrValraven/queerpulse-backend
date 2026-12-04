import {
  VJ_LIMITS,
  createVjStageState,
  type VjStageState,
} from '../vj.contract';
import { vjTimerFireState, vjTimerTargets } from './vj-timer-targets';

const STAGE_EPOCH = '11111111-1111-4111-8111-111111111111';
const START = 1_800_000_000_000;
const SETLIST_ID = '44444444-4444-4444-8444-444444444444';
const ITEM_ID = '55555555-5555-4555-8555-555555555555';

function baseState(): VjStageState {
  return createVjStageState(STAGE_EPOCH, START);
}

function strobingState(strobeStartedAt: number): VjStageState {
  const state = baseState();
  return {
    ...state,
    effects: { ...state.effects, isStrobing: true, strobeStartedAt },
  };
}

function overlayState(hideAt: number | null): VjStageState {
  const state = baseState();
  return {
    ...state,
    overlay: { ...state.overlay, text: 'Hello', isVisible: true, hideAt },
  };
}

function countdownState(targetAt: number): VjStageState {
  const state = baseState();
  return {
    ...state,
    countdown: { isVisible: true, targetAt, label: 'Doors' },
  };
}

function playingState(stepEndsAt: number): VjStageState {
  const state = baseState();
  return {
    ...state,
    activeSetlistId: SETLIST_ID,
    setlistIndex: 0,
    setlistPlayback: {
      ...state.setlistPlayback,
      status: 'playing',
      itemId: ITEM_ID,
      stepStartedAt: stepEndsAt - 8000,
      stepEndsAt,
      stepDurationMs: 8000,
    },
  };
}

describe('vj-timer-targets', () => {
  describe('vjTimerTargets', () => {
    it('wants nothing from a quiet stage', () => {
      expect(vjTimerTargets(baseState())).toEqual({
        strobe: null,
        overlay: null,
        countdown: null,
        setlist: null,
      });
    });

    it('targets the strobe ten seconds after its stamp, only while strobing', () => {
      expect(vjTimerTargets(strobingState(START + 500)).strobe).toBe(
        START + 500 + VJ_LIMITS.strobeMaxDurationMs,
      );
      const stopped = strobingState(START + 500);
      expect(
        vjTimerTargets({
          ...stopped,
          effects: { ...stopped.effects, isStrobing: false },
        }).strobe,
      ).toBeNull();
    });

    it('targets the overlay at hideAt and the countdown ten seconds after zero, only while visible', () => {
      const state: VjStageState = {
        ...overlayState(START + 5000),
        countdown: countdownState(START + 8000).countdown,
      };
      expect(vjTimerTargets(state)).toEqual({
        strobe: null,
        overlay: START + 5000,
        countdown: START + 8000 + VJ_LIMITS.countdownHoldMs,
        setlist: null,
      });
      expect(vjTimerTargets(overlayState(null)).overlay).toBeNull();
    });

    it('targets the step timer quantizedAdvanceEarlyMs before the step ends', () => {
      expect(vjTimerTargets(playingState(START + 8000)).setlist).toBe(
        START + 8000 - VJ_LIMITS.quantizedAdvanceEarlyMs,
      );
    });
  });

  describe('vjTimerFireState', () => {
    it('turns the strobe off and clears its stamp', () => {
      expect(
        vjTimerFireState('strobe', strobingState(START))?.effects,
      ).toMatchObject({ isStrobing: false, strobeStartedAt: null });
    });

    it('hides the overlay and keeps its text', () => {
      expect(
        vjTimerFireState('overlay', overlayState(START + 5000))?.overlay,
      ).toMatchObject({ isVisible: false, hideAt: null, text: 'Hello' });
    });

    it('hides the countdown and keeps its target and label', () => {
      expect(
        vjTimerFireState('countdown', countdownState(START + 8000))?.countdown,
      ).toEqual({ isVisible: false, targetAt: START + 8000, label: 'Doors' });
    });

    it('answers null for a fire whose field already changed', () => {
      const state = baseState();
      expect(vjTimerFireState('strobe', state)).toBeNull();
      expect(vjTimerFireState('overlay', state)).toBeNull();
      expect(vjTimerFireState('overlay', overlayState(null))).toBeNull();
      expect(vjTimerFireState('countdown', state)).toBeNull();
    });

    it('answers null for the step timer, which lands through the stage service', () => {
      expect(
        vjTimerFireState('setlist', playingState(START + 8000)),
      ).toBeNull();
    });
  });
});
