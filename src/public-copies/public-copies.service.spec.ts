import { DataSource } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { PublicCopySurface } from './entities/public-copy.entity';
import {
  FAILED_COPY_MEMORY_MILLISECONDS,
  PublicCopiesService,
  targetParameters,
} from './public-copies.service';
import {
  PUBLIC_COPY_ELIGIBLE_SQL,
  SERVABLE_PUBLIC_COPY_SQL,
  isServablePublicCopyKey,
} from './public-copy-eligibility';
import { decidePublicCopy, readPublicCopySource } from './public-copy-source';

const USER_ID = '11111111-2222-4333-8444-555555555555';
const AVATAR_KEY =
  'member-avatars/aaaaaaaa-2222-4333-8444-555555555555/bbbbbbbb-7777-4888-9999-000000000000.jpg';
const NEWER_AVATAR_KEY =
  'member-avatars/aaaaaaaa-2222-4333-8444-555555555555/cccccccc-7777-4888-9999-000000000000.jpg';
const COPY_KEY =
  'public-copies/dddddddd-2222-4333-8444-555555555555/eeeeeeee-7777-4888-9999-000000000000.jpg';
const FRESH_COPY_KEY =
  'public-copies/ffffffff-2222-4333-8444-555555555555/eeeeeeee-7777-4888-9999-000000000000.jpg';
const MESSAGE_IMAGE_KEY = `message-images/${USER_ID}/bbbbbbbb-7777-4888-9999-000000000000.jpg`;
const GOOGLE_AVATAR = 'https://lh3.googleusercontent.com/a/photo=s96-c';

const AVATAR_TARGET = {
  surface: PublicCopySurface.ProfileAvatar,
  userId: USER_ID,
};

describe('readPublicCopySource', () => {
  it('reads a bare key, its /files/ form and a legacy absolute URL as the bare key', () => {
    expect(readPublicCopySource(AVATAR_KEY)).toEqual({
      kind: 'storage',
      storageKey: AVATAR_KEY,
    });
    expect(readPublicCopySource(`/files/${AVATAR_KEY}`)).toEqual({
      kind: 'storage',
      storageKey: AVATAR_KEY,
    });
    expect(
      readPublicCopySource(`https://old-api.example/files/${AVATAR_KEY}`),
    ).toEqual({ kind: 'storage', storageKey: AVATAR_KEY });
  });

  it('passes an allowed external image through and refuses any other URL', () => {
    expect(readPublicCopySource(GOOGLE_AVATAR)).toEqual({
      kind: 'external',
      url: GOOGLE_AVATAR,
    });
    expect(readPublicCopySource('https://evil.example/pixel.png')).toEqual({
      kind: 'unusable',
    });
  });

  it('never copies a session-restricted kind or a key that is already a scoped copy', () => {
    expect(readPublicCopySource(MESSAGE_IMAGE_KEY)).toEqual({
      kind: 'unusable',
    });
    expect(readPublicCopySource(COPY_KEY)).toEqual({ kind: 'unusable' });
    expect(readPublicCopySource(null)).toEqual({ kind: 'unusable' });
  });
});

describe('decidePublicCopy', () => {
  it('names a current, stale and missing copy', () => {
    const existing = { publicKey: COPY_KEY, sourceKey: AVATAR_KEY };
    expect(decidePublicCopy(AVATAR_KEY, existing)).toBe('current');
    expect(decidePublicCopy(NEWER_AVATAR_KEY, existing)).toBe('stale');
    expect(decidePublicCopy(AVATAR_KEY, null)).toBe('missing');
    expect(decidePublicCopy(GOOGLE_AVATAR, existing)).toBe('external');
  });
});

describe('isServablePublicCopyKey', () => {
  it('asks nothing for a value that is no public copy key', async () => {
    const queryable = { query: jest.fn().mockResolvedValue([{}]) };
    await expect(isServablePublicCopyKey(queryable, AVATAR_KEY)).resolves.toBe(
      false,
    );
    expect(queryable.query).not.toHaveBeenCalled();
  });

  it('serves a copy only while the eligibility statement admits its row', async () => {
    const queryable = { query: jest.fn().mockResolvedValueOnce([{}]) };
    await expect(isServablePublicCopyKey(queryable, COPY_KEY)).resolves.toBe(
      true,
    );
    expect(queryable.query).toHaveBeenCalledWith(SERVABLE_PUBLIC_COPY_SQL, [
      COPY_KEY,
    ]);
    queryable.query.mockResolvedValueOnce([]);
    await expect(isServablePublicCopyKey(queryable, COPY_KEY)).resolves.toBe(
      false,
    );
  });

  it('requires the source to equal the live column on every written surface', () => {
    expect(PUBLIC_COPY_ELIGIBLE_SQL).toContain(
      `"p"."avatar_url" = "pc"."source_key"`,
    );
    expect(PUBLIC_COPY_ELIGIBLE_SQL).toContain(
      `"wi"."image_url" = "pc"."source_key"`,
    );
    expect(PUBLIC_COPY_ELIGIBLE_SQL).toContain(
      `"c"."cover_image_url" = "pc"."source_key"`,
    );
    expect(PUBLIC_COPY_ELIGIBLE_SQL).toContain(
      `"c"."avatar_image_url" = "pc"."source_key"`,
    );
  });
});

describe('PublicCopiesService', () => {
  let storage: {
    copyObjectToPublicCopyScope: jest.Mock;
    deleteObjectByKey: jest.Mock;
  };
  let manager: { query: jest.Mock };
  let dataSource: { query: jest.Mock; transaction: jest.Mock };
  let service: PublicCopiesService;

  beforeEach(() => {
    storage = {
      copyObjectToPublicCopyScope: jest.fn().mockResolvedValue(FRESH_COPY_KEY),
      deleteObjectByKey: jest.fn().mockResolvedValue(undefined),
    };
    manager = { query: jest.fn().mockResolvedValue([]) };
    dataSource = {
      query: jest.fn().mockResolvedValue([]),
      transaction: jest.fn(
        (work: (transactionManager: typeof manager) => Promise<unknown>) =>
          work(manager),
      ),
    };
    service = new PublicCopiesService(
      storage as unknown as StorageService,
      dataSource as unknown as DataSource,
    );
  });

  describe('publicValueFor', () => {
    it('answers null for an empty value without a query', async () => {
      await expect(service.publicValueFor(AVATAR_TARGET, null)).resolves.toBe(
        null,
      );
      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('emits an allowed external avatar as it is, with no copy', async () => {
      await expect(
        service.publicValueFor(AVATAR_TARGET, GOOGLE_AVATAR),
      ).resolves.toBe(GOOGLE_AVATAR);
      expect(storage.copyObjectToPublicCopyScope).not.toHaveBeenCalled();
    });

    it('reuses the copy made from the same value', async () => {
      dataSource.query.mockResolvedValueOnce([
        { public_key: COPY_KEY, source_key: AVATAR_KEY },
      ]);
      await expect(
        service.publicValueFor(AVATAR_TARGET, AVATAR_KEY),
      ).resolves.toBe(COPY_KEY);
      expect(storage.copyObjectToPublicCopyScope).not.toHaveBeenCalled();
    });

    it('makes a fresh copy for a replaced source and deletes the old one after commit', async () => {
      dataSource.query.mockResolvedValueOnce([
        { public_key: COPY_KEY, source_key: AVATAR_KEY },
      ]);
      manager.query
        .mockResolvedValueOnce([
          { public_key: COPY_KEY, source_key: AVATAR_KEY },
        ])
        .mockResolvedValueOnce([{ public_key: COPY_KEY }]);

      await expect(
        service.publicValueFor(AVATAR_TARGET, NEWER_AVATAR_KEY),
      ).resolves.toBe(FRESH_COPY_KEY);

      expect(storage.copyObjectToPublicCopyScope).toHaveBeenCalledWith(
        NEWER_AVATAR_KEY,
      );
      const [lockSql] = manager.query.mock.calls[0] as [string];
      expect(lockSql).toContain('FOR UPDATE');
      const [insertSql, insertParameters] = manager.query.mock.calls[2] as [
        string,
        unknown[],
      ];
      expect(insertSql).toContain('INSERT INTO "public_copies"');
      expect(insertParameters).toEqual([
        FRESH_COPY_KEY,
        ...targetParameters(AVATAR_TARGET),
        NEWER_AVATAR_KEY,
      ]);
      expect(storage.deleteObjectByKey.mock.calls).toEqual([[COPY_KEY]]);
    });

    it('answers null and keeps no object when the row write fails', async () => {
      manager.query
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('write failed'));

      await expect(
        service.publicValueFor(AVATAR_TARGET, AVATAR_KEY),
      ).resolves.toBe(null);

      expect(storage.deleteObjectByKey.mock.calls).toEqual([[FRESH_COPY_KEY]]);
    });

    it('returns the copy a concurrent call recorded first and deletes its own', async () => {
      const uniqueViolation = Object.assign(new Error('duplicate key'), {
        code: '23505',
      });
      manager.query
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(uniqueViolation);
      dataSource.query
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { public_key: COPY_KEY, source_key: AVATAR_KEY },
        ]);

      await expect(
        service.publicValueFor(AVATAR_TARGET, AVATAR_KEY),
      ).resolves.toBe(COPY_KEY);
      expect(storage.deleteObjectByKey.mock.calls).toEqual([[FRESH_COPY_KEY]]);
    });

    it('keeps the copy a concurrent call recorded under the row lock and deletes only its own', async () => {
      manager.query.mockResolvedValueOnce([
        { public_key: COPY_KEY, source_key: AVATAR_KEY },
      ]);

      await expect(
        service.publicValueFor(AVATAR_TARGET, AVATAR_KEY),
      ).resolves.toBe(COPY_KEY);

      expect(manager.query).toHaveBeenCalledTimes(1);
      expect(storage.deleteObjectByKey.mock.calls).toEqual([[FRESH_COPY_KEY]]);
    });

    it('answers null when the bucket copy fails', async () => {
      storage.copyObjectToPublicCopyScope.mockRejectedValueOnce(
        new Error('NoSuchKey'),
      );
      await expect(
        service.publicValueFor(AVATAR_TARGET, AVATAR_KEY),
      ).resolves.toBe(null);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('remembers a failed copy for a few minutes, then tries again', async () => {
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        storage.copyObjectToPublicCopyScope.mockRejectedValueOnce(
          new Error('NoSuchKey'),
        );
        await expect(
          service.publicValueFor(AVATAR_TARGET, AVATAR_KEY),
        ).resolves.toBe(null);
        await expect(
          service.publicValueFor(AVATAR_TARGET, AVATAR_KEY),
        ).resolves.toBe(null);
        await expect(
          service.publicValuesFor([AVATAR_TARGET], [AVATAR_KEY]),
        ).resolves.toEqual([null]);
        expect(storage.copyObjectToPublicCopyScope).toHaveBeenCalledTimes(1);
        expect(dataSource.query).toHaveBeenCalledTimes(1);

        nowSpy.mockReturnValue(1_000_000 + FAILED_COPY_MEMORY_MILLISECONDS + 1);
        await expect(
          service.publicValueFor(AVATAR_TARGET, AVATAR_KEY),
        ).resolves.toBe(FRESH_COPY_KEY);
        expect(storage.copyObjectToPublicCopyScope).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('still copies another value of a target whose earlier copy failed', async () => {
      storage.copyObjectToPublicCopyScope.mockRejectedValueOnce(
        new Error('NoSuchKey'),
      );
      await service.publicValueFor(AVATAR_TARGET, AVATAR_KEY);

      await expect(
        service.publicValueFor(AVATAR_TARGET, NEWER_AVATAR_KEY),
      ).resolves.toBe(FRESH_COPY_KEY);
      expect(storage.copyObjectToPublicCopyScope).toHaveBeenLastCalledWith(
        NEWER_AVATAR_KEY,
      );
    });
  });

  describe('publicValuesFor', () => {
    const WORK_ONE_TARGET = {
      surface: PublicCopySurface.ProfileWork,
      userId: USER_ID,
      targetRef: 'work-one',
    };
    const WORK_TWO_TARGET = {
      surface: PublicCopySurface.ProfileWork,
      userId: USER_ID,
      targetRef: 'work-two',
    };

    it('reads every stored copy of the batch with one query and copies only the misses', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          public_key: COPY_KEY,
          source_key: AVATAR_KEY,
          surface: PublicCopySurface.ProfileAvatar,
          user_ref: USER_ID,
          community_ref: '',
          subprofile_ref: '',
          target_ref: '',
        },
        {
          public_key: COPY_KEY,
          source_key: AVATAR_KEY,
          surface: PublicCopySurface.ProfileWork,
          user_ref: USER_ID,
          community_ref: '',
          subprofile_ref: '',
          target_ref: 'work-two',
        },
      ]);

      await expect(
        service.publicValuesFor(
          [AVATAR_TARGET, WORK_ONE_TARGET, WORK_TWO_TARGET],
          [AVATAR_KEY, NEWER_AVATAR_KEY, NEWER_AVATAR_KEY],
        ),
      ).resolves.toEqual([COPY_KEY, FRESH_COPY_KEY, FRESH_COPY_KEY]);

      expect(dataSource.query).toHaveBeenCalledTimes(1);
      const [readSql, readParameters] = dataSource.query.mock.calls[0] as [
        string,
        string[][],
      ];
      expect(readSql).toContain('unnest(');
      expect(readParameters).toEqual([
        [
          PublicCopySurface.ProfileAvatar,
          PublicCopySurface.ProfileWork,
          PublicCopySurface.ProfileWork,
        ],
        [USER_ID, USER_ID, USER_ID],
        ['', '', ''],
        ['', '', ''],
        ['', 'work-one', 'work-two'],
      ]);
      expect(storage.copyObjectToPublicCopyScope).toHaveBeenCalledTimes(2);
      expect(dataSource.transaction).toHaveBeenCalledTimes(2);
    });

    it('answers external and empty values with no query', async () => {
      await expect(
        service.publicValuesFor(
          [AVATAR_TARGET, WORK_ONE_TARGET, WORK_TWO_TARGET],
          [GOOGLE_AVATAR, null, MESSAGE_IMAGE_KEY],
        ),
      ).resolves.toEqual([GOOGLE_AVATAR, null, null]);
      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('copies a target and value listed twice once', async () => {
      await expect(
        service.publicValuesFor(
          [AVATAR_TARGET, AVATAR_TARGET],
          [AVATAR_KEY, AVATAR_KEY],
        ),
      ).resolves.toEqual([FRESH_COPY_KEY, FRESH_COPY_KEY]);
      expect(storage.copyObjectToPublicCopyScope).toHaveBeenCalledTimes(1);
    });

    it('answers null for a failed copy alone and keeps the other targets', async () => {
      storage.copyObjectToPublicCopyScope
        .mockRejectedValueOnce(new Error('NoSuchKey'))
        .mockResolvedValueOnce(FRESH_COPY_KEY);

      await expect(
        service.publicValuesFor(
          [WORK_ONE_TARGET, WORK_TWO_TARGET],
          [AVATAR_KEY, NEWER_AVATAR_KEY],
        ),
      ).resolves.toEqual([null, FRESH_COPY_KEY]);
    });

    it('answers external values and null for stored images when the batch read fails', async () => {
      dataSource.query.mockRejectedValueOnce(new Error('connection lost'));

      await expect(
        service.publicValuesFor(
          [AVATAR_TARGET, WORK_ONE_TARGET],
          [GOOGLE_AVATAR, AVATAR_KEY],
        ),
      ).resolves.toEqual([GOOGLE_AVATAR, null]);
      expect(storage.copyObjectToPublicCopyScope).not.toHaveBeenCalled();
    });
  });

  it('matches a target the way the unique index reads it', () => {
    expect(
      targetParameters({
        surface: PublicCopySurface.ProfileWork,
        userId: USER_ID.toUpperCase(),
        targetRef: '',
      }),
    ).toEqual([PublicCopySurface.ProfileWork, USER_ID, null, null, null]);
  });

  it('discardStale deletes a copy of any other value, then its object', async () => {
    dataSource.query.mockResolvedValueOnce([{ public_key: COPY_KEY }]);

    await expect(
      service.discardStale(AVATAR_TARGET, NEWER_AVATAR_KEY),
    ).resolves.toBe(1);

    const [deleteSql, deleteParameters] = dataSource.query.mock.calls[0] as [
      string,
      unknown[],
    ];
    expect(deleteSql).toContain('"source_key" IS DISTINCT FROM $6::text');
    expect(deleteParameters).toEqual([
      ...targetParameters(AVATAR_TARGET),
      NEWER_AVATAR_KEY,
    ]);
    expect(storage.deleteObjectByKey.mock.calls).toEqual([[COPY_KEY]]);
  });

  it('deleteIneligibleCopies deletes in batches until a short batch', async () => {
    dataSource.query
      .mockResolvedValueOnce(
        Array.from({ length: 500 }, () => ({ public_key: COPY_KEY })),
      )
      .mockResolvedValueOnce([{ public_key: FRESH_COPY_KEY }]);

    await expect(service.deleteIneligibleCopies()).resolves.toBe(501);

    expect(dataSource.query).toHaveBeenCalledTimes(2);
    const [firstSql] = dataSource.query.mock.calls[0] as [string];
    expect(firstSql).toContain(`WHERE NOT ${PUBLIC_COPY_ELIGIBLE_SQL}`);
  });

  it('keysOfUser lists the copy keys of a member', async () => {
    dataSource.query.mockResolvedValueOnce([{ public_key: COPY_KEY }]);
    await expect(service.keysOfUser(USER_ID)).resolves.toEqual([COPY_KEY]);
    expect(dataSource.query).toHaveBeenCalledWith(
      `SELECT "public_key" FROM "public_copies" WHERE "user_id" = $1`,
      [USER_ID],
    );
  });
});
