import 'reflect-metadata';
import type { KeyGrant } from './key-scopes';

/** The metadata key `@AcceptsStorageKeys` stores its grants under, on the
 *  handler function itself. */
export const ACCEPTS_STORAGE_KEYS_METADATA = 'storage:accepts-storage-keys';

// The handler names that declared each grant, `${ClassName}.${method}`,
// filled as each decorated class is defined. Diagnostics and the legacy name
// views in `shared-upload-handlers.ts` read it; the interceptor never does,
// because it reads the grants off the handler function it is about to run.
const HANDLER_NAMES_BY_GRANT = {
  'shared-upload': new Set<string>(),
  persona: new Set<string>(),
  'studio-scene': new Set<string>(),
  'studio-landing': new Set<string>(),
  vj: new Set<string>(),
  'listing-framing-reference-urls': new Set<string>(),
} satisfies Record<KeyGrant, Set<string>>;

const EMPTY_GRANTS: ReadonlySet<KeyGrant> = new Set<KeyGrant>();

function isKeyGrant(value: unknown): value is KeyGrant {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(HANDLER_NAMES_BY_GRANT, value)
  );
}

/**
 * Method-only. Declares which storage-key allowances a handler has.
 *
 * The grants are stored on the handler function, so a renamed controller or
 * method keeps its declaration and can never borrow another handler's.
 * Adding a grant is a security decision: the golden list of declarations
 * lives in `src/storage/key-scopes.coverage.spec.ts`.
 */
export function AcceptsStorageKeys(
  ...grants: [KeyGrant, ...KeyGrant[]]
): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    const handler: unknown = descriptor?.value;
    if (typeof handler !== 'function') {
      throw new Error(
        `@AcceptsStorageKeys decorates a handler method, and ${String(propertyKey)} is not a method`,
      );
    }
    const mergedGrants = [
      ...new Set([...storageKeyGrantsOf(handler), ...grants]),
    ];
    Reflect.defineMetadata(
      ACCEPTS_STORAGE_KEYS_METADATA,
      mergedGrants,
      handler,
    );
    const handlerName = `${target.constructor.name}.${String(propertyKey)}`;
    for (const grant of grants) {
      HANDLER_NAMES_BY_GRANT[grant].add(handlerName);
    }
  };
}

/**
 * The grants `@AcceptsStorageKeys` declared on a handler function. Reads the
 * handler function only. Anything that is not a function, or a function
 * with no declaration, answers the empty set. Never throws.
 */
export function storageKeyGrantsOf(handler: unknown): ReadonlySet<KeyGrant> {
  if (typeof handler !== 'function') {
    return EMPTY_GRANTS;
  }
  const storedGrants: unknown = Reflect.getMetadata(
    ACCEPTS_STORAGE_KEYS_METADATA,
    handler,
  );
  if (!Array.isArray(storedGrants)) {
    return EMPTY_GRANTS;
  }
  return new Set(storedGrants.filter(isKeyGrant));
}

/**
 * The live registry of handlers that declared `grant`, as
 * `${ClassName}.${method}`. It grows as decorated classes are defined, so it
 * names only the controllers loaded so far. For specs, diagnostics and the
 * legacy name lookups; an authorization decision reads `storageKeyGrantsOf`.
 */
export function handlerNamesWithGrant(grant: KeyGrant): ReadonlySet<string> {
  return HANDLER_NAMES_BY_GRANT[grant];
}
