import {
  canonicalVjStageState,
  createVjStageState,
  type VjScreenOverride,
  type VjStageState,
  type VjTempo,
} from '../vj.contract';
import {
  landVjStageChange,
  type VjLanding,
  type VjLandingInput,
} from './vj-landing';
import { VJ_SETLIST_CLOCK_KEEP, withVjLiveSource } from './vj-rule-kit';

const STAGE_EPOCH = '11111111-1111-4111-8111-111111111111';
const CLIP_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_CLIP_ID = '99999999-9999-4999-8999-999999999999';
const SETLIST_ID = '44444444-4444-4444-8444-444444444444';
const ITEM_ID = '55555555-5555-4555-8555-555555555555';
const KEPT_SCREEN_ID = '66666666-6666-4666-8666-666666666666';
const DEPARTED_SCREEN_ID = '77777777-7777-4777-8777-777777777777';

const CLIP_OVERRIDE: VjScreenOverride = {
  clipId: CLIP_ID,
  generatorId: null,
  generatorVariant: null,
};

/** A stage at time 0 with the grid's "1" on 0. */
function stageWithTempo(tempo: Partial<VjTempo> = {}): VjStageState {
  const state = createVjStageState(STAGE_EPOCH, 0);
  return {
    ...state,
    tempo: {
      bpm: 120,
      downbeatAt: 0,
      quantize: 'beat',
      source: 'manual',
      ...tempo,
    },
  };
}

function withClip(state: VjStageState, clipId: string): VjStageState {
  return withVjLiveSource(state, { kind: 'clip', clipId });
}

function withEffectsSpeed(state: VjStageState): VjStageState {
  return { ...state, effects: { ...state.effects, speed: 2 } };
}

/** A stage running a sequence step whose clock ends at `stepEndsAt`. */
function playingStage(
  stepEndsAt: number,
  tempo: Partial<VjTempo> = {},
): VjStageState {
  const state = stageWithTempo(tempo);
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

function acceptedOf(
  nextState: VjStageState,
  overrides: Partial<VjLandingInput['accepted']> = {},
): VjLandingInput['accepted'] {
  return {
    nextState,
    isImmediate: false,
    isLookSwitch: false,
    overlayHideAfterMs: undefined,
    setlistClock: VJ_SETLIST_CLOCK_KEEP,
    scheduledAt: null,
    ...overrides,
  };
}

function landingInput(
  previous: VjStageState,
  nextState: VjStageState,
  overrides: Partial<Omit<VjLandingInput, 'previous'>> = {},
): VjLandingInput {
  return {
    previous,
    accepted: acceptedOf(nextState),
    cause: 'command',
    pendingApplyAt: null,
    screens: new Set<string>(),
    now: 1300,
    ...overrides,
  };
}

function appliedOf(landing: VjLanding): Extract<VjLanding, { isNoop: false }> {
  if (landing.isNoop) {
    throw new Error('expected an applied landing, got a noop');
  }
  return landing;
}

describe('landVjStageChange', () => {
  it('lands at once with quantize off', () => {
    const previous = stageWithTempo({ quantize: 'off' });
    const landing = appliedOf(
      landVjStageChange(landingInput(previous, withClip(previous, CLIP_ID))),
    );
    expect(landing.applyAt).toBeNull();
    expect(landing.pendingApplyAt).toBeNull();
    expect(landing.state.liveClipId).toBe(CLIP_ID);
    expect(landing.state.liveSince).toBe(1300);
  });

  it('lands a quantized change on the next beat and makes it the pending applyAt', () => {
    const previous = stageWithTempo();
    const landing = appliedOf(
      landVjStageChange(landingInput(previous, withClip(previous, CLIP_ID))),
    );
    expect(landing.applyAt).toBe(1500);
    expect(landing.pendingApplyAt).toBe(1500);
    expect(landing.state.liveSince).toBe(1500);
  });

  it('lands an unquantized change at the pending applyAt it inherits', () => {
    const previous = stageWithTempo({ bpm: 100 });
    const landing = appliedOf(
      landVjStageChange(
        landingInput(previous, withEffectsSpeed(previous), {
          pendingApplyAt: 5000,
          now: 4000,
        }),
      ),
    );
    expect(landing.applyAt).toBe(5000);
    expect(landing.pendingApplyAt).toBe(5000);
  });

  it('lands a strobe timeout and an immediate change at once over a pending applyAt', () => {
    const state = stageWithTempo({ bpm: 60, quantize: 'bar' });
    const strobing: VjStageState = {
      ...state,
      effects: { ...state.effects, isStrobing: true, strobeStartedAt: 0 },
    };
    const strobeOff: VjStageState = {
      ...strobing,
      effects: {
        ...strobing.effects,
        isStrobing: false,
        strobeStartedAt: null,
      },
    };
    const timeout = appliedOf(
      landVjStageChange(
        landingInput(strobing, strobeOff, {
          cause: 'strobe_timeout',
          pendingApplyAt: 12000,
          now: 10000,
        }),
      ),
    );
    expect(timeout.applyAt).toBeNull();
    expect(timeout.pendingApplyAt).toBeNull();

    const previous = stageWithTempo();
    const immediate = appliedOf(
      landVjStageChange(
        landingInput(previous, withClip(previous, CLIP_ID), {
          accepted: acceptedOf(withClip(previous, CLIP_ID), {
            isImmediate: true,
          }),
          pendingApplyAt: 1500,
        }),
      ),
    );
    expect(immediate.applyAt).toBeNull();
    expect(immediate.pendingApplyAt).toBeNull();
  });

  it('answers a noop with the previous state and the pending applyAt untouched', () => {
    const previous = stageWithTempo();
    const landing = landVjStageChange(
      landingInput(previous, previous, { pendingApplyAt: 1500 }),
    );
    expect(landing.isNoop).toBe(true);
    expect(landing.state).toBe(previous);
    expect(landing.applyAt).toBeNull();
    expect(landing.pendingApplyAt).toBe(1500);
  });

  it('drops the overrides of departed screens after the grid check', () => {
    const previous: VjStageState = {
      ...stageWithTempo(),
      screenOverrides: {
        [KEPT_SCREEN_ID]: CLIP_OVERRIDE,
        [DEPARTED_SCREEN_ID]: CLIP_OVERRIDE,
      },
    };
    const keptScreens = new Map<string, unknown>([[KEPT_SCREEN_ID, {}]]);
    const withChange = appliedOf(
      landVjStageChange(
        landingInput(previous, withEffectsSpeed(previous), {
          screens: keptScreens,
        }),
      ),
    );
    expect(withChange.applyAt).toBeNull();
    expect(withChange.state.screenOverrides).toEqual({
      [KEPT_SCREEN_ID]: CLIP_OVERRIDE,
    });

    const overrideOnly = appliedOf(
      landVjStageChange(
        landingInput(previous, previous, { screens: new Set<string>() }),
      ),
    );
    expect(overrideOnly.applyAt).toBeNull();
    expect(overrideOnly.pendingApplyAt).toBeNull();
    expect(overrideOnly.state.screenOverrides).toEqual({});
  });

  it('bumps the revision by one and stamps updatedAt with now', () => {
    const previous: VjStageState = { ...stageWithTempo(), revision: 7 };
    const landing = appliedOf(
      landVjStageChange(
        landingInput(previous, withEffectsSpeed(previous), { now: 4200 }),
      ),
    );
    expect(landing.state.revision).toBe(8);
    expect(landing.state.updatedAt).toBe(4200);
  });

  it('lands the canonical form of the next state', () => {
    const previous = stageWithTempo({ quantize: 'off' });
    const next: VjStageState = {
      ...withClip(previous, CLIP_ID.toUpperCase()),
      shuffle: {
        ...previous.shuffle,
        excludedClipIds: [OTHER_CLIP_ID.toUpperCase(), CLIP_ID, OTHER_CLIP_ID],
      },
    };
    const landing = appliedOf(landVjStageChange(landingInput(previous, next)));
    expect(landing.state).toEqual(canonicalVjStageState(landing.state));
    expect(landing.state.liveClipId).toBe(CLIP_ID);
    expect(landing.state.shuffle.excludedClipIds).toEqual([
      CLIP_ID,
      OTHER_CLIP_ID,
    ]);
    expect(landing.state.revision).toBe(previous.revision + 1);
    expect(landing.state.updatedAt).toBe(1300);
  });

  it('lands a timer advance by its step end', () => {
    const previous = playingStage(2000, { quantize: 'off' });
    const advanced = withClip(previous, CLIP_ID);
    const landing = appliedOf(
      landVjStageChange(
        landingInput(previous, advanced, {
          accepted: acceptedOf(advanced, {
            isLookSwitch: true,
            scheduledAt: 2000,
          }),
          cause: 'setlist',
          now: 1700,
        }),
      ),
    );
    expect(landing.applyAt).toBe(2000);
    expect(landing.pendingApplyAt).toBe(2000);
    expect(landing.state.liveSince).toBe(2000);
  });

  it('ignores scheduledAt for every cause besides setlist', () => {
    const previous = playingStage(2000, { quantize: 'off' });
    const advanced = withClip(previous, CLIP_ID);
    const landing = appliedOf(
      landVjStageChange(
        landingInput(previous, advanced, {
          accepted: acceptedOf(advanced, {
            isLookSwitch: true,
            scheduledAt: 2000,
          }),
          cause: 'command',
          now: 1700,
        }),
      ),
    );
    expect(landing.applyAt).toBeNull();
    expect(landing.state.liveSince).toBe(1700);
  });
});
