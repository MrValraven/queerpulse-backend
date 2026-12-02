import {
  FEED_URL_INVALID,
  FEED_URL_PORT_NOT_ALLOWED,
  checkFeedUrl,
  normalizeFeedUrl,
} from './feed-url';

describe('normalizeFeedUrl', () => {
  it.each([
    ['https://feeds.example/show', 'https://feeds.example/show'],
    ['  http://feeds.example/show.xml  ', 'http://feeds.example/show.xml'],
    ['feeds.example/show', 'https://feeds.example/show'],
    ['feed://feeds.example/show', 'https://feeds.example/show'],
    ['feed:https://feeds.example/show', 'https://feeds.example/show'],
    ['itpc://feeds.example/show', 'https://feeds.example/show'],
    ['pcast://feeds.example/show', 'https://feeds.example/show'],
    ['podcast://feeds.example/show', 'https://feeds.example/show'],
    ['https://feeds.example/show#latest', 'https://feeds.example/show'],
    ['https://feeds.example:443/show', 'https://feeds.example/show'],
    ['http://feeds.example:80/show', 'http://feeds.example/show'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizeFeedUrl(raw)).toBe(expected);
  });

  it.each([
    [''],
    ['   '],
    ['javascript:alert(1)'],
    ['ftp://feeds.example/show'],
    ['file:///etc/passwd'],
    ['https://user:secret@feeds.example/show'],
    ['https://'],
    [`https://feeds.example/${'x'.repeat(2100)}`],
    ['https://feeds.example:8443/show'],
  ])('refuses %s', (raw) => {
    expect(normalizeFeedUrl(raw)).toBeNull();
  });
});

describe('checkFeedUrl (SEC-126)', () => {
  it.each([
    'https://feeds.example:8080/show',
    'http://feeds.example:22/',
    'feed://feeds.example:6379/show',
    'feeds.example:3306/show',
  ])('refuses %s with FEED_URL_PORT_NOT_ALLOWED', (raw) => {
    expect(checkFeedUrl(raw)).toEqual({
      isAccepted: false,
      reason: FEED_URL_PORT_NOT_ALLOWED,
    });
  });

  it.each([
    '',
    'ftp://feeds.example/show',
    'https://user:secret@feeds.example/show',
  ])('refuses %s with FEED_URL_INVALID', (raw) => {
    expect(checkFeedUrl(raw)).toEqual({
      isAccepted: false,
      reason: FEED_URL_INVALID,
    });
  });

  it('accepts an address on the default port', () => {
    expect(checkFeedUrl('https://feeds.example/show')).toEqual({
      isAccepted: true,
      url: 'https://feeds.example/show',
    });
  });
});
