import { DataSource } from 'typeorm';
import { LandingSection } from './entities/landing-feature.entity';
import { LandingMemberPhotoService } from './landing-member-photo.service';
import {
  LANDING_IMAGE_SLOT_ROWS_SQL,
  LANDING_IMAGE_SLOT_WRITE_SQL,
  LANDING_IMAGE_SYNC_LOCK_KEY,
  LandingImageSyncService,
} from './landing-image-sync.service';

const AVATAR_KEY =
  'avatars/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/cccccccc-cccc-4ccc-8ccc-cccccccccccc.webp';
const FRESH_COPY_KEY =
  'homepage-landing/99999999-9999-4999-8999-999999999999/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.webp';

describe('LandingImageSyncService', () => {
  let lockRunner: {
    connect: jest.Mock;
    query: jest.Mock;
    release: jest.Mock;
  };
  let dataSource: { createQueryRunner: jest.Mock; query: jest.Mock };
  let memberPhotos: {
    copyAvatar: jest.Mock;
    copySlotImage: jest.Mock;
    discardUnusedCopy: jest.Mock;
    deleteLandingCopy: jest.Mock;
  };
  let service: LandingImageSyncService;

  beforeEach(() => {
    lockRunner = {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue([{ locked: true }]),
      release: jest.fn().mockResolvedValue(undefined),
    };
    dataSource = {
      createQueryRunner: jest.fn(() => lockRunner),
      query: jest.fn().mockResolvedValue([]),
    };
    memberPhotos = {
      copyAvatar: jest
        .fn()
        .mockResolvedValue({ kind: 'copied', key: FRESH_COPY_KEY }),
      copySlotImage: jest
        .fn()
        .mockResolvedValue({ kind: 'copied', key: FRESH_COPY_KEY }),
      discardUnusedCopy: jest.fn().mockResolvedValue(undefined),
      deleteLandingCopy: jest.fn().mockResolvedValue(undefined),
    };
    service = new LandingImageSyncService(
      dataSource as unknown as DataSource,
      memberPhotos as unknown as LandingMemberPhotoService,
    );
  });

  it('does nothing while another process holds the lock', async () => {
    lockRunner.query.mockResolvedValueOnce([{ locked: false }]);

    await expect(service.runPassUnderLock({ apply: true })).resolves.toBeNull();

    expect(dataSource.query).not.toHaveBeenCalled();
    expect(lockRunner.release).toHaveBeenCalledTimes(1);
  });

  it('copies the avatar of a member slot with no photo and unlocks after', async () => {
    dataSource.query
      .mockResolvedValueOnce([
        {
          id: '00000000-0000-4000-8000-000000000001',
          section: LandingSection.Member,
          active: true,
          copy: { quote: 'Hi' },
          sourceValue: AVATAR_KEY,
          profileFraming: null,
        },
      ])
      .mockResolvedValueOnce([{ id: '00000000-0000-4000-8000-000000000001' }]);

    const summary = await service.runPassUnderLock({ apply: true });

    expect(summary?.copied).toBe(1);
    expect(memberPhotos.copyAvatar).toHaveBeenCalledWith(AVATAR_KEY);
    expect(dataSource.query).toHaveBeenNthCalledWith(
      1,
      LANDING_IMAGE_SLOT_ROWS_SQL,
      [null, 200],
    );
    const [writeSql, writeParams] = dataSource.query.mock.calls[1] as [
      string,
      string[],
    ];
    expect(writeSql).toBe(LANDING_IMAGE_SLOT_WRITE_SQL);
    expect(JSON.parse(writeParams[1] ?? '')).toEqual({
      quote: 'Hi',
      photoKey: FRESH_COPY_KEY,
      photoSource: 'avatar',
      photoSourceKey: AVATAR_KEY,
    });
    expect(JSON.parse(writeParams[2] ?? '')).toEqual({ quote: 'Hi' });
    expect(lockRunner.query).toHaveBeenLastCalledWith(
      'SELECT pg_advisory_unlock($1)',
      [LANDING_IMAGE_SYNC_LOCK_KEY],
    );
  });

  it('the cron logs a failure and never throws', async () => {
    dataSource.query.mockRejectedValue(new Error('connection reset'));

    await expect(service.syncLandingImages()).resolves.toBeUndefined();
    expect(lockRunner.release).toHaveBeenCalledTimes(1);
  });

  it('reads the live image value of every featurable section with an image', () => {
    for (const column of [
      `p."avatar_url"`,
      `c."cover_image_url"`,
      `e."cover_image_url"`,
      `a."hero_image_key"`,
    ]) {
      expect(LANDING_IMAGE_SLOT_ROWS_SQL).toContain(column);
    }
    expect(LANDING_IMAGE_SLOT_WRITE_SQL).toContain(`"copy" = $3::jsonb`);
  });
});
