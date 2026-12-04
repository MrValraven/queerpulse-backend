# The frontend learns refusal causes from emitted codes

The frontend read refusal causes two ways: hand-copied code tables, and 56 regexes over the backend's English sentences (communities, forum, governance). Regex matching broke silently when a sentence changed: the owner-or-moderator refusal behind `assertOwnerOrModBySlug` showed the generic 403 because its wording had drifted from the regex, while the regex specs passed on sentences they supplied themselves. Each domain now declares its refusals in a catalog table (code, status, message) and throws them by code. A CLI (`pnpm run refusals:emit-codes`, with `--check`) writes each registered domain's codes to the committed frontend file `src/shared/refusals/refusalCodes.generated.ts`, following ADR 0001. Each frontend mapper is a complete map over its domain's union, so a new backend code fails the frontend typecheck until it names a copy line or the shared status line.

## Considered Options

- **Keep sentence matching and add a contract test.** The test would compare against sentences typed into the test, the same blind spot that hid the live bug.
- **Emit the English messages with the codes.** The frontend never shows backend English; codes alone keep the wire small and the copy in the i18n catalogs.
- **One cross-domain table.** One file every domain edits; per-domain tables plus a registry let a domain adopt the catalog without touching the core.

## Consequences

- Code values are frozen wire names; renaming one needs the frontend change in the same deploy.
- Sentence rules remain only for domains that still throw uncoded sentences; each rule goes when its sender adopts the catalog.
- Between a backend and a frontend deploy, causes one side does not know yet show the generic status line, so the backend ships first and the frontend straight after.
