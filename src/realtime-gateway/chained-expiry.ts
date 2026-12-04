/**
 * The longest delay `setTimeout` keeps: Node clamps any larger delay to a
 * 1 ms timer (about 24.8 days is the ceiling), so a credential `exp` further
 * out than this would drop its socket moments after it connected. The expiry
 * timer below chains legs of at most this length.
 */
export const MAX_SET_TIMEOUT_DELAY_MS = 2_147_483_647;

/** Where the current leg of a socket's expiry timer is kept, so a disconnect
 *  or a renewal clears the leg that is actually pending. */
export interface ExpiryTimerHolder {
  expiryTimer?: NodeJS.Timeout;
}

/**
 * Arms the drop at `exp` (epoch seconds) as a chain of timer legs of at most
 * `MAX_SET_TIMEOUT_DELAY_MS`. Each leg measures the time left against the
 * wall clock when it fires, so a late leg under event-loop lag still lands on
 * `exp`. Every leg is unref'd and stored on `holder.expiryTimer`. A leg
 * already pending is left alone: the caller clears it first.
 *
 * Returns true when the drop is armed for later, and false when `exp` had
 * already passed, in which case `onExpired` ran now.
 */
export function armChainedExpiry(
  holder: ExpiryTimerHolder,
  exp: number,
  onExpired: () => void,
): boolean {
  const armLeg = (delayMs: number): void => {
    const timer = setTimeout(() => {
      const remainingMs = exp * 1000 - Date.now();
      if (remainingMs <= 0) {
        onExpired();
        return;
      }
      armLeg(Math.min(remainingMs, MAX_SET_TIMEOUT_DELAY_MS));
    }, delayMs);
    timer.unref?.();
    holder.expiryTimer = timer;
  };
  const millisecondsLeft = exp * 1000 - Date.now();
  if (millisecondsLeft <= 0) {
    onExpired();
    return false;
  }
  armLeg(Math.min(millisecondsLeft, MAX_SET_TIMEOUT_DELAY_MS));
  return true;
}
