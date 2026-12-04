/**
 * Stamps the server clock on an ack right before it leaves (VJ contract 7.2),
 * overwriting any time a refusal builder read earlier, so a refusal that
 * waited in a command queue still reports the time it left.
 */
export function withServerNow<Ack extends object>(
  ack: Ack,
): Ack & { serverNow: number } {
  return { ...ack, serverNow: Date.now() };
}
