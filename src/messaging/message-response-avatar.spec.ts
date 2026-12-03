import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import type { Profile } from '../users/entities/profile.entity';
import { matchedChatAvatarUrl } from './matched-member-key';
import {
  FULL_MEMBER_NAMES,
  matchedChatMemberNames,
  memberAvatarUrlFor,
  requireAuthorSummary,
  toAuthorSummary,
} from './message-response';

// C6 (2026-12-03): pins the messaging author avatar, in an ordinary thread
// and in a matched Go together chat, as it was served before the photo gate
// moved into `common/member-ref.ts`.
const SENDER_AVATAR_KEY =
  'avatars/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222.jpg';
const SENDER_ID = '11111111-1111-1111-1111-111111111111';
const MATCHED_CHAT_ID = 'chat-1';

function senderProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    userId: SENDER_ID,
    slug: 'ana-silva',
    firstName: 'Ana',
    lastName: 'Silva',
    pronouns: 'she/her',
    avatarUrl: SENDER_AVATAR_KEY,
    photoVisible: true,
    ...overrides,
  } as Profile;
}

describe('messaging author avatar gate (C6 pin)', () => {
  beforeEach(() => setImageUrlBase('https://api.test'));
  afterEach(() => resetImageUrlBaseForTesting());

  describe('photo visible', () => {
    it('serves the resolved URL in an ordinary thread', () => {
      expect(toAuthorSummary(senderProfile())?.avatarUrl).toBe(
        `https://api.test/files/${SENDER_AVATAR_KEY}`,
      );
      expect(memberAvatarUrlFor(senderProfile(), FULL_MEMBER_NAMES)).toBe(
        `https://api.test/files/${SENDER_AVATAR_KEY}`,
      );
    });

    it('serves the conversation-scoped route in a matched chat', () => {
      expect(
        memberAvatarUrlFor(
          senderProfile(),
          matchedChatMemberNames(MATCHED_CHAT_ID),
        ),
      ).toBe(
        matchedChatAvatarUrl(MATCHED_CHAT_ID, SENDER_ID, SENDER_AVATAR_KEY),
      );
    });

    it('serves an external https avatar as it is outside a matched chat and scoped inside one', () => {
      const externalAvatar = 'https://photos.example.com/ana.jpg';
      expect(
        memberAvatarUrlFor(
          senderProfile({ avatarUrl: externalAvatar }),
          FULL_MEMBER_NAMES,
        ),
      ).toBe(externalAvatar);
      expect(
        memberAvatarUrlFor(
          senderProfile({ avatarUrl: externalAvatar }),
          matchedChatMemberNames(MATCHED_CHAT_ID),
        ),
      ).toBe(matchedChatAvatarUrl(MATCHED_CHAT_ID, SENDER_ID, externalAvatar));
    });

    it('serves nothing in a matched chat for a stored value toImageUrl would refuse', () => {
      expect(
        memberAvatarUrlFor(
          senderProfile({ avatarUrl: 'http://insecure.example.com/ana.jpg' }),
          matchedChatMemberNames(MATCHED_CHAT_ID),
        ),
      ).toBeNull();
    });

    it('serves nothing in a matched spelling that carries no conversation id', () => {
      expect(
        memberAvatarUrlFor(senderProfile(), { isMatchedGroup: true }),
      ).toBeNull();
    });
  });

  describe('photo hidden', () => {
    it('serves no avatar in an ordinary thread or a matched chat', () => {
      const hiddenSender = senderProfile({ photoVisible: false });
      expect(toAuthorSummary(hiddenSender)?.avatarUrl).toBeNull();
      expect(
        memberAvatarUrlFor(
          hiddenSender,
          matchedChatMemberNames(MATCHED_CHAT_ID),
        ),
      ).toBeNull();
    });
  });

  describe('viewer is the owner', () => {
    it('gives the sender no owner exception: their own hidden photo stays hidden on their own message', () => {
      expect(
        requireAuthorSummary(senderProfile({ photoVisible: false })).avatarUrl,
      ).toBeNull();
    });
  });

  describe('no profile linked', () => {
    it('serves no summary from toAuthorSummary and an avatar-less stand-in from requireAuthorSummary', () => {
      expect(toAuthorSummary(null)).toBeNull();
      expect(toAuthorSummary(undefined)).toBeNull();
      expect(requireAuthorSummary(null).avatarUrl).toBeNull();
    });
  });
});
