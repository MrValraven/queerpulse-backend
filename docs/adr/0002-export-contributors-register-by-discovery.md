# Export contributors register by discovery and are ordered by one central list

The member data archive was built from 96 contributor classes that all lived in `src/account/`, so every new section edited `AccountModule` and the account module kept churning. Each domain now marks its contributor `@ExportContributor({ covers })` and provides it in its own module. `ExportContributorRegistry` finds the marked providers through Nest's `DiscoveryService` at boot. The key order comes from one list, `ARCHIVE_KEY_ORDER`, because the order is part of what members receive and must not depend on module load order. Boot fails on a key with no provider, an unlisted key, a duplicate key, or a request-scoped contributor. A coverage spec reads `covers` and fails when a member-keyed table is neither covered nor exempted.

## Considered Options

- **An explicit `provideDataExport()` helper with a registry module.** It adds about 50 module imports, and `covers` would move onto the instance contract.
- **Data-declared sections read by one generic reader.** It shrinks about 62 contributors to data, but rewrites every body, and this run could not prove the content stayed identical.

## Consequences

- No domain module imports `AccountModule`, and `AccountModule` imports no domain module for the archive, so the archive adds no Nest cycles.
- No file lists the contributors in code, which will surprise a reader. The order list and the boot checks make them visible: a contributor left out of every module fails boot because its key has no provider, and a key left out of the list fails boot as unlisted.
- Every new section still edits one shared file, `archive-key-order.ts`, with a one-line string. That keeps the order members see decided in one place.
- Going back to explicit arrays means moving every registration line out of about 50 modules again.
