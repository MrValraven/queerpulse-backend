/**
 * Writes the frontend's generated copies of the backend wire contracts (VJ
 * and Pulse Live), listed in `contract-emit.manifest.ts`:
 *
 *  - `queerpulse/src/shared/contracts/generated/<backend path>`: each listed
 *    backend file under the same relative path, with a generated header,
 *    imports that leave the emitted set pointed at their frontend shims, and
 *    the frontend's own prettier version and config applied.
 *
 * The frontend is deployed on its own and its hosted build has no backend
 * checkout, so the generated files are committed there (see
 * `docs/adr/0001-frontend-reads-notification-kinds-from-generated-files.md`
 * for the same pattern). Run after any change to a listed contract or to the
 * manifest:
 *
 *   pnpm run contracts:emit           write stale or missing files, delete orphans
 *   pnpm run contracts:emit --check   write nothing, exit 1 when any file differs
 *
 * or directly:
 *
 *   npx ts-node -r tsconfig-paths/register src/contract-emit/emit-contracts-cli.ts [--check]
 *
 * It only ever writes or deletes files under the generated folder.
 *
 * Exit codes: 0 when every file is current (or was written), 1 when
 * `--check` finds a stale, missing or orphaned file or an unexpected error
 * stops the run, 2 when the frontend repo is not checked out beside this one
 * or has no prettier installed, 3 when a contract cannot be emitted (the
 * message names the file, the line and the fix).
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  ContractEmitError,
  orphanedGeneratedFiles,
  renderContractFiles,
  type ContractEmitOutput,
  type ContractSourceFormatter,
} from './contract-emit';
import {
  CONTRACT_EMIT,
  CONTRACT_EMIT_OUTPUT_ROOT,
} from './contract-emit.manifest';

const LOG_PREFIX = 'contracts:emit:';

/** The part of the prettier API the emit uses, as the frontend's copy exposes it. */
interface FrontendPrettier {
  resolveConfig(
    filePath: string,
    options: { editorconfig: boolean },
  ): Promise<Record<string, unknown> | null>;
  format(source: string, options: Record<string, unknown>): Promise<string>;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/**
 * The frontend's own prettier, so the output matches the version and config
 * its lint enforces. Exits 2 when the frontend has no prettier installed.
 */
function loadFrontendPrettier(frontendRoot: string): FrontendPrettier {
  const frontendRequire = createRequire(join(frontendRoot, 'package.json'));
  try {
    return frontendRequire('prettier') as FrontendPrettier;
  } catch (error) {
    if (!hasErrorCode(error, 'MODULE_NOT_FOUND')) throw error;
    console.error(
      `${LOG_PREFIX} prettier is not installed in the frontend repo at ${frontendRoot}. Run \`pnpm install\` there, then rerun.`,
    );
    process.exit(2);
  }
}

/** Every file under a folder, as absolute paths; none when the folder is missing. */
function filesUnder(folderPath: string): string[] {
  if (!existsSync(folderPath)) return [];
  const filePaths: string[] = [];
  for (const entry of readdirSync(folderPath, { withFileTypes: true })) {
    const entryPath = join(folderPath, entry.name);
    if (entry.isDirectory()) {
      filePaths.push(...filesUnder(entryPath));
    } else {
      filePaths.push(entryPath);
    }
  }
  return filePaths;
}

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join('/');
}

function isInsideOutputRoot(frontendPath: string): boolean {
  const segments = frontendPath.split('/');
  return (
    frontendPath.startsWith(`${CONTRACT_EMIT_OUTPUT_ROOT}/`) &&
    !segments.includes('..') &&
    !segments.includes('.')
  );
}

function assertInsideOutputRoot(frontendPath: string): void {
  if (!isInsideOutputRoot(frontendPath)) {
    throw new Error(
      `${LOG_PREFIX} refusing to touch src/${frontendPath}: it is outside src/${CONTRACT_EMIT_OUTPUT_ROOT}/`,
    );
  }
}

async function renderOrExit(
  formatSource: ContractSourceFormatter,
): Promise<readonly ContractEmitOutput[]> {
  try {
    return await renderContractFiles(CONTRACT_EMIT, {
      backendSourceRoot: resolve(__dirname, '..'),
      formatSource,
    });
  } catch (error) {
    if (!(error instanceof ContractEmitError)) throw error;
    console.error(`${LOG_PREFIX} ${error.message}`);
    process.exit(3);
  }
}

async function main(): Promise<void> {
  const frontendRoot = resolve(__dirname, '../../../queerpulse');
  if (!existsSync(frontendRoot)) {
    console.error(
      `${LOG_PREFIX} frontend repo not found at ${frontendRoot}. Check it out beside queerpulse-backend, then rerun.`,
    );
    process.exit(2);
  }
  const prettier = loadFrontendPrettier(frontendRoot);
  const frontendSourceRoot = join(frontendRoot, 'src');
  const formatSource: ContractSourceFormatter = async (
    sourceText,
    frontendFilePath,
  ) => {
    const absoluteFrontendFile = join(frontendSourceRoot, frontendFilePath);
    const config = await prettier.resolveConfig(absoluteFrontendFile, {
      editorconfig: true,
    });
    return prettier.format(sourceText, {
      ...config,
      filepath: absoluteFrontendFile,
    });
  };

  const outputs = await renderOrExit(formatSource);
  const existingFrontendPaths = filesUnder(
    join(frontendSourceRoot, CONTRACT_EMIT_OUTPUT_ROOT),
  ).map((absolutePath) =>
    toPosixPath(relative(frontendSourceRoot, absolutePath)),
  );
  const orphanedPaths = orphanedGeneratedFiles(existingFrontendPaths, outputs);

  const isCheckOnly = process.argv.includes('--check');
  let hasDrift = false;
  for (const output of outputs) {
    assertInsideOutputRoot(output.frontendPath);
    const absolutePath = join(frontendSourceRoot, output.frontendPath);
    const currentText = existsSync(absolutePath)
      ? readFileSync(absolutePath, 'utf8')
      : null;
    if (currentText === output.text) continue;
    if (isCheckOnly) {
      const state = currentText === null ? 'missing' : 'stale';
      console.error(`${LOG_PREFIX} src/${output.frontendPath} is ${state}`);
      hasDrift = true;
    } else {
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, output.text);
      console.log(`${LOG_PREFIX} wrote src/${output.frontendPath}`);
    }
  }
  for (const orphanedPath of orphanedPaths) {
    assertInsideOutputRoot(orphanedPath);
    if (isCheckOnly) {
      console.error(
        `${LOG_PREFIX} src/${orphanedPath} is orphaned: no CONTRACT_EMIT row produces it`,
      );
      hasDrift = true;
    } else {
      unlinkSync(join(frontendSourceRoot, orphanedPath));
      console.log(
        `${LOG_PREFIX} deleted src/${orphanedPath}: no CONTRACT_EMIT row produces it`,
      );
    }
  }
  if (hasDrift) process.exit(1);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(`${LOG_PREFIX} unexpected failure:`, error);
    process.exit(1);
  });
}
