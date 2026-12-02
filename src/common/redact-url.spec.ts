import {
  isCinemaUrlQueryParameter,
  isSensitiveQueryParameter,
  isStudioUrlQueryParameter,
  REDACTED_QUERY_VALUE,
  redactSensitiveQueryParameters,
  redactSensitiveQueryString,
} from './redact-url';

describe('redactSensitiveQueryParameters', () => {
  it('redacts the invite code on the path-only request target Node hands the logger', () => {
    expect(redactSensitiveQueryParameters('/auth/google?invite=abc123')).toBe(
      `/auth/google?invite=${REDACTED_QUERY_VALUE}`,
    );
  });

  it('leaves a URL with no query string untouched', () => {
    expect(redactSensitiveQueryParameters('/auth/google')).toBe('/auth/google');
    expect(redactSensitiveQueryParameters('/events/123')).toBe('/events/123');
  });

  it('leaves an empty query string untouched', () => {
    expect(redactSensitiveQueryParameters('/events?')).toBe('/events?');
  });

  it('keeps non-sensitive parameters readable alongside a redacted one', () => {
    expect(
      redactSensitiveQueryParameters(
        '/auth/google?redirect=/events&invite=abc123&ageAttested=1',
      ),
    ).toBe(
      `/auth/google?redirect=/events&invite=${REDACTED_QUERY_VALUE}&ageAttested=1`,
    );
  });

  it('leaves a query made entirely of non-sensitive parameters byte for byte', () => {
    const url = '/members?page=2&q=drag%20brunch&sort=recent';
    expect(redactSensitiveQueryParameters(url)).toBe(url);
  });

  it('redacts every occurrence of a repeated sensitive parameter', () => {
    expect(
      redactSensitiveQueryParameters('/x?token=one&page=1&token=two'),
    ).toBe(
      `/x?token=${REDACTED_QUERY_VALUE}&page=1&token=${REDACTED_QUERY_VALUE}`,
    );
  });

  it('redacts more than one distinct sensitive parameter in the same query', () => {
    expect(
      redactSensitiveQueryParameters(
        '/auth/google/callback?state=eyJpbnZpdGUiOiJhYmMifQ&code=4/0Aeaa&scope=email+profile',
      ),
    ).toBe(
      `/auth/google/callback?state=${REDACTED_QUERY_VALUE}&code=${REDACTED_QUERY_VALUE}&scope=email+profile`,
    );
  });

  it('matches parameter names case-insensitively', () => {
    expect(redactSensitiveQueryParameters('/x?Invite=abc')).toBe(
      `/x?Invite=${REDACTED_QUERY_VALUE}`,
    );
    expect(redactSensitiveQueryParameters('/x?TOKEN=abc')).toBe(
      `/x?TOKEN=${REDACTED_QUERY_VALUE}`,
    );
    expect(
      redactSensitiveQueryParameters('/upload?X-Amz-Signature=deadbeef'),
    ).toBe(`/upload?X-Amz-Signature=${REDACTED_QUERY_VALUE}`);
  });

  it('preserves the parameter name spelling it was given', () => {
    expect(redactSensitiveQueryParameters('/x?ToKeN=abc')).toBe(
      `/x?ToKeN=${REDACTED_QUERY_VALUE}`,
    );
  });

  it('redacts an absolute URL as readily as a path-only one', () => {
    expect(
      redactSensitiveQueryParameters(
        'https://api.queerpulse.example/auth/google?invite=abc&redirect=/x',
      ),
    ).toBe(
      `https://api.queerpulse.example/auth/google?invite=${REDACTED_QUERY_VALUE}&redirect=/x`,
    );
  });

  it('gives a valueless sensitive parameter the placeholder too', () => {
    expect(redactSensitiveQueryParameters('/x?token&page=1')).toBe(
      `/x?token=${REDACTED_QUERY_VALUE}&page=1`,
    );
  });

  it('redacts an empty sensitive value so the shape of the log line stays uniform', () => {
    expect(redactSensitiveQueryParameters('/x?invite=')).toBe(
      `/x?invite=${REDACTED_QUERY_VALUE}`,
    );
  });

  it('does not let a value containing "=" survive past the first separator', () => {
    expect(redactSensitiveQueryParameters('/x?state=aa=bb=cc')).toBe(
      `/x?state=${REDACTED_QUERY_VALUE}`,
    );
  });

  it('keeps a fragment out of the last parameter value', () => {
    expect(
      redactSensitiveQueryParameters('https://x.example/p?token=abc#section'),
    ).toBe(`https://x.example/p?token=${REDACTED_QUERY_VALUE}#section`);
  });

  it('does not throw on a malformed percent escape in a parameter name', () => {
    expect(redactSensitiveQueryParameters('/x?%zz=1&invite=abc')).toBe(
      `/x?%zz=1&invite=${REDACTED_QUERY_VALUE}`,
    );
  });

  it('matches a percent-encoded sensitive parameter name', () => {
    expect(redactSensitiveQueryParameters('/x?inv%69te=abc')).toBe(
      `/x?inv%69te=${REDACTED_QUERY_VALUE}`,
    );
  });

  it('passes an undefined request target through', () => {
    expect(redactSensitiveQueryParameters(undefined)).toBeUndefined();
  });
});

describe('redactSensitiveQueryString', () => {
  it('redacts a bare query string with no leading question mark', () => {
    expect(redactSensitiveQueryString('invite=abc&page=2')).toBe(
      `invite=${REDACTED_QUERY_VALUE}&page=2`,
    );
  });

  it('returns an empty query string unchanged', () => {
    expect(redactSensitiveQueryString('')).toBe('');
  });
});

describe('Studio url values (Studio rich cards)', () => {
  const TRACK_URL =
    'https://queerpulse.test/studio/track?id=0f8a3c2e-5b1d-4e6f-9a7b-1c2d3e4f5a6b';

  it('redacts an encoded Studio address on the link preview route', () => {
    expect(
      redactSensitiveQueryParameters(
        `/link-preview?url=${encodeURIComponent(TRACK_URL)}`,
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a readable Studio playlist address', () => {
    const readableUrl =
      'https://queerpulse.com/studio/playlist/late-night-052f33ca';
    expect(
      redactSensitiveQueryParameters(
        `/link-preview?url=${encodeURIComponent(readableUrl)}`,
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
    expect(
      redactSensitiveQueryParameters(`/link-preview?url=${readableUrl}`),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts an unencoded Studio address', () => {
    expect(
      redactSensitiveQueryParameters(`/link-preview?url=${TRACK_URL}`),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a Studio address on any host, preview links included', () => {
    const previewUrl = 'https://elsewhere.example/studio/preview/token-value';
    expect(
      redactSensitiveQueryParameters(
        `/link-preview?url=${encodeURIComponent(previewUrl)}`,
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a root-relative Studio path', () => {
    expect(
      redactSensitiveQueryParameters(
        '/link-preview?url=%2Fstudio%2Fcollection%3Fid%3Dabc',
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a value encoded twice', () => {
    expect(
      redactSensitiveQueryParameters(
        `/link-preview?url=${encodeURIComponent(encodeURIComponent(TRACK_URL))}`,
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a value encoded three times', () => {
    expect(
      redactSensitiveQueryParameters(
        `/link-preview?url=${encodeURIComponent(encodeURIComponent(encodeURIComponent(TRACK_URL)))}`,
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a Studio address that carries a malformed escape after it', () => {
    expect(
      redactSensitiveQueryParameters(
        `/link-preview?url=${encodeURIComponent(TRACK_URL)}%zz`,
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a Studio address spelled with backslashes', () => {
    expect(
      redactSensitiveQueryParameters(
        `/link-preview?url=${encodeURIComponent('https:\\\\host\\studio\\track')}`,
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a url value that mentions a Studio path in its own query', () => {
    expect(
      redactSensitiveQueryParameters(
        '/link-preview?url=https://example.com/page?next=/studio/x',
      ),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts each Studio address in a batch and keeps the others', () => {
    const otherUrl = encodeURIComponent('https://example.com/page');
    expect(
      redactSensitiveQueryParameters(
        `/link-preview/batch?url=${encodeURIComponent(TRACK_URL)}&url=${otherUrl}`,
      ),
    ).toBe(`/link-preview/batch?url=${REDACTED_QUERY_VALUE}&url=${otherUrl}`);
  });

  it('matches the url parameter name case-insensitively', () => {
    expect(
      redactSensitiveQueryParameters(
        `/link-preview?URL=${encodeURIComponent(TRACK_URL)}`,
      ),
    ).toBe(`/link-preview?URL=${REDACTED_QUERY_VALUE}`);
  });

  it('keeps a url value that only looks like Studio, byte for byte', () => {
    for (const target of [
      '/link-preview?url=https%3A%2F%2Fexample.com%2Fstudio-ghibli',
      '/link-preview?url=https%3A%2F%2Fstudio.example%2Fpage',
    ]) {
      expect(redactSensitiveQueryParameters(target)).toBe(target);
    }
  });

  it('reads only the url parameter by its value', () => {
    const target = '/feed?redirect=/studio/track?id=abc';
    expect(redactSensitiveQueryParameters(target)).toBe(target);
  });

  it('does not throw on a malformed escape in a Studio value', () => {
    expect(
      redactSensitiveQueryParameters('/link-preview?url=%zz/studio/track'),
    ).toBe(`/link-preview?url=${REDACTED_QUERY_VALUE}`);
  });

  it('redacts a bare query string the same way', () => {
    expect(
      redactSensitiveQueryString(`url=${encodeURIComponent(TRACK_URL)}&page=2`),
    ).toBe(`url=${REDACTED_QUERY_VALUE}&page=2`);
  });
});

describe('isSensitiveQueryParameter', () => {
  const TRACK_URL = 'https://queerpulse.test/studio/track?id=abc';

  it('answers true for a named credential whatever its value', () => {
    expect(isSensitiveQueryParameter('invite', 'abc')).toBe(true);
  });

  it('answers true for a Studio url value, alone or repeated', () => {
    expect(isSensitiveQueryParameter('url', TRACK_URL)).toBe(true);
    expect(
      isSensitiveQueryParameter('url', ['https://example.com/page', TRACK_URL]),
    ).toBe(true);
  });

  it('answers false for other url values and for Studio paths in other names', () => {
    expect(isSensitiveQueryParameter('url', 'https://example.com/page')).toBe(
      false,
    );
    expect(isSensitiveQueryParameter('page', '/studio/track')).toBe(false);
    expect(isSensitiveQueryParameter('url', undefined)).toBe(false);
  });
});

describe('Cinema url values', () => {
  it('redacts a link-preview url that points at Cinema', () => {
    expect(
      redactSensitiveQueryParameters(
        '/link-preview?url=https%3A%2F%2Fqueerpulse.com%2Fcinema%2Ffilms%2Fnight-swim',
      ),
    ).not.toContain('night-swim');
    expect(isCinemaUrlQueryParameter('url', '/cinema/films/night-swim')).toBe(
      true,
    );
    expect(
      isCinemaUrlQueryParameter('url', 'https://example.com/cinemas-of-lisbon'),
    ).toBe(false);
    expect(
      isSensitiveQueryParameter('url', ['https://queerpulse.com/cinema']),
    ).toBe(true);
  });

  it('keeps the Studio rule as it was', () => {
    expect(isStudioUrlQueryParameter('url', '/cinema/films/a')).toBe(false);
  });
});
