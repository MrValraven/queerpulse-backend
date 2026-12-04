import { AsyncLocalStorage } from 'node:async_hooks';
import { Observable } from 'rxjs';

/**
 * F9: the owners of the owner-free member avatar keys
 * (`member-avatars/<uuid>/<uuid><ext>`) that ONE request's body carries, as
 * `StorageKeyOwnershipInterceptor` read them from `member_storage_keys` for
 * that request. A key mapped to null has a row whose owner was erased; a key
 * absent from the map has no row.
 *
 * The synchronous image slot check (`checkImageSlot`) reads owners from here.
 * The process-wide owner memo (`member-storage-key-owners.ts`) is shared by
 * every request and bounded, so an answer read from it depends on what other
 * requests did in the meantime; this scope holds exactly what the registry
 * said for the request being served, and nothing outside it.
 */
type RequestMemberKeyOwners = ReadonlyMap<string, string | null>;

const requestOwnerScope = new AsyncLocalStorage<RequestMemberKeyOwners>();

/**
 * Runs the handler `handle` returns with `owners` as its request scope. The
 * handler is both built and subscribed inside the scope, so every await the
 * handler makes keeps reading the same owners.
 */
export function runWithRequestMemberKeyOwners<Value>(
  owners: RequestMemberKeyOwners,
  handle: () => Observable<Value>,
): Observable<Value> {
  return new Observable<Value>((subscriber) =>
    requestOwnerScope.run(owners, () => handle().subscribe(subscriber)),
  );
}

/**
 * The owner the current request's registry read named for `storageKey`: the
 * user id, null for an erased owner, or undefined when the request read no
 * row for it or runs outside a request scope (a key the body did not carry,
 * a job, a CLI). Callers treat undefined as "not yours", so the check fails
 * closed. Total: never throws.
 */
export function requestMemberKeyOwner(
  storageKey: string,
): string | null | undefined {
  const owners = requestOwnerScope.getStore();
  if (!owners || typeof storageKey !== 'string') {
    return undefined;
  }
  if (!owners.has(storageKey)) {
    return undefined;
  }
  return owners.get(storageKey) ?? null;
}
