import { PublicCopySurface } from './entities/public-copy.entity';
import type { PublicCopyCandidateSource } from './eligibility/public-copy-candidate-source';
import {
  candidateTarget,
  formatBackfillSummary,
  parseBackfillArguments,
  runPublicCopiesBackfill,
  type PublicCopiesBackfillPorts,
} from './public-copies-backfill';
import { PUBLIC_COPY_CANDIDATE_SOURCES } from './public-copy-eligibility';

const USER_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_USER_ID = '22222222-2222-4333-8444-555555555555';
const AVATAR_KEY =
  'member-avatars/aaaaaaaa-2222-4333-8444-555555555555/bbbbbbbb-7777-4888-9999-000000000000.jpg';
const OTHER_AVATAR_KEY =
  'member-avatars/aaaaaaaa-2222-4333-8444-555555555555/cccccccc-7777-4888-9999-000000000000.jpg';
const COPY_KEY =
  'public-copies/dddddddd-2222-4333-8444-555555555555/eeeeeeee-7777-4888-9999-000000000000.jpg';
const GOOGLE_AVATAR = 'https://lh3.googleusercontent.com/a/photo=s96-c';

const AVATAR_SOURCE: PublicCopyCandidateSource = {
  surface: PublicCopySurface.ProfileAvatar,
  candidatesSql: 'SELECT avatars',
};

function row(userId: string, sourceValue: string) {
  return {
    userId,
    communityId: null,
    subprofileId: null,
    targetRef: null,
    sourceValue,
  };
}

function fakePorts(
  overrides: Partial<PublicCopiesBackfillPorts> = {},
): PublicCopiesBackfillPorts & {
  warn: jest.Mock;
  refresh: jest.Mock;
  deleteIneligible: jest.Mock;
} {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    listCandidates: jest
      .fn()
      .mockResolvedValue([
        row(USER_ID, AVATAR_KEY),
        row(OTHER_USER_ID, OTHER_AVATAR_KEY),
        row(OTHER_USER_ID, GOOGLE_AVATAR),
      ]),
    findCopy: jest.fn((target: { userId?: string }) =>
      Promise.resolve(
        target.userId === USER_ID
          ? { publicKey: COPY_KEY, sourceKey: AVATAR_KEY }
          : null,
      ),
    ),
    refresh: jest.fn().mockResolvedValue(COPY_KEY),
    countIneligible: jest.fn().mockResolvedValue(3),
    deleteIneligible: jest.fn().mockResolvedValue(3),
    ...overrides,
  } as PublicCopiesBackfillPorts & {
    warn: jest.Mock;
    refresh: jest.Mock;
    deleteIneligible: jest.Mock;
  };
}

describe('parseBackfillArguments', () => {
  it('reads no flag as the dry run and accepts the npm separator', () => {
    expect(parseBackfillArguments([])).toEqual({
      options: { shouldApply: false, shouldPrune: false },
      errorMessage: null,
    });
    expect(parseBackfillArguments(['--', '--apply', '--prune'])).toEqual({
      options: { shouldApply: true, shouldPrune: true },
      errorMessage: null,
    });
  });

  it('refuses an unknown flag with the usage line', () => {
    const parsed = parseBackfillArguments(['--delete']);
    expect(parsed.options).toBeNull();
    expect(parsed.errorMessage).toContain('Unknown argument "--delete"');
  });
});

describe('candidateTarget', () => {
  it('leaves out the null target columns', () => {
    expect(
      candidateTarget(PublicCopySurface.ProfileWork, {
        userId: USER_ID,
        communityId: null,
        subprofileId: null,
        targetRef: 'work-item-id',
        sourceValue: AVATAR_KEY,
      }),
    ).toEqual({
      surface: PublicCopySurface.ProfileWork,
      userId: USER_ID,
      targetRef: 'work-item-id',
    });
  });
});

describe('runPublicCopiesBackfill', () => {
  it('counts without writing on a dry run', async () => {
    const ports = fakePorts();
    const summary = await runPublicCopiesBackfill(ports, [AVATAR_SOURCE], {
      shouldApply: false,
      shouldPrune: false,
    });

    expect(ports.refresh).not.toHaveBeenCalled();
    expect(ports.deleteIneligible).not.toHaveBeenCalled();
    expect(summary.ineligibleCount).toBe(3);
    expect(summary.surfaces).toEqual([
      {
        surface: PublicCopySurface.ProfileAvatar,
        candidateCount: 3,
        currentCount: 1,
        externalCount: 1,
        unusableCount: 0,
        toCopyCount: 1,
        copiedCount: 0,
        failedCount: 0,
      },
    ]);
  });

  it('copies only the targets that hold no current copy, and prunes first', async () => {
    const ports = fakePorts();
    const summary = await runPublicCopiesBackfill(ports, [AVATAR_SOURCE], {
      shouldApply: true,
      shouldPrune: true,
    });

    expect(ports.deleteIneligible).toHaveBeenCalledTimes(1);
    expect(ports.refresh.mock.calls).toEqual([
      [
        { surface: PublicCopySurface.ProfileAvatar, userId: OTHER_USER_ID },
        OTHER_AVATAR_KEY,
      ],
    ]);
    expect(summary.prunedCount).toBe(3);
    expect(summary.surfaces[0]?.copiedCount).toBe(1);
  });

  it('counts a failed copy and goes on', async () => {
    const ports = fakePorts({
      refresh: jest.fn().mockRejectedValue(new Error('NoSuchKey')),
    });
    const summary = await runPublicCopiesBackfill(ports, [AVATAR_SOURCE], {
      shouldApply: true,
      shouldPrune: false,
    });

    expect(summary.failureCount).toBe(1);
    expect(summary.surfaces[0]?.failedCount).toBe(1);
    expect(ports.warn).toHaveBeenCalledWith(
      `${PublicCopySurface.ProfileAvatar}: one copy failed: Error`,
    );
  });
});

describe('formatBackfillSummary', () => {
  it('prints counts only, with no key and no id', async () => {
    const options = { shouldApply: false, shouldPrune: false };
    const summary = await runPublicCopiesBackfill(
      fakePorts(),
      [AVATAR_SOURCE],
      options,
    );
    const output = formatBackfillSummary(options, summary).join('\n');

    expect(output).toContain('dry run');
    expect(output).not.toContain(USER_ID);
    expect(output).not.toContain(AVATAR_KEY);
  });
});

describe('PUBLIC_COPY_CANDIDATE_SOURCES', () => {
  it('lists the profile and community surfaces, each selecting the candidate columns', () => {
    expect(
      PUBLIC_COPY_CANDIDATE_SOURCES.map((source) => source.surface),
    ).toEqual(
      expect.arrayContaining([
        PublicCopySurface.ProfileAvatar,
        PublicCopySurface.ProfileWork,
        PublicCopySurface.CommunityCover,
        PublicCopySurface.CommunityAvatar,
      ]),
    );
    for (const source of PUBLIC_COPY_CANDIDATE_SOURCES) {
      for (const column of [
        '"userId"',
        '"communityId"',
        '"subprofileId"',
        '"targetRef"',
        '"sourceValue"',
      ]) {
        expect(source.candidatesSql).toContain(column);
      }
    }
  });
});
