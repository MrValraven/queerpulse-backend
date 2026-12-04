/**
 * One stage landing (contract 7.4), pure: the canonical next state, its
 * applyAt, the overrides of departed screens dropped, the time stamps, the
 * noop compare, then the revision and the pending applyAt. The live stage
 * service and the demo both land every change through this file, so a change
 * lands the same way on both.
 */
import {
  canonicalVjStageState,
  isSameVjStageContent,
  type VjStageCause,
  type VjStageState,
} from '../vj.contract';
import { stampVjChangeTimes, vjApplyAtFor } from './vj-quantize';
import type { VjAcceptedChange } from './vj-rule-kit';

/** What one landing reads (contract 7.4). */
export interface VjLandingInput {
  previous: VjStageState;
  accepted: Pick<
    VjAcceptedChange,
    | 'nextState'
    | 'isImmediate'
    | 'isLookSwitch'
    | 'overlayHideAfterMs'
    | 'setlistClock'
    | 'scheduledAt'
  >;
  cause: VjStageCause;
  pendingApplyAt: number | null;
  /** The screens the stage still lists, after the caller pruned offline ones (a Map of screens passes as it is). */
  screens: { has(screenId: string): boolean };
  now: number;
}

/** What one landing answers. A noop answers the previous state, applyAt null
 *  and the pending applyAt as it was; an applied change answers the next
 *  state (revision + 1, updatedAt now) and its applyAt, which becomes the
 *  pending applyAt. */
export type VjLanding =
  | {
      isNoop: true;
      state: VjStageState;
      applyAt: null;
      pendingApplyAt: number | null;
    }
  | {
      isNoop: false;
      state: VjStageState;
      applyAt: number | null;
      pendingApplyAt: number | null;
    };

/** The state without override entries of screens the stage no longer lists
 *  (plan note 22, contract 7.10 last bullet). */
function withoutDepartedScreenOverrides(
  state: VjStageState,
  screens: { has(screenId: string): boolean },
): VjStageState {
  const overrideScreenIds = Object.keys(state.screenOverrides);
  if (overrideScreenIds.every((screenId) => screens.has(screenId))) {
    return state;
  }
  return {
    ...state,
    screenOverrides: Object.fromEntries(
      Object.entries(state.screenOverrides).filter(([screenId]) =>
        screens.has(screenId),
      ),
    ),
  };
}

/**
 * Contract 7.4 for one accepted change, in order: the canonical next state,
 * its applyAt, then the overrides of departed screens dropped (after the grid
 * check, so that drop never puts an unrelated change on the beat), the time
 * stamps (the set list clock included, sequences 3.5), the noop compare, then
 * the revision and the pending applyAt. Only the step timer's landing (cause
 * `setlist`) places itself by its scheduled step end.
 */
export function landVjStageChange(input: VjLandingInput): VjLanding {
  const { previous, accepted, cause, pendingApplyAt, screens, now } = input;
  const proposed = canonicalVjStageState(accepted.nextState);
  const applyAt = vjApplyAtFor({
    previous,
    next: proposed,
    isLookSwitch: accepted.isLookSwitch,
    isImmediate: accepted.isImmediate,
    cause,
    scheduledAt: cause === 'setlist' ? accepted.scheduledAt : null,
    pendingApplyAt,
    now,
  });
  const stamped = stampVjChangeTimes(
    previous,
    withoutDepartedScreenOverrides(proposed, screens),
    applyAt ?? now,
    accepted.overlayHideAfterMs,
    accepted.setlistClock,
  );
  if (isSameVjStageContent(previous, stamped)) {
    return { isNoop: true, state: previous, applyAt: null, pendingApplyAt };
  }
  const state = canonicalVjStageState({
    ...stamped,
    revision: previous.revision + 1,
    updatedAt: now,
  });
  return { isNoop: false, state, applyAt, pendingApplyAt: applyAt };
}
