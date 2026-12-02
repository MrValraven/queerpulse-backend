/**
 * The one definition of "this member's scoped restriction is in force"
 * (`users.restricted` with a `restricted_until` that has not passed yet).
 *
 * A `restricted_until` in the past means the restriction has already lapsed
 * and `JwtStrategy` clears the flags on the member's next request, so it no
 * longer counts. Read by `AccountEnforcementService.restrictionState` (the
 * lift action) and by the staff promotion guard (SEC-146), so both always
 * agree on who is restricted.
 */
export function isRestrictionInForce(
  user: { restricted: boolean; restrictedUntil: Date | null },
  now: Date = new Date(),
): boolean {
  const hasLapsed =
    user.restrictedUntil !== null && user.restrictedUntil <= now;
  return user.restricted && !hasLapsed;
}
