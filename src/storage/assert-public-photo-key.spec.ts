import { BadRequestException } from '@nestjs/common';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { assertPublicPhotoKey } from './assert-public-photo-key';
import { UPLOAD_ERROR_CODE } from './upload-error-codes';

const OWN_USER_ID = '11111111-2222-4333-8444-555555555555';
const FILE_SEGMENT = '66666666-7777-4888-9999-000000000000';
const SECOND_SEGMENT = '77777777-7777-4888-9999-000000000000';

const LEGACY_AVATAR_KEY = `avatars/${OWN_USER_ID}/${FILE_SEGMENT}.jpg`;
const FORUM_PHOTO_KEY = `forum-photos/${OWN_USER_ID}/${FILE_SEGMENT}.jpg`;
const MESSAGE_IMAGE_KEY = `message-images/${OWN_USER_ID}/${FILE_SEGMENT}.jpg`;
const MEMBER_AVATAR_KEY = `member-avatars/${FILE_SEGMENT}/${SECOND_SEGMENT}.jpg`;
const PERSONA_KEY = `persona/${FILE_SEGMENT}/${SECOND_SEGMENT}.jpg`;

function refusalOf(action: () => void): BadRequestException | undefined {
  try {
    action();
  } catch (error) {
    return error as BadRequestException;
  }
  return undefined;
}

function expectNotPublicPhotoRefusal(action: () => void): void {
  const refusal = refusalOf(action);
  expect(refusal).toBeInstanceOf(BadRequestException);
  expect(refusal?.getResponse()).toMatchObject({
    code: UPLOAD_ERROR_CODE.UPLOAD_NOT_PUBLIC_PHOTO,
  });
}

describe('assertPublicPhotoKey', () => {
  beforeEach(() => setImageUrlBase('https://api.test'));
  afterEach(() => resetImageUrlBaseForTesting());

  it('lets an empty value through', () => {
    expect(() => assertPublicPhotoKey(null, [])).not.toThrow();
    expect(() => assertPublicPhotoKey(undefined, [])).not.toThrow();
    expect(() => assertPublicPhotoKey('', [])).not.toThrow();
  });

  it('lets a member photo kind through, bare or as our files URL', () => {
    expect(() => assertPublicPhotoKey(FORUM_PHOTO_KEY, [])).not.toThrow();
    expect(() => assertPublicPhotoKey(LEGACY_AVATAR_KEY, [])).not.toThrow();
    expect(() =>
      assertPublicPhotoKey(`https://api.test/files/${FORUM_PHOTO_KEY}`, []),
    ).not.toThrow();
  });

  it('lets an external URL or plain text through', () => {
    expect(() =>
      assertPublicPhotoKey('https://images.example.com/cover.jpg', []),
    ).not.toThrow();
    expect(() => assertPublicPhotoKey('not a key', [])).not.toThrow();
  });

  it('refuses a session-gated key with UPLOAD_NOT_PUBLIC_PHOTO', () => {
    expectNotPublicPhotoRefusal(() =>
      assertPublicPhotoKey(MESSAGE_IMAGE_KEY, []),
    );
  });

  it('refuses an owner-free member avatar key the reference route cannot serve (ENG-753)', () => {
    expectNotPublicPhotoRefusal(() =>
      assertPublicPhotoKey(MEMBER_AVATAR_KEY, []),
    );
    expectNotPublicPhotoRefusal(() =>
      assertPublicPhotoKey(`https://api.test/files/${MEMBER_AVATAR_KEY}`, []),
    );
  });

  it('refuses any other owner-free key the reference route cannot serve (ENG-753)', () => {
    expectNotPublicPhotoRefusal(() => assertPublicPhotoKey(PERSONA_KEY, []));
  });

  it('keeps an owner-free key the slot already stores (ENG-753)', () => {
    expect(() =>
      assertPublicPhotoKey(MEMBER_AVATAR_KEY, [MEMBER_AVATAR_KEY]),
    ).not.toThrow();
    expect(() =>
      assertPublicPhotoKey(`https://api.test/files/${MEMBER_AVATAR_KEY}`, [
        MEMBER_AVATAR_KEY,
      ]),
    ).not.toThrow();
  });

  it('lets an owner-free member avatar key through for a slot that copies it (ENG-753)', () => {
    expect(() =>
      assertPublicPhotoKey(MEMBER_AVATAR_KEY, [], { isCopiedToSlotKind: true }),
    ).not.toThrow();
  });

  it('still refuses other non-public keys for a slot that copies (ENG-753)', () => {
    expectNotPublicPhotoRefusal(() =>
      assertPublicPhotoKey(MESSAGE_IMAGE_KEY, [], { isCopiedToSlotKind: true }),
    );
    expectNotPublicPhotoRefusal(() =>
      assertPublicPhotoKey(PERSONA_KEY, [], { isCopiedToSlotKind: true }),
    );
  });

  it('lets a public media reference through', () => {
    expect(() =>
      assertPublicPhotoKey(
        'https://api.test/files/events/11111111-2222-4333-8444-555555555555/cover?v=abc',
        [],
      ),
    ).not.toThrow();
  });
});
