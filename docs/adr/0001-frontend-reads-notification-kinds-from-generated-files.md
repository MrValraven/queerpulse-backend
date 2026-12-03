# The frontend reads notification kinds and push copy from files the backend generates

Every notification kind's facts used to sit in a dozen hand-kept tables across two repos, and four push copy tables (backend English and Portuguese, frontend English and Portuguese) were kept in step by a code comment. They drifted: ten Portuguese values and one English value differed between iOS (server copy) and Android (service worker copy), and six Studio keys were missing from the service worker. We now keep one complete map, `NOTIFICATION_KINDS` in `src/notifications/kinds/`, with one kind spec per notification kind. Every old table is a view of it, and the push listener runs one generic path that reads it. A backend CLI (`pnpm run notifications:emit-kinds`, with `--check` for staleness) writes two files that the frontend commits: `src/features/notifications/api/notificationKinds.generated.ts` and `src/pushMessages.generated.ts`. Known drift stays as explicit fields on the copy entry (`ptOnServer`, `enOnServer`, `isInServiceWorkerCatalog: false`) so behaviour is unchanged until someone picks the wording.

## Considered Options

- **A served endpoint.** The service worker renders copy offline and without a session, and a runtime payload cannot produce the compile-time union the frontend needs.
- **A hand-kept typed copy checked by a test.** Two hand-edited tables are how the drift happened, and the hosted frontend build has no backend checkout to test against.
- **A data-only spec.** It needed a small interpreter for about seven handlers and still could not express the push links.

## Consequences

- A new kind fails the backend build until it has a spec entry, and fails the frontend build once the generated file is refreshed.
- The frontend files go stale when nobody reruns the CLI after a kind or copy change. `--check` makes that visible, and a CI or pre-push hook could run it.
