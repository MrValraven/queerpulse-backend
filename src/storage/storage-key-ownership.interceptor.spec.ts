import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { defer, firstValueFrom, of } from 'rxjs';
import { DataSource } from 'typeorm';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import {
  ACCEPTS_STORAGE_KEYS_METADATA,
  AcceptsStorageKeys,
} from './accepts-storage-keys.decorator';
import { assertNoForeignUploadIntroduced } from './assert-no-foreign-upload';
import { KeyGrant } from './key-scopes';
import {
  clearMemberKeyOwners,
  getMemberKeyOwner,
} from './member-storage-key-owners';
import { requestMemberKeyOwner } from './request-member-key-owners';
import {
  MAX_MEMBER_AVATAR_KEYS_PER_BODY,
  MAX_PUBLIC_MEDIA_REFERENCES_PER_BODY,
  StorageKeyOwnershipInterceptor,
} from './storage-key-ownership.interceptor';

const OWN_USER_ID = '11111111-2222-3333-4444-555555555555';
const OTHER_USER_ID = '99999999-8888-7777-6666-555555555555';
const FILE_SEGMENT = '66666666-7777-8888-9999-000000000000';

const OWN_KEY = `avatars/${OWN_USER_ID}/${FILE_SEGMENT}.jpg`;
const OTHER_USER_KEY = `avatars/${OTHER_USER_ID}/${FILE_SEGMENT}.jpg`;

// The grants each route this spec names declared before the grants moved
// onto the handler methods, copied from the name lists that held them
// (`SHARED_UPLOAD_HANDLERS` and its sibling scope lists, and the framing
// rewrite list). A route listed with no grants keeps the strict rule.
const LEGACY_HANDLER_GRANTS: Record<string, readonly KeyGrant[]> = {
  'ProfilesController.update': [],
  'AdminLandingController.updateFeature': [],
  'AdminVjController.updateClip': [],
  'ConversationsController.updateDraft': [],
  'CommunitiesController.update': ['shared-upload'],
  'ListingsController.update': ['shared-upload'],
  'ListingsController.updatePhotoFraming': [
    'shared-upload',
    'listing-framing-reference-urls',
  ],
  'SubprofilesController.update': ['shared-upload', 'persona'],
  'SubprofilesController.replaceSection': ['shared-upload', 'persona'],
  'UploadsController.saveCrop': ['persona'],
  'UploadsController.confirm': ['vj'],
  'MyMediaController.remove': ['persona'],
  'AdminStudioScenesController.update': ['shared-upload', 'studio-scene'],
  'AdminStudioLandingController.putPhoto': ['studio-landing'],
  'AdminVjController.createClip': ['vj'],
  'AdminVjController.setClipPreview': ['vj'],
};

interface SpecHandler {
  handlerClass: new () => object;
  handlerFunction: (...parameters: unknown[]) => unknown;
}

// A throwaway class whose one method `methodName` carries `grants` the way a
// real controller method does (no decorator when the list is empty).
function decoratedHandler(
  methodName: string,
  grants: readonly KeyGrant[],
): SpecHandler {
  class SpecController {}
  const handlerFunction = function (): unknown {
    return undefined;
  };
  Object.defineProperty(handlerFunction, 'name', { value: methodName });
  const descriptor: PropertyDescriptor = {
    value: handlerFunction,
    writable: true,
    configurable: true,
  };
  Object.defineProperty(SpecController.prototype, methodName, descriptor);
  const [firstGrant, ...otherGrants] = grants;
  if (firstGrant !== undefined) {
    AcceptsStorageKeys(firstGrant, ...otherGrants)(
      SpecController.prototype,
      methodName,
      descriptor,
    );
  }
  return { handlerClass: SpecController, handlerFunction };
}

function contextFor(
  method: string,
  body: unknown,
  user: { userId: string } | undefined,
  handler: SpecHandler,
): ExecutionContext {
  return {
    getType: () => 'http',
    getClass: () => handler.handlerClass,
    getHandler: () => handler.handlerFunction,
    switchToHttp: () => ({ getRequest: () => ({ method, body, user }) }),
  } as unknown as ExecutionContext;
}

function httpContext(
  method: string,
  body: unknown,
  user: { userId: string } | undefined,
  // Defaults to a handler with no grants, so every existing case exercises
  // the STRICT rule.
  route: { controller: string; method: string } = {
    controller: 'ProfilesController',
    method: 'update',
  },
): ExecutionContext {
  const routeName = `${route.controller}.${route.method}`;
  const grants = LEGACY_HANDLER_GRANTS[routeName];
  if (grants === undefined) {
    throw new Error(`Add ${routeName} to LEGACY_HANDLER_GRANTS`);
  }
  return contextFor(method, body, user, decoratedHandler(route.method, grants));
}

const RESULT = { ok: true };
const nextHandler = (): CallHandler => ({ handle: () => of(RESULT) });

describe('StorageKeyOwnershipInterceptor', () => {
  let interceptor: StorageKeyOwnershipInterceptor;

  beforeEach(() => {
    interceptor = new StorageKeyOwnershipInterceptor();
  });

  it('passes a body containing the requester own key', (done) => {
    const ctx = httpContext(
      'PATCH',
      { avatarUrl: OWN_KEY },
      {
        userId: OWN_USER_ID,
      },
    );
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  it('rejects a body containing another user key', () => {
    const ctx = httpContext(
      'PATCH',
      { avatarUrl: OTHER_USER_KEY },
      {
        userId: OWN_USER_ID,
      },
    );
    expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
      ForbiddenException,
    );
  });

  it('puts the UPLOAD_NOT_YOURS code beside the unchanged sentence', () => {
    const ctx = httpContext(
      'PATCH',
      { avatarUrl: OTHER_USER_KEY },
      { userId: OWN_USER_ID },
    );
    let refusal: ForbiddenException | undefined;
    try {
      interceptor.intercept(ctx, nextHandler());
    } catch (error) {
      refusal = error as ForbiddenException;
    }
    expect(refusal?.getResponse()).toEqual({
      code: 'UPLOAD_NOT_YOURS',
      message: 'Referenced upload does not belong to you',
    });
  });

  it('does not leak the other user id in the rejection message', () => {
    const ctx = httpContext(
      'PATCH',
      { avatarUrl: OTHER_USER_KEY },
      {
        userId: OWN_USER_ID,
      },
    );
    try {
      interceptor.intercept(ctx, nextHandler());
      fail('expected ForbiddenException');
    } catch (error) {
      expect((error as ForbiddenException).message).not.toContain(
        OTHER_USER_ID,
      );
    }
  });

  it('catches a foreign key nested inside an object', () => {
    const ctx = httpContext(
      'PATCH',
      { photos: { wide: OTHER_USER_KEY } },
      { userId: OWN_USER_ID },
    );
    expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
      ForbiddenException,
    );
  });

  it('catches a foreign key nested inside an array of objects (work items)', () => {
    const ctx = httpContext(
      'PUT',
      {
        items: [
          { title: 'a', imageUrl: OWN_KEY },
          { title: 'b', imageUrl: OTHER_USER_KEY },
        ],
      },
      { userId: OWN_USER_ID },
    );
    expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
      ForbiddenException,
    );
  });

  it('catches a foreign key nested inside an array of objects (listing photos)', () => {
    const ctx = httpContext(
      'PATCH',
      { photos: [{ wide: OWN_KEY }, { d1: OTHER_USER_KEY }] },
      { userId: OWN_USER_ID },
    );
    expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
      ForbiddenException,
    );
  });

  it('passes an external https:// URL untouched', (done) => {
    const ctx = httpContext(
      'PATCH',
      { avatarUrl: 'https://lh3.googleusercontent.com/a/photo.jpg' },
      { userId: OWN_USER_ID },
    );
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  it('passes a plain string untouched', (done) => {
    const ctx = httpContext(
      'PATCH',
      { title: 'just some ordinary text, not a key' },
      { userId: OWN_USER_ID },
    );
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  it('skips a GET request even with a foreign key-shaped body', (done) => {
    const ctx = httpContext(
      'GET',
      { avatarUrl: OTHER_USER_KEY },
      {
        userId: OWN_USER_ID,
      },
    );
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  it('skips non-http contexts', (done) => {
    const ctx = {
      getType: () => 'ws',
    } as unknown as ExecutionContext;
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  it('skips a request with no body', (done) => {
    const ctx = httpContext('POST', undefined, { userId: OWN_USER_ID });
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  it('rejects a request with no authenticated user but a key in the body', () => {
    const ctx = httpContext('PATCH', { avatarUrl: OWN_KEY }, undefined);
    expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
      ForbiddenException,
    );
  });

  it('passes an anonymous request whose body has no storage key', (done) => {
    const ctx = httpContext('POST', { title: 'hello' }, undefined);
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  it('does not hang or overflow on a cyclic body', (done) => {
    const cyclic: Record<string, unknown> = { avatarUrl: OWN_KEY };
    cyclic.self = cyclic;
    const ctx = httpContext('PATCH', cyclic, { userId: OWN_USER_ID });
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  it('does not overflow the stack on a deeply nested body, and rejects it instead', () => {
    let nested: unknown = OTHER_USER_KEY;
    for (let level = 0; level < 1000; level += 1) {
      nested = { child: nested };
    }
    const ctx = httpContext('PATCH', nested, { userId: OWN_USER_ID });
    // The foreign key sits far past the depth cap. A silent return here
    // would be a bypass (the key would never be reached and would sail
    // through unchecked), so the overflow must fail closed by throwing
    // rather than fail open by returning. This also proves the cap itself
    // is what prevents a stack overflow rather than accidentally still
    // exhaustively walking a deep body.
    expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
      ForbiddenException,
    );
  });

  it('passes a body nested within the depth cap containing only the requester own keys', (done) => {
    let nested: unknown = OWN_KEY;
    for (let level = 0; level < 9; level += 1) {
      nested = { child: nested };
    }
    const ctx = httpContext('PATCH', nested, { userId: OWN_USER_ID });
    interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
      expect(value).toBe(RESULT);
      done();
    });
  });

  describe('normalizing our own resolved image URLs', () => {
    const BASE = 'http://localhost:3000';

    beforeEach(() => setImageUrlBase(BASE));
    afterEach(() => resetImageUrlBaseForTesting());

    it('rewrites our own resolved URL back to the bare key, in place, and passes', (done) => {
      const body = { avatarUrl: `${BASE}/files/${OWN_KEY}` };
      const ctx = httpContext('PATCH', body, { userId: OWN_USER_ID });
      interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
        expect(value).toBe(RESULT);
        // The derived URL never reaches the service/DB — it is collapsed to the
        // canonical storage key so the round-trip stays idempotent.
        expect(body.avatarUrl).toBe(OWN_KEY);
        done();
      });
    });

    it("rejects another member's resolved URL on an ordinary handler", () => {
      // The bug this replaced: `/files/<key>` was treated as "server-issued and
      // therefore trusted", but that URL is exactly what every `<img src>` on
      // every page carries — so any member could copy another member's avatar
      // URL out of the DOM and PATCH it onto their own profile.
      const body = { avatarUrl: `${BASE}/files/${OTHER_USER_KEY}` };
      const ctx = httpContext('PATCH', body, { userId: OWN_USER_ID });
      expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
        ForbiddenException,
      );
    });

    it("normalizes a co-editor's resolved URL on an enumerated shared handler", (done) => {
      // A community is edited by every one of its moderators, and the cover was
      // uploaded by whichever one sourced it. See `shared-upload-handlers.ts`.
      const body = { coverImageUrl: `${BASE}/files/${OTHER_USER_KEY}` };
      const ctx = httpContext(
        'PATCH',
        body,
        { userId: OWN_USER_ID },
        { controller: 'CommunitiesController', method: 'update' },
      );
      interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
        expect(value).toBe(RESULT);
        expect(body.coverImageUrl).toBe(OTHER_USER_KEY);
        done();
      });
    });

    it('still rejects a BARE foreign key on a shared handler', () => {
      // The exemption covers only the resolved-URL form (an image the requester
      // was actually shown), never a bare key they could have guessed.
      const ctx = httpContext(
        'PATCH',
        { coverImageUrl: OTHER_USER_KEY },
        { userId: OWN_USER_ID },
        { controller: 'CommunitiesController', method: 'update' },
      );
      expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
        ForbiddenException,
      );
    });

    it('still rejects a BARE foreign key even when a base URL is set', () => {
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: OTHER_USER_KEY },
        { userId: OWN_USER_ID },
      );
      expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
        ForbiddenException,
      );
    });

    it('rewrites resolved URLs nested in an array (collection full-replace)', (done) => {
      const body = { items: [{ imageUrl: `${BASE}/files/${OWN_KEY}` }] };
      const ctx = httpContext('PUT', body, { userId: OWN_USER_ID });
      interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
        expect(value).toBe(RESULT);
        expect(body.items[0]!.imageUrl).toBe(OWN_KEY);
        done();
      });
    });

    it('leaves an external https:// URL untouched', (done) => {
      const external = 'https://images.unsplash.com/photo.jpg';
      const body = { avatarUrl: external };
      const ctx = httpContext('PATCH', body, { userId: OWN_USER_ID });
      interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
        expect(value).toBe(RESULT);
        expect(body.avatarUrl).toBe(external);
        done();
      });
    });
  });

  // T17: a persona-scoped key names no uploader, so the ownership rule
  // cannot see it; it is refused everywhere but the persona editor writes.
  describe('persona-scoped keys', () => {
    const PERSONA_KEY = `persona/${FILE_SEGMENT}/${FILE_SEGMENT}.jpg`;

    it('refuses a persona-scoped key on a route outside the persona editor', () => {
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: PERSONA_KEY },
        { userId: OWN_USER_ID },
      );
      expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
        ForbiddenException,
      );
    });

    it('refuses one even on a shared-upload handler that is not a persona write', () => {
      const ctx = httpContext(
        'PATCH',
        { coverUrl: PERSONA_KEY },
        { userId: OWN_USER_ID },
        { controller: 'CommunitiesController', method: 'update' },
      );
      expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
        ForbiddenException,
      );
    });

    it('passes one to the persona editor write, which checks it against the persona', (done) => {
      const body = { avatarUrl: PERSONA_KEY };
      const ctx = httpContext(
        'PATCH',
        body,
        { userId: OWN_USER_ID },
        { controller: 'SubprofilesController', method: 'update' },
      );
      interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
        expect(value).toBe(RESULT);
        expect(body.avatarUrl).toBe(PERSONA_KEY);
        done();
      });
    });

    // The crop route checks persona membership itself.
    it('passes one to the crop route, which checks the persona membership', (done) => {
      const body = {
        key: PERSONA_KEY,
        crop: { x: 0, y: 0, width: 1, height: 1, aspect: '1:1' },
      };
      const ctx = httpContext(
        'POST',
        body,
        { userId: OWN_USER_ID },
        { controller: 'UploadsController', method: 'saveCrop' },
      );
      interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
        expect(value).toBe(RESULT);
        expect(body.key).toBe(PERSONA_KEY);
        done();
      });
    });

    // My uploads checks the registry uploader itself before deleting.
    it('passes one to the My uploads delete route, which checks the uploader', (done) => {
      const body = { key: PERSONA_KEY };
      const ctx = httpContext(
        'DELETE',
        body,
        { userId: OWN_USER_ID },
        { controller: 'MyMediaController', method: 'remove' },
      );
      interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
        expect(value).toBe(RESULT);
        expect(body.key).toBe(PERSONA_KEY);
        done();
      });
    });

    it('refuses one from an anonymous caller even on the persona editor write', () => {
      const ctx = httpContext(
        'PUT',
        { items: [{ imageUrl: PERSONA_KEY }] },
        undefined,
        { controller: 'SubprofilesController', method: 'replaceSection' },
      );
      expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
        ForbiddenException,
      );
    });
  });

  // Studio landing v2: a landing-scoped key names no uploader, so it is
  // refused everywhere but the landing photo save.
  describe('landing-scoped keys', () => {
    const LANDING_KEY = `studio-landing/${FILE_SEGMENT}/${FILE_SEGMENT}.jpg`;

    it('lets the landing photo save carry a landing-scoped key and refuses it everywhere else', () => {
      const photoSave = {
        controller: 'AdminStudioLandingController',
        method: 'putPhoto',
      };
      const passedBody = { imageUrl: LANDING_KEY };
      interceptor.intercept(
        httpContext('PUT', passedBody, { userId: OWN_USER_ID }, photoSave),
        nextHandler(),
      );
      expect(passedBody.imageUrl).toBe(LANDING_KEY);

      expect(() =>
        interceptor.intercept(
          httpContext(
            'PUT',
            { imageUrl: LANDING_KEY },
            { userId: OWN_USER_ID },
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        interceptor.intercept(
          httpContext(
            'PUT',
            { imageUrl: LANDING_KEY },
            { userId: OWN_USER_ID },
            { controller: 'AdminStudioScenesController', method: 'update' },
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        interceptor.intercept(
          httpContext('PUT', { imageUrl: LANDING_KEY }, undefined, photoSave),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
    });

    // assert-no-foreign-upload.ts has no spec of its own.
    it('accepts a landing-scoped key only when it is already stored', () => {
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, LANDING_KEY, [
          LANDING_KEY,
        ]),
      ).not.toThrow();
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, LANDING_KEY, []),
      ).toThrow(ForbiddenException);
    });
  });

  // Homepage landing: a homepage-landing-scoped key names no uploader, and
  // only the server mints and stores one, so no route may carry it.
  describe('homepage-landing-scoped keys', () => {
    const HOMEPAGE_LANDING_KEY = `homepage-landing/${FILE_SEGMENT}/${FILE_SEGMENT}.jpg`;
    const BASE = 'https://api.test';
    const EVERY_ROUTE = [
      { controller: 'ProfilesController', method: 'update' },
      { controller: 'AdminLandingController', method: 'updateFeature' },
      { controller: 'AdminStudioLandingController', method: 'putPhoto' },
      { controller: 'AdminStudioScenesController', method: 'update' },
      { controller: 'SubprofilesController', method: 'replaceSection' },
      { controller: 'CommunitiesController', method: 'update' },
      { controller: 'AdminVjController', method: 'createClip' },
      { controller: 'UploadsController', method: 'confirm' },
      { controller: 'UploadsController', method: 'saveCrop' },
    ];

    beforeEach(() => setImageUrlBase(BASE));
    afterEach(() => resetImageUrlBaseForTesting());

    // The refusal one request draws, or undefined when it passes.
    const refusalOf = (context: ExecutionContext): unknown => {
      try {
        interceptor.intercept(context, nextHandler());
      } catch (error) {
        return error;
      }
      return undefined;
    };

    it('refuses a homepage-landing key on every route', () => {
      const bodies = [
        { avatarUrl: HOMEPAGE_LANDING_KEY },
        { avatarUrl: `${BASE}/files/${HOMEPAGE_LANDING_KEY}` },
        { photo: { imageKey: HOMEPAGE_LANDING_KEY, consent: true } },
        { copy: { quote: 'hello', photoKey: HOMEPAGE_LANDING_KEY } },
        { items: [{ imageUrl: HOMEPAGE_LANDING_KEY }] },
      ];
      for (const route of EVERY_ROUTE) {
        for (const body of bodies) {
          for (const user of [{ userId: OWN_USER_ID }, undefined]) {
            const refusal = refusalOf(
              httpContext('PATCH', structuredClone(body), user, route),
            );
            expect(refusal).toBeInstanceOf(ForbiddenException);
            expect((refusal as ForbiddenException).getResponse()).toEqual({
              code: 'UPLOAD_NOT_YOURS',
              message: 'Referenced upload does not belong to you',
            });
          }
        }
      }
    });

    // assert-no-foreign-upload.ts has no spec of its own.
    it('accepts a homepage-landing key in a service write only when it is already stored', () => {
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, HOMEPAGE_LANDING_KEY, [
          HOMEPAGE_LANDING_KEY,
        ]),
      ).not.toThrow();
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, HOMEPAGE_LANDING_KEY, []),
      ).toThrow(ForbiddenException);
    });
  });

  // Members-only images: a public copy key names no uploader, and only
  // `PublicCopiesService` mints and stores one, so no route may carry it.
  describe('public copy keys', () => {
    const PUBLIC_COPY_KEY = `public-copies/${FILE_SEGMENT}/${FILE_SEGMENT}.jpg`;
    const BASE = 'https://api.test';
    const EVERY_ROUTE = [
      { controller: 'ProfilesController', method: 'update' },
      { controller: 'AdminLandingController', method: 'updateFeature' },
      { controller: 'AdminStudioLandingController', method: 'putPhoto' },
      { controller: 'AdminStudioScenesController', method: 'update' },
      { controller: 'SubprofilesController', method: 'replaceSection' },
      { controller: 'CommunitiesController', method: 'update' },
      { controller: 'AdminVjController', method: 'createClip' },
      { controller: 'UploadsController', method: 'confirm' },
      { controller: 'UploadsController', method: 'saveCrop' },
    ];

    beforeEach(() => setImageUrlBase(BASE));
    afterEach(() => resetImageUrlBaseForTesting());

    // The refusal one request draws, or undefined when it passes.
    const refusalOf = (context: ExecutionContext): unknown => {
      try {
        interceptor.intercept(context, nextHandler());
      } catch (error) {
        return error;
      }
      return undefined;
    };

    it('refuses a public copy key on every route, bare or as a resolved URL', () => {
      const bodies = [
        { avatarUrl: PUBLIC_COPY_KEY },
        { avatarUrl: `${BASE}/files/${PUBLIC_COPY_KEY}` },
        { photo: { imageKey: PUBLIC_COPY_KEY, consent: true } },
        { copy: { quote: 'hello', photoKey: PUBLIC_COPY_KEY } },
        { items: [{ imageUrl: PUBLIC_COPY_KEY }] },
      ];
      for (const route of EVERY_ROUTE) {
        for (const body of bodies) {
          for (const user of [{ userId: OWN_USER_ID }, undefined]) {
            const refusal = refusalOf(
              httpContext('PATCH', structuredClone(body), user, route),
            );
            expect(refusal).toBeInstanceOf(ForbiddenException);
            expect((refusal as ForbiddenException).getResponse()).toEqual({
              code: 'UPLOAD_NOT_YOURS',
              message: 'Referenced upload does not belong to you',
            });
          }
        }
      }
    });
  });

  // VJ: a clip or thumbnail key names no uploader, so it is refused
  // everywhere but the clip create.
  describe('VJ keys', () => {
    const CLIP_KEY = `vj-clips/${FILE_SEGMENT}/${FILE_SEGMENT}.mp4`;
    const THUMB_KEY = `vj-thumbnails/${FILE_SEGMENT}/${FILE_SEGMENT}.webp`;
    const FIRST_SEGMENT_FOR_PREVIEW = '0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b';
    const clipCreate = {
      controller: 'AdminVjController',
      method: 'createClip',
    };

    it('lets the clip create carry VJ keys and refuses them everywhere else', () => {
      const passedBody = {
        storageKey: CLIP_KEY,
        thumbnailStorageKey: THUMB_KEY,
      };
      interceptor.intercept(
        httpContext('POST', passedBody, { userId: OWN_USER_ID }, clipCreate),
        nextHandler(),
      );
      expect(passedBody.storageKey).toBe(CLIP_KEY);
      expect(passedBody.thumbnailStorageKey).toBe(THUMB_KEY);

      expect(() =>
        interceptor.intercept(
          httpContext(
            'PATCH',
            { storageKey: CLIP_KEY, thumbnailStorageKey: THUMB_KEY },
            { userId: OWN_USER_ID },
            { controller: 'AdminVjController', method: 'updateClip' },
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        interceptor.intercept(
          httpContext(
            'PATCH',
            { storageKey: CLIP_KEY, thumbnailStorageKey: THUMB_KEY },
            { userId: OWN_USER_ID },
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        interceptor.intercept(
          httpContext(
            'POST',
            { storageKey: CLIP_KEY, thumbnailStorageKey: THUMB_KEY },
            undefined,
            clipCreate,
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
    });

    it('normalizes the files URL form to the bare key on the clip create', () => {
      setImageUrlBase('http://localhost:3000');
      try {
        const body = {
          storageKey: `http://localhost:3000/files/${CLIP_KEY}`,
          thumbnailStorageKey: `http://localhost:3000/files/${THUMB_KEY}`,
        };
        interceptor.intercept(
          httpContext('POST', body, { userId: OWN_USER_ID }, clipCreate),
          nextHandler(),
        );
        expect(body.storageKey).toBe(CLIP_KEY);
        expect(body.thumbnailStorageKey).toBe(THUMB_KEY);
      } finally {
        resetImageUrlBaseForTesting();
      }
    });

    // VJ v2: the preview PUT is the one route built for a preview key. The
    // clip create lets every VJ key through the interceptor (one allowance
    // covers all three kinds), and its own shape check accepts only a clip
    // key and a thumbnail key there.
    it('lets setClipPreview carry a preview key and refuses it on updateClip and unlisted routes', () => {
      const PREVIEW_KEY = `vj-previews/${FIRST_SEGMENT_FOR_PREVIEW}/${FILE_SEGMENT}.webm`;
      const previewPut = {
        controller: 'AdminVjController',
        method: 'setClipPreview',
      };
      const passedBody = { previewStorageKey: PREVIEW_KEY };
      interceptor.intercept(
        httpContext('PUT', passedBody, { userId: OWN_USER_ID }, previewPut),
        nextHandler(),
      );
      expect(passedBody.previewStorageKey).toBe(PREVIEW_KEY);

      expect(() =>
        interceptor.intercept(
          httpContext(
            'PATCH',
            { previewStorageKey: PREVIEW_KEY },
            { userId: OWN_USER_ID },
            { controller: 'AdminVjController', method: 'updateClip' },
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        interceptor.intercept(
          httpContext(
            'PATCH',
            { avatarUrl: PREVIEW_KEY },
            { userId: OWN_USER_ID },
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        interceptor.intercept(
          httpContext(
            'PUT',
            { previewStorageKey: PREVIEW_KEY },
            undefined,
            previewPut,
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
    });
  });

  // Open item A: `POST /uploads/confirm` may carry VJ keys (its handler
  // checks VJ access) and Studio audio keys (its handler checks the registry
  // row), while every other key keeps the strict rule.
  describe('upload confirm', () => {
    const confirmRoute = { controller: 'UploadsController', method: 'confirm' };
    const confirmBody = (key: string) => ({ key });

    it.each([
      `vj-clips/${FILE_SEGMENT}/${FILE_SEGMENT}.mp4`,
      `studio-audio/${FILE_SEGMENT}/${FILE_SEGMENT}.mp3`,
      OWN_KEY,
    ])('passes %s through to the handler', (key) => {
      const body = confirmBody(key);
      interceptor.intercept(
        httpContext('POST', body, { userId: OWN_USER_ID }, confirmRoute),
        nextHandler(),
      );
      expect(body.key).toBe(key);
    });

    it.each([
      ['a foreign member key', OTHER_USER_KEY],
      ['a persona-scoped key', `persona/${FILE_SEGMENT}/${FILE_SEGMENT}.jpg`],
    ])('still refuses %s with UPLOAD_NOT_YOURS', (_label, key) => {
      let refusal: unknown;
      try {
        interceptor.intercept(
          httpContext(
            'POST',
            confirmBody(key),
            { userId: OWN_USER_ID },
            confirmRoute,
          ),
          nextHandler(),
        );
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect((refusal as ForbiddenException).getResponse()).toEqual(
        expect.objectContaining({ code: 'UPLOAD_NOT_YOURS' }),
      );
    });
  });

  // SEC-01 / SEC-04: a body carrying a public media reference (an edit form
  // seeded from a public read) has it looked up and rewritten to the stored
  // key, which then meets the strict ownership rule as a bare key.
  describe('public media references', () => {
    const REVIEW_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const REVIEW_REFERENCE_URL = `https://api.test/files/listing-reviews/${REVIEW_ID}/photo`;
    const OWN_LISTING_KEY = `listing-photos/${OWN_USER_ID}/${FILE_SEGMENT}.jpg`;
    const OTHER_LISTING_KEY = `listing-photos/${OTHER_USER_ID}/${FILE_SEGMENT}.jpg`;
    let query: jest.Mock;

    beforeEach(() => {
      setImageUrlBase('https://api.test');
      query = jest.fn();
      interceptor = new StorageKeyOwnershipInterceptor({
        query,
      } as unknown as DataSource);
    });

    afterEach(() => {
      resetImageUrlBaseForTesting();
    });

    it("rewrites the reviewer's own photo reference to its key", async () => {
      query.mockResolvedValue([{ id: REVIEW_ID, photo: OWN_LISTING_KEY }]);
      const body = { stars: 5, text: 'Lovely', photo: REVIEW_REFERENCE_URL };
      const ctx = httpContext('PATCH', body, { userId: OWN_USER_ID });
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).resolves.toBe(RESULT);
      expect(body.photo).toBe(OWN_LISTING_KEY);
      // One batched read for the table, keyed `id = ANY($1)`.
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('= ANY($1::uuid[])'),
        [[REVIEW_ID]],
      );
    });

    it("refuses a reference to somebody else's photo on a single-editor route", async () => {
      query.mockResolvedValue([{ id: REVIEW_ID, photo: OTHER_LISTING_KEY }]);
      const ctx = httpContext(
        'PATCH',
        { photo: REVIEW_REFERENCE_URL },
        { userId: OWN_USER_ID },
      );
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses a reference that names nothing', async () => {
      query.mockResolvedValue([]);
      const ctx = httpContext(
        'PATCH',
        { photo: REVIEW_REFERENCE_URL },
        { userId: OWN_USER_ID },
      );
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses a signed-out caller before any lookup', () => {
      const ctx = httpContext(
        'PATCH',
        { photo: REVIEW_REFERENCE_URL },
        undefined,
      );
      expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
        ForbiddenException,
      );
      expect(query).not.toHaveBeenCalled();
    });

    it('refuses a body past the reference cap with its code', () => {
      const photos = Array.from(
        { length: MAX_PUBLIC_MEDIA_REFERENCES_PER_BODY + 1 },
        (_unused, index) =>
          `https://api.test/files/listings/${REVIEW_ID}/photos/${index}`,
      );
      const ctx = httpContext('PATCH', { photos }, { userId: OWN_USER_ID });
      let refusal: unknown;
      try {
        interceptor.intercept(ctx, nextHandler());
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(BadRequestException);
      expect((refusal as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({ code: 'UPLOAD_TOO_MANY_REFERENCES' }),
      );
      expect(query).not.toHaveBeenCalled();
    });

    it('resolves every reference of one table in a single query', async () => {
      const listingId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
      query.mockResolvedValue([
        {
          id: listingId,
          photoGallery: [{ image: OWN_LISTING_KEY }, { image: OWN_KEY }],
          coverPhoto: null,
        },
      ]);
      const body = {
        photoGallery: [
          { image: `https://api.test/files/listings/${listingId}/photos/0` },
          { image: `https://api.test/files/listings/${listingId}/photos/1` },
        ],
        note: 'listings/not-a-reference',
      };
      const ctx = httpContext('PATCH', body, { userId: OWN_USER_ID });
      await firstValueFrom(interceptor.intercept(ctx, nextHandler()));
      expect(query).toHaveBeenCalledTimes(1);
      expect(body.photoGallery.map((photo) => photo.image)).toEqual([
        OWN_LISTING_KEY,
        OWN_KEY,
      ]);
      expect(body.note).toBe('listings/not-a-reference');
    });

    it('lets a co-manager reposition a photo the owner uploaded', async () => {
      const listingId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
      query.mockResolvedValue([
        {
          id: listingId,
          photoGallery: [{ image: OTHER_LISTING_KEY }],
          coverPhoto: null,
        },
      ]);
      const body = {
        photos: [
          {
            image: `https://api.test/files/listings/${listingId}/photos/0?v=abc123`,
            framing: { focusX: 0.5, focusY: 0.5, zoom: 1 },
          },
        ],
      };
      const ctx = httpContext(
        'PATCH',
        body,
        { userId: OWN_USER_ID },
        { controller: 'ListingsController', method: 'updatePhotoFraming' },
      );
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).resolves.toBe(RESULT);
      // The service then matches the bare key against the stored gallery.
      expect(body.photos[0]?.image).toBe(OTHER_LISTING_KEY);
    });

    it("refuses a conversation draft that is somebody else's forum reference", async () => {
      const postId = 'cccccccc-3333-4333-8333-cccccccccccc';
      const authorForumKey = `work/${OTHER_USER_ID}/${FILE_SEGMENT}.jpg`;
      query.mockResolvedValue([
        { id: postId, image: authorForumKey, photoKeys: [] },
      ]);
      const ctx = httpContext(
        'PATCH',
        { draft: `https://api.test/files/forum-posts/${postId}/photos/0` },
        { userId: OWN_USER_ID },
        { controller: 'ConversationsController', method: 'updateDraft' },
      );
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('keeps the strict rule for a forum reference on a framing route', async () => {
      const postId = 'cccccccc-3333-4333-8333-cccccccccccc';
      query.mockResolvedValue([
        {
          id: postId,
          image: `work/${OTHER_USER_ID}/${FILE_SEGMENT}.jpg`,
          photoKeys: [],
        },
      ]);
      const ctx = httpContext(
        'PATCH',
        { photos: [{ image: `forum-posts/${postId}/photos/0` }] },
        { userId: OWN_USER_ID },
        { controller: 'ListingsController', method: 'updatePhotoFraming' },
      );
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('keeps the strict rule for a listing reference on another shared route', async () => {
      const listingId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
      query.mockResolvedValue([
        {
          id: listingId,
          photoGallery: [{ image: OTHER_LISTING_KEY }],
          coverPhoto: null,
        },
      ]);
      const ctx = httpContext(
        'PATCH',
        { note: `https://api.test/files/listings/${listingId}/photos/0` },
        { userId: OWN_USER_ID },
        { controller: 'ListingsController', method: 'update' },
      );
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('leaves a free-text field that merely contains a reference untouched', async () => {
      const text = `see https://api.test/files/forum-posts/${'cccccccc-3333-4333-8333-cccccccccccc'}/photos/0 please`;
      const body = { body: text };
      const ctx = httpContext('PATCH', body, { userId: OWN_USER_ID });
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).resolves.toBe(RESULT);
      expect(body.body).toBe(text);
      expect(query).not.toHaveBeenCalled();
    });

    it('runs no query for a body with no reference', async () => {
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: OWN_KEY },
        { userId: OWN_USER_ID },
      );
      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).resolves.toBe(RESULT);
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('owner-free member avatar keys (SEC-136)', () => {
    const BASE = 'https://api.test';
    // Owner-free: neither key carries a user id; the registry names owners.
    const MEMBER_AVATAR_KEY = `member-avatars/${FILE_SEGMENT}/12121212-3434-4565-8787-909090909090.jpg`;
    const OTHER_MEMBER_AVATAR_KEY = `member-avatars/${FILE_SEGMENT}/34343434-5656-4787-8909-121212121212.jpg`;
    const REVIEW_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const REVIEW_REFERENCE_URL = `${BASE}/files/listing-reviews/${REVIEW_ID}/photo`;
    const SHARED_HANDLER = {
      controller: 'CommunitiesController',
      method: 'update',
    };
    let query: jest.Mock;
    let registeredOwners: Record<string, string | null>;

    // The registry read answers from `registeredOwners`; any other read (a
    // public media reference lookup) answers what each case queues.
    const registryReads = (): [string, unknown[]][] =>
      (query.mock.calls as [string, unknown[]][]).filter(([sql]) =>
        sql.includes('"member_storage_keys"'),
      );

    beforeEach(() => {
      setImageUrlBase(BASE);
      clearMemberKeyOwners();
      registeredOwners = {
        [MEMBER_AVATAR_KEY]: OWN_USER_ID,
        [OTHER_MEMBER_AVATAR_KEY]: OTHER_USER_ID,
      };
      query = jest.fn((sql: string, parameters: unknown[]) => {
        if (sql.includes('"member_storage_keys"')) {
          const askedKeys = parameters[0] as string[];
          return Promise.resolve(
            askedKeys
              .filter((key) => key in registeredOwners)
              .map((key) => ({
                storage_key: key,
                user_id: registeredOwners[key],
              })),
          );
        }
        return Promise.resolve([]);
      });
      interceptor = new StorageKeyOwnershipInterceptor({
        query,
      } as unknown as DataSource);
    });

    afterEach(() => {
      resetImageUrlBaseForTesting();
      clearMemberKeyOwners();
    });

    it("passes the requester's own key after one registry read", async () => {
      const body = { avatarUrl: MEMBER_AVATAR_KEY };
      const ctx = httpContext('PATCH', body, { userId: OWN_USER_ID });

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).resolves.toBe(RESULT);
      expect(body.avatarUrl).toBe(MEMBER_AVATAR_KEY);
      expect(registryReads()).toHaveLength(1);
    });

    it('resolves a cold memo from the registry, then remembers the owner for the service backstop', async () => {
      expect(getMemberKeyOwner(MEMBER_AVATAR_KEY)).toBeUndefined();
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: `${BASE}/files/${MEMBER_AVATAR_KEY}` },
        { userId: OWN_USER_ID },
      );

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).resolves.toBe(RESULT);
      expect(getMemberKeyOwner(MEMBER_AVATAR_KEY)).toBe(OWN_USER_ID);
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, MEMBER_AVATAR_KEY, []),
      ).not.toThrow();
    });

    // F9: `checkImageSlot` reads owners from this scope, across every await
    // the handler makes, and nothing outside the request sees them.
    it("runs the handler inside the request's owner scope, across its awaits", async () => {
      // A shared editing handler re-saving another member's avatar it was
      // shown, beside the requester's own.
      const ctx = httpContext(
        'PATCH',
        {
          avatarUrl: MEMBER_AVATAR_KEY,
          coverUrl: `${BASE}/files/${OTHER_MEMBER_AVATAR_KEY}`,
        },
        { userId: OWN_USER_ID },
        SHARED_HANDLER,
      );
      const ownersSeenByHandler = await firstValueFrom(
        interceptor.intercept(ctx, {
          handle: () =>
            defer(async () => {
              const ownerBeforeAwait = requestMemberKeyOwner(MEMBER_AVATAR_KEY);
              await Promise.resolve();
              return [
                ownerBeforeAwait,
                requestMemberKeyOwner(MEMBER_AVATAR_KEY),
                requestMemberKeyOwner(OTHER_MEMBER_AVATAR_KEY),
              ];
            }),
        }),
      );

      expect(ownersSeenByHandler).toEqual([
        OWN_USER_ID,
        OWN_USER_ID,
        OTHER_USER_ID,
      ]);
      expect(requestMemberKeyOwner(MEMBER_AVATAR_KEY)).toBeUndefined();
    });

    it("refuses somebody else's bare key with the UPLOAD_NOT_YOURS code", async () => {
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: OTHER_MEMBER_AVATAR_KEY },
        { userId: OWN_USER_ID },
      );

      const refusal: unknown = await firstValueFrom(
        interceptor.intercept(ctx, nextHandler()),
      ).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect((refusal as ForbiddenException).getResponse()).toEqual({
        code: 'UPLOAD_NOT_YOURS',
        message: 'Referenced upload does not belong to you',
      });
    });

    it("refuses somebody else's resolved URL on an ordinary handler", async () => {
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: `${BASE}/files/${OTHER_MEMBER_AVATAR_KEY}` },
        { userId: OWN_USER_ID },
      );

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("keeps the shared-handler allowance for a co-editor's resolved URL", async () => {
      const body = {
        coverImageUrl: `${BASE}/files/${OTHER_MEMBER_AVATAR_KEY}`,
      };
      const ctx = httpContext(
        'PATCH',
        body,
        { userId: OWN_USER_ID },
        SHARED_HANDLER,
      );

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).resolves.toBe(RESULT);
      expect(body.coverImageUrl).toBe(OTHER_MEMBER_AVATAR_KEY);
    });

    it("still refuses somebody else's BARE key on a shared handler", async () => {
      const ctx = httpContext(
        'PATCH',
        { coverImageUrl: OTHER_MEMBER_AVATAR_KEY },
        { userId: OWN_USER_ID },
        SHARED_HANDLER,
      );

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses a key no registry row names, even as a URL on a shared handler', async () => {
      delete registeredOwners[OTHER_MEMBER_AVATAR_KEY];
      const ctx = httpContext(
        'PATCH',
        { coverImageUrl: `${BASE}/files/${OTHER_MEMBER_AVATAR_KEY}` },
        { userId: OWN_USER_ID },
        SHARED_HANDLER,
      );

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(getMemberKeyOwner(OTHER_MEMBER_AVATAR_KEY)).toBeUndefined();
    });

    it('refuses a key whose owner was erased on an ordinary handler', async () => {
      registeredOwners[MEMBER_AVATAR_KEY] = null;
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: MEMBER_AVATAR_KEY },
        { userId: OWN_USER_ID },
      );

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses any member avatar key when no DataSource can read the registry', () => {
      const bareInterceptor = new StorageKeyOwnershipInterceptor();
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: MEMBER_AVATAR_KEY },
        { userId: OWN_USER_ID },
      );

      let refusal: unknown;
      try {
        bareInterceptor.intercept(ctx, nextHandler());
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect((refusal as ForbiddenException).getResponse()).toEqual(
        expect.objectContaining({ code: 'UPLOAD_NOT_YOURS' }),
      );
    });

    it('refuses a signed-out caller before any lookup', () => {
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: MEMBER_AVATAR_KEY },
        undefined,
      );

      expect(() => interceptor.intercept(ctx, nextHandler())).toThrow(
        ForbiddenException,
      );
      expect(query).not.toHaveBeenCalled();
    });

    it('runs no query and stays synchronous for a body without member avatar keys', (done) => {
      const ctx = httpContext(
        'PATCH',
        { avatarUrl: OWN_KEY, bio: 'member-avatars is just text here' },
        { userId: OWN_USER_ID },
      );

      interceptor.intercept(ctx, nextHandler()).subscribe((value) => {
        expect(value).toBe(RESULT);
        expect(query).not.toHaveBeenCalled();
        done();
      });
    });

    it('reads every member avatar key in the body in ONE batched query', async () => {
      registeredOwners[OTHER_MEMBER_AVATAR_KEY] = OWN_USER_ID;
      const ctx = httpContext(
        'PATCH',
        {
          avatarUrl: MEMBER_AVATAR_KEY,
          gallery: [
            { image: `${BASE}/files/${OTHER_MEMBER_AVATAR_KEY}` },
            { image: MEMBER_AVATAR_KEY },
          ],
        },
        { userId: OWN_USER_ID },
      );

      await firstValueFrom(interceptor.intercept(ctx, nextHandler()));

      expect(query).toHaveBeenCalledTimes(1);
      expect(registryReads()[0]?.[1]).toEqual([
        [MEMBER_AVATAR_KEY, OTHER_MEMBER_AVATAR_KEY],
      ]);
    });

    it('refuses a body past the member avatar key cap with its code, before any lookup', () => {
      const keys = Array.from(
        { length: MAX_MEMBER_AVATAR_KEYS_PER_BODY + 1 },
        (_unused, index) =>
          `member-avatars/${FILE_SEGMENT}/00000000-0000-4000-8000-${String(index).padStart(12, '0')}.jpg`,
      );
      const ctx = httpContext('PATCH', { keys }, { userId: OWN_USER_ID });

      let refusal: unknown;
      try {
        interceptor.intercept(ctx, nextHandler());
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(BadRequestException);
      expect((refusal as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({ code: 'UPLOAD_TOO_MANY_REFERENCES' }),
      );
      expect(query).not.toHaveBeenCalled();
    });

    it("accepts a public media reference that resolves to the requester's own member avatar key", async () => {
      query.mockImplementation((sql: string, parameters: unknown[]) => {
        if (sql.includes('"member_storage_keys"')) {
          expect(parameters).toEqual([[MEMBER_AVATAR_KEY]]);
          return Promise.resolve([
            { storage_key: MEMBER_AVATAR_KEY, user_id: OWN_USER_ID },
          ]);
        }
        return Promise.resolve([{ id: REVIEW_ID, photo: MEMBER_AVATAR_KEY }]);
      });
      const body = { stars: 5, photo: REVIEW_REFERENCE_URL };
      const ctx = httpContext('PATCH', body, { userId: OWN_USER_ID });

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).resolves.toBe(RESULT);
      expect(body.photo).toBe(MEMBER_AVATAR_KEY);
      expect(registryReads()).toHaveLength(1);
    });

    it("refuses a public media reference that resolves to somebody else's member avatar key", async () => {
      query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes('"member_storage_keys"')
            ? [{ storage_key: OTHER_MEMBER_AVATAR_KEY, user_id: OTHER_USER_ID }]
            : [{ id: REVIEW_ID, photo: OTHER_MEMBER_AVATAR_KEY }],
        ),
      );
      const ctx = httpContext(
        'PATCH',
        { photo: REVIEW_REFERENCE_URL },
        { userId: OWN_USER_ID },
      );

      await expect(
        firstValueFrom(interceptor.intercept(ctx, nextHandler())),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // The grants come off the handler function Nest is about to run, and only
  // off it: never the class, never a name.
  describe('handler grants', () => {
    const BASE = 'https://api.test';
    const FOREIGN_URL_BODY = (): { coverImageUrl: string } => ({
      coverImageUrl: `${BASE}/files/${OTHER_USER_KEY}`,
    });
    const PERSONA_KEY = `persona/${FILE_SEGMENT}/${FILE_SEGMENT}.jpg`;

    beforeEach(() => setImageUrlBase(BASE));
    afterEach(() => resetImageUrlBaseForTesting());

    it('keeps the strict rule when the grants sit on the class only', () => {
      const handler = decoratedHandler('update', []);
      Reflect.defineMetadata(
        ACCEPTS_STORAGE_KEYS_METADATA,
        ['shared-upload', 'persona'],
        handler.handlerClass,
      );

      expect(() =>
        interceptor.intercept(
          contextFor(
            'PATCH',
            FOREIGN_URL_BODY(),
            { userId: OWN_USER_ID },
            handler,
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        interceptor.intercept(
          contextFor(
            'PATCH',
            { avatarUrl: PERSONA_KEY },
            { userId: OWN_USER_ID },
            handler,
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
    });

    it('keeps the strict rule for an undecorated handler named like a shared one', () => {
      const undecoratedUpdate = decoratedHandler('update', []);
      const context = {
        getType: () => 'http',
        getClass: () => ({ name: 'CommunitiesController' }),
        getHandler: () => undecoratedUpdate.handlerFunction,
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'PATCH',
            body: FOREIGN_URL_BODY(),
            user: { userId: OWN_USER_ID },
          }),
        }),
      } as unknown as ExecutionContext;

      expect(undecoratedUpdate.handlerFunction.name).toBe('update');
      expect(() => interceptor.intercept(context, nextHandler())).toThrow(
        ForbiddenException,
      );
    });

    it('gives a decorated handler its grant under any method name', (done) => {
      const body = FOREIGN_URL_BODY();
      const renamedHandler = decoratedHandler('saveRenamedCommunity', [
        'shared-upload',
      ]);

      interceptor
        .intercept(
          contextFor('PATCH', body, { userId: OWN_USER_ID }, renamedHandler),
          nextHandler(),
        )
        .subscribe((value) => {
          expect(value).toBe(RESULT);
          expect(body.coverImageUrl).toBe(OTHER_USER_KEY);
          done();
        });
    });

    it('passes a persona-scoped key only to a handler declaring the persona grant', () => {
      const personaBody = { avatarUrl: PERSONA_KEY };
      interceptor.intercept(
        contextFor(
          'PATCH',
          personaBody,
          { userId: OWN_USER_ID },
          decoratedHandler('editPersonaElsewhere', ['persona']),
        ),
        nextHandler(),
      );
      expect(personaBody.avatarUrl).toBe(PERSONA_KEY);

      expect(() =>
        interceptor.intercept(
          contextFor(
            'PATCH',
            { avatarUrl: PERSONA_KEY },
            { userId: OWN_USER_ID },
            decoratedHandler('editPersonaElsewhere', ['shared-upload']),
          ),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);
    });

    it('keeps the strict rule for a context with no getHandler', (done) => {
      const contextWithoutHandler = (body: unknown): ExecutionContext =>
        ({
          getType: () => 'http',
          switchToHttp: () => ({
            getRequest: () => ({
              method: 'PATCH',
              body,
              user: { userId: OWN_USER_ID },
            }),
          }),
        }) as unknown as ExecutionContext;

      expect(() =>
        interceptor.intercept(
          contextWithoutHandler(FOREIGN_URL_BODY()),
          nextHandler(),
        ),
      ).toThrow(ForbiddenException);

      const ownBody = { avatarUrl: `${BASE}/files/${OWN_KEY}` };
      interceptor
        .intercept(contextWithoutHandler(ownBody), nextHandler())
        .subscribe((value) => {
          expect(value).toBe(RESULT);
          expect(ownBody.avatarUrl).toBe(OWN_KEY);
          done();
        });
    });

    describe('listing framing reference rewrite', () => {
      const LISTING_ID = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
      const OTHER_LISTING_KEY = `listing-photos/${OTHER_USER_ID}/${FILE_SEGMENT}.jpg`;
      let query: jest.Mock;

      beforeEach(() => {
        query = jest.fn().mockResolvedValue([
          {
            id: LISTING_ID,
            photoGallery: [{ image: OTHER_LISTING_KEY }],
            coverPhoto: null,
          },
        ]);
        interceptor = new StorageKeyOwnershipInterceptor({
          query,
        } as unknown as DataSource);
      });

      const framingBody = (): { photos: { image: string }[] } => ({
        photos: [{ image: `${BASE}/files/listings/${LISTING_ID}/photos/0` }],
      });

      // The rewrite hands back the `/files/<key>` URL form, which the walk
      // then lets through on the shared-upload grant and stores bare.
      it('rewrites a gallery reference to the files URL form under the framing grant, under any method name', async () => {
        const body = framingBody();
        const ctx = contextFor(
          'PATCH',
          body,
          { userId: OWN_USER_ID },
          decoratedHandler('repositionListingPhotos', [
            'shared-upload',
            'listing-framing-reference-urls',
          ]),
        );

        await expect(
          firstValueFrom(interceptor.intercept(ctx, nextHandler())),
        ).resolves.toBe(RESULT);
        expect(body.photos[0]?.image).toBe(OTHER_LISTING_KEY);
      });

      it('resolves the reference to the bare key without the framing grant, so a foreign photo is refused', async () => {
        const ctx = contextFor(
          'PATCH',
          framingBody(),
          { userId: OWN_USER_ID },
          decoratedHandler('updatePhotoFraming', ['shared-upload']),
        );

        await expect(
          firstValueFrom(interceptor.intercept(ctx, nextHandler())),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });
    });
  });
});
