import {
  CallHandler,
  ExecutionContext,
  BadRequestException,
  ForbiddenException,
  Injectable,
  NestInterceptor,
  Optional,
} from '@nestjs/common';
import { Request } from 'express';
import { Observable, from, mergeMap } from 'rxjs';
import { DataSource } from 'typeorm';
import { codedErrorBody, PLATFORM_ERROR_CODE } from '../common/coded-error';
import {
  filesUrlOrNull,
  publicMediaReferenceFromImageUrl,
  storageKeyFromImageUrl,
} from '../common/image-url';
import {
  PublicMediaReference,
  parsePublicMediaReference,
} from './public-media-reference';
import { findPublicMediaReferenceValues } from './public-media-reference-route';
import { findMemberKeyOwners } from './member-storage-keys.service';
import { rememberMemberKeyOwners } from './member-storage-key-owners';
import { runWithRequestMemberKeyOwners } from './request-member-key-owners';
import { UPLOAD_ERROR_CODE } from './upload-error-codes';
import { storageKeyGrantsOf } from './accepts-storage-keys.decorator';
import { KEY_SCOPES, KeyGrant, keyScopeOf } from './key-scopes';
import {
  isMemberAvatarKey,
  isMemberScopedKey,
  storageKeyOwnerId,
} from './storage-key';

// The one refusal every ownership branch below throws: a stable code beside
// the unchanged English sentence.
const UPLOAD_NOT_YOURS_BODY = codedErrorBody(
  PLATFORM_ERROR_CODE.UPLOAD_NOT_YOURS,
  'Referenced upload does not belong to you',
);

// This interceptor does two related things to every image-ish string in a
// state-changing request body, in one walk:
//
// 1. NORMALIZE our own resolved URLs. `toImageUrl` serves each stored key as
//    `<apiBaseUrl>/files/<key>`, and frontend edit forms are seeded with that
//    URL (not the raw key); several re-send it on save. Left alone it would be
//    persisted verbatim, baking this environment's origin into the column — and
//    for an `http://` dev base the next read fails `toImageUrl`'s `https://`
//    check and returns null, blanking the image. So `storageKeyFromImageUrl`
//    rewrites `<apiBaseUrl>/files/<key>` back to the bare `<key>` IN PLACE,
//    before the value reaches the ValidationPipe/service, keeping storage
//    canonical (keys, not URLs) and the round-trip idempotent.
//
// 2. ENFORCE ownership of BARE keys. INVARIANT: you may only reference storage
//    keys you uploaded. A storage key (`<prefix>/<ownerUserId>/<uuid><ext>`,
//    minted in `uploads.controller.ts`) embeds the id of whoever presigned the
//    upload, but nothing else checks that segment on write — a member could
//    PATCH a field validated only by `@IsImageReference()` (which accepts any
//    well-formed key regardless of whose it is) with another member's key and
//    display that member's photo as their own. Enforced here, globally, rather
//    than in each of the DTOs/services that carry an image field, because
//    per-service enforcement has already failed once in practice — a DTO was
//    added without the check. A single request-body walk is impossible to
//    forget on the next new image field.
//
// BOTH FORMS ARE OWNERSHIP-CHECKED. A normalized `/files/<key>` URL used to be
// exempted as "server-issued and therefore trusted". It is not: that URL is
// exactly what every `<img src>` on every page carries, so any member could
// copy another member's avatar URL out of the DOM and PATCH it onto their own
// profile — impersonation, plus a later replace/clear of that field deletes the
// victim's object from the bucket. The check now runs on the NORMALIZED value
// whichever form it arrived in.
//
// The multi-editor case that exemption was protecting (a moderator re-saving a
// community whose cover another moderator uploaded) survives as a DECLARED
// per-handler allowance. Every allowance this interceptor honours comes from
// `@AcceptsStorageKeys(...)` on the handler method (see
// `accepts-storage-keys.decorator.ts`), read off the handler function Nest is
// about to run. A renamed controller or method keeps its declaration, and no
// name can borrow another handler's. The golden list of declarations, with
// the service check each one pairs with, is
// `key-scopes.coverage.spec.ts`. The intended end state for 'shared-upload':
// the service compares against the entity's currently stored value and allows
// a foreign key only when it is unchanged.
//
// 3. RESOLVE public media references (SEC-01 / SEC-04). A public read renders a
//    forum, listing or review photo by an opaque reference
//    (`<apiBaseUrl>/files/listing-reviews/<reviewId>/photo` and its siblings,
//    see `public-media-reference.ts`), and an edit form seeded from that read
//    (a reviewer editing their own review) sends it back. Before the walk
//    above, each such value is looked up server-side and rewritten IN PLACE to
//    the bare storage key the row holds, which then meets the ownership rule
//    as a BARE key: the shared-upload allowance does not apply, so a
//    reference resolves only to the requester's own upload and can never be
//    used to learn, or attach, somebody else's key. A reference that names
//    nothing is refused like a foreign key. A body that carries no reference
//    costs no query and is checked synchronously, exactly as before.
//
// 4. RESOLVE owner-free member avatar keys (SEC-136). A new avatar is keyed
//    `member-avatars/<uuid>/<uuid><ext>`, which names nobody, so its owner
//    lives in `member_storage_keys`. Before the walk, every such key in the
//    body (bare or `/files/<key>`, and every key a public media reference
//    resolved to) is looked up in ONE batched read (`findMemberKeyOwners`),
//    on every request that carries one, so a cold owner memo after a restart
//    never refuses a member's own avatar. The owners found are remembered
//    (`rememberMemberKeyOwners`) for the synchronous service backstop
//    `assertNoForeignUploadIntroduced`, the handler runs inside a request
//    scope holding the same owners (`request-member-key-owners.ts`, which
//    `checkImageSlot` reads), and the walk then holds each key to
//    the same rule as a legacy key with the owner the registry named. A key
//    no row registers is refused on every route. A body that carries no such
//    key costs no query and is checked synchronously, exactly as before.
//
// Guards run before interceptors (see `app.module.ts`), so `request.user` is
// already populated here when a route is authenticated.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// The most public media references one body may carry. A real edit form
// carries at most a listing gallery (12) plus its cover and shop items, so 32
// is headroom; past it the body is refused with a code before any lookup.
export const MAX_PUBLIC_MEDIA_REFERENCES_PER_BODY = 32;

// SEC-136: the most owner-free member avatar keys one body may carry. A real
// write carries one or two (a profile avatar, a persona avatar), so 32 is
// headroom; past it the body is refused with the same code before any lookup.
export const MAX_MEMBER_AVATAR_KEYS_PER_BODY = 32;

// The owners a request resolved, by bare member avatar key. A key absent
// from the map has no registry row; a key mapped to null has a row whose
// owner was erased.
type MemberKeyOwners = ReadonlyMap<string, string | null>;

const NO_MEMBER_KEY_OWNERS: MemberKeyOwners = new Map();

const TOO_MANY_REFERENCES_BODY = codedErrorBody(
  UPLOAD_ERROR_CODE.UPLOAD_TOO_MANY_REFERENCES,
  'Request body references too many photos to verify',
);

// A public media reference is rewritten to its resolved `/files/<key>` URL,
// which the walk then treats with the route's shared-upload allowance, only
// on a handler granted 'listing-framing-reference-urls': the two listing
// photo framing saves, whose service accepts a photo only when it is already
// in that listing's gallery (`ListingsService.savePhotoFraming`) and echoes
// the gallery on the owner wire. Every other route, shared or not, gets the
// bare key under the strict owner rule, so a reference can never hand back
// somebody else's key.
//
// The reference kinds a framing save addresses: a listing's gallery photos
// and its own cover.
const REFERENCE_URL_REWRITE_KINDS: ReadonlySet<PublicMediaReference['kind']> =
  new Set(['listing-gallery-photo', 'listing-cover-photo']);

// Bodies nest at most a few levels deep in every real DTO in this codebase
// (the deepest today is `CreateJobDto.company.work[].imageUrl`, four levels —
// see `create-job.dto.ts` -> `create-company.dto.ts`). 10 gives generous
// headroom for legitimate shapes while still capping a hostile
// deeply-nested body well short of blowing the call stack.
const MAX_TRAVERSAL_DEPTH = 15;

type BodyContainer = Record<string, unknown> | unknown[];

// What the handling route may reference beyond the requester's own uploads:
// the grants its handler method declared with `@AcceptsStorageKeys(...)`.
// Read once per request (the handler is fixed for the whole body walk).
type HandlerGrants = ReadonlySet<KeyGrant>;

@Injectable()
export class StorageKeyOwnershipInterceptor implements NestInterceptor {
  // Optional so a spec can build the interceptor bare; without it a body that
  // carries a public media reference or an owner-free member avatar key is
  // refused (nothing can resolve it).
  constructor(@Optional() private readonly dataSource?: DataSource) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    // HTTP only — a WebSocket message has no `request.body` to walk.
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const request = context.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(request.method)) {
      return next.handle();
    }
    const body: unknown = request.body;
    if (body === null || body === undefined) {
      return next.handle();
    }

    const requesterUserId = (request as { user?: { userId?: string } }).user
      ?.userId;

    // Read once per REQUEST: the handler is fixed for the whole body walk.
    // Only the handler function is read, never its class and never a name,
    // so an undecorated handler gets the strict rule (fail-closed). Read
    // defensively: a hand-rolled `ExecutionContext` (unit tests, a future
    // non-controller caller) may not implement `getHandler`, and then the
    // request carries on under the strict rule.
    const grants: HandlerGrants = storageKeyGrantsOf(
      typeof context.getHandler === 'function'
        ? context.getHandler()
        : undefined,
    );

    const walkBody = (memberKeyOwners: MemberKeyOwners): void => {
      if (typeof body === 'string') {
        // A top-level string body can't be rewritten in place (nothing owns
        // the reference), but it is still ownership-checked.
        // `inspectString`'s normalized result is discarded here: a foreign
        // key throws in either form.
        this.inspectString(body, requesterUserId, grants, memberKeyOwners);
      } else if (typeof body === 'object') {
        this.normalizeAndAssert(
          body as BodyContainer,
          requesterUserId,
          grants,
          memberKeyOwners,
          new Set(),
        );
      }
    };

    // A top-level string body is never an edit form, so only an object body
    // is searched for public media references.
    const references =
      typeof body === 'object'
        ? this.collectPublicMediaReferences(body as BodyContainer)
        : new Set<string>();
    const memberAvatarKeys = this.collectMemberAvatarKeys(body);
    if (references.size === 0 && memberAvatarKeys.size === 0) {
      walkBody(NO_MEMBER_KEY_OWNERS);
      return next.handle();
    }
    if (references.size > 0) {
      // Nobody can own an upload without a session, so a reference from a
      // signed-out caller is refused before any lookup runs.
      if (!requesterUserId) {
        throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
      }
      if (references.size > MAX_PUBLIC_MEDIA_REFERENCES_PER_BODY) {
        throw new BadRequestException(TOO_MANY_REFERENCES_BODY);
      }
    }
    if (memberAvatarKeys.size > 0) {
      // A signed-out caller owns no avatar, and outside a shared-upload route
      // the walk would refuse the key whatever its owner, so no lookup runs.
      if (!requesterUserId && !grants.has('shared-upload')) {
        throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
      }
      if (memberAvatarKeys.size > MAX_MEMBER_AVATAR_KEYS_PER_BODY) {
        throw new BadRequestException(TOO_MANY_REFERENCES_BODY);
      }
      // Without the registry no owner can be read, so the key is refused.
      if (!this.dataSource) {
        throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
      }
    }
    return from(
      this.resolveBodyKeys(
        body,
        references,
        grants.has('listing-framing-reference-urls'),
      ),
    ).pipe(
      mergeMap((memberKeyOwners) => {
        walkBody(memberKeyOwners);
        // F9: the handler runs inside this request's owner scope, so the
        // synchronous image slot check reads the owners read just above.
        return runWithRequestMemberKeyOwners(memberKeyOwners, () =>
          next.handle(),
        );
      }),
    );
  }

  // Resolves the body's public media references (when it carries any), then
  // reads the owner of every owner-free member avatar key the body holds
  // AFTER that rewrite (a reference may have resolved to one) in one batched
  // registry read, and remembers them for the synchronous service backstop.
  private async resolveBodyKeys(
    body: unknown,
    references: Set<string>,
    isFramingRoute: boolean,
  ): Promise<MemberKeyOwners> {
    if (references.size > 0) {
      await this.resolvePublicMediaReferences(
        body as BodyContainer,
        references,
        isFramingRoute,
      );
    }
    const memberAvatarKeys = this.collectMemberAvatarKeys(body);
    if (memberAvatarKeys.size === 0) {
      return NO_MEMBER_KEY_OWNERS;
    }
    if (memberAvatarKeys.size > MAX_MEMBER_AVATAR_KEYS_PER_BODY) {
      throw new BadRequestException(TOO_MANY_REFERENCES_BODY);
    }
    if (!this.dataSource) {
      throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
    }
    const ownerIdByKey = await findMemberKeyOwners(this.dataSource, [
      ...memberAvatarKeys,
    ]);
    rememberMemberKeyOwners(ownerIdByKey);
    return ownerIdByKey;
  }

  // Every owner-free member avatar key in the body, bare, whichever form it
  // arrived in (bare key or our own `/files/<key>` URL). Bounded by the same
  // depth cap as the walk; anything deeper is left for that walk, which
  // refuses the body outright. Collection stops one past the per-body cap,
  // which is enough for the caller to refuse the body.
  private collectMemberAvatarKeys(
    value: unknown,
    found = new Set<string>(),
    visited = new Set<object>(),
    depth = 0,
  ): Set<string> {
    if (typeof value === 'string') {
      const normalized = storageKeyFromImageUrl(value);
      if (isMemberAvatarKey(normalized)) {
        found.add(normalized);
      }
      return found;
    }
    if (value === null || typeof value !== 'object') {
      return found;
    }
    if (depth > MAX_TRAVERSAL_DEPTH || visited.has(value)) {
      return found;
    }
    visited.add(value);
    const children = Array.isArray(value) ? value : Object.values(value);
    for (const child of children) {
      if (found.size > MAX_MEMBER_AVATAR_KEYS_PER_BODY) {
        return found;
      }
      this.collectMemberAvatarKeys(child, found, visited, depth + 1);
    }
    return found;
  }

  // Every string in the body that is a public media reference, in either
  // form. Bounded by the same depth cap as the walk; anything deeper is left
  // for that walk, which refuses the body outright. Collection stops one past
  // the per-body cap, which is enough for the caller to refuse the body.
  private collectPublicMediaReferences(
    container: BodyContainer,
    found = new Set<string>(),
    visited = new Set<object>(),
    depth = 0,
  ): Set<string> {
    if (depth > MAX_TRAVERSAL_DEPTH || visited.has(container)) {
      return found;
    }
    visited.add(container);
    const values = Array.isArray(container)
      ? container
      : Object.values(container);
    for (const value of values) {
      if (found.size > MAX_PUBLIC_MEDIA_REFERENCES_PER_BODY) {
        return found;
      }
      if (typeof value === 'string') {
        if (publicMediaReferenceFromImageUrl(value) !== null) {
          found.add(value);
        }
      } else if (value !== null && typeof value === 'object') {
        this.collectPublicMediaReferences(
          value as BodyContainer,
          found,
          visited,
          depth + 1,
        );
      }
    }
    return found;
  }

  // Looks every collected reference up, one query per table, and rewrites it
  // in place to the stored value it names. A reference that names no member
  // storage key (a missing row, an empty slot, an external URL) is refused
  // with the ownership code, as a foreign key is.
  //
  // On a 'listing-framing-reference-urls' route, a listing gallery or cover
  // reference is rewritten to the resolved `/files/<key>` URL, the form a
  // read rendered before references existed, so the walk gives it that
  // route's shared-upload allowance: a co-manager or an admin repositioning a
  // photo the owner uploaded still saves, and the service keeps its own check
  // that the photo is already in the listing's gallery. Every other
  // reference, on every other route, becomes the bare key, which the walk
  // holds to the requester's own uploads (a foreign one is a 403).
  private async resolvePublicMediaReferences(
    body: BodyContainer,
    references: Set<string>,
    isFramingRoute: boolean,
  ): Promise<void> {
    if (!this.dataSource) {
      throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
    }
    const values = [...references];
    const parsed: PublicMediaReference[] = [];
    for (const value of values) {
      const reference = parsePublicMediaReference(
        publicMediaReferenceFromImageUrl(value) ?? '',
      );
      if (!reference) {
        throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
      }
      parsed.push(reference);
    }
    const storedValues = await findPublicMediaReferenceValues(
      this.dataSource,
      parsed,
    );
    const storedValueByReference = new Map<string, string>();
    values.forEach((value, index) => {
      const storedValue = storedValues[index];
      // SEC-136: an owner-free member avatar key is a member's upload too;
      // the walk then checks it against the registry like any other.
      if (!storedValue || !isMemberScopedKey(storedValue)) {
        throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
      }
      const isFramedListingPhoto =
        isFramingRoute && REFERENCE_URL_REWRITE_KINDS.has(parsed[index]!.kind);
      storedValueByReference.set(
        value,
        (isFramedListingPhoto ? filesUrlOrNull(storedValue) : null) ??
          storedValue,
      );
    });
    this.replaceStrings(body, storedValueByReference, new Set(), 0);
  }

  // Rewrites, in place, every string child that is one of the collected
  // references (the keys of `replacements`). Any other string is left
  // exactly as it arrived.
  private replaceStrings(
    container: BodyContainer,
    replacements: Map<string, string>,
    visited: Set<object>,
    depth: number,
  ): void {
    if (depth > MAX_TRAVERSAL_DEPTH || visited.has(container)) {
      return;
    }
    visited.add(container);
    const rewrite = (value: unknown): unknown => {
      if (typeof value === 'string' && replacements.has(value)) {
        return replacements.get(value);
      }
      if (value !== null && typeof value === 'object') {
        this.replaceStrings(
          value as BodyContainer,
          replacements,
          visited,
          depth + 1,
        );
      }
      return value;
    };
    if (Array.isArray(container)) {
      for (let index = 0; index < container.length; index += 1) {
        container[index] = rewrite(container[index]);
      }
      return;
    }
    for (const key of Object.keys(container)) {
      container[key] = rewrite(container[key]);
    }
  }

  // Normalizes one string: our own `<apiBaseUrl>/files/<key>` URL → the bare
  // key; then ownership-checks whatever key came out of that, in EITHER form.
  // A foreign key throws; anything that is not one of our keys is returned
  // verbatim. Returns the value to store back.
  private inspectString(
    value: string,
    requesterUserId: string | undefined,
    grants: HandlerGrants,
    memberKeyOwners: MemberKeyOwners,
  ): string {
    const normalized = storageKeyFromImageUrl(value);
    const arrivedAsResolvedUrl = normalized !== value;

    // A key scope (`<prefix>/<uuid>/<uuid><ext>`, see `key-scopes.ts`) names
    // no uploader, so the ownership rule below cannot see it
    // (`storageKeyOwnerId` is null for it, which would read as "not one of
    // our keys" and wave it through). Its row's `bodyRule` decides, in bare
    // and URL forms alike:
    // - 'granted-handlers' (persona, studio-scene, studio-landing, the three
    //   VJ scopes): refused on every route except a handler declaring the
    //   row's grant, whose service checks the key itself (the persona
    //   editor writes and the crop and My uploads routes check the key's
    //   persona or uploader; a scene or landing save keeps it only as the
    //   stored value; a VJ handler checks shape, existence and magic bytes,
    //   and the upload confirm checks VJ access).
    // - 'refused-everywhere' (homepage-landing, public-copies): the server
    //   mints and stores these itself (`LandingService`,
    //   `PublicCopiesService`) and no client ever sends one back, so no
    //   handler allowance applies.
    // - 'registry-owner' (SEC-136 member avatars): see below.
    const scope = keyScopeOf(normalized);
    if (scope !== null) {
      const bodyRule = KEY_SCOPES[scope].bodyRule;
      if (bodyRule.kind === 'granted-handlers') {
        if (requesterUserId && grants.has(bodyRule.grant)) {
          return normalized;
        }
        throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
      }
      if (bodyRule.kind === 'refused-everywhere') {
        throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
      }
      // SEC-136: an owner-free member avatar key names nobody either. Its
      // owner is the one `resolveBodyKeys` read from the registry for this
      // request, and it then meets the member rule exactly as a legacy key
      // does, shared-upload allowance included. A key no row registers was
      // never issued to anyone, so it is refused on every route, in both
      // forms.
      if (!memberKeyOwners.has(normalized)) {
        throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
      }
      const registeredOwnerId = memberKeyOwners.get(normalized) ?? null;
      if (requesterUserId && registeredOwnerId === requesterUserId) {
        return normalized;
      }
      if (arrivedAsResolvedUrl && grants.has('shared-upload')) {
        return normalized;
      }
      throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
    }

    const ownerUserId = storageKeyOwnerId(normalized);
    if (ownerUserId === null) {
      // Not one of our storage keys (external URL, ordinary text) — untouched.
      return normalized;
    }
    // A storage key: enforce ownership. No authenticated user but the body
    // references a key is illegitimate too — there is no way to own one.
    if (!requesterUserId || ownerUserId !== requesterUserId) {
      // The only exemption: a multi-editor handler declaring 'shared-upload'
      // re-saving an image that was rendered to the requester (so it arrived
      // as the resolved URL, a form an attacker cannot get by guessing a bare
      // key). The service owns the unchanged-value check for these.
      if (arrivedAsResolvedUrl && grants.has('shared-upload')) {
        return normalized;
      }
      throw new ForbiddenException(UPLOAD_NOT_YOURS_BODY);
    }
    return normalized;
  }

  // Recursively walks plain objects and arrays, rewriting each string child in
  // place (see `inspectString`). `visited` guards against a cyclic body (not
  // reachable through normal JSON but cheap to defend anyway) and `depth` caps
  // how far a hostile deeply-nested body can push the recursion.
  private normalizeAndAssert(
    container: BodyContainer,
    requesterUserId: string | undefined,
    grants: HandlerGrants,
    memberKeyOwners: MemberKeyOwners,
    visited: Set<object>,
    depth = 0,
  ): void {
    // MUST throw here, never return. This is a security walk: returning
    // silently on overflow means anything nested past the cap is never
    // inspected, which is a bypass an attacker can simply choose to take —
    // e.g. `CreateListingDto.hours` (`create-listing.dto.ts`) is a bare
    // `@IsObject()` field that class-validator never descends into, so a
    // foreign storage key nested past `MAX_TRAVERSAL_DEPTH` inside `hours`
    // would reach `ListingsService` and Postgres completely unchecked. Do
    // not soften this back to a silent return.
    if (depth > MAX_TRAVERSAL_DEPTH) {
      throw new ForbiddenException(
        'Request body is nested too deeply to verify uploads',
      );
    }
    if (visited.has(container)) {
      return;
    }
    visited.add(container);

    if (Array.isArray(container)) {
      for (let index = 0; index < container.length; index += 1) {
        container[index] = this.processEntry(
          container[index],
          requesterUserId,
          grants,
          memberKeyOwners,
          visited,
          depth,
        );
      }
      return;
    }
    for (const key of Object.keys(container)) {
      container[key] = this.processEntry(
        container[key],
        requesterUserId,
        grants,
        memberKeyOwners,
        visited,
        depth,
      );
    }
  }

  // Handles one property/element value: a string is inspected (and possibly
  // rewritten to its key); a nested container recurses one level deeper.
  private processEntry(
    value: unknown,
    requesterUserId: string | undefined,
    grants: HandlerGrants,
    memberKeyOwners: MemberKeyOwners,
    visited: Set<object>,
    depth: number,
  ): unknown {
    if (typeof value === 'string') {
      return this.inspectString(
        value,
        requesterUserId,
        grants,
        memberKeyOwners,
      );
    }
    if (value !== null && typeof value === 'object') {
      this.normalizeAndAssert(
        value as BodyContainer,
        requesterUserId,
        grants,
        memberKeyOwners,
        visited,
        depth + 1,
      );
    }
    return value;
  }
}
