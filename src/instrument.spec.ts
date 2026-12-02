import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as Sentry from '@sentry/node';
import type * as InstrumentModule from './instrument';

// `instrument.ts` calls `initSentry()` as it loads, so a shell that exports
// SENTRY_DSN would start the real SDK inside Jest. The module is loaded only
// after the variable is cleared, and the variable is put back afterwards.
const originalSentryDsn = process.env.SENTRY_DSN;
let scrubSensitiveQueryParameters: typeof InstrumentModule.scrubSensitiveQueryParameters;

beforeAll(() => {
  delete process.env.SENTRY_DSN;
  jest.isolateModules(() => {
    ({ scrubSensitiveQueryParameters } =
      jest.requireActual<typeof InstrumentModule>('./instrument'));
  });
});

afterAll(() => {
  if (originalSentryDsn === undefined) {
    delete process.env.SENTRY_DSN;
  } else {
    process.env.SENTRY_DSN = originalSentryDsn;
  }
});

function eventWithHeaders(headers: Record<string, string>): Sentry.ErrorEvent {
  return {
    type: undefined,
    request: { url: 'https://api.queerpulse.test/feed', headers },
  };
}

describe('scrubSensitiveQueryParameters referer', () => {
  it('removes a frontend collection referer', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({
        referer: 'https://queerpulse.test/studio/collection?id=abc',
      }),
    );
    expect(event.request?.headers).toEqual({});
  });

  it('keeps the referer of an unrelated page', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({ referer: 'https://queerpulse.test/feed' }),
    );
    expect(event.request?.headers?.referer).toBe(
      'https://queerpulse.test/feed',
    );
  });

  it('redacts a sensitive query value on a kept referer', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({ Referer: 'https://queerpulse.test/feed?invite=abc' }),
    );
    expect(event.request?.headers?.Referer).toBe(
      'https://queerpulse.test/feed?invite=[redacted]',
    );
  });

  it('handles an upper-case Referer key', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({ Referer: 'https://queerpulse.test/studio/album/1' }),
    );
    expect(event.request?.headers).toEqual({});
  });

  it('redacts the join code of a Pulse Live join page referer', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({ referer: 'https://queerpulse.test/play/QZ4KM7' }),
    );
    expect(event.request?.headers?.referer).toBe(
      'https://queerpulse.test/play/[code]',
    );
  });

  it('redacts a typed join code and keeps the rest of the path and the query values', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({
        Referer: 'https://queerpulse.test/play/qz4-km7/lobby?invite=abc',
      }),
    );
    expect(event.request?.headers?.Referer).toBe(
      'https://queerpulse.test/play/[code]/lobby?invite=[redacted]',
    );
  });

  it('redacts the join code of a join preview referer', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({
        referer: 'https://api.queerpulse.test/v1/quizshow/join-preview/QZ4KM7',
      }),
    );
    expect(event.request?.headers?.referer).toBe(
      'https://api.queerpulse.test/v1/quizshow/join-preview/[code]',
    );
  });

  it('keeps the fixed Pulse Live pages under /play', () => {
    for (const referer of [
      'https://queerpulse.test/play',
      'https://queerpulse.test/play/tv',
      'https://queerpulse.test/play/remote',
      'https://queerpulse.test/play/remote/e0100000-0000-4000-8000-000000000001',
      'https://queerpulse.test/play/games/e0200000-0000-4000-8000-000000000001',
    ]) {
      const event = scrubSensitiveQueryParameters(
        eventWithHeaders({ referer }),
      );
      expect(event.request?.headers?.referer).toBe(referer);
    }
  });
});

describe('scrubSensitiveQueryParameters Studio url values', () => {
  const TRACK_URL = 'https://queerpulse.test/studio/track?id=abc';

  it('redacts a Studio url in a parsed query object', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/link-preview',
        query_string: { url: TRACK_URL, page: '2' },
      },
    });
    expect(event.request?.query_string).toEqual({
      url: '[redacted]',
      page: '2',
    });
  });

  it('redacts a Studio url in parsed query pairs', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/link-preview',
        query_string: [
          ['url', TRACK_URL],
          ['page', '2'],
        ],
      },
    });
    expect(event.request?.query_string).toEqual([
      ['url', '[redacted]'],
      ['page', '2'],
    ]);
  });

  it('redacts a Studio url on the request url', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: `https://api.queerpulse.test/link-preview?url=${encodeURIComponent(TRACK_URL)}`,
      },
    });
    expect(event.request?.url).toBe(
      'https://api.queerpulse.test/link-preview?url=[redacted]',
    );
  });
});

describe('scrubSensitiveQueryParameters giving body', () => {
  const GIVING_BODY =
    '{"methods":[{"kind":"iban","value":"PT50000201231234567890154"}]}';

  it('drops the body of a giving save', () => {
    const givingUrl =
      'https://api.queerpulse.test/v1/communities/lisbon-queer/giving';
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: { url: givingUrl, method: 'PUT', data: GIVING_BODY },
    });
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.url).toBe(givingUrl);
  });

  it('drops the body of other routes too and keeps their url', () => {
    const resourcesUrl =
      'https://api.queerpulse.test/v1/communities/lisbon-queer/resources';
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: { url: resourcesUrl, method: 'PUT', data: GIVING_BODY },
    });
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.url).toBe(resourcesUrl);
  });

  it('matches with a trailing slash and a query string', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/v1/communities/lisbon-queer/giving/?x=1',
        method: 'PUT',
        data: GIVING_BODY,
      },
    });
    expect(event.request?.data).toBeUndefined();
  });
});

describe('scrubSensitiveQueryParameters purchase body', () => {
  it('drops a purchase body', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/v1/studio/purchases',
        method: 'POST',
        data: '{"releaseId":"x","payerName":"Ana Silva"}',
      },
    });
    expect(event.request?.data).toBeUndefined();
  });

  it('drops a purchase body even when the listening URL drop is off', () => {
    const instrumentSource = readFileSync(
      join(__dirname, 'instrument.ts'),
      'utf8',
    );
    const moneyDropIndex = instrumentSource.indexOf(
      'dropStudioMoneyRequestBody(request)',
    );
    const listeningDropIndex = instrumentSource.indexOf(
      'dropStudioListeningUrl(request)',
    );
    expect(moneyDropIndex).toBeGreaterThan(0);
    expect(moneyDropIndex).toBeLessThan(listeningDropIndex);
  });
});

describe('scrubSensitiveQueryParameters creator drafts', () => {
  it('drops the url, query string and body of a creator draft save', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/v1/me/creator-drafts/event',
        method: 'PUT',
        data: '{"payload":{"title":"x"}}',
        query_string: 'a=1',
      },
    });
    expect(event.request).toEqual({ method: 'PUT' });
  });

  it('drops a referer naming the admin creator drafts page', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({
        referer: 'https://queerpulse.test/admin/creator-drafts/persona/abc',
      }),
    );
    expect(event.request?.headers).toEqual({});
  });

  it('removes breadcrumbs that name a creator draft route and keeps the rest', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      breadcrumbs: [
        {
          category: 'http',
          data: {
            url: 'https://api.queerpulse.test/v1/admin/creator-drafts/event/abc',
          },
        },
        {
          category: 'http',
          data: { url: 'https://storage.test/object?X-Amz-Signature=secret' },
        },
      ],
    });
    expect(event.breadcrumbs).toHaveLength(1);
    expect(event.breadcrumbs?.[0]?.data?.url).not.toContain('creator-drafts');
  });
});

describe('scrubSensitiveQueryParameters leads', () => {
  it('drops the url, query string and body of a lead save', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/v1/admin/leads',
        method: 'POST',
        data: '{"name":"Ana","email":"ana@example.org"}',
        query_string: 'q=ana',
      },
    });
    expect(event.request).toEqual({ method: 'POST' });
  });

  it('drops a referer naming the leads page', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({
        referer: 'https://queerpulse.test/admin/leads/abc',
      }),
    );
    expect(event.request?.headers).toEqual({});
  });

  it('removes breadcrumbs that name a leads route and keeps the rest', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      breadcrumbs: [
        {
          category: 'http',
          data: { url: 'https://api.queerpulse.test/v1/admin/leads?q=ana' },
        },
        {
          category: 'http',
          data: { url: 'https://storage.test/object?X-Amz-Signature=secret' },
        },
      ],
    });
    expect(event.breadcrumbs).toHaveLength(1);
    expect(event.breadcrumbs?.[0]?.data?.url).not.toContain('admin/leads');
  });
});

describe('scrubSensitiveQueryParameters vj', () => {
  it('drops the url, query string and body of a clip save', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/v1/admin/vj/clips',
        method: 'POST',
        data: '{"title":"Secret title","packId":null}',
        query_string: 'clipIds=a',
      },
    });
    expect(event.request).toEqual({ method: 'POST' });
  });

  it('drops a referer naming the VJ remote page', () => {
    const event = scrubSensitiveQueryParameters(
      eventWithHeaders({
        referer: 'https://queerpulse.test/admin/vj/remote',
      }),
    );
    expect(event.request?.headers).toEqual({});
  });

  it('removes breadcrumbs that name a VJ route and keeps the rest', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      breadcrumbs: [
        {
          category: 'http',
          data: { url: 'https://api.queerpulse.test/v1/admin/vj/packs' },
        },
        {
          category: 'http',
          data: { url: 'https://storage.test/object?X-Amz-Signature=secret' },
        },
      ],
    });
    expect(event.breadcrumbs).toHaveLength(1);
    expect(event.breadcrumbs?.[0]?.data?.url).not.toContain('admin/vj');
  });
});

describe('scrubSensitiveQueryParameters Pulse Live body', () => {
  const JOIN_BODY = '{"code":"ABCD","screenName":"Lua"}';

  it('drops the body of a join', () => {
    const joinUrl = 'https://api.queerpulse.test/v1/quizshow/join';
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: { url: joinUrl, method: 'POST', data: JOIN_BODY },
    });
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.url).toBe(joinUrl);
  });

  it('drops the body of other routes too', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/v1/events/x/photos',
        method: 'POST',
        data: JOIN_BODY,
      },
    });
    expect(event.request?.data).toBeUndefined();
  });

  it('redacts a join code in the transaction name and keeps the method', () => {
    const previewEvent = scrubSensitiveQueryParameters({
      type: undefined,
      transaction: 'GET /v1/quizshow/join-preview/QZ4KM7',
    });
    expect(previewEvent.transaction).toBe(
      'GET /v1/quizshow/join-preview/[code]',
    );
    const pageEvent = scrubSensitiveQueryParameters({
      type: undefined,
      transaction: '/play/QZ4KM7',
    });
    expect(pageEvent.transaction).toBe('/play/[code]');
    const otherEvent = scrubSensitiveQueryParameters({
      type: undefined,
      transaction: 'POST /v1/quizshow/join',
    });
    expect(otherEvent.transaction).toBe('POST /v1/quizshow/join');
    const remoteEvent = scrubSensitiveQueryParameters({
      type: undefined,
      transaction: '/play/remote',
    });
    expect(remoteEvent.transaction).toBe('/play/remote');
  });

  it('redacts the join code on a join preview url', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/v1/quizshow/join-preview/QZ4KM7',
        method: 'GET',
      },
    });
    expect(event.request?.url).toBe(
      'https://api.queerpulse.test/v1/quizshow/join-preview/[code]',
    );
  });
});

describe('scrubSensitiveQueryParameters email code bodies', () => {
  const CODE_BODY = { challengeId: 'c1', code: '123456' };

  it('drops the body of a sign-in code request', () => {
    const verifyUrl = 'https://api.queerpulse.com/auth/email-code/verify';
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: { url: verifyUrl, method: 'POST', data: CODE_BODY },
    });
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.url).toBe(verifyUrl);
  });

  it('drops the body of other routes too', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.com/v1/events',
        method: 'POST',
        data: CODE_BODY,
      },
    });
    expect(event.request?.data).toBeUndefined();
  });
});

describe('scrubSensitiveQueryParameters Cinema routes', () => {
  it('drops the URL and body of a video-upload request from Sentry', () => {
    const event = scrubSensitiveQueryParameters({
      request: {
        url: 'https://api.queerpulse.com/cinema/submissions/6f0c2a52-0000-4000-8000-000000000001/video-upload',
        data: '{"byteSize":10}',
      },
    } as Sentry.ErrorEvent);
    expect(event.request).toEqual({});
  });

  it('drops a film search URL and its breadcrumb', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: { url: '/search?q=night&type=film' },
      breadcrumbs: [
        { data: { url: '/search?type=film&q=x' } },
        { data: { url: 'https://api.queerpulse.com/events' } },
      ],
    });
    expect(event.request?.url).toBeUndefined();
    expect(event.breadcrumbs).toHaveLength(1);
    expect(event.breadcrumbs?.[0]?.data?.url).toBe(
      'https://api.queerpulse.com/events',
    );
  });

  it('drops the Referer header of a film search', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.com/search?q=moonlight&type=film',
        headers: { Referer: 'https://queerpulse.com/search?q=moonlight' },
      },
    });
    expect(event.request?.headers).toEqual({});
  });

  it('drops breadcrumbs for api.mux.com and keeps the rest', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      breadcrumbs: [
        { data: { url: 'https://api.mux.com/video/v1/assets/abc' } },
        { data: { url: 'https://api.queerpulse.com/events' } },
      ],
    });
    expect(event.breadcrumbs).toHaveLength(1);
    expect(event.breadcrumbs?.[0]?.data?.url).toBe(
      'https://api.queerpulse.com/events',
    );
  });

  it('drops the body of a Mux webhook request and keeps its URL', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.com/cinema/webhooks/mux',
        data: '{"data":{"id":"asset-body"}}',
      },
    });
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.url).toBe(
      'https://api.queerpulse.com/cinema/webhooks/mux',
    );
  });
});

describe('scrubSensitiveQueryParameters credential request data', () => {
  it('removes cookies, the body and credential headers from an ordinary request', () => {
    const messageUrl =
      'https://api.queerpulse.test/v1/conversations/abc/messages';
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: messageUrl,
        method: 'POST',
        data: '{"body":"private message text"}',
        cookies: { access_token: 'jwt-value', csrf_token: 'csrf-value' },
        headers: {
          Cookie: 'access_token=jwt-value',
          authorization: 'Bearer member-token',
          'X-CSRF-Token': 'csrf-value',
          'X-Refresh-Token': 'refresh-value',
          referer: 'https://queerpulse.test/feed',
          'User-Agent': 'Mozilla/5.0',
        },
      },
    });
    expect(event.request?.cookies).toBeUndefined();
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.headers).toEqual({
      referer: 'https://queerpulse.test/feed',
      'User-Agent': 'Mozilla/5.0',
    });
    expect(event.request?.url).toBe(messageUrl);
    expect(event.request?.method).toBe('POST');
  });

  it('removes the Bearer metrics token of a /health request', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/health',
        method: 'GET',
        headers: { Authorization: 'Bearer metrics-token' },
      },
    });
    expect(event.request?.headers).toEqual({});
  });

  it('removes every named credential header and any header naming a token, secret, session or api key', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      request: {
        url: 'https://api.queerpulse.test/v1/events',
        headers: {
          'Set-Cookie': 'access_token=jwt-value',
          'Proxy-Authorization': 'Basic abc',
          'x-api-key': 'key-value',
          'X-Auth-Token': 'auth-value',
          'X-XSRF-TOKEN': 'xsrf-value',
          'X-Metrics-TOKEN': 'metrics-value',
          'X-Webhook-Secret': 'secret-value',
          'X-Session-Id': 'session-value',
          'X-Partner-Api-Key': 'partner-value',
          accept: 'application/json',
        },
      },
    });
    expect(event.request?.headers).toEqual({ accept: 'application/json' });
  });

  it('leaves an event with no request as it is', () => {
    const event = scrubSensitiveQueryParameters({
      type: undefined,
      transaction: 'GET /v1/events',
    });
    expect(event.request).toBeUndefined();
    expect(event.transaction).toBe('GET /v1/events');
  });
});

describe('initSentry SDK options', () => {
  it('leaves cookies and request bodies out of what the SDK collects', () => {
    const initCalls: Record<string, unknown>[] = [];
    const fakeSentry = {
      init: (options: Record<string, unknown>) => {
        initCalls.push(options);
      },
      httpIntegration: (options: unknown) => ({ name: 'Http', options }),
      requestDataIntegration: (options: unknown) => ({
        name: 'RequestData',
        options,
      }),
    };
    process.env.SENTRY_DSN = 'https://public@sentry.queerpulse.test/1';
    try {
      jest.isolateModules(() => {
        jest.doMock('@sentry/node', () => fakeSentry);
        jest.requireActual<typeof InstrumentModule>('./instrument');
      });
    } finally {
      jest.dontMock('@sentry/node');
      delete process.env.SENTRY_DSN;
    }
    expect(initCalls).toHaveLength(1);
    expect(initCalls[0]?.integrations).toEqual([
      { name: 'Http', options: { maxIncomingRequestBodySize: 'none' } },
      {
        name: 'RequestData',
        options: { include: { cookies: false, data: false } },
      },
    ]);
    expect(initCalls[0]?.beforeSend).toEqual(expect.any(Function));
  });
});
