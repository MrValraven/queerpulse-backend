// The building blocks every storage key pattern shares. A leaf module with no
// imports, so `key-scopes.ts` and `storage-key.ts` can both build their
// patterns from it without loading each other.

/** Escapes every regex metacharacter in `value`, so it matches literally. */
export function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One UUID segment of a storage key. Hex digits match in either case. */
export const UUID_SEGMENT =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
