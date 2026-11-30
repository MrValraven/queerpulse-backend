import { Repository } from 'typeorm';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import {
  CINEMA_GRANT_EXISTS_SQL,
  assertCinemaPresignAllowed,
  assertCinemaUploadKey,
  isWebVttPrefix,
} from './cinema-upload-access';
import { canMaintainCinema, isCinemaModerator } from './cinema-staff';

const USER_ID = '11111111-2222-4333-8444-555555555555';
const UUID = '66666666-7777-4888-9999-000000000000';

describe('Cinema upload access', () => {
  const member = { userId: 'user-1', role: 'member' };
  const moderator = { userId: 'mod-1', role: 'moderator' };
  const admin = { userId: 'admin-1', role: 'admin' };
  let staffRoles: Repository<UserStaffRole>;
  let query: jest.Mock;
  let exists: jest.Mock;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([]);
    exists = jest.fn().mockResolvedValue(false);
    staffRoles = {
      exists,
      manager: { query },
    } as unknown as Repository<UserStaffRole>;
  });

  describe('assertCinemaPresignAllowed', () => {
    it('lets a grant holder presign a poster', async () => {
      query.mockResolvedValue([{ '?column?': 1 }]);
      await expect(
        assertCinemaPresignAllowed(staffRoles, member, 'cinema-poster'),
      ).resolves.toBeUndefined();
      expect(query).toHaveBeenCalledWith(CINEMA_GRANT_EXISTS_SQL, ['user-1']);
    });

    it('lets an editorial grant holder presign a poster without a Cinema grant', async () => {
      query.mockResolvedValue([]);
      exists.mockResolvedValue(true);
      await expect(
        assertCinemaPresignAllowed(staffRoles, member, 'cinema-poster'),
      ).resolves.toBeUndefined();
    });

    it('lets a moderator and an admin presign a poster with no lookup', async () => {
      for (const caller of [moderator, admin]) {
        await expect(
          assertCinemaPresignAllowed(staffRoles, caller, 'cinema-poster'),
        ).resolves.toBeUndefined();
      }
      expect(query).not.toHaveBeenCalled();
      expect(exists).not.toHaveBeenCalled();
    });

    it('refuses a poster presign with neither grant', async () => {
      query.mockResolvedValue([]);
      exists.mockResolvedValue(false);
      await expect(
        assertCinemaPresignAllowed(staffRoles, member, 'cinema-poster'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_access_required', statusCode: 403 },
      });
    });

    it('refuses a caption presign to a grant holder who maintains nothing', async () => {
      query.mockResolvedValue([{ '?column?': 1 }]);
      exists.mockResolvedValue(false);
      await expect(
        assertCinemaPresignAllowed(staffRoles, member, 'cinema-captions'),
      ).rejects.toMatchObject({
        response: {
          code: 'cinema_captions_upload_not_maintainer',
          statusCode: 403,
        },
      });
    });

    it('lets an editorial grant holder presign captions', async () => {
      exists.mockResolvedValue(true);
      await expect(
        assertCinemaPresignAllowed(staffRoles, member, 'cinema-captions'),
      ).resolves.toBeUndefined();
      expect(query).not.toHaveBeenCalled();
    });

    it('lets a moderator presign captions with no lookup', async () => {
      await expect(
        assertCinemaPresignAllowed(staffRoles, moderator, 'cinema-captions'),
      ).resolves.toBeUndefined();
      expect(exists).not.toHaveBeenCalled();
    });
  });

  describe('Cinema staff checks', () => {
    it('reads the Moderator and Admin tiers from the role alone', () => {
      expect(isCinemaModerator({ role: 'moderator' })).toBe(true);
      expect(isCinemaModerator({ role: 'admin' })).toBe(true);
      expect(isCinemaModerator({ role: 'member' })).toBe(false);
    });

    it('asks for the editorial grant only when the tier does not answer', async () => {
      exists.mockResolvedValue(true);
      await expect(canMaintainCinema(staffRoles, member)).resolves.toBe(true);
      expect(exists).toHaveBeenCalledWith({
        where: [{ userId: 'user-1', role: 'editorial' }],
      });
      exists.mockClear();
      await expect(canMaintainCinema(staffRoles, moderator)).resolves.toBe(
        true,
      );
      expect(exists).not.toHaveBeenCalled();
    });
  });

  describe('assertCinemaUploadKey', () => {
    it('refuses a key of another kind', () => {
      let refusal: unknown;
      try {
        assertCinemaUploadKey(
          `event-covers/${USER_ID}/${UUID}.jpg`,
          'cinema-poster',
        );
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({
        response: { code: 'cinema_upload_wrong_kind', statusCode: 422 },
      });
      expect(() =>
        assertCinemaUploadKey(
          'https://images.example.com/a.jpg',
          'cinema-poster',
        ),
      ).toThrow();
    });

    it('accepts a key of the named kind', () => {
      expect(() =>
        assertCinemaUploadKey(
          `cinema-posters/${USER_ID}/${UUID}.webp`,
          'cinema-poster',
        ),
      ).not.toThrow();
      expect(() =>
        assertCinemaUploadKey(
          `cinema-captions/${USER_ID}/${UUID}.vtt`,
          'cinema-captions',
        ),
      ).not.toThrow();
    });

    it('refuses a poster key in a caption field and the reverse', () => {
      expect(() =>
        assertCinemaUploadKey(
          `cinema-posters/${USER_ID}/${UUID}.webp`,
          'cinema-captions',
        ),
      ).toThrow();
      expect(() =>
        assertCinemaUploadKey(
          `cinema-captions/${USER_ID}/${UUID}.vtt`,
          'cinema-poster',
        ),
      ).toThrow();
    });

    it('treats a missing key as no file', () => {
      expect(() => assertCinemaUploadKey(null, 'cinema-poster')).not.toThrow();
      expect(() =>
        assertCinemaUploadKey(undefined, 'cinema-captions'),
      ).not.toThrow();
    });
  });

  describe('isWebVttPrefix', () => {
    it('recognises WebVTT with and without a byte order mark', () => {
      expect(
        isWebVttPrefix(new TextEncoder().encode('WEBVTT\n\n00:00.000')),
      ).toBe(true);
      expect(
        isWebVttPrefix(
          Uint8Array.from([
            0xef,
            0xbb,
            0xbf,
            ...new TextEncoder().encode('WEBVTT - Title'),
          ]),
        ),
      ).toBe(true);
      expect(isWebVttPrefix(new TextEncoder().encode('WEBVTT'))).toBe(true);
      expect(isWebVttPrefix(new TextEncoder().encode('WEBVTT\r\n'))).toBe(true);
      expect(isWebVttPrefix(new TextEncoder().encode('WEBVTT\tx'))).toBe(true);
    });

    it('refuses SubRip, a longer first word and empty input', () => {
      expect(
        isWebVttPrefix(
          new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000'),
        ),
      ).toBe(false);
      expect(isWebVttPrefix(new TextEncoder().encode('WEBVTTX'))).toBe(false);
      expect(isWebVttPrefix(new TextEncoder().encode('webvtt'))).toBe(false);
      expect(isWebVttPrefix(new Uint8Array())).toBe(false);
    });
  });
});
