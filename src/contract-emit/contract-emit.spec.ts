import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  type ContractEmitManifest,
} from './contract-emit.manifest';

const identityFormatter: ContractSourceFormatter = async (sourceText) =>
  sourceText;

const GENERATED_HEADER_LINES = 2;

describe('renderContractFiles', () => {
  let backendSourceRoot: string;

  beforeEach(() => {
    backendSourceRoot = mkdtempSync(join(tmpdir(), 'contract-emit-'));
  });

  afterEach(() => {
    rmSync(backendSourceRoot, { recursive: true, force: true });
  });

  function writeBackendFile(backendPath: string, text: string): void {
    const absolutePath = join(backendSourceRoot, backendPath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, text);
  }

  function manifestOf(
    modules: readonly string[],
    shims: Readonly<Record<string, string>> = {},
  ): ContractEmitManifest {
    return { modules, shims };
  }

  async function render(
    manifest: ContractEmitManifest,
  ): Promise<readonly ContractEmitOutput[]> {
    return renderContractFiles(manifest, {
      backendSourceRoot,
      formatSource: identityFormatter,
    });
  }

  function outputAt(
    outputs: readonly ContractEmitOutput[],
    frontendPath: string,
  ): ContractEmitOutput {
    const output = outputs.find(
      (candidate) => candidate.frontendPath === frontendPath,
    );
    if (output === undefined) {
      throw new Error(`no output was rendered at ${frontendPath}`);
    }
    return output;
  }

  function bodyOf(output: ContractEmitOutput): string {
    return output.text
      .split('\n')
      .slice(GENERATED_HEADER_LINES + 1)
      .join('\n');
  }

  async function emitErrorOf(manifest: ContractEmitManifest): Promise<Error> {
    try {
      await render(manifest);
    } catch (error) {
      if (error instanceof ContractEmitError) return error;
      throw error;
    }
    throw new Error(
      'renderContractFiles resolved, a ContractEmitError was expected',
    );
  }

  it('leaves a relative import of an emitted file as written', async () => {
    const source = [
      "import type { VjCue } from './vj-cues.contract';",
      "export { VJ_LIMIT } from './vj-cues.contract';",
      'export type Cue = VjCue;',
      '',
    ].join('\n');
    writeBackendFile('vj/vj.contract.ts', source);
    writeBackendFile(
      'vj/vj-cues.contract.ts',
      'export interface VjCue { id: string }\nexport const VJ_LIMIT = 3;\n',
    );

    const outputs = await render(
      manifestOf(['vj/vj.contract.ts', 'vj/vj-cues.contract.ts']),
    );

    expect(
      bodyOf(
        outputAt(outputs, `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj.contract.ts`),
      ),
    ).toBe(source);
  });

  it('rewrites a shimmed relative import to the frontend shim path', async () => {
    writeBackendFile(
      'quizshow/quizshow.contract.ts',
      [
        'import type {',
        '  QuizshowResultsWinBadges,',
        "} from '../quiz-win-badges/quiz-win-badges.contract';",
        'export type Results = QuizshowResultsWinBadges;',
        '',
      ].join('\n'),
    );

    const outputs = await render(
      manifestOf(['quizshow/quizshow.contract.ts'], {
        'quiz-win-badges/quiz-win-badges.contract':
          'shared/contracts/quizWinBadges',
      }),
    );

    expect(
      bodyOf(
        outputAt(
          outputs,
          `${CONTRACT_EMIT_OUTPUT_ROOT}/quizshow/quizshow.contract.ts`,
        ),
      ),
    ).toBe(
      [
        'import type {',
        '  QuizshowResultsWinBadges,',
        "} from '../../quizWinBadges';",
        'export type Results = QuizshowResultsWinBadges;',
        '',
      ].join('\n'),
    );
  });

  it('rewrites a shimmed bare import and an import type node', async () => {
    writeBackendFile(
      'vj/vj-rest.contract.ts',
      [
        "import { IsString } from 'class-validator';",
        "export type Decorator = typeof import('class-validator').IsString;",
        'export const isString = IsString;',
        '',
      ].join('\n'),
    );

    const outputs = await render(
      manifestOf(['vj/vj-rest.contract.ts'], {
        'class-validator': 'shared/contracts/shims/classValidator',
      }),
    );

    expect(
      bodyOf(
        outputAt(
          outputs,
          `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj-rest.contract.ts`,
        ),
      ),
    ).toBe(
      [
        "import { IsString } from '../../shims/classValidator';",
        "export type Decorator = typeof import('../../shims/classValidator').IsString;",
        'export const isString = IsString;',
        '',
      ].join('\n'),
    );
  });

  it('refuses an unmapped bare import and names the file and line', async () => {
    writeBackendFile(
      'vj/vj.contract.ts',
      "export const VJ_LIMIT = 3;\nimport { Injectable } from '@nestjs/common';\n",
    );

    const error = await emitErrorOf(manifestOf(['vj/vj.contract.ts']));

    expect(error.message).toContain('src/vj/vj.contract.ts:2');
    expect(error.message).toContain("'@nestjs/common'");
    expect(error.message).toContain('CONTRACT_EMIT.modules');
    expect(error.message).toContain('CONTRACT_EMIT.shims');
  });

  it('refuses an unmapped relative import type and names the file and line', async () => {
    writeBackendFile(
      'vj/vj.contract.ts',
      "import type { VjScene } from './entities/vj-scene.entity';\nexport type Scene = VjScene;\n",
    );

    const error = await emitErrorOf(manifestOf(['vj/vj.contract.ts']));

    expect(error.message).toContain('src/vj/vj.contract.ts:1');
    expect(error.message).toContain('src/vj/entities/vj-scene.entity');
  });

  it('refuses a side-effect import', async () => {
    writeBackendFile(
      'vj/vj.contract.ts',
      "import 'reflect-metadata';\nexport const VJ_LIMIT = 3;\n",
    );

    const error = await emitErrorOf(
      manifestOf(['vj/vj.contract.ts'], {
        'reflect-metadata': 'shared/contracts/shims/reflectMetadata',
      }),
    );

    expect(error.message).toContain('src/vj/vj.contract.ts:1');
    expect(error.message).toContain('side-effect');
  });

  it('expands a folder row recursively and skips spec and test files', async () => {
    writeBackendFile('vj/stage/stage.contract.ts', 'export const A = 1;\n');
    writeBackendFile('vj/stage/deep/deep.contract.ts', 'export const B = 2;\n');
    writeBackendFile(
      'vj/stage/stage.contract.spec.ts',
      'export const C = 3;\n',
    );
    writeBackendFile(
      'vj/stage/stage.contract.test.ts',
      'export const D = 4;\n',
    );
    writeBackendFile('vj/stage/notes.md', 'not a module\n');

    const outputs = await render(manifestOf(['vj/stage/']));

    expect(outputs.map((output) => output.frontendPath)).toEqual([
      `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/stage/deep/deep.contract.ts`,
      `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/stage/stage.contract.ts`,
    ]);
  });

  it('opens every file with a header naming its backend path', async () => {
    writeBackendFile('vj/vj.contract.ts', 'export const VJ_LIMIT = 3;\n');

    const [output] = await render(manifestOf(['vj/vj.contract.ts']));

    expect(output?.text.split('\n').slice(0, 3)).toEqual([
      '// Generated by queerpulse-backend `pnpm run contracts:emit` from `src/vj/vj.contract.ts`.',
      '// Edit it there, then rerun. Never edit this file by hand.',
      '',
    ]);
  });

  it('passes each file to the formatter with its frontend path', async () => {
    writeBackendFile('vj/vj.contract.ts', 'export const VJ_LIMIT = 3;\n');
    const formatterCalls: string[] = [];
    const recordingFormatter: ContractSourceFormatter = async (
      sourceText,
      frontendFilePath,
    ) => {
      formatterCalls.push(frontendFilePath);
      return `${sourceText}// formatted\n`;
    };

    const outputs = await renderContractFiles(
      manifestOf(['vj/vj.contract.ts']),
      {
        backendSourceRoot,
        formatSource: recordingFormatter,
      },
    );

    expect(formatterCalls).toEqual([
      `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj.contract.ts`,
    ]);
    expect(outputs[0]?.text.endsWith('// formatted\n')).toBe(true);
  });

  it('returns outputs sorted by frontend path whatever the row order', async () => {
    writeBackendFile('vj/vj.contract.ts', 'export const A = 1;\n');
    writeBackendFile('quizshow/quizshow.contract.ts', 'export const B = 2;\n');
    writeBackendFile('vj/vj-a.contract.ts', 'export const C = 3;\n');

    const outputs = await render(
      manifestOf([
        'vj/vj.contract.ts',
        'vj/vj-a.contract.ts',
        'quizshow/quizshow.contract.ts',
      ]),
    );

    expect(outputs.map((output) => output.frontendPath)).toEqual([
      `${CONTRACT_EMIT_OUTPUT_ROOT}/quizshow/quizshow.contract.ts`,
      `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj-a.contract.ts`,
      `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj.contract.ts`,
    ]);
  });

  it('refuses a file listed twice, also through a folder row', async () => {
    writeBackendFile('vj/stage/stage.contract.ts', 'export const A = 1;\n');

    const error = await emitErrorOf(
      manifestOf(['vj/stage/stage.contract.ts', 'vj/stage/']),
    );

    expect(error.message).toContain('src/vj/stage/stage.contract.ts');
    expect(error.message).toContain('listed twice');
  });

  it('refuses a row whose file does not exist', async () => {
    const error = await emitErrorOf(manifestOf(['vj/vj-missing.contract.ts']));

    expect(error.message).toContain('src/vj/vj-missing.contract.ts');
  });
});

describe('CONTRACT_EMIT (the real manifest)', () => {
  const realBackendSourceRoot = join(__dirname, '..');

  async function renderRealManifest(): Promise<readonly ContractEmitOutput[]> {
    return renderContractFiles(CONTRACT_EMIT, {
      backendSourceRoot: realBackendSourceRoot,
      formatSource: identityFormatter,
    });
  }

  function outputAt(
    outputs: readonly ContractEmitOutput[],
    frontendPath: string,
  ): ContractEmitOutput {
    const output = outputs.find(
      (candidate) => candidate.frontendPath === frontendPath,
    );
    if (output === undefined) {
      throw new Error(`no output was rendered at ${frontendPath}`);
    }
    return output;
  }

  function importPathsOf(output: ContractEmitOutput): string[] {
    return [...output.text.matchAll(/from '([^']+)'/g)].map(
      (match) => match[1] ?? '',
    );
  }

  it('renders every row without an import that leaves the emitted set', async () => {
    await expect(renderRealManifest()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          frontendPath: `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj.contract.ts`,
        }),
      ]),
    );
  });

  it('emits the quiz win badges contract and no longer shims it to the hand copy', async () => {
    const outputs = await renderRealManifest();

    expect(CONTRACT_EMIT.modules).toContain(
      'quiz-win-badges/quiz-win-badges.contract.ts',
    );
    expect(CONTRACT_EMIT.shims).not.toHaveProperty(
      'quiz-win-badges/quiz-win-badges.contract',
    );
    expect(Object.values(CONTRACT_EMIT.shims)).not.toContain(
      'shared/contracts/quizWinBadges',
    );
    const badgesOutput = outputAt(
      outputs,
      `${CONTRACT_EMIT_OUTPUT_ROOT}/quiz-win-badges/quiz-win-badges.contract.ts`,
    );
    expect(importPathsOf(badgesOutput)).toEqual([
      '../../shims/memberRef',
      '../../shims/recognitionCatalog',
    ]);
    const quizshowOutput = outputAt(
      outputs,
      `${CONTRACT_EMIT_OUTPUT_ROOT}/quizshow/quizshow.contract.ts`,
    );
    expect(importPathsOf(quizshowOutput)).toContain(
      '../quiz-win-badges/quiz-win-badges.contract',
    );
  });

  it('emits the timer fire targets and the staff role catalog', async () => {
    const outputs = await renderRealManifest();
    const emittedPaths = outputs.map((output) => output.frontendPath);

    expect(emittedPaths).toContain(
      `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/stage/vj-timer-targets.ts`,
    );
    expect(emittedPaths).toContain(
      `${CONTRACT_EMIT_OUTPUT_ROOT}/users/staff-roles.registry.ts`,
    );
    const staffRolesOutput = outputAt(
      outputs,
      `${CONTRACT_EMIT_OUTPUT_ROOT}/users/staff-roles.registry.ts`,
    );
    expect(importPathsOf(staffRolesOutput)).toEqual([]);
    expect(staffRolesOutput.text).toContain('export const STAFF_ROLE_IDS');
    expect(staffRolesOutput.text).toContain('export function isStaffRoleId');
  });
});

describe('orphanedGeneratedFiles', () => {
  const outputs: readonly ContractEmitOutput[] = [
    {
      frontendPath: `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj.contract.ts`,
      text: '',
    },
    {
      frontendPath: `${CONTRACT_EMIT_OUTPUT_ROOT}/quizshow/quizshow.contract.ts`,
      text: '',
    },
  ];

  it('returns only the files under the output root that no row produces', () => {
    const orphanedPaths = orphanedGeneratedFiles(
      [
        `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj.contract.ts`,
        `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj-old.contract.ts`,
        `${CONTRACT_EMIT_OUTPUT_ROOT}/quizshow/quizshow.contract.ts`,
        `${CONTRACT_EMIT_OUTPUT_ROOT}/legacy/removed.contract.ts`,
        'shared/contracts/quizWinBadges.ts',
      ],
      outputs,
    );

    expect(orphanedPaths).toEqual([
      `${CONTRACT_EMIT_OUTPUT_ROOT}/legacy/removed.contract.ts`,
      `${CONTRACT_EMIT_OUTPUT_ROOT}/vj/vj-old.contract.ts`,
    ]);
  });

  it('returns nothing when every file is produced', () => {
    expect(
      orphanedGeneratedFiles(
        outputs.map((output) => output.frontendPath),
        outputs,
      ),
    ).toEqual([]);
  });
});
