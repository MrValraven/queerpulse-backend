import type { EntityManager } from 'typeorm';
import { stampTitleRemovedWithin } from './cinema-title-removal';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';

const NOW = new Date('2026-11-30T10:00:00.000Z');
const PUBLISHED_AT = new Date('2026-11-01T10:00:00.000Z');
const EARLIER_REMOVED_AT = new Date('2026-11-10T10:00:00.000Z');

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    kind: TitleKind.Film,
    title: 'Night Swim',
    status: TitleStatus.Ready,
    publishedAt: null,
    removedAt: null,
    removedReasonCode: null,
    removedNote: null,
    removedById: null,
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

describe('stampTitleRemovedWithin', () => {
  let manager: { save: jest.Mock };

  beforeEach(() => {
    manager = { save: jest.fn().mockResolvedValue(undefined) };
  });

  const run = (
    title: CinemaTitle,
    reasonCode: 'rights_claim' | 'filmmaker_withdrawn',
  ): Promise<string> =>
    stampTitleRemovedWithin(manager as unknown as EntityManager, title, {
      reasonCode,
      note: 'Label email',
      removedById: 'staff-1',
      now: NOW,
    });

  it('stamps a live title and keeps published_at', async () => {
    const title = makeTitle({ publishedAt: PUBLISHED_AT });
    await expect(run(title, 'rights_claim')).resolves.toBe('stamped');
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        removedAt: NOW,
        removedReasonCode: 'rights_claim',
        removedNote: 'Label email',
        removedById: 'staff-1',
        publishedAt: PUBLISHED_AT,
      }),
    );
  });

  it('rewrites the reason when the filmmaker withdraws a title already down', async () => {
    const title = makeTitle({
      publishedAt: PUBLISHED_AT,
      removedAt: EARLIER_REMOVED_AT,
      removedReasonCode: 'rights_claim',
      removedNote: 'Label email',
      removedById: 'staff-2',
    });
    await expect(run(title, 'filmmaker_withdrawn')).resolves.toBe(
      'reason_changed',
    );
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        removedAt: EARLIER_REMOVED_AT,
        removedReasonCode: 'filmmaker_withdrawn',
        removedById: 'staff-2',
      }),
    );
  });

  it('leaves a title already down for another reason unchanged', async () => {
    const title = makeTitle({
      removedAt: EARLIER_REMOVED_AT,
      removedReasonCode: 'report_upheld',
    });
    await expect(run(title, 'rights_claim')).resolves.toBe('unchanged');
    expect(manager.save).not.toHaveBeenCalled();
    expect(title.removedReasonCode).toBe('report_upheld');
  });

  it('leaves a title already withdrawn by the filmmaker unchanged', async () => {
    const title = makeTitle({
      removedAt: EARLIER_REMOVED_AT,
      removedReasonCode: 'filmmaker_withdrawn',
    });
    await expect(run(title, 'filmmaker_withdrawn')).resolves.toBe('unchanged');
    expect(manager.save).not.toHaveBeenCalled();
  });
});
