import { normalizeClientAddress } from '../reports/anonymous-reporter-key';

/** The key a request with no client address at all is counted under. */
export const UNKNOWN_CLIENT_IP_KEY = 'unknown';

/**
 * The part of an in-memory throttle key that names the client network.
 *
 * IPv4 is kept whole. IPv6 is grouped by its /64, because RFC 4941 privacy
 * addressing rotates the host half of an IPv6 address, so a full-address key
 * hands one client a fresh bucket per address in its /64. An IPv4-mapped IPv6
 * address (`::ffff:203.0.113.9`) keys as the IPv4 address it carries, so a
 * dual-stack listener counts one client once. All three rules come from
 * `normalizeClientAddress`, which the anonymous report caps and the Pulse Live
 * pairing guards already key on.
 *
 * A value that does not parse as an address is returned trimmed and otherwise
 * unchanged, so it keeps the bucket it had before this helper existed. A
 * missing or blank value falls back to `UNKNOWN_CLIENT_IP_KEY`; behind
 * `trust proxy` neither case should occur.
 */
export function clientIpThrottleKey(
  rawAddress: string | null | undefined,
): string {
  const normalizedAddress = normalizeClientAddress(rawAddress);
  if (normalizedAddress !== null) {
    return normalizedAddress;
  }
  const trimmedAddress = rawAddress?.trim() ?? '';
  return trimmedAddress === '' ? UNKNOWN_CLIENT_IP_KEY : trimmedAddress;
}

/** `clientIpThrottleKey` for a request whose `ip` is not typed. */
export function requestClientIpThrottleKey(
  request: Record<string, unknown>,
): string {
  return clientIpThrottleKey(
    typeof request.ip === 'string' ? request.ip : null,
  );
}
