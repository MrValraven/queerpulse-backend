import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { planSlotPhotoAdoption } from './slot-photo-adoption';

const API_BASE_URL = 'https://api.example.test';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const OBJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECOND_OBJECT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const LEGACY_AVATAR = `avatars/${OWNER_ID}/${OBJECT_ID}.jpg`;
const STORY_COVER = `story-covers/${OWNER_ID}/${OBJECT_ID}.png`;
const WORK_IMAGE = `work/${OWNER_ID}/${OBJECT_ID}.jpg`;
const FORUM_PHOTO = `forum-photos/${OWNER_ID}/${OBJECT_ID}.jpg`;
const LISTING_PHOTO = `listing-photos/${OWNER_ID}/${OBJECT_ID}.jpg`;
const LISTING_COVER = `listing-covers/${OWNER_ID}/${OBJECT_ID}.jpg`;
const MENU_PDF = `listing-menus/${OWNER_ID}/${OBJECT_ID}.pdf`;
const EVENT_PHOTO = `gathering-photos/${OWNER_ID}/${OBJECT_ID}.jpg`;
const MESSAGE_IMAGE = `message-images/${OWNER_ID}/${OBJECT_ID}.jpg`;
const MEMBER_AVATAR = `member-avatars/${SECOND_OBJECT_ID}/${OBJECT_ID}.webp`;
const PERSONA_KEY = `persona/${SECOND_OBJECT_ID}/${OBJECT_ID}.jpg`;

describe('planSlotPhotoAdoption (SEC-160)', () => {
  beforeEach(() => setImageUrlBase(API_BASE_URL));
  afterEach(() => resetImageUrlBaseForTesting());

  it.each([
    ['an empty value', null],
    ['an undefined value', undefined],
    ['an empty string', ''],
    ['an external URL', 'https://images.example.org/photo.jpg'],
    ['plain text', 'not a key'],
    ['a persona-scoped key', PERSONA_KEY],
    ['a session-gated event photo', EVENT_PHOTO],
    ['a session-gated message image', MESSAGE_IMAGE],
    ['a key of the slot kind', WORK_IMAGE],
    ['a forum photo, which SEC-124 also covers', FORUM_PHOTO],
  ])('keeps %s in a community post', (_label, value) => {
    expect(planSlotPhotoAdoption(value, 'work-image')).toEqual({
      action: 'keep',
    });
  });

  it('copies a legacy avatar key under the owner it names', () => {
    expect(planSlotPhotoAdoption(LEGACY_AVATAR, 'work-image')).toEqual({
      action: 'copy',
      sourceKey: LEGACY_AVATAR,
      ownerUserId: OWNER_ID,
      valuePrefix: '',
    });
  });

  it('copies an owner-free member avatar key with the owner left to the registry', () => {
    expect(planSlotPhotoAdoption(MEMBER_AVATAR, 'work-image')).toEqual({
      action: 'copy',
      sourceKey: MEMBER_AVATAR,
      ownerUserId: null,
      valuePrefix: '',
    });
  });

  it('mirrors the /files/ form and the absolute form of the value', () => {
    expect(
      planSlotPhotoAdoption(`/files/${STORY_COVER}`, 'work-image'),
    ).toEqual({
      action: 'copy',
      sourceKey: STORY_COVER,
      ownerUserId: OWNER_ID,
      valuePrefix: '/files/',
    });
    expect(
      planSlotPhotoAdoption(
        `${API_BASE_URL}/files/${STORY_COVER}`,
        'work-image',
      ),
    ).toEqual({
      action: 'copy',
      sourceKey: STORY_COVER,
      ownerUserId: OWNER_ID,
      valuePrefix: `${API_BASE_URL}/files/`,
    });
  });

  it('keeps a public media reference in either form', () => {
    const reference = `listing-reviews/${OBJECT_ID}/photo`;
    expect(planSlotPhotoAdoption(reference, 'listing-photo')).toEqual({
      action: 'keep',
    });
    expect(
      planSlotPhotoAdoption(
        `${API_BASE_URL}/files/${reference}`,
        'listing-photo',
      ),
    ).toEqual({ action: 'keep' });
  });

  it('keeps every listing kind in a listing slot and copies a work image', () => {
    for (const listingKey of [LISTING_PHOTO, LISTING_COVER]) {
      expect(planSlotPhotoAdoption(listingKey, 'listing-photo')).toEqual({
        action: 'keep',
      });
      expect(planSlotPhotoAdoption(listingKey, 'listing-cover')).toEqual({
        action: 'keep',
      });
    }
    expect(planSlotPhotoAdoption(WORK_IMAGE, 'listing-photo')).toEqual({
      action: 'copy',
      sourceKey: WORK_IMAGE,
      ownerUserId: OWNER_ID,
      valuePrefix: '',
    });
  });

  it('copies a listing photo used in a community post', () => {
    expect(planSlotPhotoAdoption(LISTING_PHOTO, 'work-image').action).toBe(
      'copy',
    );
  });

  it('keeps a menu PDF wherever it is stored, since only images are copied', () => {
    expect(planSlotPhotoAdoption(MENU_PDF, 'work-image')).toEqual({
      action: 'keep',
    });
  });
});
