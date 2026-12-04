import {
  VJ_LIMITS,
  vjSetlistTimerTargetAt,
  type VjStageState,
} from '../vj.contract';

/** The clocks a stage keeps (contract 7.14), and the sequence step timer
 *  (sequences 5.7). */
export type VjTimerKind = 'strobe' | 'overlay' | 'countdown' | 'setlist';

/** The fire time each timer wants for a state, or null when it should be off:
 *  the strobe 10 s after its stamp while strobing, the overlay at `hideAt`
 *  while visible, the countdown 10 s after zero while visible, and the step
 *  timer `quantizedAdvanceEarlyMs` before `stepEndsAt` while playing. */
export function vjTimerTargets(
  state: VjStageState,
): Record<VjTimerKind, number | null> {
  const { effects, overlay, countdown } = state;
  return {
    strobe:
      effects.isStrobing && effects.strobeStartedAt !== null
        ? effects.strobeStartedAt + VJ_LIMITS.strobeMaxDurationMs
        : null,
    overlay:
      overlay.isVisible && overlay.hideAt !== null ? overlay.hideAt : null,
    countdown:
      countdown.isVisible && countdown.targetAt !== null
        ? countdown.targetAt + VJ_LIMITS.countdownHoldMs
        : null,
    setlist: vjSetlistTimerTargetAt(state),
  };
}

/** The state a fired timer leaves (contract 7.14), or null when its field
 *  already changed: the strobe off with no stamp, the overlay hidden with no
 *  `hideAt`, the countdown hidden with its target and label kept. The step
 *  timer always answers null here: its fire needs a set list read, so the
 *  stage service lands it through its own async path (sequences 5.7). */
export function vjTimerFireState(
  kind: VjTimerKind,
  state: VjStageState,
): VjStageState | null {
  if (kind === 'setlist') {
    return null;
  }
  if (kind === 'strobe') {
    if (!state.effects.isStrobing) {
      return null;
    }
    return {
      ...state,
      effects: { ...state.effects, isStrobing: false, strobeStartedAt: null },
    };
  }
  if (kind === 'overlay') {
    if (!state.overlay.isVisible || state.overlay.hideAt === null) {
      return null;
    }
    return {
      ...state,
      overlay: { ...state.overlay, isVisible: false, hideAt: null },
    };
  }
  if (!state.countdown.isVisible) {
    return null;
  }
  return { ...state, countdown: { ...state.countdown, isVisible: false } };
}
