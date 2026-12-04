/**
 * Turns a `ContractEmitManifest` into the frontend's generated contract
 * files. Each listed backend file is copied byte for byte under the output
 * root, with three changes: a generated header on top, every import that
 * leaves the emitted set rewritten to its frontend shim, and the frontend's
 * prettier run over the result (through `formatSource`).
 *
 * Reads the backend source tree only. Writing, staleness checks and orphan
 * cleanup belong to `emit-contracts-cli.ts`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import * as ts from 'typescript';
import {
  CONTRACT_EMIT_OUTPUT_ROOT,
  type ContractEmitManifest,
} from './contract-emit.manifest';

/** Formats one generated file the way the frontend lint expects it. */
export type ContractSourceFormatter = (
  sourceText: string,
  frontendFilePath: string,
) => Promise<string>;

export interface ContractEmitOutput {
  /** Path relative to the frontend `src/`, for example `shared/contracts/generated/vj/vj.contract.ts`. */
  readonly frontendPath: string;
  readonly text: string;
}

/** A manifest row or an emitted file the emit cannot turn into a frontend file. The message names the cause and the fix. */
export class ContractEmitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractEmitError';
  }
}

export interface RenderContractFilesOptions {
  /** Absolute path of the backend `src/` folder. */
  readonly backendSourceRoot: string;
  readonly formatSource: ContractSourceFormatter;
}

/** One module specifier string in a source file, by the span of its text between the quotes. */
interface ModuleSpecifierReference {
  readonly specifier: string;
  readonly textStart: number;
  readonly textEnd: number;
  readonly line: number;
}

const UNMAPPED_IMPORT_FIXES =
  'Add the module to CONTRACT_EMIT.modules if it is pure, or map it in CONTRACT_EMIT.shims to a frontend module.';

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isTestFileName(fileName: string): boolean {
  return fileName.endsWith('.spec.ts') || fileName.endsWith('.test.ts');
}

/** Every non-test `.ts` file under a backend folder, as `src/`-relative posix paths. */
function typescriptFilesUnder(
  backendSourceRoot: string,
  folderPath: string,
): string[] {
  const filePaths: string[] = [];
  const entries = readdirSync(join(backendSourceRoot, folderPath), {
    withFileTypes: true,
  });
  for (const entry of entries) {
    const entryPath = posix.join(folderPath, entry.name);
    if (entry.isDirectory()) {
      filePaths.push(...typescriptFilesUnder(backendSourceRoot, entryPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !isTestFileName(entry.name)
    ) {
      filePaths.push(entryPath);
    }
  }
  return filePaths;
}

/** The manifest rows as one sorted list of backend file paths, each listed once. */
function expandModuleRows(
  manifest: ContractEmitManifest,
  backendSourceRoot: string,
): string[] {
  const rowByFilePath = new Map<string, string>();
  for (const row of manifest.modules) {
    const isFolderRow = row.endsWith('/');
    const normalisedRow = posix.normalize(row);
    if (
      posix.isAbsolute(row) ||
      normalisedRow.startsWith('../') ||
      normalisedRow !== row
    ) {
      throw new ContractEmitError(
        `CONTRACT_EMIT.modules row '${row}' is not a plain path inside src/. Write it relative to src/ with no '.', '..' or doubled slashes.`,
      );
    }
    const absoluteRowPath = join(backendSourceRoot, row);
    let filePaths: string[];
    if (isFolderRow) {
      if (
        !existsSync(absoluteRowPath) ||
        !statSync(absoluteRowPath).isDirectory()
      ) {
        throw new ContractEmitError(
          `CONTRACT_EMIT.modules row '${row}' names a folder that does not exist: src/${row}`,
        );
      }
      filePaths = typescriptFilesUnder(backendSourceRoot, row.slice(0, -1));
    } else {
      if (!row.endsWith('.ts')) {
        throw new ContractEmitError(
          `CONTRACT_EMIT.modules row '${row}' must end in '.ts' for a file or '/' for a folder.`,
        );
      }
      if (!existsSync(absoluteRowPath) || !statSync(absoluteRowPath).isFile()) {
        throw new ContractEmitError(
          `CONTRACT_EMIT.modules row '${row}' names a file that does not exist: src/${row}`,
        );
      }
      filePaths = [row];
    }
    for (const filePath of filePaths) {
      const earlierRow = rowByFilePath.get(filePath);
      if (earlierRow !== undefined) {
        throw new ContractEmitError(
          `src/${filePath} is listed twice in CONTRACT_EMIT.modules (rows '${earlierRow}' and '${row}'). Keep one of them.`,
        );
      }
      rowByFilePath.set(filePath, row);
    }
  }
  return [...rowByFilePath.keys()].sort(compareText);
}

function stringLiteralReference(
  sourceFile: ts.SourceFile,
  literal: ts.StringLiteral,
): ModuleSpecifierReference {
  const literalStart = literal.getStart(sourceFile);
  return {
    specifier: literal.text,
    textStart: literalStart + 1,
    textEnd: literal.getEnd() - 1,
    line: sourceFile.getLineAndCharacterOfPosition(literalStart).line + 1,
  };
}

/**
 * Every module specifier in a file: import and `import type` declarations,
 * `export ... from`, `import x = require('y')`, `import("x")` type nodes and
 * dynamic `import("x")` calls. A side-effect import is refused, since the
 * frontend copy cannot tell what it relies on.
 */
function moduleSpecifierReferences(
  sourceFile: ts.SourceFile,
  fileLabel: string,
): ModuleSpecifierReference[] {
  const references: ModuleSpecifierReference[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const reference = stringLiteralReference(
        sourceFile,
        node.moduleSpecifier,
      );
      if (node.importClause === undefined) {
        throw new ContractEmitError(
          `${fileLabel}:${reference.line}: the side-effect import '${reference.specifier}' cannot be emitted. A contract file imports only the names it uses; import them by name or move the side effect out of the contract.`,
        );
      }
      references.push(reference);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      references.push(stringLiteralReference(sourceFile, node.moduleSpecifier));
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      references.push(
        stringLiteralReference(sourceFile, node.moduleReference.expression),
      );
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      references.push(
        stringLiteralReference(sourceFile, node.argument.literal),
      );
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const firstArgument = node.arguments[0];
      if (firstArgument !== undefined && ts.isStringLiteral(firstArgument)) {
        references.push(stringLiteralReference(sourceFile, firstArgument));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return references;
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  );
}

/** A frontend path relative to the folder of the file importing it, posix, with a leading `./` or `../`. */
function frontendImportPath(
  importingFrontendPath: string,
  targetFrontendPath: string,
): string {
  const relativePath = posix.relative(
    posix.dirname(importingFrontendPath),
    targetFrontendPath,
  );
  return relativePath.startsWith('.') ? relativePath : `./${relativePath}`;
}

/**
 * The text a specifier becomes in the frontend copy: unchanged for an
 * emitted file, the shim's relative path for a shimmed module. Throws for
 * anything else.
 */
function rewrittenSpecifier(
  reference: ModuleSpecifierReference,
  context: {
    readonly backendPath: string;
    readonly frontendPath: string;
    readonly emittedPaths: ReadonlySet<string>;
    readonly shims: Readonly<Record<string, string>>;
  },
): string {
  const fileLabel = `src/${context.backendPath}`;
  let shimKey = reference.specifier;
  let leavesAs = `'${reference.specifier}'`;
  if (isRelativeSpecifier(reference.specifier)) {
    const targetPath = posix
      .normalize(
        posix.join(posix.dirname(context.backendPath), reference.specifier),
      )
      .replace(/\.(ts|js)$/, '');
    const isEmitted =
      context.emittedPaths.has(`${targetPath}.ts`) ||
      context.emittedPaths.has(`${targetPath}/index.ts`);
    if (isEmitted) return reference.specifier;
    shimKey = targetPath;
    leavesAs = `'${reference.specifier}' (src/${targetPath})`;
  }
  if (Object.hasOwn(context.shims, shimKey)) {
    const shimFrontendPath = context.shims[shimKey];
    if (shimFrontendPath !== undefined) {
      return frontendImportPath(context.frontendPath, shimFrontendPath);
    }
  }
  throw new ContractEmitError(
    `${fileLabel}:${reference.line}: the import ${leavesAs} leaves the emitted contract set. ${UNMAPPED_IMPORT_FIXES}`,
  );
}

function generatedHeader(backendPath: string): string {
  return [
    `// Generated by queerpulse-backend \`pnpm run contracts:emit\` from \`src/${backendPath}\`.`,
    '// Edit it there, then rerun. Never edit this file by hand.',
    '',
    '',
  ].join('\n');
}

function renderOneFile(
  backendPath: string,
  backendSourceRoot: string,
  emittedPaths: ReadonlySet<string>,
  shims: Readonly<Record<string, string>>,
): { frontendPath: string; text: string } {
  const frontendPath = `${CONTRACT_EMIT_OUTPUT_ROOT}/${backendPath}`;
  const sourceText = readFileSync(
    join(backendSourceRoot, backendPath),
    'utf8',
  ).replace(/^\uFEFF/, '');
  const sourceFile = ts.createSourceFile(
    backendPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const references = moduleSpecifierReferences(
    sourceFile,
    `src/${backendPath}`,
  ).sort((left, right) => right.textStart - left.textStart);
  let rewrittenText = sourceText;
  for (const reference of references) {
    const replacement = rewrittenSpecifier(reference, {
      backendPath,
      frontendPath,
      emittedPaths,
      shims,
    });
    if (replacement === reference.specifier) continue;
    rewrittenText =
      rewrittenText.slice(0, reference.textStart) +
      replacement +
      rewrittenText.slice(reference.textEnd);
  }
  return { frontendPath, text: generatedHeader(backendPath) + rewrittenText };
}

/**
 * The frontend copy of every file the manifest lists, sorted by
 * `frontendPath`. Throws `ContractEmitError` for a missing or duplicated row,
 * a side-effect import, or an import that leaves the emitted set without a
 * shim.
 */
export async function renderContractFiles(
  manifest: ContractEmitManifest,
  options: RenderContractFilesOptions,
): Promise<readonly ContractEmitOutput[]> {
  const backendPaths = expandModuleRows(manifest, options.backendSourceRoot);
  const emittedPaths = new Set(backendPaths);
  const outputs: ContractEmitOutput[] = [];
  for (const backendPath of backendPaths) {
    const rendered = renderOneFile(
      backendPath,
      options.backendSourceRoot,
      emittedPaths,
      manifest.shims,
    );
    const formattedText = await options.formatSource(
      rendered.text,
      rendered.frontendPath,
    );
    outputs.push({ frontendPath: rendered.frontendPath, text: formattedText });
  }
  return outputs.sort((left, right) =>
    compareText(left.frontendPath, right.frontendPath),
  );
}

/**
 * The files under the output root that no manifest row produces, sorted.
 * Paths on both sides are relative to the frontend `src/`.
 */
export function orphanedGeneratedFiles(
  existingFrontendPaths: readonly string[],
  outputs: readonly ContractEmitOutput[],
): string[] {
  const producedPaths = new Set(outputs.map((output) => output.frontendPath));
  return existingFrontendPaths
    .filter(
      (frontendPath) =>
        frontendPath.startsWith(`${CONTRACT_EMIT_OUTPUT_ROOT}/`) &&
        !producedPaths.has(frontendPath),
    )
    .sort(compareText);
}
