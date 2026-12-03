import { LandingCopy, LandingSection } from './entities/landing-feature.entity';
import {
  formatLandingBackfillSummary,
  LandingImageBackfillPorts,
  LandingImageSlotRow,
  nextLandingSlotCopy,
  parseLandingBackfillArguments,
  planLandingImageSlot,
  runLandingImageBackfill,
} from './landing-image-backfill';

const AVATAR_KEY =
  'avatars/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/cccccccc-cccc-4ccc-8ccc-cccccccccccc.webp';
const NEW_AVATAR_KEY =
  'avatars/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/dddddddd-dddd-4ddd-8ddd-dddddddddddd.webp';
const EVENT_COVER_KEY =
  'event-covers/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.webp';
const STORED_COPY_KEY =
  'homepage-landing/77777777-7777-4777-8777-777777777777/88888888-8888-4888-8888-888888888888.webp';
const FRESH_COPY_KEY =
  'homepage-landing/99999999-9999-4999-8999-999999999999/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.webp';
const FRAMING = { focusX: 0.2, focusY: 0.3, zoom: 2 };

function memberRow(
  copy: LandingCopy,
  overrides: Partial<LandingImageSlotRow> = {},
): LandingImageSlotRow {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    section: LandingSection.Member,
    active: true,
    copy,
    sourceValue: AVATAR_KEY,
    profileFraming: null,
    ...overrides,
  };
}

function gatheringRow(
  copy: LandingCopy,
  overrides: Partial<LandingImageSlotRow> = {},
): LandingImageSlotRow {
  return {
    id: '00000000-0000-4000-8000-000000000002',
    section: LandingSection.Gathering,
    active: true,
    copy,
    sourceValue: EVENT_COVER_KEY,
    profileFraming: null,
    ...overrides,
  };
}

/** Every port as a jest mock, so a test can re-stub one. */
type MockedPorts = {
  [PortName in keyof LandingImageBackfillPorts]: jest.Mock;
};

function makePorts(rows: LandingImageSlotRow[]): MockedPorts {
  return {
    log: jest.fn(),
    listSlotRows: jest.fn((afterId: string | null) =>
      Promise.resolve(afterId === null ? rows : []),
    ),
    copyImage: jest
      .fn()
      .mockResolvedValue({ kind: 'copied', key: FRESH_COPY_KEY }),
    writeSlotCopy: jest.fn().mockResolvedValue(true),
    discardUnusedCopy: jest.fn().mockResolvedValue(undefined),
    deleteReplacedCopy: jest.fn().mockResolvedValue(undefined),
  };
}

describe('planLandingImageSlot', () => {
  it('keeps a staff photo whatever the avatar does', () => {
    expect(
      planLandingImageSlot(
        memberRow({
          quote: 'Hi',
          photoKey: STORED_COPY_KEY,
          photoSource: 'staff',
        }),
      ),
    ).toBe('keep');
    expect(
      planLandingImageSlot(
        memberRow({ quote: 'Hi', photoKey: STORED_COPY_KEY }),
      ),
    ).toBe('keep');
  });

  it('copies for an active member slot with no photo', () => {
    expect(planLandingImageSlot(memberRow({ quote: 'Hi' }))).toBe('copy');
  });

  it('copies again once the member changed their avatar', () => {
    const copy = {
      quote: 'Hi',
      photoKey: STORED_COPY_KEY,
      photoSource: 'avatar' as const,
      photoSourceKey: AVATAR_KEY,
    };
    expect(planLandingImageSlot(memberRow(copy))).toBe('keep');
    expect(
      planLandingImageSlot(memberRow(copy, { sourceValue: NEW_AVATAR_KEY })),
    ).toBe('copy');
  });

  it('clears an avatar copy once the member removed their avatar', () => {
    expect(
      planLandingImageSlot(
        memberRow(
          {
            quote: 'Hi',
            photoKey: STORED_COPY_KEY,
            photoSource: 'avatar',
            photoSourceKey: AVATAR_KEY,
          },
          { sourceValue: null },
        ),
      ),
    ).toBe('clear');
  });

  it('makes no copy for an inactive slot, and clears a stale one it holds', () => {
    expect(
      planLandingImageSlot(memberRow({ quote: 'Hi' }, { active: false })),
    ).toBe('keep');
    expect(
      planLandingImageSlot(
        memberRow(
          {
            quote: 'Hi',
            photoKey: STORED_COPY_KEY,
            photoSource: 'avatar',
            photoSourceKey: AVATAR_KEY,
          },
          { active: false, sourceValue: NEW_AVATAR_KEY },
        ),
      ),
    ).toBe('clear');
  });

  it('copies a new or changed cover and keeps a recorded one', () => {
    expect(planLandingImageSlot(gatheringRow({}))).toBe('copy');
    expect(
      planLandingImageSlot(
        gatheringRow({
          imageKey: STORED_COPY_KEY,
          imageSourceKey: EVENT_COVER_KEY,
        }),
      ),
    ).toBe('keep');
    expect(
      planLandingImageSlot(
        gatheringRow(
          { imageKey: STORED_COPY_KEY, imageSourceKey: EVENT_COVER_KEY },
          { sourceValue: null },
        ),
      ),
    ).toBe('clear');
  });

  it('leaves changemaker slots alone', () => {
    expect(
      planLandingImageSlot({
        ...gatheringRow({ cause: 'Housing', blurb: 'Words' }),
        section: LandingSection.Changemaker,
      }),
    ).toBe('keep');
  });
});

describe('nextLandingSlotCopy', () => {
  it('stores the avatar copy with its source and the profile framing, with no consent stamp', () => {
    expect(
      nextLandingSlotCopy(
        memberRow(
          { quote: 'Hi', subtitle: 'Poet' },
          { profileFraming: FRAMING },
        ),
        { kind: 'copied', key: FRESH_COPY_KEY },
      ),
    ).toEqual({
      quote: 'Hi',
      subtitle: 'Poet',
      photoKey: FRESH_COPY_KEY,
      photoSource: 'avatar',
      photoSourceKey: AVATAR_KEY,
      photoFraming: FRAMING,
      photoFramedKey: FRESH_COPY_KEY,
    });
  });

  it('clears every avatar field', () => {
    expect(
      nextLandingSlotCopy(
        memberRow({
          quote: 'Hi',
          photoKey: STORED_COPY_KEY,
          photoSource: 'avatar',
          photoSourceKey: AVATAR_KEY,
          photoFraming: FRAMING,
          photoFramedKey: STORED_COPY_KEY,
        }),
        null,
      ),
    ).toEqual({ quote: 'Hi' });
  });

  it('records a cover no copy can be made of, so the sync stops retrying it', () => {
    expect(
      nextLandingSlotCopy(gatheringRow({ blurb: 'Pick' }), { kind: 'no-copy' }),
    ).toEqual({ blurb: 'Pick', imageSourceKey: EVENT_COVER_KEY });
  });
});

describe('runLandingImageBackfill', () => {
  it('counts the plan and writes nothing on a dry run', async () => {
    const ports = makePorts([memberRow({ quote: 'Hi' }), gatheringRow({})]);

    const summary = await runLandingImageBackfill(ports, { apply: false });

    expect(summary).toMatchObject({ examined: 2, toCopy: 2, copied: 0 });
    expect(ports.copyImage).not.toHaveBeenCalled();
    expect(ports.writeSlotCopy).not.toHaveBeenCalled();
  });

  it('writes a fresh copy guarded on the copy it read, then deletes the replaced one', async () => {
    const storedCopy = {
      quote: 'Hi',
      photoKey: STORED_COPY_KEY,
      photoSource: 'avatar' as const,
      photoSourceKey: AVATAR_KEY,
    };
    const ports = makePorts([
      memberRow(storedCopy, { sourceValue: NEW_AVATAR_KEY }),
    ]);

    const summary = await runLandingImageBackfill(ports, { apply: true });

    expect(ports.copyImage).toHaveBeenCalledWith(
      LandingSection.Member,
      NEW_AVATAR_KEY,
    );
    expect(ports.writeSlotCopy).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000001',
      storedCopy,
      {
        quote: 'Hi',
        photoKey: FRESH_COPY_KEY,
        photoSource: 'avatar',
        photoSourceKey: NEW_AVATAR_KEY,
      },
    );
    expect(ports.deleteReplacedCopy).toHaveBeenCalledWith(STORED_COPY_KEY);
    expect(summary.copied).toBe(1);
  });

  it('deletes the fresh copy when a staff save changed the row first', async () => {
    const ports = makePorts([memberRow({ quote: 'Hi' })]);
    ports.writeSlotCopy.mockResolvedValue(false);

    const summary = await runLandingImageBackfill(ports, { apply: true });

    expect(ports.discardUnusedCopy).toHaveBeenCalledWith(FRESH_COPY_KEY);
    expect(ports.deleteReplacedCopy).not.toHaveBeenCalled();
    expect(summary.raced).toBe(1);
  });

  it('writes nothing for a copy that failed for a passing reason', async () => {
    const ports = makePorts([gatheringRow({})]);
    ports.copyImage.mockResolvedValue({ kind: 'failed' });

    const summary = await runLandingImageBackfill(ports, { apply: true });

    expect(ports.writeSlotCopy).not.toHaveBeenCalled();
    expect(summary.failed).toBe(1);
  });

  it('deletes the fresh copy when the write throws, and carries on', async () => {
    const ports = makePorts([gatheringRow({}), memberRow({ quote: 'Hi' })]);
    ports.writeSlotCopy
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce(true);

    const summary = await runLandingImageBackfill(ports, { apply: true });

    expect(ports.discardUnusedCopy).toHaveBeenCalledWith(FRESH_COPY_KEY);
    expect(summary).toMatchObject({ failed: 1, copied: 1 });
    expect(ports.log).toHaveBeenCalledWith(
      'Homepage image sync could not update a gathering slot: Error',
    );
  });
});

describe('parseLandingBackfillArguments', () => {
  it('reads a dry run, --apply and an npm `--`', () => {
    expect(parseLandingBackfillArguments([]).options).toEqual({
      apply: false,
    });
    expect(parseLandingBackfillArguments(['--', '--apply']).options).toEqual({
      apply: true,
    });
  });

  it('refuses an unknown flag, naming it', () => {
    expect(parseLandingBackfillArguments(['--prune']).errorMessage).toContain(
      '--prune',
    );
  });
});

describe('formatLandingBackfillSummary', () => {
  it('prints counts only', () => {
    const lines = formatLandingBackfillSummary(true, {
      examined: 3,
      upToDate: 1,
      toCopy: 1,
      toClear: 1,
      copied: 1,
      recordedWithoutCopy: 0,
      cleared: 1,
      raced: 0,
      failed: 0,
    });
    expect(lines[0]).toBe('Homepage image backfill (applied):');
    expect(lines.join('\n')).not.toMatch(/homepage-landing\//);
  });
});
