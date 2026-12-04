/**
 * Which backend wire contracts the frontend receives as generated copies
 * (VJ, Pulse Live and quiz win badges, plus the staff role catalog), read by
 * `emit-contracts-cli.ts` (`pnpm run contracts:emit`). Data only: the rules
 * that turn these rows into files live in `contract-emit.ts`.
 *
 * Each module row is copied byte for byte (plus a generated header and the
 * frontend's prettier) to the same relative path under the frontend's
 * `src/shared/contracts/generated/`. Imports between emitted files keep their
 * text, since the mirror layout keeps them valid. An import that leaves the
 * emitted set must be named in `shims`, or the emit stops and names the
 * file and line.
 *
 * Adding to it later:
 *
 *  - A whole folder: a row ending in `/`, for example `'vj/stage/'`. It takes
 *    every `.ts` file under that folder, recursively, skipping `*.spec.ts`
 *    and `*.test.ts`.
 *  - A shim: a key naming the import (a bare package name, or a backend path
 *    relative to `src/` without extension) and the frontend module standing
 *    in for it, for example
 *    `'class-validator': 'shared/contracts/shims/classValidator'`. Each shim
 *    is a hand-written frontend file that exports the names the emitted
 *    files import from it; the emit only rewrites the import path.
 *
 * Rerun `pnpm run contracts:emit` after any change here or in a listed file,
 * and commit the regenerated frontend files.
 */
export interface ContractEmitManifest {
  /** Backend paths relative to `src/`. A row ending in `/` takes every non-spec `.ts` file under that folder, recursively. Each is copied to the same relative path under the frontend's `src/shared/contracts/generated/`. */
  readonly modules: readonly string[];
  /** An import that leaves the emitted set, mapped to the frontend module standing in for it (a path relative to the frontend `src/`, without extension). Key: a bare package name, or a backend path relative to `src/` without extension. */
  readonly shims: Readonly<Record<string, string>>;
}

/** Where the generated files land, relative to the frontend `src/`. */
export const CONTRACT_EMIT_OUTPUT_ROOT = 'shared/contracts/generated';

export const CONTRACT_EMIT: ContractEmitManifest = {
  modules: [
    'vj/vj.contract.ts',
    'vj/vj-refusals.contract.ts',
    'vj/vj-rest.contract.ts',
    'vj/vj-frame-map.contract.ts',
    'quizshow/quizshow.contract.ts',
    'quizshow/quizshow-frame-map.contract.ts',
    'quiz-win-badges/quiz-win-badges.contract.ts',
    // The live-show rulebook (pure rule files the demo runs as they are).
    'vj/vj-field-checks.ts',
    'vj/stage/vj-rule-kit.ts',
    'vj/stage/vj-quantize.ts',
    'vj/stage/vj-landing.ts',
    'vj/stage/vj-restore.ts',
    'vj/stage/vj-effects-rules.ts',
    'vj/stage/vj-look-rules.ts',
    'vj/stage/vj-shuffle-rules.ts',
    'vj/stage/vj-source-rules.ts',
    'vj/stage/vj-tempo-rules.ts',
    'vj/stage/vj-timer-targets.ts',
    'quizshow/quizshow-answer-normaliser.ts',
    'quizshow/quizshow-scoring.ts',
    'quizshow/quizshow-ranks.ts',
    // The staff role catalog: every role id, its public-badge flag and its grants notes (no imports, nothing to shim).
    'users/staff-roles.registry.ts',
  ],
  shims: {
    'class-validator': 'shared/contracts/shims/classValidator',
    // The wire types the quiz badges contract names from backend files outside the emitted set.
    'common/member-ref': 'shared/contracts/shims/memberRef',
    'recognition/recognition.catalog':
      'shared/contracts/shims/recognitionCatalog',
  },
};
