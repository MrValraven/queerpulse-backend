import { HttpException } from '@nestjs/common';
import { Observable } from 'rxjs';
import { PLATFORM_ERROR_CODE } from '../../common/coded-error';
import {
  clearMemberKeyOwners,
  setMemberKeyOwner,
} from '../member-storage-key-owners';
import { runWithRequestMemberKeyOwners } from '../request-member-key-owners';
import { UPLOAD_ERROR_CODE } from '../upload-error-codes';
import { checkImageSlot } from './check-image-slot';
import { IMAGE_SLOT_POLICIES } from './image-slot-policy';

const REQUESTER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MEMBER_ID = '22222222-2222-4222-8222-222222222222';
const OBJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RANDOM_SEGMENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const OWN_STORY_COVER = `story-covers/${REQUESTER_ID}/${OBJECT_ID}.jpg`;
const FOREIGN_STORY_COVER = `story-covers/${OTHER_MEMBER_ID}/${OBJECT_ID}.jpg`;
const OWN_MESSAGE_IMAGE = `message-images/${REQUESTER_ID}/${OBJECT_ID}.jpg`;
const MEMBER_AVATAR = `member-avatars/${RANDOM_SEGMENT}/${OBJECT_ID}.jpg`;
const PERSONA_KEY = `persona/${RANDOM_SEGMENT}/${OBJECT_ID}.jpg`;

const NOT_YOURS_SENTENCE = 'Referenced upload does not belong to you';

/** The HTTP refusal `check` throws; fails the test when it returns. */
function refusalOf(check: () => void): HttpException {
  try {
    check();
  } catch (error) {
    if (error instanceof HttpException) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the image slot check to refuse the value');
}

/** Runs `check` inside a request scope holding `owners`, as the ownership
 *  interceptor runs a handler, and rethrows what it threw. */
function checkInRequest(
  owners: ReadonlyMap<string, string | null>,
  check: () => void,
): void {
  const outcome: { thrownError: Error | null } = { thrownError: null };
  runWithRequestMemberKeyOwners(
    owners,
    () =>
      new Observable<never>((subscriber) => {
        check();
        subscriber.complete();
      }),
  ).subscribe({
    error: (error: unknown) => {
      outcome.thrownError =
        error instanceof Error ? error : new Error(String(error));
    },
  });
  if (outcome.thrownError) {
    throw outcome.thrownError;
  }
}

describe('checkImageSlot', () => {
  afterEach(() => {
    clearMemberKeyOwners();
  });

  it('passes empty values and the stored value', () => {
    expect(() =>
      checkImageSlot(
        REQUESTER_ID,
        null,
        [],
        IMAGE_SLOT_POLICIES['public-photo'],
      ),
    ).not.toThrow();
    expect(() =>
      checkImageSlot(REQUESTER_ID, '', [], IMAGE_SLOT_POLICIES['shared-image']),
    ).not.toThrow();
    expect(() =>
      checkImageSlot(
        REQUESTER_ID,
        FOREIGN_STORY_COVER,
        [FOREIGN_STORY_COVER],
        IMAGE_SLOT_POLICIES['public-photo'],
      ),
    ).not.toThrow();
  });

  it('refuses a foreign legacy key with the plain 403 sentence under member ownership', () => {
    const refusal = refusalOf(() =>
      checkImageSlot(
        REQUESTER_ID,
        FOREIGN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['shared-image'],
      ),
    );

    expect(refusal.getStatus()).toBe(403);
    expect(refusal.getResponse()).toMatchObject({
      message: NOT_YOURS_SENTENCE,
    });
    expect(refusal.getResponse()).not.toHaveProperty('code');
  });

  it('refuses a persona key the slot does not store', () => {
    expect(
      refusalOf(() =>
        checkImageSlot(
          REQUESTER_ID,
          PERSONA_KEY,
          [],
          IMAGE_SLOT_POLICIES['shared-image'],
        ),
      ).getStatus(),
    ).toBe(403);
  });

  // F9: the owner comes from the request scope the ownership interceptor
  // opens around the handler, never from the process-wide owner memo.
  it('reads a member avatar owner from the request scope', () => {
    expect(() =>
      checkInRequest(new Map([[MEMBER_AVATAR, REQUESTER_ID]]), () =>
        checkImageSlot(
          REQUESTER_ID,
          MEMBER_AVATAR,
          [],
          IMAGE_SLOT_POLICIES['shared-image'],
        ),
      ),
    ).not.toThrow();
  });

  it('refuses a member avatar key the request scope gives another member, an erased owner or no row, with UPLOAD_NOT_YOURS', () => {
    const refusals = [
      new Map([[MEMBER_AVATAR, OTHER_MEMBER_ID]]),
      new Map([[MEMBER_AVATAR, null]]),
      new Map<string, string | null>(),
    ].map((owners) =>
      refusalOf(() =>
        checkInRequest(owners, () =>
          checkImageSlot(
            REQUESTER_ID,
            MEMBER_AVATAR,
            [],
            IMAGE_SLOT_POLICIES['shared-image'],
          ),
        ),
      ),
    );

    for (const refusal of refusals) {
      expect(refusal.getStatus()).toBe(403);
      expect(refusal.getResponse()).toEqual({
        code: PLATFORM_ERROR_CODE.UPLOAD_NOT_YOURS,
        message: NOT_YOURS_SENTENCE,
      });
    }
  });

  it('does not read the owner memo: a key the memo gives the requester is refused outside a request scope and when the scope names another member', () => {
    setMemberKeyOwner(MEMBER_AVATAR, REQUESTER_ID);
    const outsideRequestRefusal = refusalOf(() =>
      checkImageSlot(
        REQUESTER_ID,
        MEMBER_AVATAR,
        [],
        IMAGE_SLOT_POLICIES['shared-image'],
      ),
    );
    const foreignInRequestRefusal = refusalOf(() =>
      checkInRequest(new Map([[MEMBER_AVATAR, OTHER_MEMBER_ID]]), () =>
        checkImageSlot(
          REQUESTER_ID,
          MEMBER_AVATAR,
          [],
          IMAGE_SLOT_POLICIES['shared-image'],
        ),
      ),
    );

    for (const refusal of [outsideRequestRefusal, foreignInRequestRefusal]) {
      expect(refusal.getStatus()).toBe(403);
      expect(refusal.getResponse()).toEqual({
        code: PLATFORM_ERROR_CODE.UPLOAD_NOT_YOURS,
        message: NOT_YOURS_SENTENCE,
      });
    }
  });

  it('refuses a message image key with 400 UPLOAD_NOT_PUBLIC_PHOTO under a public photo policy', () => {
    const refusal = refusalOf(() =>
      checkImageSlot(
        REQUESTER_ID,
        OWN_MESSAGE_IMAGE,
        [],
        IMAGE_SLOT_POLICIES['public-photo'],
      ),
    );

    expect(refusal.getStatus()).toBe(400);
    expect(refusal.getResponse()).toMatchObject({
      code: UPLOAD_ERROR_CODE.UPLOAD_NOT_PUBLIC_PHOTO,
    });
  });

  it('runs ownership before the public photo rule', () => {
    const foreignMessageImage = `message-images/${OTHER_MEMBER_ID}/${OBJECT_ID}.jpg`;

    expect(
      refusalOf(() =>
        checkImageSlot(
          REQUESTER_ID,
          foreignMessageImage,
          [],
          IMAGE_SLOT_POLICIES['public-photo'],
        ),
      ).getStatus(),
    ).toBe(403);
  });

  it('skips ownership for the unchecked policy and keeps the public photo rule', () => {
    expect(() =>
      checkImageSlot(
        REQUESTER_ID,
        FOREIGN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['public-photo-unchecked-owner'],
      ),
    ).not.toThrow();
    expect(
      refusalOf(() =>
        checkImageSlot(
          REQUESTER_ID,
          OWN_MESSAGE_IMAGE,
          [],
          IMAGE_SLOT_POLICIES['public-photo-unchecked-owner'],
        ),
      ).getStatus(),
    ).toBe(400);
  });

  it('accepts an own legacy key under shared-image, which runs no public photo rule', () => {
    expect(() =>
      checkImageSlot(
        REQUESTER_ID,
        OWN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['shared-image'],
      ),
    ).not.toThrow();
    expect(() =>
      checkImageSlot(
        REQUESTER_ID,
        OWN_MESSAGE_IMAGE,
        [],
        IMAGE_SLOT_POLICIES['shared-image'],
      ),
    ).not.toThrow();
  });
});
