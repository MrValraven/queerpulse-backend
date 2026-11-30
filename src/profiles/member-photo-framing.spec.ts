import {
  CENTRED_MEMBER_PHOTO_FRAMING,
  MEMBER_PHOTO_ZOOM_MAX,
  isSameMemberPhotoFraming,
  normalizeMemberPhotoFraming,
  photoFramingBeside,
} from './member-photo-framing';

describe('normalizeMemberPhotoFraming', () => {
  it('clamps focus to 0..1 and zoom to 1..3 and rounds to four decimals', () => {
    expect(
      normalizeMemberPhotoFraming({ focusX: -0.2, focusY: 0.123456, zoom: 9 }),
    ).toEqual({ focusX: 0, focusY: 0.1235, zoom: MEMBER_PHOTO_ZOOM_MAX });
  });

  it('keeps an explicit centre at zoom 1 as a stored value', () => {
    expect(
      normalizeMemberPhotoFraming({ focusX: 0.5, focusY: 0.5, zoom: 1 }),
    ).toEqual(CENTRED_MEMBER_PHOTO_FRAMING);
  });

  it('returns a fresh object each call', () => {
    expect(normalizeMemberPhotoFraming(CENTRED_MEMBER_PHOTO_FRAMING)).not.toBe(
      CENTRED_MEMBER_PHOTO_FRAMING,
    );
  });
});

describe('photoFramingBeside', () => {
  const framing = { focusX: 0.2, focusY: 0.3, zoom: 1.5 };

  it('carries the framing next to a rendered avatar', () =>
    expect(photoFramingBeside('https://api.test/files/k', framing)).toEqual(
      framing,
    ));

  it('withholds it when the avatar is withheld', () =>
    expect(photoFramingBeside(null, framing)).toBeNull());

  it('answers null for an unframed photo', () =>
    expect(photoFramingBeside('https://x/a.png', undefined)).toBeNull());
});

describe('isSameMemberPhotoFraming', () => {
  it('compares the three values whatever the key order', () =>
    expect(
      isSameMemberPhotoFraming(
        { focusX: 0.2, focusY: 0.3, zoom: 2 },
        { zoom: 2, focusX: 0.2, focusY: 0.3 },
      ),
    ).toBe(true));

  it('reads null as different', () =>
    expect(isSameMemberPhotoFraming(CENTRED_MEMBER_PHOTO_FRAMING, null)).toBe(
      false,
    ));
});
