import {
  UNKNOWN_CLIENT_IP_KEY,
  clientIpThrottleKey,
  requestClientIpThrottleKey,
} from './client-ip-key';

describe('clientIpThrottleKey (SEC-106)', () => {
  it('keeps an IPv4 address whole', () => {
    expect(clientIpThrottleKey('203.0.113.9')).toBe('203.0.113.9');
    expect(clientIpThrottleKey('203.0.113.10')).toBe('203.0.113.10');
  });

  it('gives two IPv6 addresses in one /64 the same key', () => {
    const firstKey = clientIpThrottleKey('2001:db8:1:2:aaaa:bbbb:cccc:1');
    const secondKey = clientIpThrottleKey('2001:db8:1:2::9');
    expect(firstKey).toBe('2001:db8:1:2::/64');
    expect(secondKey).toBe(firstKey);
  });

  it('keys two spellings of one IPv6 address the same', () => {
    expect(clientIpThrottleKey('2001:0DB8:0001:0002:0000:0000:0000:0001')).toBe(
      clientIpThrottleKey('2001:db8:1:2::1'),
    );
  });

  it('gives IPv6 addresses in different /64s different keys', () => {
    expect(clientIpThrottleKey('2001:db8:1:2::1')).not.toBe(
      clientIpThrottleKey('2001:db8:1:3::1'),
    );
  });

  it('keys an IPv4-mapped IPv6 address as the IPv4 address it carries', () => {
    expect(clientIpThrottleKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(clientIpThrottleKey('::FFFF:203.0.113.9')).toBe(
      clientIpThrottleKey('203.0.113.9'),
    );
  });

  it.each([undefined, null, '', '   '])(
    'falls back to the unknown key for a missing address (%p)',
    (rawAddress) => {
      expect(clientIpThrottleKey(rawAddress)).toBe(UNKNOWN_CLIENT_IP_KEY);
    },
  );

  it('returns an unparseable address unchanged', () => {
    expect(clientIpThrottleKey('not-an-address')).toBe('not-an-address');
  });

  it('reads the ip of an untyped request', () => {
    expect(requestClientIpThrottleKey({ ip: '2001:db8:1:2::5' })).toBe(
      '2001:db8:1:2::/64',
    );
    expect(requestClientIpThrottleKey({ ip: 42 })).toBe(UNKNOWN_CLIENT_IP_KEY);
    expect(requestClientIpThrottleKey({})).toBe(UNKNOWN_CLIENT_IP_KEY);
  });
});
