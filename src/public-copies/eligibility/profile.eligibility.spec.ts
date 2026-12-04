import { PublicCopySurface } from '../entities/public-copy.entity';
import {
  PROFILE_PUBLIC_COPY_CANDIDATES,
  PROFILE_PUBLIC_COPY_SQL,
} from './profile.eligibility';

// The member takedown gate the public profile applies, as
// `MEMBER_MODERATION_SUBJECT` spells it over the profile aliased `p`.
const MEMBER_TAKEDOWN_GATE_SQL =
  'NOT EXISTS (SELECT 1 FROM "content_moderation" "member_moderation" WHERE "member_moderation"."subject_type" = \'member\' AND "member_moderation"."subject_id" IN ("p"."slug", "p"."user_id"::text) AND ("member_moderation"."hidden_at" IS NOT NULL OR "member_moderation"."removed_at" IS NOT NULL))';

describe('profile public copy eligibility', () => {
  it('covers the avatar and the work image surfaces', () => {
    for (const surface of [
      PublicCopySurface.ProfileAvatar,
      PublicCopySurface.ProfileWork,
    ]) {
      expect(PROFILE_PUBLIC_COPY_SQL).toContain(
        `"pc"."surface" = '${surface}'`,
      );
    }
  });

  it('drops a member under a hidden or removed takedown, keyed by slug or user id', () => {
    expect(PROFILE_PUBLIC_COPY_SQL).toContain(MEMBER_TAKEDOWN_GATE_SQL);
    for (const candidate of PROFILE_PUBLIC_COPY_CANDIDATES) {
      expect(candidate.candidatesSql).toContain(MEMBER_TAKEDOWN_GATE_SQL);
    }
  });
});
