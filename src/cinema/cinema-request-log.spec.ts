import {
  CinemaRequestFields,
  dropCinemaMemberUrl,
  dropCinemaPrivateRequestBody,
  dropCinemaReferer,
  dropCinemaSearchUrl,
  dropCinemaStaffQuery,
  isCinemaBreadcrumbUrl,
  isCinemaMemberRequest,
  isCinemaPrivateBodyRequest,
  isCinemaSearchRequest,
  isMuxApiBreadcrumbUrl,
  redactCinemaStaffQuery,
} from './cinema-request-log';

describe('cinema request log privacy', () => {
  it.each([
    '/cinema/titles?q=trans&madeBy=trans',
    '/v1/cinema/titles/by-slug/night',
    '/cinema/titles/abc/progress',
    '/cinema/home',
    '/cinema/credits/mine',
    '/cinema/submissions',
    '/cinema/me',
    '/CINEMA/titles',
    '/me/saved/film:0b1f6c1e-2d3a-4a51-9d0e-7a1c2b3d4e5f',
    '/v1/me/saved/film%3A0b1f6c1e-2d3a-4a51-9d0e-7a1c2b3d4e5f',
    'https://api.example.com/v1/cinema/titles?q=x',
  ])('skips %s', (url) => {
    expect(isCinemaMemberRequest(url)).toBe(true);
  });

  it.each([
    '/cinema/webhooks/mux',
    '/v1/cinema/webhooks/mux',
    '/admin/cinema/titles',
    '/studio/tracks/1',
    '/cinemas',
    '/me/saved',
    '/me/saved?kind=film',
    '/me/saved/event:0b1f6c1e',
    '/me/saved/lists',
    '/cinema',
    '',
    undefined,
  ])('keeps %s', (url) => {
    expect(isCinemaMemberRequest(url)).toBe(false);
  });

  it('knows which routes carry screener URLs, notes or identity tags', () => {
    for (const url of [
      '/cinema/submissions',
      '/v1/cinema/credits/abc/identity-tags',
      '/admin/cinema/submissions',
      '/admin/cinema/submissions/abc/accept',
      '/admin/cinema/credits/abc',
    ]) {
      expect(isCinemaPrivateBodyRequest(url)).toBe(true);
    }
    for (const url of [
      '/cinema/titles',
      '/cinema/credits/mine',
      '/admin/cinema/titles/abc',
      undefined,
    ]) {
      expect(isCinemaPrivateBodyRequest(url)).toBe(false);
    }
  });

  it('drops the body of a Mux webhook request', () => {
    for (const url of [
      '/cinema/webhooks/mux',
      'https://api.queerpulse.com/v1/cinema/webhooks/mux',
    ]) {
      expect(isCinemaPrivateBodyRequest(url)).toBe(true);
      const request = { url, data: { data: { id: 'asset-body' } } };
      dropCinemaPrivateRequestBody(request);
      expect(request).toEqual({ url });
    }
  });

  it('knows a breadcrumb for the Mux API by its host', () => {
    expect(isMuxApiBreadcrumbUrl('https://api.mux.com/video/v1/assets/x')).toBe(
      true,
    );
    expect(isMuxApiBreadcrumbUrl('https://API.MUX.COM/video/v1/uploads')).toBe(
      true,
    );
    expect(isMuxApiBreadcrumbUrl('https://stream.mux.com/x.m3u8')).toBe(false);
    expect(isMuxApiBreadcrumbUrl('https://example.com/api.mux.com')).toBe(
      false,
    );
    expect(isMuxApiBreadcrumbUrl('not a url')).toBe(false);
    expect(isMuxApiBreadcrumbUrl(undefined)).toBe(false);
  });

  it('drops bodies that carry screener URLs, notes or identity tags', () => {
    for (const url of [
      '/cinema/submissions',
      '/v1/cinema/credits/abc/identity-tags',
      '/admin/cinema/submissions/abc/accept',
      '/admin/cinema/credits/abc',
    ]) {
      const request = { url, data: { screenerUrl: 'https://vimeo.com/1' } };
      dropCinemaPrivateRequestBody(request);
      expect(request.data).toBeUndefined();
    }
  });

  it('keeps the body of a staff title edit', () => {
    const request = {
      url: '/admin/cinema/titles/abc',
      data: { title: 'Night' },
    };
    dropCinemaPrivateRequestBody(request);
    expect(request.data).toEqual({ title: 'Night' });
  });

  it('removes url, query string and body from a member request and keeps others', () => {
    const memberRequest: {
      url?: string;
      query_string?: unknown;
      data?: unknown;
    } = {
      url: '/cinema/titles?q=trans',
      query_string: 'q=trans',
      data: { a: 1 },
    };
    expect(dropCinemaMemberUrl(memberRequest)).toBe(true);
    expect(memberRequest).toEqual({});

    const staffRequest = { url: '/admin/cinema/titles', query_string: 'a=1' };
    expect(dropCinemaMemberUrl(staffRequest)).toBe(false);
    expect(staffRequest.url).toBe('/admin/cinema/titles');
    expect(dropCinemaMemberUrl(undefined)).toBe(false);
  });

  it('never lets an identity-tags body reach Sentry or the request log', () => {
    const url = '/v1/cinema/credits/abc/identity-tags';
    // The request log and the metrics skip it as a member route.
    expect(isCinemaMemberRequest(url)).toBe(true);
    // Sentry drops the url, query string and body of a member route.
    const request: { url?: string; query_string?: unknown; data?: unknown } = {
      url,
      data: { identityTags: ['trans'] },
    };
    expect(dropCinemaMemberUrl(request)).toBe(true);
    expect(request).toEqual({});
    // The body is also dropped on its own when the URL check is bypassed.
    const bodyOnly = { url, data: { identityTags: ['trans'] } };
    dropCinemaPrivateRequestBody(bodyOnly);
    expect(bodyOnly.data).toBeUndefined();
  });

  it('strips the query string of staff submission and title routes from the log URL', () => {
    expect(redactCinemaStaffQuery('/admin/cinema/titles?q=trans&page=2')).toBe(
      '/admin/cinema/titles?[query]',
    );
    expect(
      redactCinemaStaffQuery('/v1/admin/cinema/submissions?q=night&status=new'),
    ).toBe('/v1/admin/cinema/submissions?[query]');
    expect(redactCinemaStaffQuery('/admin/cinema/titles/abc')).toBe(
      '/admin/cinema/titles/abc',
    );
    expect(redactCinemaStaffQuery('/admin/cinema/credits?x=1')).toBe(
      '/admin/cinema/credits?x=1',
    );
    expect(redactCinemaStaffQuery('/events?q=a')).toBe('/events?q=a');
    expect(redactCinemaStaffQuery(undefined)).toBeUndefined();
  });

  it('strips the query string of staff submission and title requests from Sentry', () => {
    const titleSearch: { url?: string; query_string?: unknown } = {
      url: '/admin/cinema/titles?q=trans',
      query_string: 'q=trans',
    };
    expect(dropCinemaStaffQuery(titleSearch)).toBe(true);
    expect(titleSearch).toEqual({ url: '/admin/cinema/titles' });

    const submissionSearch: { url?: string; query_string?: unknown } = {
      url: '/admin/cinema/submissions/abc',
      query_string: { q: 'night' },
    };
    expect(dropCinemaStaffQuery(submissionSearch)).toBe(true);
    expect(submissionSearch).toEqual({ url: '/admin/cinema/submissions/abc' });

    const otherRequest = { url: '/events?q=a', query_string: 'q=a' };
    expect(dropCinemaStaffQuery(otherRequest)).toBe(false);
    expect(otherRequest.query_string).toBe('q=a');
    expect(dropCinemaStaffQuery(undefined)).toBe(false);
  });

  it('drops a Referer naming a Cinema page', () => {
    const request: { headers: Record<string, unknown> } = {
      headers: {
        Referer: 'https://queerpulse.com/cinema/watch/night?t=40',
        accept: 'application/json',
      },
    };
    expect(dropCinemaReferer(request)).toBe(true);
    expect(request.headers).toEqual({ accept: 'application/json' });
  });

  it('keeps a Referer naming another page', () => {
    const request: { headers: Record<string, unknown> } = {
      headers: { referer: 'https://queerpulse.com/events' },
    };
    expect(dropCinemaReferer(request)).toBe(false);
    expect(request.headers.referer).toBe('https://queerpulse.com/events');
    expect(dropCinemaReferer(undefined)).toBe(false);
  });

  it('flags a breadcrumb URL naming a member Cinema route', () => {
    expect(isCinemaBreadcrumbUrl('https://api.example.com/cinema/home')).toBe(
      true,
    );
    expect(isCinemaBreadcrumbUrl('https://api.example.com/events')).toBe(false);
    expect(isCinemaBreadcrumbUrl(undefined)).toBe(false);
    expect(isCinemaBreadcrumbUrl(42)).toBe(false);
  });

  it.each([
    '/search?q=night&type=film',
    '/v1/search?type=FILM&q=x',
    '/search?q=a&type=film&offset=20',
    'https://api.queerpulse.com/search?type=film&q=n',
    // An untyped search (the Cmd-K palette, the All tab) runs the film query.
    '/search?q=night',
    '/v2/search?q=night&limit=6',
    'https://api.queerpulse.com/search?q=night',
    '/search?q=night&type=member&type=film',
    '/search?q=night&type=',
  ])('treats %s as a Cinema search', (url) => {
    expect(isCinemaSearchRequest(url)).toBe(true);
  });

  it.each([
    '/search?q=night&type=member',
    '/v1/search?type=MEMBER&q=night',
    '/search?q=night&type=member&type=event',
    '/search/types',
    '/searches?type=film',
    '/forum/search?type=film',
    undefined,
  ])('leaves %s alone', (url) => {
    expect(isCinemaSearchRequest(url)).toBe(false);
  });

  it('drops a film search from a Sentry event whose query sits in query_string', () => {
    const request: CinemaRequestFields = {
      url: 'https://api.queerpulse.com/search',
      query_string: [
        ['q', 'night swim'],
        ['type', 'film'],
      ],
    };
    expect(dropCinemaSearchUrl(request)).toBe(true);
    expect(request).toEqual({});
  });

  it('drops the Referer header of a film search, whatever its key casing', () => {
    const request: CinemaRequestFields = {
      url: 'https://api.queerpulse.com/search?q=moonlight&type=film',
      headers: {
        Referer: 'https://queerpulse.com/search?q=moonlight',
        'user-agent': 'jest',
      },
    };
    expect(dropCinemaSearchUrl(request)).toBe(true);
    expect(request.headers).toEqual({ 'user-agent': 'jest' });

    const lowerCaseRequest: CinemaRequestFields = {
      url: 'https://api.queerpulse.com/search?q=moonlight&type=film',
      headers: { referer: 'https://queerpulse.com/search?q=moonlight' },
    };
    expect(dropCinemaSearchUrl(lowerCaseRequest)).toBe(true);
    expect(lowerCaseRequest.headers).toEqual({});
  });

  it('drops an untyped search from a Sentry event', () => {
    const request: CinemaRequestFields = {
      url: 'https://api.queerpulse.com/search',
      query_string: [['q', 'night swim']],
      headers: { referer: 'https://queerpulse.com/search?q=night%20swim' },
    };
    expect(dropCinemaSearchUrl(request)).toBe(true);
    expect(request).toEqual({ headers: {} });

    const inlineRequest: CinemaRequestFields = {
      url: 'https://api.queerpulse.com/search?q=night%20swim',
    };
    expect(dropCinemaSearchUrl(inlineRequest)).toBe(true);
    expect(inlineRequest).toEqual({});
  });

  it('keeps a member search typed in the URL in a Sentry event', () => {
    const request: CinemaRequestFields = {
      url: 'https://api.queerpulse.com/search?q=night&type=member',
    };
    expect(dropCinemaSearchUrl(request)).toBe(false);
    expect(request.url).toBe(
      'https://api.queerpulse.com/search?q=night&type=member',
    );
  });

  it('keeps a member search in a Sentry event', () => {
    const request: CinemaRequestFields = {
      url: 'https://api.queerpulse.com/search',
      query_string: [['type', 'member']],
    };
    expect(dropCinemaSearchUrl(request)).toBe(false);
    expect(request.url).toBe('https://api.queerpulse.com/search');
    expect(dropCinemaSearchUrl(undefined)).toBe(false);
  });

  it('already treats the new member Cinema routes as member routes', () => {
    expect(
      isCinemaMemberRequest(
        '/cinema/personas/6f0c2a52-0000-4000-8000-000000000001/films',
      ),
    ).toBe(true);
    expect(
      isCinemaMemberRequest(
        '/cinema/submissions/6f0c2a52-0000-4000-8000-000000000001/video-upload',
      ),
    ).toBe(true);
    expect(
      isCinemaMemberRequest(
        '/cinema/submissions/6f0c2a52-0000-4000-8000-000000000001/screener',
      ),
    ).toBe(true);
  });
});
