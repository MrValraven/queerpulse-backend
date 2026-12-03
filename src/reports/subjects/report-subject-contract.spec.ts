import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ReportSubjectType } from '../entities/report.entity';
import { REASON_CODES, SYSTEM_REASON_CODES } from '../reason-catalogue';
import { REPORT_SUBJECTS } from './report-subjects';

/**
 * The frontend hand-copies the report reason taxonomy, and its
 * `src/features/safety/reportSubjectContract.json` records what it expects
 * this backend to own: subject types in enum order, the reason codes, and
 * each subject's reasons in offered order. The frontend's
 * `reportReasons.contract.test.ts` checks its own lists against that JSON;
 * this spec checks the JSON against `REPORT_SUBJECTS`. The frontend sits
 * beside this repo by default; set `QUEERPULSE_FRONTEND_DIR` to point
 * elsewhere. Without a frontend checkout the spec is skipped.
 */
const frontendDirectory =
  process.env.QUEERPULSE_FRONTEND_DIR ??
  resolve(__dirname, '../../../../queerpulse');
const contractPath = join(
  frontendDirectory,
  'src/features/safety/reportSubjectContract.json',
);
const describeWithFrontend = existsSync(contractPath)
  ? describe
  : describe.skip;

describeWithFrontend('report subject contract shared with the frontend', () => {
  it('matches the frontend reportSubjectContract.json', () => {
    const subjectTypes = Object.values(ReportSubjectType);
    const built = {
      subjectTypes,
      reasonCodes: [...REASON_CODES],
      systemReasonCodes: [...SYSTEM_REASON_CODES],
      subjectReasons: Object.fromEntries(
        subjectTypes.map((subjectType) => [
          subjectType,
          [...REPORT_SUBJECTS[subjectType].reasons],
        ]),
      ),
    };
    const contract: unknown = JSON.parse(readFileSync(contractPath, 'utf8'));

    // On a failure after an intended backend change, rewrite the frontend
    // JSON from `built`: print it with JSON.stringify(built, null, 2), save
    // it with a trailing newline, then update the frontend's reportReasons.ts
    // until its contract test passes.
    expect(contract).toEqual(built);
  });
});
