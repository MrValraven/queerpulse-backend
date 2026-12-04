# The frontend reads the VJ and Pulse Live contracts and demo rules from backend files copied verbatim

The VJ and Pulse Live wire contracts (lists, catalogs, stage state, pure beat, quantize and set-list helpers, socket payloads, frame maps, refusal codes) lived twice: in the backend's `*.contract.ts` files and in about 6,000 lines of frontend hand copies kept in step by an "edit both together" comment. The demos also ran hand ports of the backend's scoring, quantize and restore rules. Both drifted. The wire now lives in pure backend `*.contract.ts` files, and a CLI (`pnpm run contracts:emit`, with `--check`) copies every file listed in `CONTRACT_EMIT` (`src/contract-emit/contract-emit.manifest.ts`) verbatim to the same relative path under the frontend's `src/shared/contracts/generated/`, formatted with the frontend's own prettier. The same manifest carries the live-show rulebook (VJ landing, quantize and restore; Pulse Live scoring, answer normaliser and ranks), so the demo runs the backend's own rule code. Every import in a copied file must point at another copied file or at a shim, a hand-written frontend module named in the manifest; anything else stops the emit.

## Considered Options

- **Emitting values and picking declarations with the TypeScript compiler API**, so mixed backend files need no split. It needed an interpreter-sized emitter for two callers; splitting mixed files keeps the rule "a contract file is the wire".
- **Emitting every `*.contract.ts` by convention, with no manifest.** A new contract file anywhere would ship to the frontend unasked.
- **Keeping the hand copies and ports with mirror or parity tests.** The mirror tests compared the frontend with literals typed into the test, so they passed while the copies drifted.

## Consequences

- A backend contract or rule change reaches the frontend only after someone reruns the emit; `--check` shows staleness. Commit both repos together.
- Copied backend code must meet the frontend's stricter compiler and lint; failures are fixed in the backend source, never in the generated file.
- Shims are trusted by name only: a shim's shape can drift from the backend module it stands in for.
- The demos' phase machines (VJ command rules, Pulse Live phase engine) are still hand ports; they move onto the manifest later. The VJ timer fire rules are no longer one: `vj/stage/vj-timer-targets.ts` holds them apart from the Node timer class, and the demo runs the backend's own `vjTimerTargets` and `vjTimerFireState`.
- Since 2026-12-04 the manifest also carries `quiz-win-badges/quiz-win-badges.contract.ts` (the frontend hand copy is gone; `src/shared/contracts/quizWinBadges.ts` re-exports the generated file under three frontend names) and `users/staff-roles.registry.ts`. Two shims stand in for the badge contract's imports: `common/member-ref` and `recognition/recognition.catalog`. A value import from the staff roles file (`STAFF_ROLE_IDS`, `isStaffRoleId`) carries the whole `STAFF_ROLES` map with its `grants` notes into the importing chunk; a type import carries nothing.
