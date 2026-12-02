import {
  decodeCinemaAccessRequestCursor,
  encodeCinemaAccessRequestCursor,
  toAdminCinemaAccessRequest,
} from './cinema-access-response';

const CURSOR = {
  createdAt: new Date('2026-11-30T10:00:00.123Z'),
  id: '7a0b8c1d-2e3f-4a5b-8c6d-7e8f9a0b1c2d',
};

describe('Cinema access request cursor', () => {
  it('round-trips the cursor and rejects anything else', () => {
    expect(
      decodeCinemaAccessRequestCursor(encodeCinemaAccessRequestCursor(CURSOR)),
    ).toEqual(CURSOR);
    expect(decodeCinemaAccessRequestCursor('bm9wZQ')).toBeNull();
  });

  it('reads an empty, missing, extra-part or bad-date cursor as no cursor', () => {
    const encode = (text: string): string =>
      Buffer.from(text, 'utf8').toString('base64url');
    expect(decodeCinemaAccessRequestCursor(undefined)).toBeNull();
    expect(decodeCinemaAccessRequestCursor('')).toBeNull();
    expect(
      decodeCinemaAccessRequestCursor(
        encode(`2026-11-30T10:00:00.123Z|${CURSOR.id}|extra`),
      ),
    ).toBeNull();
    expect(
      decodeCinemaAccessRequestCursor(encode(`not-a-date|${CURSOR.id}`)),
    ).toBeNull();
    expect(
      decodeCinemaAccessRequestCursor(encode('2026-11-30T10:00:00.123Z|nope')),
    ).toBeNull();
  });
});

describe('toAdminCinemaAccessRequest', () => {
  const row = {
    id: 'request-1',
    user_id: 'member-1',
    created_at: new Date('2026-11-30T10:00:00.123Z'),
    is_from_invite: false,
  };

  it('names the member from the profile ref', () => {
    expect(
      toAdminCinemaAccessRequest(row, {
        id: 'member-1',
        slug: 'rita-lobo',
        firstName: 'Rita',
        lastName: 'Lobo',
        avatarUrl: 'https://example.test/rita.png',
      } as never),
    ).toEqual({
      id: 'request-1',
      member: {
        id: 'member-1',
        slug: 'rita-lobo',
        displayName: 'Rita Lobo',
        avatarUrl: 'https://example.test/rita.png',
      },
      requestedAt: '2026-11-30T10:00:00.123Z',
      isFromInvite: false,
    });
  });

  it('carries isFromInvite to staff', () => {
    expect(
      toAdminCinemaAccessRequest(
        {
          id: 'request-1',
          user_id: 'user-1',
          created_at: new Date(),
          is_from_invite: true,
        },
        null,
      ).isFromInvite,
    ).toBe(true);
  });

  it('reads a member with no profile as an empty slug and name', () => {
    expect(toAdminCinemaAccessRequest(row, null).member).toEqual({
      id: 'member-1',
      slug: '',
      displayName: '',
      avatarUrl: null,
    });
  });
});
