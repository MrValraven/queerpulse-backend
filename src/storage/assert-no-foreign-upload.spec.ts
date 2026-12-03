import { ForbiddenException } from '@nestjs/common';
import { assertNoForeignUploadIntroduced } from './assert-no-foreign-upload';
import {
  clearMemberKeyOwners,
  setMemberKeyOwner,
} from './member-storage-key-owners';

const OWN_USER_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_USER_ID = '99999999-8888-4777-8666-555555555555';
const FILE_SEGMENT = '66666666-7777-4888-9999-000000000000';
const SECOND_SEGMENT = '77777777-7777-4888-9999-000000000000';

const OWN_LEGACY_KEY = `avatars/${OWN_USER_ID}/${FILE_SEGMENT}.jpg`;
const OTHER_LEGACY_KEY = `avatars/${OTHER_USER_ID}/${FILE_SEGMENT}.jpg`;
const PERSONA_KEY = `persona/${FILE_SEGMENT}/${SECOND_SEGMENT}.jpg`;
const MEMBER_AVATAR_KEY = `member-avatars/${FILE_SEGMENT}/${SECOND_SEGMENT}.jpg`;
const PUBLIC_COPY_KEY = `public-copies/${FILE_SEGMENT}/${SECOND_SEGMENT}.jpg`;

function refusalOf(action: () => void): ForbiddenException | undefined {
  try {
    action();
  } catch (error) {
    return error as ForbiddenException;
  }
  return undefined;
}

describe('assertNoForeignUploadIntroduced', () => {
  beforeEach(() => clearMemberKeyOwners());
  afterEach(() => clearMemberKeyOwners());

  describe('owner-free member avatar keys (SEC-136)', () => {
    it("accepts the requester's own key, as the owner memo names it", () => {
      setMemberKeyOwner(MEMBER_AVATAR_KEY, OWN_USER_ID);

      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, MEMBER_AVATAR_KEY, []),
      ).not.toThrow();
    });

    it('accepts a foreign key the entity already stores (an unchanged re-save)', () => {
      setMemberKeyOwner(MEMBER_AVATAR_KEY, OTHER_USER_ID);

      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, MEMBER_AVATAR_KEY, [
          MEMBER_AVATAR_KEY,
        ]),
      ).not.toThrow();
    });

    it("refuses somebody else's key with the UPLOAD_NOT_YOURS code", () => {
      setMemberKeyOwner(MEMBER_AVATAR_KEY, OTHER_USER_ID);

      const refusal = refusalOf(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, MEMBER_AVATAR_KEY, []),
      );

      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect(refusal?.getResponse()).toEqual({
        code: 'UPLOAD_NOT_YOURS',
        message: 'Referenced upload does not belong to you',
      });
    });

    it('refuses a key whose owner was erased', () => {
      setMemberKeyOwner(MEMBER_AVATAR_KEY, null);

      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, MEMBER_AVATAR_KEY, []),
      ).toThrow(ForbiddenException);
    });

    it('refuses a key the memo does not know, so the check fails closed', () => {
      const refusal = refusalOf(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, MEMBER_AVATAR_KEY, []),
      );

      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect(refusal?.getResponse()).toEqual(
        expect.objectContaining({ code: 'UPLOAD_NOT_YOURS' }),
      );
    });

    it('never names the owner in the refusal', () => {
      setMemberKeyOwner(MEMBER_AVATAR_KEY, OTHER_USER_ID);

      const refusal = refusalOf(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, MEMBER_AVATAR_KEY, []),
      );

      expect(JSON.stringify(refusal?.getResponse())).not.toContain(
        OTHER_USER_ID,
      );
    });
  });

  describe('other key kinds keep their rule', () => {
    it('accepts an empty value', () => {
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, null, []),
      ).not.toThrow();
    });

    it("accepts the requester's own legacy key and refuses a foreign one", () => {
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, OWN_LEGACY_KEY, []),
      ).not.toThrow();
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, OTHER_LEGACY_KEY, []),
      ).toThrow('Referenced upload does not belong to you');
    });

    it('accepts a foreign legacy key the entity already stores', () => {
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, OTHER_LEGACY_KEY, [
          OTHER_LEGACY_KEY,
        ]),
      ).not.toThrow();
    });

    it('accepts a persona-scoped key only when already stored', () => {
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, PERSONA_KEY, [
          PERSONA_KEY,
        ]),
      ).not.toThrow();
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, PERSONA_KEY, []),
      ).toThrow(ForbiddenException);
    });

    it('accepts a public copy key only when already stored, since only the server mints one', () => {
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, PUBLIC_COPY_KEY, [
          PUBLIC_COPY_KEY,
        ]),
      ).not.toThrow();
      expect(() =>
        assertNoForeignUploadIntroduced(OWN_USER_ID, PUBLIC_COPY_KEY, []),
      ).toThrow('Referenced upload does not belong to you');
    });

    it('passes an external URL untouched', () => {
      expect(() =>
        assertNoForeignUploadIntroduced(
          OWN_USER_ID,
          'https://images.example/photo.jpg',
          [],
        ),
      ).not.toThrow();
    });
  });
});
