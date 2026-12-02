import type { DataSource } from 'typeorm';
import { revokeRemovedTitlePlayback } from './cinema-playback-revocation';
import { CinemaTitle } from './entities/cinema-title.entity';

const REMOVED_AT = new Date('2026-11-30T10:00:00.000Z');

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    muxAssetId: 'asset-1',
    muxPlaybackId: 'playback-1',
    removedAt: REMOVED_AT,
    ...overrides,
  } as CinemaTitle;
}

describe('revokeRemovedTitlePlayback (SEC-127)', () => {
  let manager: { findOne: jest.Mock; update: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let mux: { deletePlaybackId: jest.Mock };

  function revoke() {
    return revokeRemovedTitlePlayback(
      dataSource as unknown as DataSource,
      mux,
      'title-1',
    );
  }

  beforeEach(() => {
    manager = {
      findOne: jest.fn().mockResolvedValue(makeTitle()),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    dataSource = {
      transaction: jest.fn((work: (entityManager: typeof manager) => unknown) =>
        work(manager),
      ),
    };
    mux = { deletePlaybackId: jest.fn().mockResolvedValue(undefined) };
  });

  it('locks the row, deletes the playback id at Mux, then clears it', async () => {
    await expect(revoke()).resolves.toBe('revoked');
    expect(manager.findOne).toHaveBeenCalledWith(CinemaTitle, {
      where: { id: 'title-1' },
      lock: { mode: 'pessimistic_write' },
    });
    expect(mux.deletePlaybackId).toHaveBeenCalledWith('asset-1', 'playback-1');
    expect(manager.update).toHaveBeenCalledWith(
      CinemaTitle,
      { id: 'title-1' },
      { muxPlaybackId: null },
    );
    const deleteOrder = mux.deletePlaybackId.mock.invocationCallOrder[0]!;
    const updateOrder = manager.update.mock.invocationCallOrder[0]!;
    expect(deleteOrder).toBeLessThan(updateOrder);
  });

  it('leaves a restored title and its playback id alone', async () => {
    manager.findOne.mockResolvedValue(makeTitle({ removedAt: null }));
    await expect(revoke()).resolves.toBe('nothing_to_revoke');
    expect(mux.deletePlaybackId).not.toHaveBeenCalled();
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('has nothing to revoke without a playback id, an asset or a row', async () => {
    manager.findOne
      .mockResolvedValueOnce(makeTitle({ muxPlaybackId: null }))
      .mockResolvedValueOnce(makeTitle({ muxAssetId: null }))
      .mockResolvedValueOnce(null);
    await expect(revoke()).resolves.toBe('nothing_to_revoke');
    await expect(revoke()).resolves.toBe('nothing_to_revoke');
    await expect(revoke()).resolves.toBe('nothing_to_revoke');
    expect(mux.deletePlaybackId).not.toHaveBeenCalled();
  });

  it('keeps the stored id for the sweep when Mux does not confirm', async () => {
    mux.deletePlaybackId.mockRejectedValue({ status: 503 });
    await expect(revoke()).rejects.toEqual({ status: 503 });
    expect(manager.update).not.toHaveBeenCalled();
  });
});
