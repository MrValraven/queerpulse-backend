import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AmbassadorStatusService } from '../ambassadors/ambassador-status.service';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { Community } from '../communities/entities/community.entity';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { ConnectionsService } from '../connections/connections.service';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { HandlesService } from '../handles/handles.service';
import { MediaCropService } from '../media-crops/media-crops.service';
import { BlockFilterService } from '../social/block-filter.service';
import { HiddenFromService } from '../social/hidden-from.service';
import { ImageSlots } from '../storage/image-slot/image-slots.service';
import { InMemoryImageSlotStore } from '../storage/image-slot/in-memory-image-slot-store';
import { StorageService } from '../storage/storage.service';
import { MemberStorageKeysService } from '../storage/member-storage-keys.service';
import { SlotPhotoKeysService } from '../storage/slot-photo-keys.service';
import { PublicCopiesService } from '../public-copies/public-copies.service';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import { VouchService } from '../vouch/vouch.service';
import { ActivityVisibilityService } from './activity-visibility.service';
import { UpdateMemberPhotoFramingDto } from './dto/update-member-photo-framing.dto';
import { Activity } from './entities/activity.entity';
import { BoardPost } from './entities/board-post.entity';
import { BoardPostResponse } from './entities/board-post-response.entity';
import { Group } from './entities/group.entity';
import { GroupMembership } from './entities/group-membership.entity';
import { ProfileFeaturedCommunity } from './entities/profile-featured-community.entity';
import { ProfileNowHistory } from './entities/profile-now-history.entity';
import { Shaping } from './entities/shaping.entity';
import { Skill } from './entities/skill.entity';
import { SocialLink } from './entities/social-link.entity';
import { WorkItem } from './entities/work-item.entity';
import { LastActiveService } from './last-active.service';
import type { MemberPhotoFraming } from './member-photo-framing';
import { NowInsightsService } from './now-insights.service';
import { ProfilesService } from './profiles.service';

// A chainable query-builder stub whose terminal methods resolve to nothing.
const queryBuilderStub = () => {
  const queryBuilder: Record<string, jest.Mock> = {};
  for (const method of [
    'innerJoin',
    'leftJoin',
    'select',
    'addSelect',
    'where',
    'andWhere',
    'orderBy',
    'addOrderBy',
    'groupBy',
    'setParameters',
    'setParameter',
    'take',
    'skip',
  ]) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getMany = jest.fn().mockResolvedValue([]);
  queryBuilder.getRawMany = jest.fn().mockResolvedValue([]);
  queryBuilder.getRawOne = jest.fn().mockResolvedValue(undefined);
  queryBuilder.getManyAndCount = jest.fn().mockResolvedValue([[], 0]);
  return queryBuilder;
};

const findEmpty = () => ({ find: jest.fn().mockResolvedValue([]) });

const OWNER_ID = 'owner-1';
const AVATAR_KEY =
  'avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.webp';
const GOOGLE_URL = 'https://lh3.googleusercontent.com/a/abc=s96-c';
const STORED: MemberPhotoFraming = { focusX: 0.4, focusY: 0.2, zoom: 1.5 };

const framingBody = (
  avatarUrl: string,
  framing: MemberPhotoFraming,
): UpdateMemberPhotoFramingDto => ({ avatarUrl, framing });

const ownerProfile = (overrides: Partial<Profile> = {}): Profile =>
  ({
    userId: OWNER_ID,
    slug: 'jo',
    firstName: 'Jo',
    lastName: 'Lee',
    pronouns: null,
    tagline: null,
    bio: null,
    location: null,
    now: null,
    avatarUrl: AVATAR_KEY,
    photoFraming: { ...STORED },
    visibility: ProfileVisibility.Open,
    openTo: [],
    identities: [],
    discoverableIdentities: [],
    lookingFor: [],
    tags: [],
    verified: false,
    joinedAt: new Date('2024-03-01T00:00:00.000Z'),
    ...overrides,
  }) as unknown as Profile;

describe('ProfilesService photo framing', () => {
  let service: ProfilesService;
  let profiles: {
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
    exists: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  // What every profile save (repository or transaction) held at the moment it
  // ran. The service puts properties back after the save, so the live
  // reference alone would hide which columns the write carried.
  let savedSnapshots: Array<Record<string, unknown>>;
  // The manager `dataSource.transaction` hands its callback.
  let transactionManager: { save: jest.Mock; update: jest.Mock };
  let dataSource: { transaction: jest.Mock };

  beforeEach(async () => {
    setImageUrlBase('https://api.test');
    savedSnapshots = [];
    transactionManager = {
      save: jest.fn(async (row: Profile) => {
        savedSnapshots.push({ ...row });
        return row;
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    dataSource = {
      transaction: jest.fn(
        async (
          work: (manager: typeof transactionManager) => Promise<unknown>,
        ) => work(transactionManager),
      ),
    };
    profiles = {
      findOne: jest.fn(),
      createQueryBuilder: jest.fn(() => queryBuilderStub()),
      exists: jest.fn().mockResolvedValue(true),
      save: jest.fn(async (row: Profile) => {
        savedSnapshots.push({ ...row });
        return row;
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const module = await Test.createTestingModule({
      providers: [
        ProfilesService,
        {
          provide: AmbassadorStatusService,
          useValue: { findActive: jest.fn().mockResolvedValue(null) },
        },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(SocialLink), useValue: findEmpty() },
        { provide: getRepositoryToken(WorkItem), useValue: findEmpty() },
        { provide: getRepositoryToken(Skill), useValue: findEmpty() },
        { provide: getRepositoryToken(BoardPost), useValue: findEmpty() },
        {
          provide: getRepositoryToken(BoardPostResponse),
          useValue: findEmpty(),
        },
        { provide: getRepositoryToken(Shaping), useValue: findEmpty() },
        { provide: getRepositoryToken(Activity), useValue: findEmpty() },
        { provide: getRepositoryToken(Group), useValue: findEmpty() },
        {
          provide: getRepositoryToken(GroupMembership),
          useValue: {
            ...findEmpty(),
            createQueryBuilder: jest.fn(() => queryBuilderStub()),
          },
        },
        {
          provide: getRepositoryToken(ProfileFeaturedCommunity),
          useValue: { createQueryBuilder: jest.fn(() => queryBuilderStub()) },
        },
        {
          provide: getRepositoryToken(Community),
          useValue: { createQueryBuilder: jest.fn(() => queryBuilderStub()) },
        },
        {
          provide: getRepositoryToken(CommunityMember),
          useValue: { createQueryBuilder: jest.fn(() => queryBuilderStub()) },
        },
        {
          provide: getRepositoryToken(ProfileNowHistory),
          useValue: { create: jest.fn((input: unknown) => input) },
        },
        { provide: DataSource, useValue: dataSource },
        {
          provide: VouchService,
          useValue: {
            getVouchCount: jest.fn().mockResolvedValue(0),
            getVouchCounts: jest.fn().mockResolvedValue(new Map()),
            getNamedVoucherIds: jest.fn().mockResolvedValue([]),
            getPublicVouchDirections: jest.fn().mockResolvedValue({
              youVouched: new Set<string>(),
              vouchedForYou: new Set<string>(),
            }),
          },
        },
        {
          provide: ConnectionsService,
          useValue: {
            areConnected: jest.fn().mockResolvedValue(false),
            acceptedConnectionsAmong: jest.fn().mockResolvedValue(new Set()),
          },
        },
        {
          provide: BlockFilterService,
          useValue: {
            isBlockedEitherWay: jest.fn().mockResolvedValue(false),
            excludeBlocked: jest.fn((queryBuilder: unknown) => queryBuilder),
          },
        },
        {
          provide: HiddenFromService,
          useValue: {
            isHiddenFrom: jest.fn().mockResolvedValue(false),
            excludeHiddenFrom: jest.fn((queryBuilder: unknown) => queryBuilder),
          },
        },
        {
          provide: HandlesService,
          useValue: {
            rename: jest.fn(),
            previousProfileOwnerOf: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: StorageService,
          useValue: { deleteObjectByReference: jest.fn() },
        },
        {
          provide: ContentModerationService,
          useValue: {
            statesFor: jest.fn().mockResolvedValue(new Map()),
          },
        },
        {
          provide: ImageSlots,
          useValue: new ImageSlots(new InMemoryImageSlotStore()),
        },
        {
          provide: MediaCropService,
          useValue: { getMany: jest.fn().mockResolvedValue(new Map()) },
        },
        {
          provide: ActivityVisibilityService,
          useValue: {
            filterVisible: jest
              .fn()
              .mockImplementation((rows: unknown[]) => Promise.resolve(rows)),
          },
        },
        {
          provide: LastActiveService,
          useValue: {
            getSignal: jest
              .fn()
              .mockResolvedValue({ band: null, isHidden: false }),
            getSignals: jest.fn().mockResolvedValue(new Map()),
          },
        },
        {
          provide: NowInsightsService,
          useValue: { getRespondsWithin: jest.fn().mockResolvedValue(null) },
        },
        {
          // SEC-136: delete-on-replace forgets an owner-free avatar key.
          provide: MemberStorageKeysService,
          useValue: {
            forgetDeletedKeys: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          // ENG-752: delete-on-replace asks the reference check first.
          provide: SlotPhotoKeysService,
          useValue: {
            replacedPhotosSafeToDelete: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: PublicCopiesService,
          useValue: {
            discard: jest.fn().mockResolvedValue(0),
            discardStale: jest.fn().mockResolvedValue(0),
          },
        },
      ],
    }).compile();
    service = module.get(ProfilesService);
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  describe('ProfilesService.updatePhotoFraming', () => {
    it('saves the framing for the photo the member framed and returns it', async () => {
      profiles.findOne.mockResolvedValue(
        ownerProfile({ avatarUrl: AVATAR_KEY }),
      );

      const result = await service.updatePhotoFraming(
        OWNER_ID,
        framingBody(AVATAR_KEY, { focusX: 0.3, focusY: 0.25, zoom: 2 }),
      );

      expect(profiles.update).toHaveBeenCalledWith(
        { userId: OWNER_ID, avatarUrl: AVATAR_KEY },
        { photoFraming: { focusX: 0.3, focusY: 0.25, zoom: 2 } },
      );
      expect(profiles.save).not.toHaveBeenCalled();
      expect(result).toEqual({
        photoFraming: { focusX: 0.3, focusY: 0.25, zoom: 2 },
      });
    });

    it('matches a photo sent as its resolved /files URL against the stored key', async () => {
      profiles.findOne.mockResolvedValue(
        ownerProfile({ avatarUrl: AVATAR_KEY }),
      );

      await expect(
        service.updatePhotoFraming(
          OWNER_ID,
          framingBody(`https://api.test/files/${AVATAR_KEY}`, {
            focusX: 0.3,
            focusY: 0.25,
            zoom: 2,
          }),
        ),
      ).resolves.toEqual({
        photoFraming: { focusX: 0.3, focusY: 0.25, zoom: 2 },
      });
      expect(profiles.update).toHaveBeenCalledWith(
        { userId: OWNER_ID, avatarUrl: AVATAR_KEY },
        { photoFraming: { focusX: 0.3, focusY: 0.25, zoom: 2 } },
      );
    });

    it('matches an external Google photo by its URL', async () => {
      profiles.findOne.mockResolvedValue(
        ownerProfile({ avatarUrl: GOOGLE_URL }),
      );

      await expect(
        service.updatePhotoFraming(
          OWNER_ID,
          framingBody(GOOGLE_URL, { focusX: 0.6, focusY: 0.4, zoom: 1.2 }),
        ),
      ).resolves.toEqual({
        photoFraming: { focusX: 0.6, focusY: 0.4, zoom: 1.2 },
      });
      expect(profiles.update).toHaveBeenCalledWith(
        { userId: OWNER_ID, avatarUrl: GOOGLE_URL },
        { photoFraming: { focusX: 0.6, focusY: 0.4, zoom: 1.2 } },
      );
    });

    it('clamps and rounds the framing and keeps an explicit centre', async () => {
      profiles.findOne.mockResolvedValue(ownerProfile({ photoFraming: null }));

      await expect(
        service.updatePhotoFraming(
          OWNER_ID,
          framingBody(AVATAR_KEY, { focusX: -1, focusY: 0.123456, zoom: 9 }),
        ),
      ).resolves.toEqual({
        photoFraming: { focusX: 0, focusY: 0.1235, zoom: 3 },
      });
      expect(profiles.update).toHaveBeenLastCalledWith(
        { userId: OWNER_ID, avatarUrl: AVATAR_KEY },
        { photoFraming: { focusX: 0, focusY: 0.1235, zoom: 3 } },
      );

      await expect(
        service.updatePhotoFraming(
          OWNER_ID,
          framingBody(AVATAR_KEY, { focusX: 0.5, focusY: 0.5, zoom: 1 }),
        ),
      ).resolves.toEqual({
        photoFraming: { focusX: 0.5, focusY: 0.5, zoom: 1 },
      });
      expect(profiles.update).toHaveBeenLastCalledWith(
        { userId: OWNER_ID, avatarUrl: AVATAR_KEY },
        { photoFraming: { focusX: 0.5, focusY: 0.5, zoom: 1 } },
      );
    });

    it('writes nothing when the framing matches the stored one in another key order', async () => {
      profiles.findOne.mockResolvedValue(
        ownerProfile({
          photoFraming: { zoom: 1.5, focusX: 0.4, focusY: 0.2 },
        }),
      );

      const result = await service.updatePhotoFraming(
        OWNER_ID,
        framingBody(AVATAR_KEY, STORED),
      );

      expect(profiles.update).not.toHaveBeenCalled();
      expect(result).toEqual({ photoFraming: STORED });
    });

    it('matches a legacy avatar stored as a full /files URL against the collapsed body key', async () => {
      setImageUrlBase('https://api.example');
      const legacyStoredAvatarUrl = `https://api.example/files/${AVATAR_KEY}`;
      profiles.findOne.mockResolvedValue(
        ownerProfile({ avatarUrl: legacyStoredAvatarUrl, photoFraming: null }),
      );

      await expect(
        service.updatePhotoFraming(
          OWNER_ID,
          framingBody(AVATAR_KEY, { focusX: 0.3, focusY: 0.25, zoom: 2 }),
        ),
      ).resolves.toEqual({
        photoFraming: { focusX: 0.3, focusY: 0.25, zoom: 2 },
      });
      // The conditional write keys on the RAW stored value.
      expect(profiles.update).toHaveBeenCalledWith(
        { userId: OWNER_ID, avatarUrl: legacyStoredAvatarUrl },
        { photoFraming: { focusX: 0.3, focusY: 0.25, zoom: 2 } },
      );
    });

    it('answers 404 PROFILE_NOT_FOUND when the caller has no profile', async () => {
      profiles.findOne.mockResolvedValue(null);

      const failure: unknown = await service
        .updatePhotoFraming(OWNER_ID, framingBody(AVATAR_KEY, STORED))
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(NotFoundException);
      expect(
        (failure as NotFoundException).getResponse() as { code: string },
      ).toMatchObject({ code: 'PROFILE_NOT_FOUND' });
      expect(profiles.update).not.toHaveBeenCalled();
    });

    it.each([
      ['no photo', null],
      ['an empty photo', ''],
      ['a photo that does not render', 'http://insecure.example/a.png'],
    ])(
      'answers 409 PHOTO_FRAMING_NO_PHOTO for %s',
      async (_label, storedAvatarUrl) => {
        profiles.findOne.mockResolvedValue(
          ownerProfile({ avatarUrl: storedAvatarUrl }),
        );

        const failure: unknown = await service
          .updatePhotoFraming(OWNER_ID, framingBody(AVATAR_KEY, STORED))
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(ConflictException);
        expect(
          (failure as ConflictException).getResponse() as { code: string },
        ).toMatchObject({ code: 'PHOTO_FRAMING_NO_PHOTO' });
        expect(profiles.update).not.toHaveBeenCalled();
      },
    );

    it('answers 409 PHOTO_FRAMING_PHOTO_CHANGED when the body names another photo', async () => {
      profiles.findOne.mockResolvedValue(
        ownerProfile({ avatarUrl: AVATAR_KEY }),
      );

      const failure: unknown = await service
        .updatePhotoFraming(OWNER_ID, framingBody(GOOGLE_URL, STORED))
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ConflictException);
      expect(
        (failure as ConflictException).getResponse() as { code: string },
      ).toMatchObject({ code: 'PHOTO_FRAMING_PHOTO_CHANGED' });
      expect(profiles.update).not.toHaveBeenCalled();
    });

    it('answers 409 PHOTO_FRAMING_PHOTO_CHANGED when the photo changes between the read and the write', async () => {
      profiles.findOne.mockResolvedValue(
        ownerProfile({ avatarUrl: AVATAR_KEY, photoFraming: null }),
      );
      profiles.update.mockResolvedValue({ affected: 0 });

      const failure: unknown = await service
        .updatePhotoFraming(OWNER_ID, framingBody(AVATAR_KEY, STORED))
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ConflictException);
      expect(
        (failure as ConflictException).getResponse() as { code: string },
      ).toMatchObject({ code: 'PHOTO_FRAMING_PHOTO_CHANGED' });
      expect(profiles.update).toHaveBeenCalledWith(
        { userId: OWNER_ID, avatarUrl: AVATAR_KEY },
        { photoFraming: STORED },
      );
    });
  });

  describe('updateMe resets the photo framing', () => {
    const NEW_AVATAR_KEY =
      'avatars/11111111-2222-4333-8444-555555555555/aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee.webp';

    it('clears the framing in the same transaction when the avatar changes', async () => {
      const stored = ownerProfile();
      profiles.findOne.mockResolvedValue(stored);

      await service.updateMe(OWNER_ID, { avatarUrl: NEW_AVATAR_KEY });

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(transactionManager.save).toHaveBeenCalledTimes(1);
      expect(savedSnapshots[0]).toMatchObject({
        avatarUrl: NEW_AVATAR_KEY,
        photoFraming: null,
      });
      expect(profiles.save).not.toHaveBeenCalled();
      expect(profiles.update).not.toHaveBeenCalled();
      expect(stored.photoFraming).toBeNull();
    });

    it('issues an explicit framing reset for that member after the save when the avatar changes', async () => {
      profiles.findOne.mockResolvedValue(ownerProfile());

      await service.updateMe(OWNER_ID, { avatarUrl: NEW_AVATAR_KEY });

      expect(transactionManager.update).toHaveBeenCalledTimes(1);
      expect(transactionManager.update).toHaveBeenCalledWith(
        Profile,
        { userId: OWNER_ID },
        { photoFraming: null },
      );
      const [saveOrder] = transactionManager.save.mock.invocationCallOrder;
      const [updateOrder] = transactionManager.update.mock.invocationCallOrder;
      expect(updateOrder).toBeGreaterThan(saveOrder ?? Infinity);
    });

    it('clears the framing when the avatar is removed', async () => {
      profiles.findOne.mockResolvedValue(ownerProfile());

      await service.updateMe(OWNER_ID, { avatarUrl: null });

      expect(transactionManager.save).toHaveBeenCalledTimes(1);
      expect(savedSnapshots[0]).toMatchObject({
        avatarUrl: null,
        photoFraming: null,
      });
      expect(transactionManager.update).toHaveBeenCalledWith(
        Profile,
        { userId: OWNER_ID },
        { photoFraming: null },
      );
      expect(profiles.save).not.toHaveBeenCalled();
    });

    it('keeps the framing when the same avatar is re-sent', async () => {
      const stored = ownerProfile();
      profiles.findOne.mockResolvedValue(stored);

      await service.updateMe(OWNER_ID, { avatarUrl: AVATAR_KEY });

      expect(profiles.save).toHaveBeenCalledTimes(1);
      // The save leaves the framing out, so it can never write back a framing
      // read before a concurrent framing save.
      expect(savedSnapshots[0]).not.toHaveProperty('photoFraming');
      expect(stored.photoFraming).toEqual(STORED);
      expect(profiles.update).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(transactionManager.update).not.toHaveBeenCalled();
    });

    it('keeps the framing when the avatar is omitted', async () => {
      const stored = ownerProfile();
      profiles.findOne.mockResolvedValue(stored);

      await service.updateMe(OWNER_ID, { tagline: 'x' });

      expect(profiles.save).toHaveBeenCalledTimes(1);
      expect(savedSnapshots[0]).not.toHaveProperty('photoFraming');
      expect(savedSnapshots[0]).toMatchObject({ tagline: 'x' });
      expect(stored.photoFraming).toEqual(STORED);
      expect(profiles.update).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(transactionManager.update).not.toHaveBeenCalled();
    });
  });
});
